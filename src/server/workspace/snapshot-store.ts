import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type SnapshotSandboxMode,
  snapshotSandboxModeSchema,
} from "../../shared/agent-primitives.js";
import {
  type Checkpoint,
  type CheckpointFileChange,
  type CheckpointKind,
  type SnapshotStatus,
  snapshotStatusSchema,
} from "../../shared/workspace-protocol.js";
import { encodeText, nowIso, sqlEnumList, stmt } from "../infra/sql-primitives.js";
import {
  getSqliteExecutor,
  registerSchemaDdl,
  type SqliteExecutor,
  type SqliteExecutorTarget,
} from "../infra/sqlite-executor.js";
import type {
  CowReadonlyMount,
  SnapshotReadSet,
  WorkspaceManifest,
} from "../infra/workspace-manifest.js";
import {
  commitPreparedCheckpoint,
  deleteRewindJournal,
  ensureCheckpointsDdl,
  prepareCheckpointDiffAssets,
  recordRewindJournal,
} from "./checkpoints.js";
import {
  getSnapshotById,
  listSnapshotAncestorChain,
  listSnapshotFiles,
  readSnapshotFileDiff,
  readSnapshotFileRange,
  resolveSnapshotLineageOrigin,
  snapshotFromRow,
} from "./snapshot-diff.js";
import { type SnapshotRecord, snapshotRecordSchema } from "./snapshot-types.js";
import { resolveVerifiedCowSandboxMounts } from "./workspace-cow-sandbox.js";
import type { WorkspaceManifestEntry } from "./workspace-fs.js";
import {
  applyStagedTreeFs,
  cleanupStageDir,
  prepareManifestTreeStage,
  teardownSandboxDir,
} from "./workspace-stage.js";

const snapshotSandboxModes = sqlEnumList(snapshotSandboxModeSchema.options);
const snapshotStatuses = sqlEnumList(snapshotStatusSchema.options);

export const SNAPSHOT_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    parent_snapshot_id TEXT REFERENCES snapshots(id),
    owner_thread_id TEXT REFERENCES threads(id),
    workflow_run_id TEXT,
    branch_key TEXT NOT NULL DEFAULT 'main',
    sandbox_mode TEXT NOT NULL CHECK (sandbox_mode IN (${snapshotSandboxModes})),
    status TEXT NOT NULL CHECK (status IN (${snapshotStatuses})),
    sandbox_rel_dir TEXT,
    base_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(base_manifest_json) = 'object'),
    head_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(head_manifest_json) = 'object'),
    read_set_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(read_set_json) = 'object'),
    write_set_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(write_set_json) = 'array'),
    verify_receipt_id TEXT,
    verify_summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (parent_snapshot_id IS NULL OR parent_snapshot_id <> id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS snapshots_by_topic_status
    ON snapshots(topic_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS snapshots_by_parent ON snapshots(parent_snapshot_id);
  CREATE INDEX IF NOT EXISTS snapshots_by_workflow_run ON snapshots(workflow_run_id, branch_key);
`;

registerSchemaDdl("snapshots", SNAPSHOT_SCHEMA_DDL);

export interface PromoteSnapshotWithWalInput {
  readonly snapshotIds: readonly string[];
  readonly topicId: string;
  readonly workspacePath: string;
  readonly targetTree: Record<string, WorkspaceManifestEntry>;
  readonly currentManifest?: Record<string, WorkspaceManifestEntry>;
  readonly sourceSandboxDir?: string | null;
  readonly sourceSandboxDirs?: readonly string[];
  readonly checkpoint: {
    readonly taskId?: string | null;
    readonly parentSessionId?: string | null;
    readonly originMessageId?: string | null;
    readonly stage?: string | null;
    readonly kind?: CheckpointKind;
    readonly intentSummary: string;
    readonly decisionNotes?: string;
    readonly transcript?: unknown;
  };
}

export type PromoteSnapshotWithWalResult =
  | {
      readonly ok: true;
      readonly checkpoint: Checkpoint;
      readonly restoredFiles: string[];
      readonly postApplyManifest: Record<string, WorkspaceManifestEntry>;
      readonly promotedMemoryIds: string[];
      readonly supersededMemoryIds: string[];
      readonly sandboxDirsToCleanup: string[];
    }
  | {
      readonly ok: false;
      readonly code: "workspace_not_bound" | "manifest_missing";
    };

function insertSnapshotRow(db: DatabaseSync, record: SnapshotRecord): SnapshotRecord {
  stmt(
    db,
    `INSERT INTO snapshots (
       id, topic_id, parent_snapshot_id, owner_thread_id, workflow_run_id,
       branch_key, sandbox_mode, status, sandbox_rel_dir,
       base_manifest_json, head_manifest_json, read_set_json, write_set_json,
       verify_receipt_id, verify_summary, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.topicId,
    record.parentSnapshotId,
    record.ownerThreadId,
    record.workflowRunId,
    record.branchKey,
    record.sandboxMode,
    record.status,
    record.sandboxRelDir,
    JSON.stringify(record.baseManifest),
    JSON.stringify(record.headManifest),
    JSON.stringify(record.readSet),
    JSON.stringify(record.writeSet),
    record.verifyReceiptId,
    encodeText(record.verifySummary),
    record.createdAt,
    record.updatedAt,
  );
  return record;
}

const snapshotStoreByExecutor = new WeakMap<SqliteExecutor, SnapshotStore>();

function ensureSnapshotSchema(executor: SqliteExecutor) {
  ensureCheckpointsDdl(executor.db);
  executor.ensureModuleDdl("snapshots", SNAPSHOT_SCHEMA_DDL);
}

export class SnapshotStore {
  private fallbackBlobDir: string | null;

  constructor(
    readonly executor: SqliteExecutor,
    fallbackBlobDir: string | null = null,
  ) {
    ensureSnapshotSchema(executor);
    this.fallbackBlobDir = fallbackBlobDir;
  }

  private get db(): DatabaseSync {
    return this.executor.db;
  }

  setFallbackBlobDir(dir: string | null): void {
    this.fallbackBlobDir = dir;
  }

  static getById = getSnapshotById;

  ensureRootSnapshot(input: {
    topicId: string;
    baseManifest: Readonly<WorkspaceManifest>;
    branchKey?: string;
    ownerThreadId?: string | null;
    workflowRunId?: string | null;
  }): SnapshotRecord {
    const existing = stmt(
      this.db,
      `SELECT * FROM snapshots
       WHERE topic_id = ? AND parent_snapshot_id IS NULL AND status = 'active'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(input.topicId);
    if (existing) return snapshotFromRow(existing);
    const ts = nowIso();
    const record = snapshotRecordSchema.parse({
      id: randomUUID(),
      topicId: input.topicId,
      parentSnapshotId: null,
      ownerThreadId: input.ownerThreadId ?? null,
      workflowRunId: input.workflowRunId ?? null,
      branchKey: input.branchKey ?? "main",
      sandboxMode: "readonly_shared",
      status: "active",
      sandboxRelDir: null,
      baseManifest: input.baseManifest,
      headManifest: input.baseManifest,
      readSet: {},
      writeSet: [],
      verifyReceiptId: null,
      verifySummary: "",
      createdAt: ts,
      updatedAt: ts,
    });
    return insertSnapshotRow(this.db, record);
  }

  forkSnapshot(input: {
    id?: string;
    topicId: string;
    parentSnapshotId?: string | null;
    ownerThreadId?: string | null;
    workflowRunId?: string | null;
    branchKey: string;
    sandboxMode: SnapshotSandboxMode;
    sandboxRelDir?: string | null;
    baseManifest: Readonly<WorkspaceManifest>;
    headManifest?: Readonly<WorkspaceManifest>;
  }): SnapshotRecord {
    const ts = nowIso();
    const record = snapshotRecordSchema.parse({
      id: input.id ?? randomUUID(),
      topicId: input.topicId,
      parentSnapshotId: input.parentSnapshotId ?? null,
      ownerThreadId: input.ownerThreadId ?? null,
      workflowRunId: input.workflowRunId ?? null,
      branchKey: input.branchKey,
      sandboxMode: input.sandboxMode,
      status: "active",
      sandboxRelDir: input.sandboxRelDir ?? null,
      baseManifest: input.baseManifest,
      headManifest: input.headManifest ?? input.baseManifest,
      readSet: {},
      writeSet: [],
      verifyReceiptId: null,
      verifySummary: "",
      createdAt: ts,
      updatedAt: ts,
    });
    return insertSnapshotRow(this.db, record);
  }

  getById(snapshotId: string): SnapshotRecord | null {
    return SnapshotStore.getById(this.db, snapshotId);
  }

  listByTopic(
    topicId: string,
    filter?: { status?: SnapshotStatus; workflowRunId?: string; limit?: number },
  ): SnapshotRecord[] {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
    const conditions = ["topic_id = ?"];
    const params: SQLOutputValue[] = [topicId];
    if (filter?.status) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.workflowRunId) {
      conditions.push("workflow_run_id = ?");
      params.push(filter.workflowRunId);
    }
    const rows = stmt(
      this.db,
      `SELECT * FROM snapshots WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, limit);
    return rows.map(snapshotFromRow);
  }

  listAncestorChain(snapshotId: string): SnapshotRecord[] {
    return listSnapshotAncestorChain(this.db, snapshotId);
  }

  resolveLineageOrigin(snapshotId: string) {
    return resolveSnapshotLineageOrigin(this.db, snapshotId);
  }

  listDescendantIds(
    rootSnapshotId: string,
    includeSelf = true,
    scopeWorkflowRunId?: string | null,
  ): string[] {
    const scope = scopeWorkflowRunId ?? null;
    const rows = stmt(
      this.db,
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM snapshots WHERE id = ?
         UNION ALL
         SELECT s.id FROM snapshots s JOIN tree t ON s.parent_snapshot_id = t.id
         WHERE (? IS NULL OR s.workflow_run_id IS NULL OR s.workflow_run_id = ?)
       )
       SELECT id FROM tree`,
    ).all(rootSnapshotId, scope, scope);
    const ids = rows.map((row) => String(row.id));
    return includeSelf ? ids : ids.filter((id) => id !== rootSnapshotId);
  }

  updateHeadAndSets(
    snapshotId: string,
    patch: {
      headManifest?: Readonly<WorkspaceManifest>;
      readSet?: Readonly<SnapshotReadSet>;
      writeSet?: readonly CheckpointFileChange[];
      sandboxRelDir?: string | null;
      ownerThreadId?: string | null;
      verifyReceiptId?: string | null;
      verifySummary?: string;
    },
  ): SnapshotRecord | null {
    const existing = this.getById(snapshotId);
    if (!existing) return null;
    const ts = nowIso();
    const row = stmt(
      this.db,
      `UPDATE snapshots
       SET head_manifest_json = ?,
           read_set_json = ?,
           write_set_json = ?,
           sandbox_rel_dir = ?,
           owner_thread_id = ?,
           verify_receipt_id = ?,
           verify_summary = ?,
           updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      JSON.stringify(patch.headManifest ?? existing.headManifest),
      JSON.stringify(patch.readSet ?? existing.readSet),
      JSON.stringify(patch.writeSet ?? existing.writeSet),
      patch.sandboxRelDir !== undefined ? patch.sandboxRelDir : existing.sandboxRelDir,
      patch.ownerThreadId !== undefined ? patch.ownerThreadId : existing.ownerThreadId,
      patch.verifyReceiptId !== undefined ? patch.verifyReceiptId : existing.verifyReceiptId,
      encodeText(patch.verifySummary !== undefined ? patch.verifySummary : existing.verifySummary),
      ts,
      snapshotId,
    );
    return row ? snapshotFromRow(row) : null;
  }

  markStatus(
    snapshotId: string,
    status: SnapshotStatus,
    options?: {
      verifyReceiptId?: string | null;
      verifySummary?: string;
      clearSandboxRelDir?: boolean;
    },
  ): SnapshotRecord | null {
    const existing = this.getById(snapshotId);
    if (!existing) return null;
    const ts = nowIso();
    const nextSandboxDir = options?.clearSandboxRelDir ? null : existing.sandboxRelDir;
    const nextReceiptId =
      options?.verifyReceiptId !== undefined ? options.verifyReceiptId : existing.verifyReceiptId;
    const nextSummary =
      options?.verifySummary !== undefined ? options.verifySummary : existing.verifySummary;
    const row = stmt(
      this.db,
      `UPDATE snapshots
       SET status = ?, sandbox_rel_dir = ?, verify_receipt_id = ?, verify_summary = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(status, nextSandboxDir, nextReceiptId, encodeText(nextSummary), ts, snapshotId);
    return row ? snapshotFromRow(row) : null;
  }

  markSubtreeDropped(
    rootSnapshotId: string,
    options?: { readonly scopeWorkflowRunId?: string | null | undefined },
  ): { droppedIds: string[]; sandboxDirs: string[] } {
    const subtreeIds = this.listDescendantIds(rootSnapshotId, true, options?.scopeWorkflowRunId);
    if (subtreeIds.length === 0) return { droppedIds: [], sandboxDirs: [] };
    const ts = nowIso();
    const selectOne = stmt(this.db, "SELECT status, sandbox_rel_dir FROM snapshots WHERE id = ?");
    const updateOne = stmt(
      this.db,
      "UPDATE snapshots SET status = 'dropped', sandbox_rel_dir = NULL, updated_at = ? WHERE id = ? AND status <> 'promoted'",
    );
    const droppedIds: string[] = [];
    const sandboxDirs: string[] = [];
    for (const id of subtreeIds) {
      const row = selectOne.get(id);
      if (!row || String(row.status) === "promoted") continue;
      if (row.sandbox_rel_dir) sandboxDirs.push(String(row.sandbox_rel_dir));
      updateOne.run(ts, id);
      droppedIds.push(id);
    }
    return { droppedIds, sandboxDirs };
  }

  clearSnapshotBindings(snapshotIds: readonly string[]): void {
    if (
      snapshotIds.length === 0 ||
      !stmt(this.db, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'threads'").get()
    ) {
      return;
    }
    const ts = nowIso();
    const clearOne = stmt(
      this.db,
      "UPDATE threads SET active_snapshot_id = NULL, updated_at = ? WHERE active_snapshot_id = ?",
    );
    for (const sid of snapshotIds) {
      clearOne.run(ts, sid);
    }
  }

  dropSubtreeInTx(
    rootSnapshotId: string,
    options?: { readonly scopeWorkflowRunId?: string | null | undefined },
  ): { droppedIds: string[]; sandboxDirs: string[]; droppedMemories: number } {
    return this.executor.transaction(() => {
      const { droppedIds, sandboxDirs } = this.markSubtreeDropped(rootSnapshotId, options);
      this.clearSnapshotBindings(droppedIds);
      return { droppedIds, sandboxDirs, droppedMemories: 0 };
    });
  }

  private collectPromotionSources(input: PromoteSnapshotWithWalInput) {
    const promotionWritePaths = new Set<string>();
    const dirs = new Set<string>();
    if (input.sourceSandboxDir) dirs.add(input.sourceSandboxDir);
    for (const dir of input.sourceSandboxDirs ?? []) {
      if (dir) dirs.add(dir);
    }
    for (const sid of input.snapshotIds) {
      const snap = this.getById(sid);
      if (!snap || snap.topicId !== input.topicId) return null;
      const { unpromotedChain } = this.resolveLineageOrigin(sid);
      for (const anc of unpromotedChain) {
        if (anc.sandboxRelDir) dirs.add(anc.sandboxRelDir);
        for (const change of anc.writeSet) promotionWritePaths.add(change.path);
      }
    }
    return { sourceSandboxDirs: [...dirs], promotionWritePaths };
  }

  promoteWithWal(input: PromoteSnapshotWithWalInput): PromoteSnapshotWithWalResult {
    const sources = this.collectPromotionSources(input);
    if (!sources) return { ok: false, code: "manifest_missing" };
    const staged = prepareManifestTreeStage({
      workspacePath: input.workspacePath,
      targetTree: input.targetTree,
      ...(input.currentManifest ? { currentManifest: input.currentManifest } : {}),
      ...sources,
    });
    if (!staged.ok) return staged;
    const { plan } = staged;
    const journalId = randomUUID();
    const preparedCp = prepareCheckpointDiffAssets({
      topicId: input.topicId,
      workspacePath: input.workspacePath,
      blobSourceDir: input.workspacePath,
      baselineManifest: plan.currentManifest,
      currentManifest: plan.targetTree,
      taskId: input.checkpoint.taskId ?? null,
      parentSessionId: input.checkpoint.parentSessionId ?? null,
      originMessageId: input.checkpoint.originMessageId ?? null,
      stage: input.checkpoint.stage ?? null,
      kind: input.checkpoint.kind ?? "task_complete",
      intentSummary: input.checkpoint.intentSummary,
      ...(input.checkpoint.decisionNotes !== undefined
        ? { decisionNotes: input.checkpoint.decisionNotes }
        : {}),
      ...(input.checkpoint.transcript !== undefined
        ? { transcript: input.checkpoint.transcript }
        : {}),
    });

    const sandboxDirsToCleanup: string[] = [];
    try {
      this.executor.transaction(() => {
        commitPreparedCheckpoint(this.db, preparedCp);
        recordRewindJournal(this.db, {
          id: journalId,
          topicId: input.topicId,
          checkpointId: preparedCp.id,
          stageDir: plan.stageDir,
          payload: {
            operation: "promote",
            workspacePath: input.workspacePath,
            blobsDir: plan.blobsDir,
            stagedWrites: plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
              sha256: w.entry.sha256,
            })),
            toDelete: plan.toDelete,
          },
        });
        for (const sid of input.snapshotIds) {
          const existing = this.getById(sid);
          if (existing?.sandboxRelDir) sandboxDirsToCleanup.push(existing.sandboxRelDir);
          this.markStatus(sid, "promoted", { clearSandboxRelDir: true });
        }
        this.clearSnapshotBindings(input.snapshotIds);
      });
    } catch (err) {
      cleanupStageDir(plan.stageDir);
      throw err;
    }

    const applied = applyStagedTreeFs(plan);
    deleteRewindJournal(this.db, journalId);
    return {
      ok: true,
      checkpoint: preparedCp,
      restoredFiles: applied.restoredFiles,
      postApplyManifest: applied.postApplyManifest,
      promotedMemoryIds: [],
      supersededMemoryIds: [],
      sandboxDirsToCleanup,
    };
  }

  readFileDiff(input: Omit<Parameters<typeof readSnapshotFileDiff>[1], "fallbackBlobDir">) {
    return readSnapshotFileDiff(this.db, { ...input, fallbackBlobDir: this.fallbackBlobDir });
  }

  listFiles(input: Parameters<typeof listSnapshotFiles>[1]) {
    return listSnapshotFiles(this.db, input);
  }

  readFileRange(input: Parameters<typeof readSnapshotFileRange>[1]) {
    return readSnapshotFileRange(this.db, input);
  }

  resolveExecutionDir(
    snapshot: SnapshotRecord | null,
    workspacePath: string | null,
  ): {
    executionRootDir: string | null;
    sandboxMode?: SnapshotSandboxMode;
    readonlyMounts?: readonly CowReadonlyMount[];
  } {
    if (!snapshot) return { executionRootDir: workspacePath };
    const chain = this.listAncestorChain(snapshot.id);
    const withSandbox = chain.find((node) => Boolean(node.sandboxRelDir));
    if (snapshot.sandboxMode === "cow_isolated" && !withSandbox?.sandboxRelDir) {
      return { executionRootDir: null, sandboxMode: snapshot.sandboxMode };
    }
    const executionRootDir = withSandbox?.sandboxRelDir ?? workspacePath;
    const readonlyMounts = withSandbox?.sandboxRelDir
      ? resolveVerifiedCowSandboxMounts(withSandbox.sandboxRelDir, workspacePath)
      : undefined;
    return {
      executionRootDir,
      sandboxMode: snapshot.sandboxMode,
      ...(readonlyMounts && readonlyMounts.length > 0 ? { readonlyMounts } : {}),
    };
  }

  teardownSandboxDirs(dirs: readonly (string | null | undefined)[]): void {
    const unique = new Set(dirs.filter((d): d is string => Boolean(d)));
    for (const dir of unique) {
      teardownSandboxDir(dir);
    }
  }
}

export function getSnapshotStore(
  target: SqliteExecutorTarget,
  fallbackBlobDir?: string | null,
): SnapshotStore {
  const executor = getSqliteExecutor(target);
  let store = snapshotStoreByExecutor.get(executor);
  if (!store) {
    store = new SnapshotStore(executor, fallbackBlobDir ?? null);
    snapshotStoreByExecutor.set(executor, store);
  } else {
    // The instance owns the blob directory, but an outer rollback can undo its DDL.
    ensureSnapshotSchema(executor);
    if (fallbackBlobDir !== undefined) store.setFallbackBlobDir(fallbackBlobDir);
  }
  return store;
}

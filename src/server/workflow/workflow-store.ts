import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type WorkflowBlueprint,
  type WorkflowBranchCompareItem,
  type WorkflowNodeRuntimeState,
  type WorkflowPresetId,
  type WorkflowPresetSource,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
  type WorkflowTriggerSource,
  workflowPresetSourceSchema,
  workflowRunStatusSchema,
  workflowRunSummarySchema,
  workflowTriggerSourceSchema,
} from "../../shared/workflow-protocol.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type { CheckpointFileChange } from "../../shared/workspace-protocol.js";
import {
  decodeText,
  encodeText,
  nowIso,
  type Row,
  sqlEnumList,
  stmt,
} from "../infra/sql-primitives.js";
import {
  getSqliteExecutor,
  registerSchemaDdl,
  type SqliteExecutor,
  type SqliteExecutorTarget,
} from "../infra/sqlite-executor.js";
import { diffManifests } from "../infra/workspace-manifest.js";
import type { DeskRuntimeContext } from "../session/desk-types.js";
import type { SessionStore } from "../session/session-store.js";
import { ensureCheckpointsDdl } from "../workspace/checkpoints.js";
import {
  getSnapshotById,
  resolveSnapshotLineageOrigin,
  snapshotFromRow,
} from "../workspace/snapshot-diff.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import { SNAPSHOT_SCHEMA_DDL } from "../workspace/snapshot-store.js";
import type { SnapshotRecord } from "../workspace/snapshot-types.js";
import { isUpstreamWorkflowThread } from "./workflow-predecessors.js";
import {
  cancelWorkflowOp,
  type DispatchWorkflowInput,
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  reconcileOrphanWaitingWorkflowsInTx,
  reconcileRunningWorkflowsOnStartupInTx,
  resumeWorkflowOp,
} from "./workflow-runner.js";
import { type WorkflowRunRecord, workflowRunRecordSchema } from "./workflow-types.js";

const workflowRunStatuses = sqlEnumList(workflowRunStatusSchema.options);
const workflowTriggerSources = sqlEnumList(workflowTriggerSourceSchema.options);
const workflowPresetSources = sqlEnumList(workflowPresetSourceSchema.options);

export const WORKFLOW_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    root_snapshot_id TEXT NOT NULL REFERENCES snapshots(id),
    origin_session_id TEXT REFERENCES threads(id),
    origin_message_id TEXT,
    preset_id TEXT,
    preset_source TEXT NOT NULL DEFAULT 'builtin' CHECK (preset_source IN (${workflowPresetSources})),
    trigger_source TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_source IN (${workflowTriggerSources})),
    schedule_id TEXT,
    stopped_by_user INTEGER NOT NULL DEFAULT 0 CHECK (stopped_by_user IN (0, 1)),
    title TEXT NOT NULL,
    blueprint_json TEXT NOT NULL CHECK (json_type(blueprint_json) = 'object'),
    node_states_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(node_states_json) = 'object'),
    slot_threads_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(slot_threads_json) = 'object'),
    edge_bounces_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(edge_bounces_json) = 'object'),
    status TEXT NOT NULL CHECK (status IN (${workflowRunStatuses})),
    merged_checkpoint_id TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS workflow_runs_by_topic_created
    ON workflow_runs(topic_id, created_at DESC);
`;

registerSchemaDdl("workflows", WORKFLOW_SCHEMA_DDL);

const MAX_DIFF_BLOB_BYTES = 256 * 1024;
const DEFAULT_RUN_LIST_LIMIT = 50;
const DEFAULT_SUMMARY_LIST_LIMIT = 20;

function workflowRunFromRow(row: Row): WorkflowRunRecord {
  return workflowRunRecordSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    rootSnapshotId: row.root_snapshot_id,
    originSessionId: row.origin_session_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    presetId: row.preset_id ?? null,
    presetSource: row.preset_source ?? "builtin",
    triggerSource: row.trigger_source ?? "manual",
    scheduleId: row.schedule_id ?? null,
    stoppedByUser: Number(row.stopped_by_user ?? 0) === 1,
    title: decodeText(row.title),
    blueprint: JSON.parse(String(row.blueprint_json)),
    nodeStates: JSON.parse(String(row.node_states_json)),
    slotThreads: JSON.parse(String(row.slot_threads_json)),
    edgeBounces: JSON.parse(String(row.edge_bounces_json)),
    status: row.status,
    mergedCheckpointId: row.merged_checkpoint_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function insertWorkflowRunRow(db: DatabaseSync, record: WorkflowRunRecord): WorkflowRunRecord {
  stmt(
    db,
    `INSERT INTO workflow_runs (
       id, topic_id, root_snapshot_id, origin_session_id, origin_message_id,
       preset_id, preset_source, trigger_source, schedule_id, stopped_by_user,
       title, blueprint_json, node_states_json, slot_threads_json,
       edge_bounces_json, status, merged_checkpoint_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.topicId,
    record.rootSnapshotId,
    record.originSessionId,
    record.originMessageId,
    record.presetId,
    record.presetSource,
    record.triggerSource,
    record.scheduleId,
    record.stoppedByUser ? 1 : 0,
    encodeText(record.title),
    JSON.stringify(record.blueprint),
    JSON.stringify(record.nodeStates),
    JSON.stringify(record.slotThreads),
    JSON.stringify(record.edgeBounces),
    record.status,
    record.mergedCheckpointId,
    record.createdAt,
    record.updatedAt,
  );
  return record;
}

function clampLimit(limit: number | undefined, fallback: number): number {
  return Math.min(200, Math.max(1, Math.trunc(limit ?? fallback)));
}

function readTextLines(absPath: string): string[] | null {
  if (!existsSync(absPath)) return null;
  const st = statSync(absPath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > MAX_DIFF_BLOB_BYTES) return null;
  const buf = readFileSync(absPath);
  if (buf.includes(0)) return null;
  const normalized = buf.toString("utf8").replace(/\r\n/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.length === 0 ? [] : trimmed.split("\n");
}

function computeFileLineDelta(
  beforeLines: readonly string[] | null,
  afterLines: readonly string[] | null,
  change: CheckpointFileChange["change"],
): { added: number; deleted: number } {
  if (change === "added") return { added: afterLines?.length ?? 0, deleted: 0 };
  if (change === "deleted") return { added: 0, deleted: beforeLines?.length ?? 0 };
  if (!beforeLines || !afterLines) return { added: 0, deleted: 0 };
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const beforeCounts = new Map<string, number>();
  for (let i = prefix; i < beforeLines.length - suffix; i += 1) {
    const line = beforeLines[i] ?? "";
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  let added = 0;
  for (let i = prefix; i < afterLines.length - suffix; i += 1) {
    const line = afterLines[i] ?? "";
    const remaining = beforeCounts.get(line) ?? 0;
    if (remaining > 0) beforeCounts.set(line, remaining - 1);
    else added += 1;
  }
  let deleted = 0;
  for (const remaining of beforeCounts.values()) {
    deleted += remaining;
  }
  return { added, deleted };
}

function resolveAfterLines(
  blobsDir: string,
  sandboxDir: string | null,
  change: CheckpointFileChange,
): string[] | null {
  if (change.afterHash) {
    const fromBlob = readTextLines(path.join(blobsDir, change.afterHash));
    if (fromBlob !== null) return fromBlob;
  }
  if (!sandboxDir) return null;
  const norm = normalizeWorkspaceRelPath(change.path);
  if (!norm.ok) return null;
  return readTextLines(path.join(sandboxDir, ...norm.relPath.split("/")));
}

function computeWriteSetLineStats(
  workspacePath: string | null,
  sandboxDir: string | null,
  writeSet: readonly CheckpointFileChange[],
): { linesAdded: number; linesDeleted: number } {
  if (!workspacePath || writeSet.length === 0) {
    return { linesAdded: 0, linesDeleted: 0 };
  }
  const blobsDir = path.join(workspacePath, ".desk", "blobs");
  let linesAdded = 0;
  let linesDeleted = 0;
  for (const change of writeSet) {
    const beforeLines = change.beforeHash
      ? readTextLines(path.join(blobsDir, change.beforeHash))
      : null;
    const afterLines = resolveAfterLines(blobsDir, sandboxDir, change);
    const delta = computeFileLineDelta(beforeLines, afterLines, change.change);
    linesAdded += delta.added;
    linesDeleted += delta.deleted;
  }
  return { linesAdded, linesDeleted };
}

function resolveBranchVerifyInfo(
  branchNodes: readonly WorkflowNodeRuntimeState[],
  verifyGateNodeIds: ReadonlySet<string>,
  snap: SnapshotRecord,
): {
  verifyStatus: WorkflowBranchCompareItem["verifyStatus"];
  verifyReceiptId: string | null;
  verifySummary: string;
} {
  if (snap.status === "dropped") {
    return {
      verifyStatus: "failed",
      verifyReceiptId: snap.verifyReceiptId,
      verifySummary: snap.verifySummary || "候选快照已失效或已被清理。",
    };
  }
  let latestGate: WorkflowNodeRuntimeState | null = null;
  for (const nodeState of branchNodes) {
    if (!verifyGateNodeIds.has(nodeState.nodeId)) continue;
    if (!latestGate || nodeState.updatedAt >= latestGate.updatedAt) {
      latestGate = nodeState;
    }
  }
  if (latestGate) {
    const verifyStatus: WorkflowBranchCompareItem["verifyStatus"] =
      latestGate.status === "passed"
        ? "passed"
        : latestGate.status === "failed" || latestGate.status === "dropped"
          ? "failed"
          : latestGate.status === "skipped"
            ? "skipped"
            : "pending";
    return {
      verifyStatus,
      verifyReceiptId: latestGate.verifyReceiptId ?? snap.verifyReceiptId,
      verifySummary: latestGate.verifySummary || snap.verifySummary,
    };
  }
  const verifyStatus: WorkflowBranchCompareItem["verifyStatus"] =
    snap.status === "verified" || snap.status === "promoted" || snap.verifyReceiptId !== null
      ? "passed"
      : snap.status === "conflicted"
        ? "failed"
        : "pending";
  return {
    verifyStatus,
    verifyReceiptId: snap.verifyReceiptId,
    verifySummary: snap.verifySummary,
  };
}

function computeBranchDurationMs(
  branchNodes: readonly WorkflowNodeRuntimeState[],
  snap: SnapshotRecord,
): number {
  const startTimes = branchNodes
    .map((ns) => (ns.startedAt ? Date.parse(ns.startedAt) : Number.NaN))
    .filter(Number.isFinite);
  const endTimes = branchNodes
    .map((ns) => Date.parse(ns.endedAt ?? ns.updatedAt))
    .filter(Number.isFinite);
  const startMs = startTimes.length > 0 ? Math.min(...startTimes) : Date.parse(snap.createdAt);
  const endMs = endTimes.length > 0 ? Math.max(...endTimes) : Date.parse(snap.updatedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.round(endMs - startMs));
}

function collectBranchLabels(blueprint: WorkflowBlueprint): Map<string, string> {
  const labels = new Map<string, string>();
  for (const edge of blueprint.edges) {
    if (edge.kind !== "fork") continue;
    for (const branch of edge.branches) {
      labels.set(branch.branchKey, branch.label);
    }
  }
  return labels;
}

function resolveTopicWorkspacePath(
  db: DatabaseSync,
  topicId: string,
  cache: Map<string, string | null>,
): string | null {
  if (cache.has(topicId)) return cache.get(topicId) ?? null;
  const row = stmt(db, "SELECT workspace_path FROM topics WHERE id = ?").get(topicId);
  const wsPath = typeof row?.workspace_path === "string" ? row.workspace_path : null;
  cache.set(topicId, wsPath);
  return wsPath;
}

function buildWorkflowRunSummary(
  db: DatabaseSync,
  run: WorkflowRunRecord,
  workspacePathCache: Map<string, string | null>,
): WorkflowRunSummary {
  const snapRows = stmt(
    db,
    "SELECT * FROM snapshots WHERE workflow_run_id = ? ORDER BY created_at ASC, rowid ASC",
  ).all(run.id);
  const allSnapshots = snapRows.map(snapshotFromRow);
  const nonRoot = allSnapshots.filter((snap) => snap.id !== run.rootSnapshotId);
  const selected = nonRoot.length > 0 ? nonRoot : allSnapshots;

  const latestByBranch = new Map<string, SnapshotRecord>();
  for (const snap of selected) {
    latestByBranch.set(snap.branchKey, snap);
  }

  const labelByBranchKey = collectBranchLabels(run.blueprint);
  const verifyGateNodeIds = new Set(
    run.blueprint.nodes.filter((node) => node.kind === "verify_gate").map((node) => node.nodeId),
  );
  const allNodeStates = Object.values(run.nodeStates);
  const workspacePath = resolveTopicWorkspacePath(db, run.topicId, workspacePathCache);

  const rootSnap = getSnapshotById(db, run.rootSnapshotId);
  const parentOfRoot = rootSnap?.parentSnapshotId
    ? getSnapshotById(db, rootSnap.parentSnapshotId)
    : null;
  const derivedFrom =
    parentOfRoot && parentOfRoot.parentSnapshotId !== null
      ? {
          snapshotId: parentOfRoot.id,
          branchKey: parentOfRoot.branchKey,
          workflowRunId: parentOfRoot.workflowRunId,
        }
      : null;

  const branches: WorkflowBranchCompareItem[] = [];
  for (const [branchKey, snap] of latestByBranch.entries()) {
    const branchNodes = allNodeStates.filter((ns) => ns.branchKey === branchKey);
    const verify = resolveBranchVerifyInfo(branchNodes, verifyGateNodeIds, snap);
    const effectiveWriteSet =
      derivedFrom !== null
        ? (() => {
            const { origin } = resolveSnapshotLineageOrigin(db, snap.id);
            return origin ? diffManifests(origin.baseManifest, snap.headManifest) : snap.writeSet;
          })()
        : snap.writeSet;
    const lineStats = computeWriteSetLineStats(
      workspacePath,
      snap.sandboxRelDir,
      effectiveWriteSet,
    );
    branches.push({
      branchKey,
      label: labelByBranchKey.get(branchKey) ?? branchKey,
      snapshotId: snap.id,
      status: snap.status,
      verifyStatus: verify.verifyStatus,
      verifyReceiptId: verify.verifyReceiptId,
      verifySummary: verify.verifySummary,
      changedFilesCount: effectiveWriteSet.length,
      linesAdded: lineStats.linesAdded,
      linesDeleted: lineStats.linesDeleted,
      durationMs: computeBranchDurationMs(branchNodes, snap),
      writeSet: effectiveWriteSet,
    });
  }

  return workflowRunSummarySchema.parse({
    id: run.id,
    topicId: run.topicId,
    rootSnapshotId: run.rootSnapshotId,
    derivedFrom,
    presetId: run.presetId,
    presetSource: run.presetSource,
    triggerSource: run.triggerSource,
    scheduleId: run.scheduleId,
    stoppedByUser: run.stoppedByUser,
    title: run.title,
    status: run.status,
    blueprint: run.blueprint,
    nodeStates: run.nodeStates,
    edgeBounces: run.edgeBounces,
    branches,
    mergedCheckpointId: run.mergedCheckpointId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  });
}

function matchesWorkerThread(run: WorkflowRunRecord, threadId: string): boolean {
  for (const ns of Object.values(run.nodeStates)) {
    if (ns.workerSessionId === threadId) return true;
  }
  for (const tid of Object.values(run.slotThreads)) {
    if (tid === threadId) return true;
  }
  return false;
}

const workflowStoreByExecutor = new WeakMap<SqliteExecutor, WorkflowStore>();

/** Sole SQL writer for the workflow_runs table (Write Fan-in = 1). */
export class WorkflowStore {
  constructor(readonly executor: SqliteExecutor) {
    ensureCheckpointsDdl(this.executor.db);
    this.executor.ensureModuleDdl("snapshots", SNAPSHOT_SCHEMA_DDL);
    this.executor.ensureModuleDdl("workflows", WORKFLOW_SCHEMA_DDL);
  }

  private get db(): DatabaseSync {
    return this.executor.db;
  }

  createRun(input: {
    id?: string;
    topicId: string;
    rootSnapshotId: string;
    originSessionId?: string | null;
    originMessageId?: string | null;
    presetId?: WorkflowPresetId | null;
    presetSource?: WorkflowPresetSource;
    triggerSource?: WorkflowTriggerSource;
    scheduleId?: string | null;
    stoppedByUser?: boolean;
    title: string;
    blueprint: WorkflowBlueprint;
    nodeStates?: Readonly<Record<string, WorkflowNodeRuntimeState>>;
    slotThreads?: Readonly<Record<string, string>>;
    edgeBounces?: Readonly<Record<string, number>>;
    status?: WorkflowRunStatus;
    mergedCheckpointId?: string | null;
  }): WorkflowRunRecord {
    const ts = nowIso();
    const record = workflowRunRecordSchema.parse({
      id: input.id ?? randomUUID(),
      topicId: input.topicId,
      rootSnapshotId: input.rootSnapshotId,
      originSessionId: input.originSessionId ?? null,
      originMessageId: input.originMessageId ?? null,
      presetId: input.presetId ?? null,
      presetSource: input.presetSource ?? "builtin",
      triggerSource: input.triggerSource ?? "manual",
      scheduleId: input.scheduleId ?? null,
      stoppedByUser: input.stoppedByUser ?? false,
      title: input.title,
      blueprint: input.blueprint,
      nodeStates: input.nodeStates ?? {},
      slotThreads: input.slotThreads ?? {},
      edgeBounces: input.edgeBounces ?? {},
      status: input.status ?? "running",
      mergedCheckpointId: input.mergedCheckpointId ?? null,
      createdAt: ts,
      updatedAt: ts,
    });
    return insertWorkflowRunRow(this.db, record);
  }

  getById(runId: string): WorkflowRunRecord | null {
    const row = stmt(this.db, "SELECT * FROM workflow_runs WHERE id = ?").get(runId);
    return row ? workflowRunFromRow(row) : null;
  }

  listByTopic(topicId: string, limit?: number): WorkflowRunRecord[] {
    const safeLimit = clampLimit(limit, DEFAULT_RUN_LIST_LIMIT);
    const rows =
      topicId === "__all__"
        ? stmt(
            this.db,
            `SELECT w.* FROM workflow_runs w
             JOIN topics t ON t.id = w.topic_id
             WHERE t.archived_at IS NULL
             ORDER BY w.created_at DESC, w.rowid DESC
             LIMIT ?`,
          ).all(safeLimit)
        : stmt(
            this.db,
            `SELECT * FROM workflow_runs
             WHERE topic_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          ).all(topicId, safeLimit);
    return rows.map(workflowRunFromRow);
  }

  listRunning(): WorkflowRunRecord[] {
    const rows = stmt(
      this.db,
      "SELECT * FROM workflow_runs WHERE status = 'running' ORDER BY created_at ASC, rowid ASC",
    ).all();
    return rows.map(workflowRunFromRow);
  }

  listWaitingHuman(topicId?: string): WorkflowRunRecord[] {
    const rows = topicId
      ? stmt(
          this.db,
          "SELECT * FROM workflow_runs WHERE status = 'waiting_human' AND topic_id = ? ORDER BY created_at ASC, rowid ASC",
        ).all(topicId)
      : stmt(
          this.db,
          "SELECT * FROM workflow_runs WHERE status = 'waiting_human' ORDER BY created_at ASC, rowid ASC",
        ).all();
    return rows.map(workflowRunFromRow);
  }

  findByWorkerThreadId(threadId: string): WorkflowRunRecord | null {
    const threadRow = stmt(this.db, "SELECT workflow_run_id FROM threads WHERE id = ?").get(
      threadId,
    );
    if (threadRow?.workflow_run_id) {
      const direct = this.getById(String(threadRow.workflow_run_id));
      if (direct && (direct.status === "running" || direct.status === "waiting_human")) {
        return direct;
      }
    }
    const needle = JSON.stringify(threadId);
    const rows = stmt(
      this.db,
      `SELECT * FROM workflow_runs
       WHERE status IN ('running', 'waiting_human')
         AND (instr(node_states_json, ?) > 0 OR instr(slot_threads_json, ?) > 0)
       ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, updated_at DESC, rowid DESC`,
    ).all(needle, needle);
    for (const row of rows) {
      const run = workflowRunFromRow(row);
      if (matchesWorkerThread(run, threadId)) return run;
    }
    return null;
  }

  saveTransition(input: {
    runId: string;
    nodeStates?: Readonly<Record<string, WorkflowNodeRuntimeState>>;
    slotThreads?: Readonly<Record<string, string>>;
    edgeBounces?: Readonly<Record<string, number>>;
    status?: WorkflowRunStatus;
    stoppedByUser?: boolean;
    mergedCheckpointId?: string | null;
    updatedAt?: string;
  }): WorkflowRunRecord | null {
    const existing = this.getById(input.runId);
    if (!existing) return null;
    const nextRecord = workflowRunRecordSchema.parse({
      ...existing,
      nodeStates: input.nodeStates ?? existing.nodeStates,
      slotThreads: input.slotThreads ?? existing.slotThreads,
      edgeBounces: input.edgeBounces ?? existing.edgeBounces,
      status: input.status ?? existing.status,
      stoppedByUser: input.stoppedByUser ?? existing.stoppedByUser,
      mergedCheckpointId:
        input.mergedCheckpointId !== undefined
          ? input.mergedCheckpointId
          : existing.mergedCheckpointId,
      updatedAt: input.updatedAt ?? nowIso(),
    });
    const row = stmt(
      this.db,
      `UPDATE workflow_runs
       SET node_states_json = ?,
           slot_threads_json = ?,
           edge_bounces_json = ?,
           status = ?,
           stopped_by_user = ?,
           merged_checkpoint_id = ?,
           updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      JSON.stringify(nextRecord.nodeStates),
      JSON.stringify(nextRecord.slotThreads),
      JSON.stringify(nextRecord.edgeBounces),
      nextRecord.status,
      nextRecord.stoppedByUser ? 1 : 0,
      nextRecord.mergedCheckpointId,
      nextRecord.updatedAt,
      input.runId,
    );
    return row ? workflowRunFromRow(row) : null;
  }

  getSummaryById(runId: string): WorkflowRunSummary | null {
    const run = this.getById(runId);
    if (!run) return null;
    return buildWorkflowRunSummary(this.db, run, new Map());
  }

  listSummariesByTopic(topicId: string, limit?: number): WorkflowRunSummary[] {
    const runs = this.listByTopic(topicId, clampLimit(limit, DEFAULT_SUMMARY_LIST_LIMIT));
    const workspacePathCache = new Map<string, string | null>();
    return runs.map((run) => buildWorkflowRunSummary(this.db, run, workspacePathCache));
  }

  dispatch(ctx: DeskRuntimeContext, input: DispatchWorkflowInput) {
    return dispatchWorkflowOp(ctx, input);
  }

  cancel(ctx: DeskRuntimeContext, input: { readonly workflowRunId: string }) {
    return cancelWorkflowOp(ctx, input);
  }

  resume(ctx: DeskRuntimeContext, input: { readonly workflowRunId: string }) {
    return resumeWorkflowOp(ctx, input);
  }

  handleWorkerTurnSettled(
    ctx: DeskRuntimeContext,
    threadId: string,
    status: string,
  ): Promise<void> {
    return handleWorkerTurnSettledOp(ctx, threadId, status);
  }

  reconcileOnStartupInTx(store: SessionStore, snapshots?: SnapshotStore) {
    return reconcileRunningWorkflowsOnStartupInTx(store, this, snapshots);
  }

  reconcileOrphanWaitingInTx(
    store: SessionStore,
    snapshots: SnapshotStore | undefined,
    topicId: string,
  ) {
    return reconcileOrphanWaitingWorkflowsInTx(store, this, snapshots, topicId);
  }

  isUpstreamThread(params: {
    readonly runId: string;
    readonly topicId: string;
    readonly actorThreadId: string;
    readonly ownerThreadId: string;
    readonly actorNodeId: string | null;
  }): boolean {
    const wfRun = this.getById(params.runId);
    if (!wfRun || wfRun.topicId !== params.topicId) return false;
    return isUpstreamWorkflowThread({
      blueprint: wfRun.blueprint,
      nodeStates: wfRun.nodeStates,
      actorThreadId: params.actorThreadId,
      ownerThreadId: params.ownerThreadId,
      actorNodeId: params.actorNodeId,
    });
  }
}

export function getWorkflowStore(target: SqliteExecutorTarget): WorkflowStore {
  const executor = getSqliteExecutor(target);
  let store = workflowStoreByExecutor.get(executor);
  if (!store) {
    store = new WorkflowStore(executor);
    workflowStoreByExecutor.set(executor, store);
  }
  return store;
}

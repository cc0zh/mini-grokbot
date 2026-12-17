import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type CheckpointFileChange,
  type SnapshotReadSet,
  type SnapshotRecord,
  type SnapshotSandboxMode,
  type SnapshotStatus,
  snapshotRecordSchema,
  type WorkspaceManifest,
} from "../contracts/workspace-schemas.js";
import { nowIso, snapshotFromRow } from "./row-mappers.js";
import { encodeText, stmt } from "./sql-primitives.js";

const MAX_ANCESTOR_HOPS = 64;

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

/** Sole SQL writer for the snapshots table (Write Fan-in = 1). */
export const SnapshotStore = Object.freeze({
  ensureRootSnapshot(
    db: DatabaseSync,
    input: {
      topicId: string;
      baseManifest: Readonly<WorkspaceManifest>;
      branchKey?: string;
      ownerThreadId?: string | null;
      workflowRunId?: string | null;
    },
  ): SnapshotRecord {
    const existing = stmt(
      db,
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
    return insertSnapshotRow(db, record);
  },

  forkSnapshot(
    db: DatabaseSync,
    input: {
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
    },
  ): SnapshotRecord {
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
    return insertSnapshotRow(db, record);
  },

  getById(db: DatabaseSync, snapshotId: string): SnapshotRecord | null {
    const row = stmt(db, "SELECT * FROM snapshots WHERE id = ?").get(snapshotId);
    return row ? snapshotFromRow(row) : null;
  },

  listByTopic(
    db: DatabaseSync,
    topicId: string,
    filter?: {
      status?: SnapshotStatus;
      workflowRunId?: string;
      limit?: number;
    },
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
      db,
      `SELECT * FROM snapshots WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, limit);
    return rows.map(snapshotFromRow);
  },

  /**
   * Returns [self, parent, grandparent, ...] up to root (nearest ancestor first).
   */
  listAncestorChain(db: DatabaseSync, snapshotId: string): SnapshotRecord[] {
    const chain: SnapshotRecord[] = [];
    const seen = new Set<string>();
    let cursor: string | null = snapshotId;
    while (cursor && !seen.has(cursor) && chain.length < MAX_ANCESTOR_HOPS) {
      seen.add(cursor);
      const row = stmt(db, "SELECT * FROM snapshots WHERE id = ?").get(cursor);
      if (!row) break;
      const snap = snapshotFromRow(row);
      chain.push(snap);
      cursor = snap.parentSnapshotId;
    }
    return chain;
  },

  resolveLineageOrigin(
    db: DatabaseSync,
    snapshotId: string,
  ): { origin: SnapshotRecord | null; unpromotedChain: SnapshotRecord[] } {
    const chain = SnapshotStore.listAncestorChain(db, snapshotId);
    if (chain.length === 0) return { origin: null, unpromotedChain: [] };
    const unpromotedNewestFirst: SnapshotRecord[] = [];
    for (let i = 0; i < chain.length; i += 1) {
      const node = chain[i] as SnapshotRecord;
      if (i > 0 && (node.parentSnapshotId === null || node.status === "promoted")) {
        break;
      }
      unpromotedNewestFirst.push(node);
    }
    const unpromotedChain = unpromotedNewestFirst.reverse();
    return {
      origin: unpromotedChain[0] ?? null,
      unpromotedChain,
    };
  },

  listDescendantIds(
    db: DatabaseSync,
    rootSnapshotId: string,
    includeSelf = true,
    scopeWorkflowRunId?: string | null,
  ): string[] {
    const scope = scopeWorkflowRunId ?? null;
    const rows = stmt(
      db,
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
  },

  updateHeadAndSets(
    db: DatabaseSync,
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
    const existing = SnapshotStore.getById(db, snapshotId);
    if (!existing) return null;
    const ts = nowIso();
    const row = stmt(
      db,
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
  },

  markStatus(
    db: DatabaseSync,
    snapshotId: string,
    status: SnapshotStatus,
    options?: {
      verifyReceiptId?: string | null;
      verifySummary?: string;
      clearSandboxRelDir?: boolean;
    },
  ): SnapshotRecord | null {
    const existing = SnapshotStore.getById(db, snapshotId);
    if (!existing) return null;
    const ts = nowIso();
    const nextSandboxDir = options?.clearSandboxRelDir ? null : existing.sandboxRelDir;
    const nextReceiptId =
      options?.verifyReceiptId !== undefined ? options.verifyReceiptId : existing.verifyReceiptId;
    const nextSummary =
      options?.verifySummary !== undefined ? options.verifySummary : existing.verifySummary;
    const row = stmt(
      db,
      `UPDATE snapshots
       SET status = ?, sandbox_rel_dir = ?, verify_receipt_id = ?, verify_summary = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(status, nextSandboxDir, nextReceiptId, encodeText(nextSummary), ts, snapshotId);
    return row ? snapshotFromRow(row) : null;
  },

  markSubtreeDropped(
    db: DatabaseSync,
    rootSnapshotId: string,
    options?: { readonly scopeWorkflowRunId?: string | null | undefined },
  ): { droppedIds: string[]; sandboxDirs: string[] } {
    const subtreeIds = SnapshotStore.listDescendantIds(
      db,
      rootSnapshotId,
      true,
      options?.scopeWorkflowRunId,
    );
    if (subtreeIds.length === 0) return { droppedIds: [], sandboxDirs: [] };
    const ts = nowIso();
    const selectOne = stmt(db, "SELECT status, sandbox_rel_dir FROM snapshots WHERE id = ?");
    const updateOne = stmt(
      db,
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
  },
});

import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type MemoryCompactionBatchRecord,
  type MemoryCompactionDeadLetterRecord,
  type MemoryCompactionPriorRecord,
  type MemoryCompactionWatermark,
  type MemoryFileState,
  type MemoryFunnelReport,
  type MemoryFunnelStats,
  type MemoryScope,
  memoryCompactionDeadLetterSchema,
  memoryCompactionPriorRecordSchema,
  type SettledMainlineTurnSlice,
} from "../contracts/memory-schemas.js";
import { canonicalTombstoneSeed } from "../contracts/memory-tokenizer.js";
import { parseTaskMetaFromThreadRow, type Row } from "./row-mappers.js";
import { decodeText, encodeText, nowIso, stmt } from "./sql-primitives.js";
import { hashFileCached, isBoundWorkspaceDir, resolveSafeWorkspacePath } from "./workspace-fs.js";

export function hashMemoryTombstoneFingerprint(summary: string, detail = ""): string {
  return createHash("sha256")
    .update(canonicalTombstoneSeed(summary, detail), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function normalizeTombstoneTopicKey(scope: MemoryScope, topicId?: string | null): string {
  return scope === "global" ? "" : (topicId?.trim() ?? "");
}

function resolveFunnelScopeKey(
  scope: MemoryScope,
  topicId?: string | null,
): {
  scopeKey: string;
  normalizedTopicId: string | null;
} {
  if (scope === "global" || !topicId?.trim()) {
    return { scopeKey: "global", normalizedTopicId: null };
  }
  const cleanTopic = topicId.trim();
  return { scopeKey: `topic:${cleanTopic}`, normalizedTopicId: cleanTopic };
}

export function recordMemoryTombstone(
  db: DatabaseSync,
  input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
    readonly summary: string;
    readonly detail?: string;
    readonly fingerprint?: string;
  },
): string {
  const fp = input.fingerprint ?? hashMemoryTombstoneFingerprint(input.summary, input.detail ?? "");
  const topicKey = normalizeTombstoneTopicKey(input.scope, input.topicId);
  const excerpt = input.summary.trim().slice(0, 80) || "deleted";
  const ts = nowIso();
  stmt(
    db,
    `INSERT INTO memory_tombstones (fingerprint, scope, topic_id, summary_excerpt, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope, topic_id, fingerprint) DO UPDATE SET
       summary_excerpt = excluded.summary_excerpt,
       created_at = excluded.created_at`,
  ).run(fp, input.scope, topicKey, encodeText(excerpt), ts);
  return fp;
}

export function clearMemoryTombstone(
  db: DatabaseSync,
  input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
    readonly summary: string;
    readonly detail?: string;
    readonly fingerprint?: string;
  },
): number {
  const fp = input.fingerprint ?? hashMemoryTombstoneFingerprint(input.summary, input.detail ?? "");
  const topicKey = normalizeTombstoneTopicKey(input.scope, input.topicId);
  const res = stmt(
    db,
    "DELETE FROM memory_tombstones WHERE scope = ? AND topic_id = ? AND fingerprint = ?",
  ).run(input.scope, topicKey, fp);
  return Number(res.changes);
}

export function isMemoryTombstoned(
  db: DatabaseSync,
  input: {
    readonly scope: MemoryScope;
    readonly topicId?: string | null;
    readonly summary: string;
    readonly detail?: string;
    readonly fingerprint?: string;
  },
): boolean {
  const fp = input.fingerprint ?? hashMemoryTombstoneFingerprint(input.summary, input.detail ?? "");
  const topicKey = normalizeTombstoneTopicKey(input.scope, input.topicId);
  const row = stmt(
    db,
    "SELECT 1 FROM memory_tombstones WHERE scope = ? AND topic_id = ? AND fingerprint = ? LIMIT 1",
  ).get(input.scope, topicKey, fp);
  return Boolean(row);
}

export function listMemoryTombstones(
  db: DatabaseSync,
  filter?: { readonly scope?: MemoryScope; readonly topicId?: string | null },
): Array<{
  readonly fingerprint: string;
  readonly scope: MemoryScope;
  readonly topicId: string | null;
  readonly summaryExcerpt: string;
  readonly createdAt: string;
}> {
  const rows = filter?.scope
    ? stmt(
        db,
        "SELECT * FROM memory_tombstones WHERE scope = ? AND topic_id = ? ORDER BY created_at DESC",
      ).all(filter.scope, normalizeTombstoneTopicKey(filter.scope, filter.topicId))
    : stmt(db, "SELECT * FROM memory_tombstones ORDER BY created_at DESC").all();
  return rows.map((r) => ({
    fingerprint: String(r.fingerprint),
    scope: r.scope === "global" ? "global" : "topic",
    topicId: String(r.topic_id ?? "") || null,
    summaryExcerpt: decodeText(r.summary_excerpt),
    createdAt: String(r.created_at),
  }));
}

export interface MemoryFunnelIncrement {
  readonly scope: MemoryScope;
  readonly topicId?: string | null;
  readonly compactionWrites?: number;
  readonly compactionNoops?: number;
  readonly fileHardSkips?: number;
  readonly fileSoftMarks?: number;
  readonly l1Exposures?: number;
  readonly searchExposures?: number;
  readonly readHits?: number;
  readonly tombstoneBlocks?: number;
}

export function incrementMemoryFunnelStats(db: DatabaseSync, input: MemoryFunnelIncrement): void {
  const { scopeKey, normalizedTopicId } = resolveFunnelScopeKey(input.scope, input.topicId);
  const cw = Math.max(0, Math.trunc(input.compactionWrites ?? 0));
  const cn = Math.max(0, Math.trunc(input.compactionNoops ?? 0));
  const hs = Math.max(0, Math.trunc(input.fileHardSkips ?? 0));
  const sm = Math.max(0, Math.trunc(input.fileSoftMarks ?? 0));
  const l1 = Math.max(0, Math.trunc(input.l1Exposures ?? 0));
  const se = Math.max(0, Math.trunc(input.searchExposures ?? 0));
  const rh = Math.max(0, Math.trunc(input.readHits ?? 0));
  const tb = Math.max(0, Math.trunc(input.tombstoneBlocks ?? 0));
  if (cw + cn + hs + sm + l1 + se + rh + tb === 0) return;

  const ts = nowIso();
  stmt(
    db,
    `INSERT INTO memory_funnel_stats (
       scope_key, topic_id, compaction_writes, compaction_noops,
       file_hard_skips, file_soft_marks, l1_exposures, search_exposures,
       read_hits, tombstone_blocks, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET
       compaction_writes = memory_funnel_stats.compaction_writes + excluded.compaction_writes,
       compaction_noops = memory_funnel_stats.compaction_noops + excluded.compaction_noops,
       file_hard_skips = memory_funnel_stats.file_hard_skips + excluded.file_hard_skips,
       file_soft_marks = memory_funnel_stats.file_soft_marks + excluded.file_soft_marks,
       l1_exposures = memory_funnel_stats.l1_exposures + excluded.l1_exposures,
       search_exposures = memory_funnel_stats.search_exposures + excluded.search_exposures,
       read_hits = memory_funnel_stats.read_hits + excluded.read_hits,
       tombstone_blocks = memory_funnel_stats.tombstone_blocks + excluded.tombstone_blocks,
       updated_at = excluded.updated_at`,
  ).run(scopeKey, normalizedTopicId, cw, cn, hs, sm, l1, se, rh, tb, ts);
}

export function getMemoryFunnelStats(
  db: DatabaseSync,
  input: { readonly scope: MemoryScope; readonly topicId?: string | null },
): MemoryFunnelStats {
  const { scopeKey, normalizedTopicId } = resolveFunnelScopeKey(input.scope, input.topicId);
  const row = stmt(db, "SELECT * FROM memory_funnel_stats WHERE scope_key = ?").get(scopeKey);
  if (!row) {
    return {
      scopeKey,
      topicId: normalizedTopicId,
      compactionWrites: 0,
      compactionNoops: 0,
      fileHardSkips: 0,
      fileSoftMarks: 0,
      l1Exposures: 0,
      searchExposures: 0,
      readHits: 0,
      tombstoneBlocks: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }
  return {
    scopeKey: String(row.scope_key),
    topicId: row.topic_id ? String(row.topic_id) : null,
    compactionWrites: Number(row.compaction_writes ?? 0),
    compactionNoops: Number(row.compaction_noops ?? 0),
    fileHardSkips: Number(row.file_hard_skips ?? 0),
    fileSoftMarks: Number(row.file_soft_marks ?? 0),
    l1Exposures: Number(row.l1_exposures ?? 0),
    searchExposures: Number(row.search_exposures ?? 0),
    readHits: Number(row.read_hits ?? 0),
    tombstoneBlocks: Number(row.tombstone_blocks ?? 0),
    updatedAt: String(row.updated_at),
  };
}

export function inspectWorkspaceMemoryFileState(
  rootDir: string | null | undefined,
  rawRelPath: string,
): MemoryFileState {
  if (!isBoundWorkspaceDir(rootDir)) return { state: "unbound" };
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { state: "unsafe" };
  if (!existsSync(resolved.absPath)) return { state: "missing" };
  try {
    const realTarget = realpathSync(resolved.absPath);
    const rel = path.relative(resolved.rootRealPath, realTarget);
    if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
      return { state: "unsafe" };
    }
    const st = statSync(realTarget);
    if (!st.isFile()) return { state: "unsafe" };
    const sha256 = hashFileCached(realTarget, st.size, st.mtimeMs, { racySafe: true });
    return { state: "present", sha256 };
  } catch {
    return { state: "missing" };
  }
}

function watermarkFromRow(row: Row): MemoryCompactionWatermark {
  return {
    topicId: String(row.topic_id),
    settledSeq: Number(row.settled_seq ?? 0),
    compactedSeq: Number(row.compacted_seq ?? 0),
    unmergedTurns: Number(row.unmerged_turns ?? 0),
    lastMessageRowid: Number(row.last_message_rowid ?? 0),
    compactedMessageRowid: Number(row.compacted_message_rowid ?? 0),
    updatedAt: String(row.updated_at),
  };
}

function getTopicWatermark(db: DatabaseSync, topicId: string): MemoryCompactionWatermark {
  const row = stmt(db, "SELECT * FROM memory_compaction_watermarks WHERE topic_id = ?").get(
    topicId,
  ) as Row | undefined;
  if (row) return watermarkFromRow(row);
  return {
    topicId,
    settledSeq: 0,
    compactedSeq: 0,
    unmergedTurns: 0,
    lastMessageRowid: 0,
    compactedMessageRowid: 0,
    updatedAt: new Date(0).toISOString(),
  };
}

function saveTopicWatermark(
  db: DatabaseSync,
  wm: Omit<MemoryCompactionWatermark, "updatedAt">,
): MemoryCompactionWatermark {
  const ts = nowIso();
  const settledSeq = Math.max(0, Math.trunc(wm.settledSeq));
  const compactedSeq = Math.min(settledSeq, Math.max(0, Math.trunc(wm.compactedSeq)));
  const unmergedTurns = Math.max(0, Math.trunc(wm.unmergedTurns));
  const lastRowid = Math.max(0, Math.trunc(wm.lastMessageRowid));
  const compactedRowid = Math.min(lastRowid, Math.max(0, Math.trunc(wm.compactedMessageRowid)));
  stmt(
    db,
    `INSERT INTO memory_compaction_watermarks (
       topic_id, settled_seq, compacted_seq, unmerged_turns,
       last_message_rowid, compacted_message_rowid, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(topic_id) DO UPDATE SET
       settled_seq = excluded.settled_seq,
       compacted_seq = excluded.compacted_seq,
       unmerged_turns = excluded.unmerged_turns,
       last_message_rowid = excluded.last_message_rowid,
       compacted_message_rowid = excluded.compacted_message_rowid,
       updated_at = excluded.updated_at`,
  ).run(wm.topicId, settledSeq, compactedSeq, unmergedTurns, lastRowid, compactedRowid, ts);
  return {
    topicId: wm.topicId,
    settledSeq,
    compactedSeq,
    unmergedTurns,
    lastMessageRowid: lastRowid,
    compactedMessageRowid: compactedRowid,
    updatedAt: ts,
  };
}

function collectSettledMainlineTurns(
  db: DatabaseSync,
  topicId: string,
): SettledMainlineTurnSlice[] {
  const threadRows = stmt(
    db,
    `SELECT id, meta_json, last_heartbeat_at, undelivered_completion, updated_at, 0 AS active_exec_count
     FROM threads
     WHERE topic_id = ? AND session_kind = 'coworker' AND active_snapshot_id IS NULL`,
  ).all(topicId) as Row[];
  if (threadRows.length === 0) return [];

  const excludedByThread = new Map<string, ReadonlySet<string>>();
  for (const tr of threadRows) {
    const meta = parseTaskMetaFromThreadRow(tr);
    const ids = new Set<string>();
    for (const grp of meta?.rewoundMessageGroups ?? []) {
      for (const mid of grp.excludedMessageIds) ids.add(mid);
    }
    excludedByThread.set(String(tr.id), ids);
  }

  const runRows = stmt(
    db,
    `SELECT r.thread_id, r.id AS run_id, r.input_message_id, r.ended_at,
            m_in.text AS user_text,
            m_out.id AS assistant_message_id,
            m_out.rowid AS assistant_rowid,
            m_out.text AS assistant_text
     FROM runs r
     JOIN threads t ON t.id = r.thread_id
     JOIN messages m_in ON m_in.thread_id = r.thread_id AND m_in.id = r.input_message_id
     JOIN messages m_out ON m_out.thread_id = r.thread_id AND m_out.run_id = r.id
     WHERE t.topic_id = ? AND t.session_kind = 'coworker' AND t.active_snapshot_id IS NULL
       AND r.status = 'completed'
     ORDER BY m_out.rowid ASC`,
  ).all(topicId) as Row[];

  const receiptStmt = stmt(
    db,
    "SELECT target_path FROM tool_receipts WHERE thread_id = ? AND run_id = ? AND ok = 1 ORDER BY seq ASC",
  );
  const slices: SettledMainlineTurnSlice[] = [];
  for (const r of runRows) {
    const threadId = String(r.thread_id);
    const inputId = String(r.input_message_id);
    const outId = String(r.assistant_message_id);
    const excludedIds = excludedByThread.get(threadId);
    if (excludedIds?.has(inputId) || excludedIds?.has(outId)) {
      continue;
    }
    const receiptRows = receiptStmt.all(threadId, String(r.run_id)) as Row[];
    const touchedSet = new Set<string>();
    for (const rec of receiptRows) {
      const p = String(rec.target_path ?? "").trim();
      if (p) touchedSet.add(p);
    }
    slices.push({
      runId: String(r.run_id),
      threadId,
      inputMessageId: inputId,
      assistantMessageId: outId,
      assistantMessageRowid: Number(r.assistant_rowid ?? 0),
      userText: decodeText(r.user_text),
      assistantText: decodeText(r.assistant_text),
      toolCount: receiptRows.length,
      touchedFiles: [...touchedSet],
      completedAt: String(r.ended_at ?? ""),
    });
  }
  return slices;
}

function batchFromRow(row: Row): MemoryCompactionBatchRecord {
  const rawCreated = JSON.parse(String(row.created_ids_json ?? "[]")) as unknown[];
  const rawPrior = JSON.parse(String(row.prior_records_json ?? "[]")) as unknown[];
  return {
    id: String(row.id),
    topicId: String(row.topic_id),
    watermarkFromSeq: Number(row.watermark_from_seq ?? 0),
    watermarkToSeq: Number(row.watermark_to_seq ?? 0),
    fromMessageRowid: Number(row.from_message_rowid ?? 0),
    toMessageRowid: Number(row.to_message_rowid ?? 0),
    createdIds: rawCreated.map((x) => String(x)),
    priorRecords: rawPrior.map((x) => memoryCompactionPriorRecordSchema.parse(x)),
    status: row.status === "rolled_back" ? "rolled_back" : "committed",
    createdAt: String(row.created_at),
    rolledBackAt: row.rolled_back_at ? String(row.rolled_back_at) : null,
  };
}

function recordCompactionBatch(
  db: DatabaseSync,
  input: {
    readonly id?: string;
    readonly topicId: string;
    readonly watermarkFromSeq: number;
    readonly watermarkToSeq: number;
    readonly fromMessageRowid: number;
    readonly toMessageRowid: number;
    readonly createdIds: readonly string[];
    readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  },
): MemoryCompactionBatchRecord {
  const id = input.id ?? randomUUID();
  const ts = nowIso();
  const fromSeq = Math.max(0, Math.trunc(input.watermarkFromSeq));
  const toSeq = Math.max(fromSeq, Math.trunc(input.watermarkToSeq));
  const fromRowid = Math.max(0, Math.trunc(input.fromMessageRowid));
  const toRowid = Math.max(fromRowid, Math.trunc(input.toMessageRowid));
  const validPrior = input.priorRecords.map((p) => memoryCompactionPriorRecordSchema.parse(p));
  stmt(
    db,
    `INSERT INTO memory_compaction_batches (
       id, topic_id, watermark_from_seq, watermark_to_seq,
       from_message_rowid, to_message_rowid,
       created_ids_json, prior_records_json, status, created_at, rolled_back_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, NULL)`,
  ).run(
    id,
    input.topicId,
    fromSeq,
    toSeq,
    fromRowid,
    toRowid,
    JSON.stringify([...input.createdIds]),
    JSON.stringify(validPrior),
    ts,
  );
  return {
    id,
    topicId: input.topicId,
    watermarkFromSeq: fromSeq,
    watermarkToSeq: toSeq,
    fromMessageRowid: fromRowid,
    toMessageRowid: toRowid,
    createdIds: [...input.createdIds],
    priorRecords: validPrior,
    status: "committed",
    createdAt: ts,
    rolledBackAt: null,
  };
}

function getCompactionBatchById(
  db: DatabaseSync,
  batchId: string,
): MemoryCompactionBatchRecord | null {
  const row = stmt(db, "SELECT * FROM memory_compaction_batches WHERE id = ?").get(batchId) as
    | Row
    | undefined;
  return row ? batchFromRow(row) : null;
}

function listCompactionBatches(
  db: DatabaseSync,
  topicId: string,
  limit = 50,
): MemoryCompactionBatchRecord[] {
  const rows = stmt(
    db,
    "SELECT * FROM memory_compaction_batches WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  ).all(topicId, Math.min(200, Math.max(1, limit))) as Row[];
  return rows.map(batchFromRow);
}

function markCompactionBatchRolledBack(
  db: DatabaseSync,
  batchId: string,
): MemoryCompactionBatchRecord | null {
  const ts = nowIso();
  const row = stmt(
    db,
    `UPDATE memory_compaction_batches
     SET status = 'rolled_back', rolled_back_at = ?
     WHERE id = ? AND status = 'committed'
     RETURNING *`,
  ).get(ts, batchId) as Row | undefined;
  return row ? batchFromRow(row) : null;
}

function buildFunnelReport(
  db: DatabaseSync,
  input: { readonly scope: MemoryScope; readonly topicId?: string | null },
): MemoryFunnelReport {
  const stats = getMemoryFunnelStats(db, input);
  const cleanTopic = input.scope === "topic" && input.topicId ? input.topicId.trim() : null;
  const itemRow = (
    cleanTopic
      ? stmt(
          db,
          `SELECT
             SUM(CASE WHEN kind = 'rule' AND status = 'active' THEN 1 ELSE 0 END) AS active_rules,
             SUM(CASE WHEN kind = 'experience' AND status = 'active' THEN 1 ELSE 0 END) AS active_exp,
             SUM(CASE WHEN kind = 'experience' AND status = 'superseded' THEN 1 ELSE 0 END) AS sup_exp,
             SUM(CASE WHEN status = 'active' AND dirty_reason IS NOT NULL THEN 1 ELSE 0 END) AS dirty_cnt,
             SUM(appearances) AS total_app,
             SUM(CASE WHEN appearances > 0 THEN 1 ELSE 0 END) AS exposed_cnt,
             SUM(hit_count) AS total_hits,
             SUM(CASE WHEN hit_count > 0 THEN 1 ELSE 0 END) AS adopted_cnt
           FROM memory_items WHERE scope = 'topic' AND topic_id = ?`,
        ).get(cleanTopic)
      : stmt(
          db,
          `SELECT
             SUM(CASE WHEN kind = 'rule' AND status = 'active' THEN 1 ELSE 0 END) AS active_rules,
             SUM(CASE WHEN kind = 'experience' AND status = 'active' THEN 1 ELSE 0 END) AS active_exp,
             SUM(CASE WHEN kind = 'experience' AND status = 'superseded' THEN 1 ELSE 0 END) AS sup_exp,
             SUM(CASE WHEN status = 'active' AND dirty_reason IS NOT NULL THEN 1 ELSE 0 END) AS dirty_cnt,
             SUM(appearances) AS total_app,
             SUM(CASE WHEN appearances > 0 THEN 1 ELSE 0 END) AS exposed_cnt,
             SUM(hit_count) AS total_hits,
             SUM(CASE WHEN hit_count > 0 THEN 1 ELSE 0 END) AS adopted_cnt
           FROM memory_items WHERE scope = 'global'`,
        ).get()
  ) as Row | undefined;

  const batchRow = cleanTopic
    ? (stmt(
        db,
        `SELECT
           SUM(CASE WHEN status = 'committed' THEN 1 ELSE 0 END) AS committed_cnt,
           SUM(CASE WHEN status = 'rolled_back' THEN 1 ELSE 0 END) AS rolled_back_cnt
         FROM memory_compaction_batches WHERE topic_id = ?`,
      ).get(cleanTopic) as Row | undefined)
    : undefined;

  const totalExposures = stats.l1Exposures + stats.searchExposures;
  const readThroughRate =
    totalExposures > 0 ? Number((stats.readHits / totalExposures).toFixed(4)) : 0;

  return {
    scopeKey: stats.scopeKey,
    topicId: cleanTopic,
    updatedAt: stats.updatedAt,
    stats,
    watermark: cleanTopic ? getTopicWatermark(db, cleanTopic) : null,
    stage1Write: {
      compactionWrites: stats.compactionWrites,
      compactionNoops: stats.compactionNoops,
      tombstoneBlocks: stats.tombstoneBlocks,
      committedBatches: Number(batchRow?.committed_cnt ?? 0),
      rolledBackBatches: Number(batchRow?.rolled_back_cnt ?? 0),
      activeRules: Number(itemRow?.active_rules ?? 0),
      activeExperiences: Number(itemRow?.active_exp ?? 0),
      supersededExperiences: Number(itemRow?.sup_exp ?? 0),
    },
    stage2Liveness: {
      fileHardSkips: stats.fileHardSkips,
      fileSoftMarks: stats.fileSoftMarks,
      currentDirtyItems: Number(itemRow?.dirty_cnt ?? 0),
    },
    stage3Exposure: {
      l1Exposures: stats.l1Exposures,
      searchExposures: stats.searchExposures,
      totalExposures,
      totalItemAppearances: Number(itemRow?.total_app ?? 0),
      exposedItemsCount: Number(itemRow?.exposed_cnt ?? 0),
    },
    stage4Adoption: {
      readHits: stats.readHits,
      totalItemHitCount: Number(itemRow?.total_hits ?? 0),
      adoptedItemsCount: Number(itemRow?.adopted_cnt ?? 0),
      readThroughRate,
    },
  };
}

function recordCompactionDeadLetter(
  db: DatabaseSync,
  input: {
    topicId: string;
    fromRowid: number;
    toRowid: number;
    errorSummary: string;
    rawOutputSha256: string;
    attempts: number;
  },
): MemoryCompactionDeadLetterRecord {
  const id = `mdlq_${randomUUID().slice(0, 12)}`;
  const createdAt = nowIso();
  const cleanSummary = input.errorSummary.trim().slice(0, 400) || "invalid_compaction_output";
  const fromRowid = Math.max(0, Math.trunc(input.fromRowid));
  const toRowid = Math.max(fromRowid, Math.trunc(input.toRowid));
  const attempts = Math.max(1, Math.trunc(input.attempts));
  stmt(
    db,
    `INSERT INTO memory_compaction_dead_letters (
       id, topic_id, from_rowid, to_rowid, error_summary, raw_output_sha256, attempts, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.topicId,
    fromRowid,
    toRowid,
    encodeText(cleanSummary),
    input.rawOutputSha256,
    attempts,
    createdAt,
  );
  return memoryCompactionDeadLetterSchema.parse({
    id,
    topicId: input.topicId,
    fromRowid,
    toRowid,
    errorSummary: cleanSummary,
    rawOutputSha256: input.rawOutputSha256,
    attempts,
    createdAt,
  });
}

function listCompactionDeadLetters(
  db: DatabaseSync,
  topicId: string,
  limit = 50,
): MemoryCompactionDeadLetterRecord[] {
  const capped = Math.min(200, Math.max(1, Math.trunc(limit)));
  const rows = stmt(
    db,
    `SELECT * FROM memory_compaction_dead_letters
     WHERE topic_id = ?
     ORDER BY rowid DESC LIMIT ?`,
  ).all(topicId, capped) as Row[];
  return rows.map((row) =>
    memoryCompactionDeadLetterSchema.parse({
      id: String(row.id),
      topicId: String(row.topic_id),
      fromRowid: Number(row.from_rowid),
      toRowid: Number(row.to_rowid),
      errorSummary: decodeText(row.error_summary),
      rawOutputSha256: String(row.raw_output_sha256),
      attempts: Number(row.attempts),
      createdAt: String(row.created_at),
    }),
  );
}

export const MemoryCompactionLedger = Object.freeze({
  getWatermark: getTopicWatermark,
  saveWatermark: saveTopicWatermark,
  collectSettledMainlineTurns,
  recordBatch: recordCompactionBatch,
  getBatchById: getCompactionBatchById,
  listBatches: listCompactionBatches,
  markBatchRolledBack: markCompactionBatchRolledBack,
  recordDeadLetter: recordCompactionDeadLetter,
  listDeadLetters: listCompactionDeadLetters,
  getFunnelReport: buildFunnelReport,
});

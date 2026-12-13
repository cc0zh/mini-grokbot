import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  canonicalTombstoneSeed,
  type MemoryFileState,
  type MemoryFunnelStats,
  type MemoryScope,
} from "../contracts/index.js";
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

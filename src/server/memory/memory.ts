import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  MAX_MEMORY_DETAIL_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  mainlineMemoryStatusSchema,
  memoryItemSchema,
  memoryKindSchema,
  memoryScopeSchema,
  memorySourceSchema,
} from "../../shared/memory-protocol.js";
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
import {
  buildFtsMatchQuery,
  tokenizeMemoryText,
  tokenizeToFtsColumn,
} from "../infra/text-tokenizer.js";
import type { DeskRuntimeContext } from "../session/desk-types.js";
import type { SessionStore } from "../session/session-store.js";
import {
  clearMemoryTombstone,
  getMemoryFunnelStats,
  incrementMemoryFunnelStats,
  isMemoryTombstoned,
  listMemoryTombstones,
  MemoryCompactionLedger,
  type MemoryFunnelIncrement,
  recordMemoryTombstone,
} from "./memory-ledger.js";
import { writeGlobalMemoryMirrorFiles, writeTopicMemoryMirrorFiles } from "./memory-mirror.js";
import {
  readAgentMemoryOp,
  reconcileTopicWatermarkFromMemoryInTx,
  resolveWorkerL1FromMemoryInTx,
  searchAgentMemoryOp,
  syncMirrorsForScope,
  writeTopicRuleForWorkerOp,
} from "./memory-operations.js";
import {
  type DirtyMemoryReauditDecision,
  MAX_LSM_EXPERIENCE_DETAIL_CHARS,
  type MemoryCompactionPriorRecord,
  type MemoryDirtyReason,
  type MemorySearchCandidate,
  memoryCompactionBatchStatusSchema,
  memoryDirtyReasonSchema,
  type SanitizedCompactionCandidate,
  type StoredMemoryRecord,
} from "./memory-types.js";

const memoryScopes = sqlEnumList(memoryScopeSchema.options);
const memoryKinds = sqlEnumList(memoryKindSchema.options);
const memorySources = sqlEnumList(memorySourceSchema.options);
const memoryStatuses = sqlEnumList(mainlineMemoryStatusSchema.options);
const memoryDirtyReasons = sqlEnumList(memoryDirtyReasonSchema.options);
const memoryCompactionBatchStatuses = sqlEnumList(memoryCompactionBatchStatusSchema.options);

export const MEMORY_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN (${memoryScopes})),
    topic_id TEXT REFERENCES topics(id),
    kind TEXT NOT NULL CHECK (kind IN (${memoryKinds})),
    summary TEXT NOT NULL CHECK (length(trim(summary)) > 0 AND instr(summary, char(0)) = 0),
    detail TEXT NOT NULL CHECK (instr(detail, char(0)) = 0),
    keywords TEXT NOT NULL DEFAULT '',
    rel_path TEXT CHECK (rel_path IS NULL OR (length(trim(rel_path)) > 0 AND instr(rel_path, char(0)) = 0)),
    file_sha256 TEXT CHECK (file_sha256 IS NULL OR length(file_sha256) = 64),
    dirty_reason TEXT CHECK (dirty_reason IS NULL OR dirty_reason IN (${memoryDirtyReasons})),
    appearances INTEGER NOT NULL DEFAULT 0 CHECK (appearances >= 0),
    hit_count INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
    source TEXT NOT NULL CHECK (source IN (${memorySources})),
    origin_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN (${memoryStatuses})),
    superseded_by TEXT REFERENCES memory_items(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (scope = 'global' AND topic_id IS NULL)
      OR (scope = 'topic' AND topic_id IS NOT NULL)
    ),
    CHECK (superseded_by IS NULL OR superseded_by <> id),
    CHECK (superseded_by IS NULL OR status = 'superseded')
  ) STRICT;

  CREATE INDEX IF NOT EXISTS memory_items_by_scope_topic_status
    ON memory_items(scope, topic_id, status, kind, hit_count DESC, updated_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
    memory_id UNINDEXED,
    keywords_tokens,
    summary_tokens,
    detail_tokens,
    tokenize="unicode61 tokenchars '_'"
  );

  CREATE TABLE IF NOT EXISTS memory_tombstones (
    fingerprint TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN (${memoryScopes})),
    topic_id TEXT NOT NULL DEFAULT '',
    summary_excerpt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (scope, topic_id, fingerprint)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_funnel_stats (
    scope_key TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT,
    compaction_writes INTEGER NOT NULL DEFAULT 0 CHECK (compaction_writes >= 0),
    compaction_noops INTEGER NOT NULL DEFAULT 0 CHECK (compaction_noops >= 0),
    file_hard_skips INTEGER NOT NULL DEFAULT 0 CHECK (file_hard_skips >= 0),
    file_soft_marks INTEGER NOT NULL DEFAULT 0 CHECK (file_soft_marks >= 0),
    l1_exposures INTEGER NOT NULL DEFAULT 0 CHECK (l1_exposures >= 0),
    search_exposures INTEGER NOT NULL DEFAULT 0 CHECK (search_exposures >= 0),
    read_hits INTEGER NOT NULL DEFAULT 0 CHECK (read_hits >= 0),
    tombstone_blocks INTEGER NOT NULL DEFAULT 0 CHECK (tombstone_blocks >= 0),
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_compaction_watermarks (
    topic_id TEXT PRIMARY KEY NOT NULL REFERENCES topics(id),
    settled_seq INTEGER NOT NULL DEFAULT 0 CHECK (settled_seq >= 0),
    compacted_seq INTEGER NOT NULL DEFAULT 0 CHECK (compacted_seq >= 0),
    unmerged_turns INTEGER NOT NULL DEFAULT 0 CHECK (unmerged_turns >= 0),
    last_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (last_message_rowid >= 0),
    compacted_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (compacted_message_rowid >= 0),
    updated_at TEXT NOT NULL,
    CHECK (compacted_seq <= settled_seq),
    CHECK (compacted_message_rowid <= last_message_rowid)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS memory_compaction_batches (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    watermark_from_seq INTEGER NOT NULL CHECK (watermark_from_seq >= 0),
    watermark_to_seq INTEGER NOT NULL CHECK (watermark_to_seq >= watermark_from_seq),
    from_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (from_message_rowid >= 0),
    to_message_rowid INTEGER NOT NULL DEFAULT 0 CHECK (to_message_rowid >= from_message_rowid),
    created_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(created_ids_json) = 'array'),
    prior_records_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(prior_records_json) = 'array'),
    status TEXT NOT NULL DEFAULT 'committed' CHECK (status IN (${memoryCompactionBatchStatuses})),
    created_at TEXT NOT NULL,
    rolled_back_at TEXT,
    CHECK (
      (status = 'committed' AND rolled_back_at IS NULL)
      OR (status = 'rolled_back' AND rolled_back_at IS NOT NULL)
    )
  ) STRICT;

  CREATE INDEX IF NOT EXISTS memory_compaction_batches_by_topic
    ON memory_compaction_batches(topic_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS memory_compaction_dead_letters (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    from_rowid INTEGER NOT NULL CHECK (from_rowid >= 0),
    to_rowid INTEGER NOT NULL CHECK (to_rowid >= from_rowid),
    error_summary TEXT NOT NULL CHECK (length(trim(error_summary)) > 0),
    raw_output_sha256 TEXT NOT NULL CHECK (length(raw_output_sha256) = 64),
    attempts INTEGER NOT NULL CHECK (attempts >= 1),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_mem_compaction_dlq_topic
    ON memory_compaction_dead_letters(topic_id, created_at DESC);
`;

registerSchemaDdl("memory", MEMORY_SCHEMA_DDL);

export const memoryItemFromRow = (row: Row): MemoryItem =>
  memoryItemSchema.parse({
    id: row.id,
    scope: row.scope,
    topicId: row.topic_id ?? null,
    kind: row.kind,
    summary: decodeText(row.summary),
    detail: decodeText(row.detail),
    source: row.source,
    originMessageId: row.origin_message_id ?? null,
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

export const storedMemoryRecordFromRow = (row: Row): StoredMemoryRecord => ({
  item: memoryItemFromRow(row),
  keywords: row.keywords ? decodeText(row.keywords) : "",
  relPath: row.rel_path ? String(row.rel_path) : null,
  fileSha256: row.file_sha256 ? String(row.file_sha256) : null,
  dirtyReason:
    row.dirty_reason === "file_missing" || row.dirty_reason === "file_modified"
      ? (row.dirty_reason as MemoryDirtyReason)
      : null,
  appearances: Math.max(0, Number(row.appearances ?? 0)),
  hitCount: Math.max(0, Number(row.hit_count ?? 0)),
});

function deriveMemorySummary(text: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? text.trim();
  const normalized = firstLine.replace(/\s+/g, " ").trim() || "项目背景";
  const chars = [...normalized];
  return chars.length <= MAX_MEMORY_SUMMARY_CHARS
    ? normalized
    : `${chars.slice(0, MAX_MEMORY_SUMMARY_CHARS - 1).join("")}…`;
}

const clampDetail = (text: string, maxChars = MAX_MEMORY_DETAIL_CHARS): string => {
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
};

function syncMemoryFtsRow(
  db: DatabaseSync,
  memoryId: string,
  keywords: string,
  summary: string,
  detail: string,
  relPath: string | null,
): void {
  const kwJoined = [keywords, relPath ?? ""].filter(Boolean).join(" ");
  stmt(db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
  stmt(
    db,
    "INSERT INTO memory_items_fts (memory_id, keywords_tokens, summary_tokens, detail_tokens) VALUES (?, ?, ?, ?)",
  ).run(
    memoryId,
    tokenizeToFtsColumn(kwJoined),
    tokenizeToFtsColumn(summary),
    tokenizeToFtsColumn(detail),
  );
}

function insertMemoryRow(
  db: DatabaseSync,
  item: MemoryItem,
  extra?: {
    readonly keywords?: string;
    readonly relPath?: string | null;
    readonly fileSha256?: string | null;
  },
): MemoryItem {
  const keywords = (extra?.keywords ?? "").replace(/\s+/g, " ").trim();
  const relPath = extra?.relPath?.trim() || null;
  const fileSha256 = extra?.fileSha256?.trim().toLowerCase() || null;
  stmt(
    db,
    `INSERT INTO memory_items (
       id, scope, topic_id, kind, summary, detail, keywords, rel_path, file_sha256,
       dirty_reason, appearances, hit_count, source,
       origin_message_id, status, superseded_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    item.id,
    item.scope,
    item.topicId,
    item.kind,
    encodeText(item.summary),
    encodeText(item.detail),
    encodeText(keywords),
    relPath,
    fileSha256,
    item.source,
    item.originMessageId,
    item.status,
    item.createdAt,
    item.updatedAt,
  );
  syncMemoryFtsRow(db, item.id, keywords, item.summary, item.detail, relPath);
  return item;
}

export interface ListMemoryFilter {
  scope?: MemoryScope | "all";
  topicId?: string;
  kind?: MemoryKind | "all";
  status?: MemoryStatus | "all";
  q?: string;
  limit?: number;
}

function buildListMemoryWhere(filter?: ListMemoryFilter): {
  conditions: string[];
  params: SQLOutputValue[];
} {
  const conditions: string[] = [];
  const params: SQLOutputValue[] = [];
  if (filter?.scope && filter.scope !== "all") {
    conditions.push("m.scope = ?");
    params.push(filter.scope);
  }
  if (filter?.topicId) {
    conditions.push(
      filter.scope === "all" || !filter.scope
        ? "(m.scope = 'global' OR m.topic_id = ?)"
        : "m.topic_id = ?",
    );
    params.push(filter.topicId);
  }
  if (filter?.kind && filter.kind !== "all") {
    conditions.push("m.kind = ?");
    params.push(filter.kind);
  }
  if (filter?.status === "active" || filter?.status === "superseded") {
    conditions.push("m.status = ?");
    params.push(filter.status);
  } else {
    conditions.push("m.status IN ('active', 'superseded')");
  }
  if (!filter?.topicId && filter?.scope !== "global") {
    conditions.push(
      "(m.topic_id IS NULL OR EXISTS (SELECT 1 FROM topics t WHERE t.id = m.topic_id AND t.archived_at IS NULL))",
    );
  }
  return { conditions, params };
}

const memoryStoreByExecutor = new WeakMap<SqliteExecutor, MemoryStore>();

export class MemoryStore {
  constructor(readonly executor: SqliteExecutor) {
    this.executor.ensureModuleDdl("memory", MEMORY_SCHEMA_DDL);
  }

  private get db(): DatabaseSync {
    return this.executor.db;
  }

  seedInitialTopicMemory(input: {
    topicId: string;
    memoryDoc: string;
    createdAt?: string;
  }): MemoryItem | null {
    const cleaned = input.memoryDoc.trim();
    if (!cleaned) return null;
    const cnt = Number(
      stmt(this.db, "SELECT count(*) AS cnt FROM memory_items WHERE topic_id = ?").get(
        input.topicId,
      )?.cnt ?? 0,
    );
    if (cnt > 0) return null;
    const ts = input.createdAt ?? nowIso();
    return insertMemoryRow(
      this.db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: "topic",
        topicId: input.topicId,
        kind: "experience",
        summary: deriveMemorySummary(cleaned),
        detail: clampDetail(cleaned),
        source: "owner",
        originMessageId: null,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
    );
  }

  getById(id: string): MemoryItem | null {
    const row = stmt(this.db, "SELECT * FROM memory_items WHERE id = ?").get(id);
    return row ? memoryItemFromRow(row) : null;
  }

  getRecordById(id: string): StoredMemoryRecord | null {
    const row = stmt(this.db, "SELECT * FROM memory_items WHERE id = ?").get(id);
    return row ? storedMemoryRecordFromRow(row) : null;
  }

  queryFtsCandidates(filter: ListMemoryFilter & { readonly q: string }): {
    readonly candidates: MemorySearchCandidate<StoredMemoryRecord>[];
    readonly corpusSize: number;
  } {
    const tokens = tokenizeMemoryText(filter.q);
    const ftsQuery = buildFtsMatchQuery(tokens);
    if (!ftsQuery) return { candidates: [], corpusSize: 0 };

    const { conditions, params } = buildListMemoryWhere(filter);
    const countWhere = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const corpusSize = Number(
      stmt(this.db, `SELECT count(*) AS cnt FROM memory_items m ${countWhere}`).get(...params)
        ?.cnt ?? 0,
    );
    if (corpusSize === 0) return { candidates: [], corpusSize: 0 };

    const cap = Math.min(200, Math.max(30, (filter.limit ?? 20) * 4));
    const whereSql = ["memory_items_fts MATCH ?", ...conditions].join(" AND ");
    const rows = stmt(
      this.db,
      `SELECT m.*, bm25(memory_items_fts, 3.0, 2.0, 1.0) AS raw_bm25
       FROM memory_items_fts f
       JOIN memory_items m ON m.id = f.memory_id
       WHERE ${whereSql}
       ORDER BY raw_bm25 ASC, m.hit_count DESC, m.updated_at DESC
       LIMIT ?`,
    ).all(ftsQuery, ...params, cap);

    return {
      corpusSize,
      candidates: rows.map((row) => {
        const rec = storedMemoryRecordFromRow(row);
        return {
          entry: rec,
          status: rec.item.status,
          rawBm25: Number(row.raw_bm25 ?? 0),
          keywordsText: rec.keywords,
          summaryText: rec.item.summary,
          detailText: rec.item.detail,
          relPath: rec.relPath,
          hitCount: rec.hitCount,
          updatedAt: rec.item.updatedAt,
        };
      }),
    };
  }

  list(filter?: ListMemoryFilter): MemoryItem[] {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
    const query = filter?.q?.trim() ?? "";
    const { conditions, params } = buildListMemoryWhere(filter);
    if (!query) {
      return stmt(
        this.db,
        `SELECT m.* FROM memory_items m WHERE ${conditions.join(" AND ")} ORDER BY m.kind ASC, m.updated_at DESC, m.rowid DESC LIMIT ?`,
      )
        .all(...params, limit)
        .map(memoryItemFromRow);
    }
    return this.queryFtsCandidates({ ...filter, q: query, limit })
      .candidates.slice(0, limit)
      .map((c) => c.entry.item);
  }

  readForActor(input: {
    id: string;
    actorTopicId?: string;
  }):
    | { ok: true; item: MemoryItem; record: StoredMemoryRecord }
    | { ok: false; code: "memory_not_found" | "cross_topic_denied" } {
    const record = this.getRecordById(input.id);
    if (!record) return { ok: false, code: "memory_not_found" };
    if (
      record.item.scope === "topic" &&
      input.actorTopicId !== undefined &&
      record.item.topicId !== input.actorTopicId
    ) {
      return { ok: false, code: "cross_topic_denied" };
    }
    return { ok: true, item: record.item, record };
  }

  createOwner(input: {
    scope: MemoryScope;
    topicId?: string | null;
    kind: MemoryKind;
    summary: string;
    detail: string;
    keywords?: string;
    relPath?: string | null;
    fileSha256?: string | null;
    originMessageId?: string | null;
  }): { ok: true; item: MemoryItem } | { ok: false; code: "topic_not_found" } {
    const topicId = input.scope === "global" ? null : (input.topicId ?? null);
    if (topicId && !stmt(this.db, "SELECT id FROM topics WHERE id = ?").get(topicId)) {
      return { ok: false, code: "topic_not_found" };
    }
    const summary = deriveMemorySummary(input.summary);
    const detail = clampDetail(input.detail);
    clearMemoryTombstone(this.db, { scope: input.scope, topicId, summary, detail });
    const ts = nowIso();
    const item = insertMemoryRow(
      this.db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: input.scope,
        topicId,
        kind: input.kind,
        summary,
        detail,
        source: "owner",
        originMessageId: input.originMessageId ?? null,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
      {
        ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
        ...(input.relPath !== undefined ? { relPath: input.relPath } : {}),
        ...(input.fileSha256 !== undefined ? { fileSha256: input.fileSha256 } : {}),
      },
    );
    return { ok: true, item };
  }

  recordExperience(input: {
    topicId: string;
    summary: string;
    detail: string;
    keywords?: string;
    relPath?: string | null;
    fileSha256?: string | null;
    supersedesId?: string | null;
    originMessageId?: string | null;
  }):
    | { ok: true; item: MemoryItem; supersededItem: MemoryItem | null }
    | {
        ok: false;
        code:
          | "topic_not_found"
          | "tombstone_blocked"
          | "detail_too_long"
          | "memory_not_found"
          | "owner_rule_immutable"
          | "already_superseded";
      } {
    if (!stmt(this.db, "SELECT id FROM topics WHERE id = ?").get(input.topicId)) {
      return { ok: false, code: "topic_not_found" };
    }
    if ([...input.detail].length > MAX_LSM_EXPERIENCE_DETAIL_CHARS) {
      return { ok: false, code: "detail_too_long" };
    }
    const summary = deriveMemorySummary(input.summary);
    if (
      isMemoryTombstoned(this.db, {
        scope: "topic",
        topicId: input.topicId,
        summary,
        detail: input.detail,
      })
    ) {
      incrementMemoryFunnelStats(this.db, {
        scope: "topic",
        topicId: input.topicId,
        tombstoneBlocks: 1,
      });
      return { ok: false, code: "tombstone_blocked" };
    }

    let supersededTarget: MemoryItem | null = null;
    if (input.supersedesId) {
      const target = this.getById(input.supersedesId);
      if (!target || target.topicId !== input.topicId)
        return { ok: false, code: "memory_not_found" };
      if (target.kind === "rule") return { ok: false, code: "owner_rule_immutable" };
      if (target.status === "superseded") return { ok: false, code: "already_superseded" };
      supersededTarget = target;
    }

    const ts = nowIso();
    const created = insertMemoryRow(
      this.db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: "topic",
        topicId: input.topicId,
        kind: "experience",
        summary,
        detail: input.detail,
        source: "agent_inferred",
        originMessageId: input.originMessageId ?? null,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
      {
        ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
        ...(input.relPath !== undefined ? { relPath: input.relPath } : {}),
        ...(input.fileSha256 !== undefined ? { fileSha256: input.fileSha256 } : {}),
      },
    );
    if (supersededTarget) {
      stmt(
        this.db,
        "UPDATE memory_items SET status = 'superseded', superseded_by = ?, dirty_reason = NULL, updated_at = ? WHERE id = ?",
      ).run(created.id, ts, supersededTarget.id);
      supersededTarget = this.getById(supersededTarget.id);
    }
    return { ok: true, item: created, supersededItem: supersededTarget };
  }

  updateOwner(
    memoryId: string,
    patch: { summary?: string; detail?: string; pinAsRule?: boolean; status?: MemoryStatus },
  ): MemoryItem | null {
    const existing = this.getRecordById(memoryId);
    if (!existing) return null;
    const ts = nowIso();
    const nextSummary =
      patch.summary !== undefined ? deriveMemorySummary(patch.summary) : existing.item.summary;
    const nextDetail =
      patch.detail !== undefined ? clampDetail(patch.detail) : existing.item.detail;
    const nextKind: MemoryKind = patch.pinAsRule === true ? "rule" : existing.item.kind;
    const nextSource = patch.pinAsRule === true ? "owner" : existing.item.source;
    const nextStatus: MemoryStatus =
      patch.status === "active" || patch.status === "superseded"
        ? patch.status
        : existing.item.status;
    const nextSupersededBy = nextStatus === "active" ? null : existing.item.supersededBy;
    const row = stmt(
      this.db,
      `UPDATE memory_items
       SET kind = ?, summary = ?, detail = ?, source = ?, status = ?, superseded_by = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      nextKind,
      encodeText(nextSummary),
      encodeText(nextDetail),
      nextSource,
      nextStatus,
      nextSupersededBy,
      ts,
      memoryId,
    );
    const updated = row ? memoryItemFromRow(row) : existing.item;
    syncMemoryFtsRow(
      this.db,
      updated.id,
      existing.keywords,
      updated.summary,
      updated.detail,
      existing.relPath,
    );
    return updated;
  }

  deleteOwner(
    memoryId: string,
  ):
    | { ok: true; item: MemoryItem; restoredIds: string[]; tombstoneFingerprint: string }
    | { ok: false; code: "memory_not_found" } {
    const existing = this.getById(memoryId);
    if (!existing) return { ok: false, code: "memory_not_found" };
    const ts = nowIso();
    const tombstoneFingerprint = recordMemoryTombstone(this.db, {
      scope: existing.scope,
      topicId: existing.topicId,
      summary: existing.summary,
      detail: existing.detail,
    });
    const restoredIds = stmt(this.db, "SELECT id FROM memory_items WHERE superseded_by = ?")
      .all(memoryId)
      .map((r) => String(r.id));
    stmt(
      this.db,
      "UPDATE memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE superseded_by = ?",
    ).run(ts, memoryId);
    stmt(this.db, "DELETE FROM memory_items WHERE id = ?").run(memoryId);
    stmt(this.db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
    return { ok: true, item: existing, restoredIds, tombstoneFingerprint };
  }

  setDirtyReason(memoryId: string, dirtyReason: MemoryDirtyReason | null): void {
    stmt(this.db, "UPDATE memory_items SET dirty_reason = ? WHERE id = ?").run(
      dirtyReason,
      memoryId,
    );
  }

  incrementAppearances(memoryIds: readonly string[]): void {
    if (memoryIds.length === 0) return;
    const s = stmt(this.db, "UPDATE memory_items SET appearances = appearances + 1 WHERE id = ?");
    for (const id of new Set(memoryIds)) s.run(id);
  }

  incrementHitCount(memoryId: string): void {
    stmt(this.db, "UPDATE memory_items SET hit_count = hit_count + 1 WHERE id = ?").run(memoryId);
  }

  listActiveRulesForPrompt(topicId?: string | null): {
    globalRules: MemoryItem[];
    topicRules: MemoryItem[];
  } {
    const globalRules = stmt(
      this.db,
      "SELECT * FROM memory_items WHERE scope = 'global' AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 30",
    )
      .all()
      .map(memoryItemFromRow);
    const topicRules = topicId
      ? stmt(
          this.db,
          "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 30",
        )
          .all(topicId)
          .map(memoryItemFromRow)
      : stmt(
          this.db,
          `SELECT m.* FROM memory_items m
           LEFT JOIN topics t ON t.id = m.topic_id
           WHERE m.scope = 'topic' AND m.kind = 'rule' AND m.status = 'active'
             AND (t.id IS NULL OR t.archived_at IS NULL)
           ORDER BY m.updated_at DESC, m.rowid DESC LIMIT 30`,
        )
          .all()
          .map(memoryItemFromRow);
    return { globalRules, topicRules };
  }

  listActiveTopicExperiences(topicId: string, limit = 120): StoredMemoryRecord[] {
    return stmt(
      this.db,
      "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' ORDER BY hit_count DESC, updated_at DESC, rowid DESC LIMIT ?",
    )
      .all(topicId, limit)
      .map(storedMemoryRecordFromRow);
  }

  listAllActiveForCompaction(topicId: string): StoredMemoryRecord[] {
    return stmt(
      this.db,
      "SELECT * FROM memory_items WHERE (scope = 'global' OR topic_id = ?) AND status = 'active' ORDER BY kind ASC, updated_at DESC, rowid DESC LIMIT 300",
    )
      .all(topicId)
      .map(storedMemoryRecordFromRow);
  }

  countDirtyTopicExperiences(topicId: string): number {
    return Number(
      stmt(
        this.db,
        "SELECT count(*) AS cnt FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' AND dirty_reason IS NOT NULL",
      ).get(topicId)?.cnt ?? 0,
    );
  }

  private capturePriorSnapshot(id: string, map: Map<string, MemoryCompactionPriorRecord>): void {
    if (map.has(id)) return;
    const rec = this.getRecordById(id);
    if (rec?.item.kind !== "experience") return;
    if (rec.item.status !== "active" && rec.item.status !== "superseded") return;
    map.set(id, {
      id: rec.item.id,
      status: rec.item.status,
      supersededBy: rec.item.supersededBy,
      fileSha256: rec.fileSha256,
      dirtyReason: rec.dirtyReason,
      updatedAt: rec.item.updatedAt,
    });
  }

  applyCompactionBatchMutations(input: {
    readonly topicId: string;
    readonly accepted: readonly SanitizedCompactionCandidate[];
    readonly dirtyActions: readonly DirtyMemoryReauditDecision[];
  }): {
    readonly createdItems: MemoryItem[];
    readonly priorRecords: MemoryCompactionPriorRecord[];
  } {
    const ts = nowIso();
    const priorMap = new Map<string, MemoryCompactionPriorRecord>();
    const createdItems: MemoryItem[] = [];

    for (const cand of input.accepted) {
      for (const sid of cand.supersedesIds) this.capturePriorSnapshot(sid, priorMap);
      const created = insertMemoryRow(
        this.db,
        memoryItemSchema.parse({
          id: randomUUID(),
          scope: "topic",
          topicId: input.topicId,
          kind: "experience",
          summary: cand.summary,
          detail: cand.detail,
          source: "agent_inferred",
          originMessageId: cand.originMessageId,
          status: "active",
          supersededBy: null,
          createdAt: ts,
          updatedAt: ts,
        }),
        { keywords: cand.keywords, relPath: cand.relPath, fileSha256: cand.fileSha256 },
      );
      createdItems.push(created);
      for (const sid of cand.supersedesIds) {
        if (!priorMap.has(sid)) continue;
        stmt(
          this.db,
          "UPDATE memory_items SET status = 'superseded', superseded_by = ?, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
        ).run(created.id, ts, sid);
      }
    }

    for (const act of input.dirtyActions) {
      if (act.action === "superseded_by_candidate") continue;
      this.capturePriorSnapshot(act.id, priorMap);
      if (!priorMap.has(act.id)) continue;
      if (act.action === "archive_missing") {
        stmt(
          this.db,
          "UPDATE memory_items SET status = 'superseded', superseded_by = NULL, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
        ).run(ts, act.id);
      } else if (act.action === "refresh_sha256") {
        stmt(
          this.db,
          "UPDATE memory_items SET file_sha256 = ?, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
        ).run(act.nextSha256, ts, act.id);
      }
    }

    return { createdItems, priorRecords: [...priorMap.values()] };
  }

  rollbackCompactionBatchMutations(input: {
    readonly createdIds: readonly string[];
    readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  }): { readonly deletedCount: number; readonly restoredIds: string[] } {
    const restoredIds: string[] = [];
    for (const prior of input.priorRecords) {
      const res = stmt(
        this.db,
        `UPDATE memory_items
         SET status = ?, superseded_by = ?, file_sha256 = ?, dirty_reason = ?, updated_at = ?
         WHERE id = ? AND kind = 'experience'`,
      ).run(
        prior.status,
        prior.supersededBy,
        prior.fileSha256,
        prior.dirtyReason,
        prior.updatedAt,
        prior.id,
      );
      if (Number(res.changes) > 0) {
        restoredIds.push(prior.id);
        const restored = this.getRecordById(prior.id);
        if (restored) {
          syncMemoryFtsRow(
            this.db,
            restored.item.id,
            restored.keywords,
            restored.item.summary,
            restored.item.detail,
            restored.relPath,
          );
        }
      }
    }

    let deletedCount = 0;
    for (const createdId of input.createdIds) {
      stmt(
        this.db,
        "UPDATE memory_items SET status = 'active', superseded_by = NULL WHERE superseded_by = ?",
      ).run(createdId);
      const del = stmt(this.db, "DELETE FROM memory_items WHERE id = ?").run(createdId);
      stmt(this.db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(createdId);
      deletedCount += Number(del.changes);
    }
    return { deletedCount, restoredIds };
  }

  isTombstoned(input: Parameters<typeof isMemoryTombstoned>[1]) {
    return isMemoryTombstoned(this.db, input);
  }
  listTombstones(filter?: Parameters<typeof listMemoryTombstones>[1]) {
    return listMemoryTombstones(this.db, filter);
  }
  incrementFunnel(input: MemoryFunnelIncrement) {
    incrementMemoryFunnelStats(this.db, input);
  }
  getFunnelStats(input: Parameters<typeof getMemoryFunnelStats>[1]) {
    return getMemoryFunnelStats(this.db, input);
  }
  getFunnelReport(input: Parameters<typeof MemoryCompactionLedger.getFunnelReport>[1]) {
    return MemoryCompactionLedger.getFunnelReport(this.db, input);
  }
  getWatermark(topicId: string) {
    return MemoryCompactionLedger.getWatermark(this.db, topicId);
  }
  saveWatermark(wm: Parameters<typeof MemoryCompactionLedger.saveWatermark>[1]) {
    return MemoryCompactionLedger.saveWatermark(this.db, wm);
  }
  collectSettledMainlineTurns(topicId: string) {
    return MemoryCompactionLedger.collectSettledMainlineTurns(this.db, topicId);
  }
  recordCompactionBatch(input: Parameters<typeof MemoryCompactionLedger.recordBatch>[1]) {
    return MemoryCompactionLedger.recordBatch(this.db, input);
  }
  getCompactionBatchById(batchId: string) {
    return MemoryCompactionLedger.getBatchById(this.db, batchId);
  }
  markCompactionBatchRolledBack(batchId: string) {
    return MemoryCompactionLedger.markBatchRolledBack(this.db, batchId);
  }
  recordCompactionDeadLetter(input: Parameters<typeof MemoryCompactionLedger.recordDeadLetter>[1]) {
    return MemoryCompactionLedger.recordDeadLetter(this.db, input);
  }
  listCompactionDeadLetters(topicId: string, limit = 50) {
    return MemoryCompactionLedger.listDeadLetters(this.db, topicId, limit);
  }

  syncGlobalMirrors(globalMemoryDir: string | null): void {
    if (!globalMemoryDir) return;
    const rules = this.list({ scope: "global", kind: "rule", status: "active", limit: 200 });
    const experiences = this.list({
      scope: "global",
      kind: "experience",
      status: "all",
      limit: 200,
    });
    writeGlobalMemoryMirrorFiles(globalMemoryDir, rules, experiences);
  }

  syncTopicMirrors(
    topicId: string,
    topicTitle: string,
    workspacePath: string | null | undefined,
  ): void {
    if (!workspacePath) return;
    const rules = this.list({
      scope: "topic",
      topicId,
      kind: "rule",
      status: "active",
      limit: 200,
    });
    const experiences = this.list({
      scope: "topic",
      topicId,
      kind: "experience",
      status: "all",
      limit: 200,
    });
    writeTopicMemoryMirrorFiles(topicTitle, workspacePath, rules, experiences);
  }

  resolveWorkerL1InTx(
    store: SessionStore,
    input: Parameters<typeof resolveWorkerL1FromMemoryInTx>[2],
  ) {
    return resolveWorkerL1FromMemoryInTx(store, this, input);
  }

  reconcileTopicWatermarkInTx(topicId: string) {
    return reconcileTopicWatermarkFromMemoryInTx(this, topicId);
  }

  syncScopeMirrors(
    ctx: DeskRuntimeContext,
    scope: "global" | "topic",
    topicId: string | null,
  ): void {
    syncMirrorsForScope(ctx, scope, topicId);
  }

  searchForAgent(ctx: DeskRuntimeContext, input: Parameters<typeof searchAgentMemoryOp>[1]) {
    return searchAgentMemoryOp(ctx, input);
  }

  readForAgent(ctx: DeskRuntimeContext, input: Parameters<typeof readAgentMemoryOp>[1]) {
    return readAgentMemoryOp(ctx, input);
  }

  writeTopicRuleForWorker(
    ctx: DeskRuntimeContext,
    input: Parameters<typeof writeTopicRuleForWorkerOp>[1],
  ) {
    return writeTopicRuleForWorkerOp(ctx, input);
  }
}

export function getMemoryStore(target: SqliteExecutorTarget): MemoryStore {
  const executor = getSqliteExecutor(target);
  let store = memoryStoreByExecutor.get(executor);
  if (!store) {
    store = new MemoryStore(executor);
    memoryStoreByExecutor.set(executor, store);
  }
  return store;
}

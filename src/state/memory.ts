import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type DirtyMemoryReauditDecision,
  MAX_LSM_EXPERIENCE_DETAIL_CHARS,
  MAX_MEMORY_DETAIL_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  type MemoryCompactionPriorRecord,
  type MemoryDirtyReason,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemorySearchCandidate,
  type MemoryStatus,
  type MemorySummaryItem,
  memoryItemSchema,
  memorySummaryItemSchema,
  type SanitizedCompactionCandidate,
  type StoredMemoryRecord,
} from "../contracts/memory-schemas.js";
import {
  buildFtsMatchQuery,
  tokenizeMemoryText,
  tokenizeToFtsColumn,
} from "../contracts/memory-tokenizer.js";
import {
  clearMemoryTombstone,
  incrementMemoryFunnelStats,
  isMemoryTombstoned,
  recordMemoryTombstone,
} from "./memory-ledger.js";
import { memoryItemFromRow, storedMemoryRecordFromRow } from "./row-mappers.js";
import { encodeText, stmt } from "./sql-primitives.js";

const nowIso = () => new Date().toISOString();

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

export function toMemorySummaryItem(
  record: StoredMemoryRecord,
  livenessNotice?: string | null,
): MemorySummaryItem {
  return memorySummaryItemSchema.parse({
    id: record.item.id,
    scope: record.item.scope,
    topicId: record.item.topicId,
    kind: record.item.kind,
    summary: record.item.summary,
    source: record.item.source,
    status: record.item.status,
    checkpointId: null,
    updatedAt: record.item.updatedAt,
    ...(record.relPath ? { relPath: record.relPath } : {}),
    ...(livenessNotice ? { livenessNotice } : {}),
  });
}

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

function deleteMemoryFtsRow(db: DatabaseSync, memoryId: string): void {
  stmt(db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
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
       checkpoint_id, origin_message_id, status, superseded_by,
       snapshot_id, supersedes_target_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, NULL, ?, ?, NULL, NULL, NULL, ?, ?)`,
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

export function seedInitialTopicMemory(
  db: DatabaseSync,
  input: { topicId: string; memoryDoc: string; createdAt?: string },
): MemoryItem | null {
  const cleaned = input.memoryDoc.trim();
  if (!cleaned) return null;
  const cnt = Number(
    stmt(db, "SELECT count(*) AS cnt FROM memory_items WHERE topic_id = ?").get(input.topicId)
      ?.cnt ?? 0,
  );
  if (cnt > 0) return null;
  const ts = input.createdAt ?? nowIso();
  return insertMemoryRow(
    db,
    memoryItemSchema.parse({
      id: randomUUID(),
      scope: "topic",
      topicId: input.topicId,
      kind: "experience",
      summary: deriveMemorySummary(cleaned),
      detail: clampDetail(cleaned),
      source: "owner",
      checkpointId: null,
      originMessageId: null,
      status: "active",
      supersededBy: null,
      createdAt: ts,
      updatedAt: ts,
    }),
  );
}

export function getMemoryItemById(db: DatabaseSync, id: string): MemoryItem | null {
  const row = stmt(db, "SELECT * FROM memory_items WHERE id = ?").get(id);
  return row ? memoryItemFromRow(row) : null;
}

function getStoredMemoryRecordById(db: DatabaseSync, id: string): StoredMemoryRecord | null {
  const row = stmt(db, "SELECT * FROM memory_items WHERE id = ?").get(id);
  return row ? storedMemoryRecordFromRow(row) : null;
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

function queryFtsMemoryCandidates(
  db: DatabaseSync,
  filter: ListMemoryFilter & { readonly q: string },
): {
  readonly candidates: MemorySearchCandidate<StoredMemoryRecord>[];
  readonly corpusSize: number;
} {
  const tokens = tokenizeMemoryText(filter.q);
  const ftsQuery = buildFtsMatchQuery(tokens);
  if (!ftsQuery) return { candidates: [], corpusSize: 0 };

  const { conditions, params } = buildListMemoryWhere(filter);
  const countWhere = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const corpusSize = Number(
    stmt(db, `SELECT count(*) AS cnt FROM memory_items m ${countWhere}`).get(...params)?.cnt ?? 0,
  );
  if (corpusSize === 0) return { candidates: [], corpusSize: 0 };

  const cap = Math.min(200, Math.max(30, (filter.limit ?? 20) * 4));
  const whereSql = ["memory_items_fts MATCH ?", ...conditions].join(" AND ");
  const rows = stmt(
    db,
    `SELECT m.*, bm25(memory_items_fts, 3.0, 2.0, 1.0) AS raw_bm25
     FROM memory_items_fts f
     JOIN memory_items m ON m.id = f.memory_id
     WHERE ${whereSql}
     ORDER BY raw_bm25 ASC, m.hit_count DESC, m.updated_at DESC
     LIMIT ?`,
  ).all(ftsQuery, ...params, cap);

  const candidates = rows.map((row) => {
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
  });
  return { candidates, corpusSize };
}

export function listMemoryItems(db: DatabaseSync, filter?: ListMemoryFilter): MemoryItem[] {
  const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
  const query = filter?.q?.trim() ?? "";
  const { conditions, params } = buildListMemoryWhere(filter);

  if (!query) {
    const whereSql = `WHERE ${conditions.join(" AND ")}`;
    return stmt(
      db,
      `SELECT m.* FROM memory_items m ${whereSql} ORDER BY m.kind ASC, m.updated_at DESC, m.rowid DESC LIMIT ?`,
    )
      .all(...params, limit)
      .map(memoryItemFromRow);
  }

  const { candidates } = queryFtsMemoryCandidates(db, { ...filter, q: query, limit });
  return candidates.slice(0, limit).map((c) => c.entry.item);
}

export function searchMemoryItems(
  db: DatabaseSync,
  input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    actorRole: "secretary" | "coworker" | "subagent";
    actorTopicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  },
):
  | { ok: true; items: MemorySummaryItem[] }
  | { ok: false; code: "cross_topic_denied" | "invalid_request" } {
  const scope = input.scope ?? "all";
  let effectiveTopicId = input.topicId;
  if (input.actorRole !== "secretary") {
    if (!input.actorTopicId) return { ok: false, code: "cross_topic_denied" };
    if (input.topicId && input.topicId !== input.actorTopicId) {
      return { ok: false, code: "cross_topic_denied" };
    }
    if (scope !== "global") effectiveTopicId = input.actorTopicId;
  } else if (scope === "topic" && input.topicId) {
    effectiveTopicId = input.topicId;
  }

  const q = input.query.trim();
  if (!q) {
    const items = listMemoryItems(db, {
      scope,
      ...(effectiveTopicId && scope !== "global" ? { topicId: effectiveTopicId } : {}),
      status: input.includeSuperseded ? "all" : "active",
      limit: Math.min(20, Math.max(1, input.limit ?? 10)),
    });
    const filtered =
      input.actorRole !== "secretary"
        ? items.filter((item) => item.scope === "global" || item.topicId === input.actorTopicId)
        : items;
    return {
      ok: true,
      items: filtered.map((it) =>
        memorySummaryItemSchema.parse({
          id: it.id,
          scope: it.scope,
          topicId: it.topicId,
          kind: it.kind,
          summary: it.summary,
          source: it.source,
          status: it.status,
          checkpointId: null,
          updatedAt: it.updatedAt,
        }),
      ),
    };
  }

  const { candidates } = queryFtsMemoryCandidates(db, {
    scope,
    ...(effectiveTopicId && scope !== "global" ? { topicId: effectiveTopicId } : {}),
    status: input.includeSuperseded ? "all" : "active",
    q,
    limit: Math.min(20, Math.max(1, input.limit ?? 10)),
  });
  const filtered =
    input.actorRole !== "secretary"
      ? candidates.filter(
          (c) => c.entry.item.scope === "global" || c.entry.item.topicId === input.actorTopicId,
        )
      : candidates;
  return {
    ok: true,
    items: filtered
      .slice(0, Math.min(20, Math.max(1, input.limit ?? 10)))
      .map((c) => toMemorySummaryItem(c.entry)),
  };
}

export function readMemoryItemForActor(
  db: DatabaseSync,
  input: { id: string; actorTopicId?: string },
):
  | { ok: true; item: MemoryItem; record: StoredMemoryRecord }
  | { ok: false; code: "memory_not_found" | "cross_topic_denied" } {
  const record = getStoredMemoryRecordById(db, input.id);
  if (!record) return { ok: false, code: "memory_not_found" };
  const { item } = record;
  if (
    item.scope === "topic" &&
    input.actorTopicId !== undefined &&
    item.topicId !== input.actorTopicId
  ) {
    return { ok: false, code: "cross_topic_denied" };
  }
  return { ok: true, item, record };
}

export function createOwnerMemoryItem(
  db: DatabaseSync,
  input: {
    scope: MemoryScope;
    topicId?: string | null;
    kind: MemoryKind;
    summary: string;
    detail: string;
    keywords?: string;
    relPath?: string | null;
    fileSha256?: string | null;
    checkpointId?: string | null;
    originMessageId?: string | null;
  },
): { ok: true; item: MemoryItem } | { ok: false; code: "topic_not_found" } {
  const topicId = input.scope === "global" ? null : (input.topicId ?? null);
  if (topicId && !stmt(db, "SELECT id FROM topics WHERE id = ?").get(topicId)) {
    return { ok: false, code: "topic_not_found" };
  }
  const summary = deriveMemorySummary(input.summary);
  const detail = clampDetail(input.detail);
  clearMemoryTombstone(db, {
    scope: input.scope,
    topicId,
    summary,
    detail,
  });
  const ts = nowIso();
  const created = insertMemoryRow(
    db,
    memoryItemSchema.parse({
      id: randomUUID(),
      scope: input.scope,
      topicId,
      kind: input.kind,
      summary,
      detail,
      source: "owner",
      checkpointId: null,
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
  return { ok: true, item: created };
}

export function recordCommittedExperienceItem(
  db: DatabaseSync,
  input: {
    topicId: string;
    summary: string;
    detail: string;
    keywords?: string;
    relPath?: string | null;
    fileSha256?: string | null;
    supersedesId?: string | null;
    originMessageId?: string | null;
  },
):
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
  if (!stmt(db, "SELECT id FROM topics WHERE id = ?").get(input.topicId)) {
    return { ok: false, code: "topic_not_found" };
  }
  if ([...input.detail].length > MAX_LSM_EXPERIENCE_DETAIL_CHARS) {
    return { ok: false, code: "detail_too_long" };
  }
  const summary = deriveMemorySummary(input.summary);
  if (
    isMemoryTombstoned(db, {
      scope: "topic",
      topicId: input.topicId,
      summary,
      detail: input.detail,
    })
  ) {
    incrementMemoryFunnelStats(db, {
      scope: "topic",
      topicId: input.topicId,
      tombstoneBlocks: 1,
    });
    return { ok: false, code: "tombstone_blocked" };
  }

  let supersededTarget: MemoryItem | null = null;
  if (input.supersedesId) {
    const target = getMemoryItemById(db, input.supersedesId);
    if (!target || target.topicId !== input.topicId) {
      return { ok: false, code: "memory_not_found" };
    }
    if (target.kind === "rule") return { ok: false, code: "owner_rule_immutable" };
    if (target.status === "superseded") return { ok: false, code: "already_superseded" };
    supersededTarget = target;
  }

  const ts = nowIso();
  const created = insertMemoryRow(
    db,
    memoryItemSchema.parse({
      id: randomUUID(),
      scope: "topic",
      topicId: input.topicId,
      kind: "experience",
      summary,
      detail: input.detail,
      source: "agent_inferred",
      checkpointId: null,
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
      db,
      "UPDATE memory_items SET status = 'superseded', superseded_by = ?, dirty_reason = NULL, updated_at = ? WHERE id = ?",
    ).run(created.id, ts, supersededTarget.id);
    supersededTarget = getMemoryItemById(db, supersededTarget.id);
  }
  return { ok: true, item: created, supersededItem: supersededTarget };
}

export function updateOwnerMemoryItem(
  db: DatabaseSync,
  memoryId: string,
  patch: { summary?: string; detail?: string; pinAsRule?: boolean; status?: MemoryStatus },
): MemoryItem | null {
  const existing = getStoredMemoryRecordById(db, memoryId);
  if (!existing) return null;
  const ts = nowIso();
  const nextSummary =
    patch.summary !== undefined ? deriveMemorySummary(patch.summary) : existing.item.summary;
  const nextDetail = patch.detail !== undefined ? clampDetail(patch.detail) : existing.item.detail;
  const nextKind: MemoryKind = patch.pinAsRule === true ? "rule" : existing.item.kind;
  const nextSource = patch.pinAsRule === true ? "owner" : existing.item.source;
  const nextStatus: MemoryStatus =
    patch.status === "active" || patch.status === "superseded"
      ? patch.status
      : existing.item.status;
  const nextSupersededBy = nextStatus === "active" ? null : existing.item.supersededBy;
  const row = stmt(
    db,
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
    db,
    updated.id,
    existing.keywords,
    updated.summary,
    updated.detail,
    existing.relPath,
  );
  return updated;
}

export function deleteOwnerMemoryItem(
  db: DatabaseSync,
  memoryId: string,
):
  | { ok: true; item: MemoryItem; restoredIds: string[]; tombstoneFingerprint: string }
  | { ok: false; code: "memory_not_found" } {
  const existing = getMemoryItemById(db, memoryId);
  if (!existing) return { ok: false, code: "memory_not_found" };
  const ts = nowIso();
  const tombstoneFingerprint = recordMemoryTombstone(db, {
    scope: existing.scope,
    topicId: existing.topicId,
    summary: existing.summary,
    detail: existing.detail,
  });
  const restoredIds = stmt(db, "SELECT id FROM memory_items WHERE superseded_by = ?")
    .all(memoryId)
    .map((r) => String(r.id));
  stmt(
    db,
    "UPDATE memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE superseded_by = ?",
  ).run(ts, memoryId);
  stmt(db, "DELETE FROM memory_items WHERE id = ?").run(memoryId);
  deleteMemoryFtsRow(db, memoryId);
  return { ok: true, item: existing, restoredIds, tombstoneFingerprint };
}

function setMemoryDirtyReason(
  db: DatabaseSync,
  memoryId: string,
  dirtyReason: MemoryDirtyReason | null,
): void {
  stmt(db, "UPDATE memory_items SET dirty_reason = ? WHERE id = ?").run(dirtyReason, memoryId);
}

function incrementMemoryAppearances(db: DatabaseSync, memoryIds: readonly string[]): void {
  if (memoryIds.length === 0) return;
  const s = stmt(db, "UPDATE memory_items SET appearances = appearances + 1 WHERE id = ?");
  for (const id of new Set(memoryIds)) {
    s.run(id);
  }
}

function incrementMemoryHitCount(db: DatabaseSync, memoryId: string): void {
  stmt(db, "UPDATE memory_items SET hit_count = hit_count + 1 WHERE id = ?").run(memoryId);
}

export function listActiveRulesForPrompt(db: DatabaseSync, topicId?: string | null) {
  const globalRules = stmt(
    db,
    "SELECT * FROM memory_items WHERE scope = 'global' AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 30",
  )
    .all()
    .map(memoryItemFromRow);
  const topicRules = topicId
    ? stmt(
        db,
        "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 30",
      )
        .all(topicId)
        .map(memoryItemFromRow)
    : [];
  return { globalRules, topicRules };
}

function listActiveTopicExperienceRecords(
  db: DatabaseSync,
  topicId: string,
  limit = 120,
): StoredMemoryRecord[] {
  return stmt(
    db,
    "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' ORDER BY hit_count DESC, updated_at DESC, rowid DESC LIMIT ?",
  )
    .all(topicId, limit)
    .map(storedMemoryRecordFromRow);
}

function listAllActiveRecordsForCompaction(
  db: DatabaseSync,
  topicId: string,
): StoredMemoryRecord[] {
  return stmt(
    db,
    "SELECT * FROM memory_items WHERE (scope = 'global' OR topic_id = ?) AND status = 'active' ORDER BY kind ASC, updated_at DESC, rowid DESC LIMIT 300",
  )
    .all(topicId)
    .map(storedMemoryRecordFromRow);
}

function countDirtyTopicExperiences(db: DatabaseSync, topicId: string): number {
  const row = stmt(
    db,
    "SELECT count(*) AS cnt FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' AND dirty_reason IS NOT NULL",
  ).get(topicId);
  return Number(row?.cnt ?? 0);
}

function capturePriorRecordSnapshot(
  db: DatabaseSync,
  id: string,
  map: Map<string, MemoryCompactionPriorRecord>,
): void {
  if (map.has(id)) return;
  const rec = getStoredMemoryRecordById(db, id);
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

function applyCompactionBatchMutations(
  db: DatabaseSync,
  input: {
    readonly topicId: string;
    readonly accepted: readonly SanitizedCompactionCandidate[];
    readonly dirtyActions: readonly DirtyMemoryReauditDecision[];
  },
): {
  readonly createdItems: MemoryItem[];
  readonly priorRecords: MemoryCompactionPriorRecord[];
} {
  const ts = nowIso();
  const priorMap = new Map<string, MemoryCompactionPriorRecord>();
  const createdItems: MemoryItem[] = [];

  for (const cand of input.accepted) {
    for (const sid of cand.supersedesIds) {
      capturePriorRecordSnapshot(db, sid, priorMap);
    }
    const created = insertMemoryRow(
      db,
      memoryItemSchema.parse({
        id: randomUUID(),
        scope: "topic",
        topicId: input.topicId,
        kind: "experience",
        summary: cand.summary,
        detail: cand.detail,
        source: "agent_inferred",
        checkpointId: null,
        originMessageId: cand.originMessageId,
        status: "active",
        supersededBy: null,
        createdAt: ts,
        updatedAt: ts,
      }),
      {
        keywords: cand.keywords,
        relPath: cand.relPath,
        fileSha256: cand.fileSha256,
      },
    );
    createdItems.push(created);

    for (const sid of cand.supersedesIds) {
      if (!priorMap.has(sid)) continue;
      stmt(
        db,
        "UPDATE memory_items SET status = 'superseded', superseded_by = ?, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
      ).run(created.id, ts, sid);
    }
  }

  for (const act of input.dirtyActions) {
    if (act.action === "superseded_by_candidate") continue;
    capturePriorRecordSnapshot(db, act.id, priorMap);
    if (!priorMap.has(act.id)) continue;
    if (act.action === "archive_missing") {
      stmt(
        db,
        "UPDATE memory_items SET status = 'superseded', superseded_by = NULL, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
      ).run(ts, act.id);
    } else if (act.action === "refresh_sha256") {
      stmt(
        db,
        "UPDATE memory_items SET file_sha256 = ?, dirty_reason = NULL, updated_at = ? WHERE id = ? AND kind = 'experience'",
      ).run(act.nextSha256, ts, act.id);
    }
  }

  return { createdItems, priorRecords: [...priorMap.values()] };
}

function rollbackCompactionBatchMutations(
  db: DatabaseSync,
  input: {
    readonly createdIds: readonly string[];
    readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  },
): { readonly deletedCount: number; readonly restoredIds: string[] } {
  const restoredIds: string[] = [];
  for (const prior of input.priorRecords) {
    const res = stmt(
      db,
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
      const restored = getStoredMemoryRecordById(db, prior.id);
      if (restored) {
        syncMemoryFtsRow(
          db,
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
      db,
      "UPDATE memory_items SET status = 'active', superseded_by = NULL WHERE superseded_by = ?",
    ).run(createdId);
    const del = stmt(db, "DELETE FROM memory_items WHERE id = ?").run(createdId);
    deleteMemoryFtsRow(db, createdId);
    deletedCount += Number(del.changes);
  }

  return { deletedCount, restoredIds };
}

export const MemoryRecordOps = Object.freeze({
  getRecordById: getStoredMemoryRecordById,
  queryFtsCandidates: queryFtsMemoryCandidates,
  setDirtyReason: setMemoryDirtyReason,
  incrementAppearances: incrementMemoryAppearances,
  incrementHitCount: incrementMemoryHitCount,
  listActiveTopicExperiences: listActiveTopicExperienceRecords,
  listAllActiveForCompaction: listAllActiveRecordsForCompaction,
  countDirtyTopicExperiences,
  applyCompactionBatchMutations,
  rollbackCompactionBatchMutations,
});

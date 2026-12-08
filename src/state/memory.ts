import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  canonicalLawKey,
  encodeLawRule,
  type LawSpec,
  MAX_MEMORY_DETAIL_CHARS,
  MAX_MEMORY_SUMMARY_CHARS,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  type MemorySummaryItem,
  memoryItemSchema,
  memorySummaryItemSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

type Row = Record<string, SQLOutputValue>;
const nowIso = () => new Date().toISOString();

export function deriveMemorySummary(text: string): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? text.trim();
  const normalized = firstLine.replace(/\s+/g, " ").trim() || "项目背景";
  const chars = [...normalized];
  if (chars.length <= MAX_MEMORY_SUMMARY_CHARS) return normalized;
  return `${chars.slice(0, MAX_MEMORY_SUMMARY_CHARS - 1).join("")}…`;
}

function clampDetail(text: string): string {
  const chars = [...text];
  if (chars.length <= MAX_MEMORY_DETAIL_CHARS) return text;
  return chars.slice(0, MAX_MEMORY_DETAIL_CHARS).join("");
}

function rowToMemoryItem(row: Row): MemoryItem {
  return memoryItemSchema.parse({
    id: row.id,
    scope: row.scope,
    topicId: row.topic_id ?? null,
    kind: row.kind,
    summary: decodeText(row.summary),
    detail: decodeText(row.detail),
    source: row.source,
    checkpointId: row.checkpoint_id ?? null,
    originMessageId: row.origin_message_id ?? null,
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toSummaryItem(item: MemoryItem): MemorySummaryItem {
  return memorySummaryItemSchema.parse({
    id: item.id,
    scope: item.scope,
    topicId: item.topicId,
    kind: item.kind,
    summary: item.summary,
    source: item.source,
    status: item.status,
    checkpointId: item.checkpointId,
    updatedAt: item.updatedAt,
  });
}

export function syncMemoryFtsRow(
  db: DatabaseSync,
  memoryId: string,
  summary: string,
  detail: string,
): void {
  db.prepare("DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
  db.prepare("INSERT INTO memory_items_fts (memory_id, summary, detail) VALUES (?, ?, ?)").run(
    memoryId,
    summary,
    detail,
  );
}

export function deleteMemoryFtsRow(db: DatabaseSync, memoryId: string): void {
  db.prepare("DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
}

function escapeLikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

export function migrateTopicMemoryDocIfNeeded(
  db: DatabaseSync,
  input: { topicId: string; memoryDoc: string; createdAt?: string },
): MemoryItem | null {
  const cleaned = input.memoryDoc.trim();
  if (!cleaned) return null;
  const existingCount = Number(
    db.prepare("SELECT count(*) AS cnt FROM memory_items WHERE topic_id = ?").get(input.topicId)
      ?.cnt ?? 0,
  );
  if (existingCount > 0) return null;
  const ts = input.createdAt ?? nowIso();
  const item = memoryItemSchema.parse({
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
  });
  db.prepare(
    `INSERT INTO memory_items (
       id, scope, topic_id, kind, summary, detail, source,
       checkpoint_id, origin_message_id, status, superseded_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
  ).run(
    item.id,
    item.scope,
    item.topicId,
    item.kind,
    encodeText(item.summary),
    encodeText(item.detail),
    item.source,
    item.status,
    item.createdAt,
    item.updatedAt,
  );
  syncMemoryFtsRow(db, item.id, item.summary, item.detail);
  return item;
}

export function getMemoryItemById(db: DatabaseSync, id: string): MemoryItem | null {
  const row = db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
  return row ? rowToMemoryItem(row) : null;
}

export function listMemoryItems(
  db: DatabaseSync,
  filter?: {
    scope?: MemoryScope | "all";
    topicId?: string;
    kind?: MemoryKind | "all";
    status?: MemoryStatus | "all";
    q?: string;
    limit?: number;
  },
): MemoryItem[] {
  const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
  const query = filter?.q?.trim() ?? "";
  const conditions: string[] = [];
  const params: SQLOutputValue[] = [];

  if (filter?.scope && filter.scope !== "all") {
    conditions.push("m.scope = ?");
    params.push(filter.scope);
  }
  if (filter?.topicId) {
    if (filter.scope === "all" || !filter.scope) {
      conditions.push("(m.scope = 'global' OR m.topic_id = ?)");
      params.push(filter.topicId);
    } else {
      conditions.push("m.topic_id = ?");
      params.push(filter.topicId);
    }
  }
  if (filter?.kind && filter.kind !== "all") {
    conditions.push("m.kind = ?");
    params.push(filter.kind);
  }
  if (filter?.status && filter.status !== "all") {
    conditions.push("m.status = ?");
    params.push(filter.status);
  }

  if (!query) {
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT m.* FROM memory_items m ${whereSql} ORDER BY m.kind ASC, m.updated_at DESC, m.rowid DESC LIMIT ?`,
      )
      .all(...params, limit);
    return rows.map(rowToMemoryItem);
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  const useFtsMatch = tokens.length > 0 && tokens.every((tok) => [...tok].length >= 3);

  if (useFtsMatch) {
    const ftsQuery = tokens.map(escapeFtsPhrase).join(" AND ");
    const whereSql = ["memory_items_fts MATCH ?", ...conditions].join(" AND ");
    const rows = db
      .prepare(
        `SELECT m.*
         FROM memory_items_fts f
         JOIN memory_items m ON m.id = f.memory_id
         WHERE ${whereSql}
         ORDER BY bm25(memory_items_fts), m.updated_at DESC
         LIMIT ?`,
      )
      .all(ftsQuery, ...params, limit);
    return rows.map(rowToMemoryItem);
  }

  for (const tok of tokens) {
    const pat = escapeLikePattern(tok);
    conditions.push("(f.summary LIKE ? ESCAPE '\\' OR f.detail LIKE ? ESCAPE '\\')");
    params.push(pat, pat);
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT m.*
       FROM memory_items_fts f
       JOIN memory_items m ON m.id = f.memory_id
       ${whereSql}
       ORDER BY m.updated_at DESC, m.rowid DESC
       LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map(rowToMemoryItem);
}

export function searchMemoryItems(
  db: DatabaseSync,
  input: {
    query: string;
    scope?: "all" | "global" | "topic";
    topicId?: string;
    actorRole: "secretary" | "standalone" | "worker";
    actorTopicId?: string;
    includeSuperseded?: boolean;
    limit?: number;
  },
):
  | { ok: true; items: MemorySummaryItem[] }
  | { ok: false; code: "cross_topic_denied" | "invalid_request" } {
  const scope = input.scope ?? "all";
  let effectiveTopicId = input.topicId;

  if (input.actorRole === "worker") {
    if (!input.actorTopicId) return { ok: false, code: "cross_topic_denied" };
    if (input.topicId && input.topicId !== input.actorTopicId) {
      return { ok: false, code: "cross_topic_denied" };
    }
    if (scope !== "global") {
      effectiveTopicId = input.actorTopicId;
    }
  } else if (scope === "topic" && input.topicId) {
    effectiveTopicId = input.topicId;
  }

  const items = listMemoryItems(db, {
    scope: scope === "all" && input.actorRole === "worker" ? "all" : scope,
    ...(effectiveTopicId && scope !== "global" ? { topicId: effectiveTopicId } : {}),
    status: input.includeSuperseded ? "all" : "active",
    q: input.query,
    limit: Math.min(20, Math.max(1, input.limit ?? 10)),
  });

  const filtered =
    input.actorRole === "worker"
      ? items.filter((item) => item.scope === "global" || item.topicId === input.actorTopicId)
      : items;
  return { ok: true, items: filtered.map(toSummaryItem) };
}

export function readMemoryItemForActor(
  db: DatabaseSync,
  input: { id: string; actorTopicId?: string },
): { ok: true; item: MemoryItem } | { ok: false; code: "memory_not_found" | "cross_topic_denied" } {
  const item = getMemoryItemById(db, input.id);
  if (!item) return { ok: false, code: "memory_not_found" };
  if (
    item.scope === "topic" &&
    input.actorTopicId !== undefined &&
    item.topicId !== input.actorTopicId
  ) {
    return { ok: false, code: "cross_topic_denied" };
  }
  return { ok: true, item };
}

export function upsertAgentMemoryItem(
  db: DatabaseSync,
  input: {
    summary: string;
    detail: string;
    scope?: MemoryScope;
    topicId?: string;
    actorRole: "secretary" | "standalone" | "worker";
    actorTopicId?: string;
    originMessageId?: string | null;
    supersedesId?: string;
  },
):
  | { ok: true; item: MemoryItem; supersededItem: MemoryItem | null }
  | {
      ok: false;
      code:
        | "scope_forbidden"
        | "topic_not_found"
        | "memory_not_found"
        | "owner_rule_immutable"
        | "already_superseded";
    } {
  const requestedScope = input.scope ?? (input.topicId || input.actorTopicId ? "topic" : "global");

  if (input.actorRole === "worker") {
    if (!input.actorTopicId || requestedScope === "global") {
      return { ok: false, code: "scope_forbidden" };
    }
    if (input.topicId && input.topicId !== input.actorTopicId) {
      return { ok: false, code: "scope_forbidden" };
    }
  }

  const targetTopicId =
    requestedScope === "global" ? null : (input.topicId ?? input.actorTopicId ?? null);
  if (requestedScope === "topic") {
    if (!targetTopicId) return { ok: false, code: "topic_not_found" };
    const topicExists = db.prepare("SELECT id FROM topics WHERE id = ?").get(targetTopicId);
    if (!topicExists) return { ok: false, code: "topic_not_found" };
  }

  let supersededTarget: MemoryItem | null = null;
  if (input.supersedesId) {
    supersededTarget = getMemoryItemById(db, input.supersedesId);
    if (!supersededTarget) return { ok: false, code: "memory_not_found" };
    if (supersededTarget.kind === "rule") {
      return { ok: false, code: "owner_rule_immutable" };
    }
    if (
      input.actorRole === "worker" &&
      (supersededTarget.scope !== "topic" || supersededTarget.topicId !== input.actorTopicId)
    ) {
      return { ok: false, code: "scope_forbidden" };
    }
    if (supersededTarget.status === "superseded") {
      return { ok: false, code: "already_superseded" };
    }
  }

  const ts = nowIso();
  const created = memoryItemSchema.parse({
    id: randomUUID(),
    scope: requestedScope,
    topicId: targetTopicId,
    kind: "experience",
    summary: deriveMemorySummary(input.summary),
    detail: clampDetail(input.detail),
    source: "agent_inferred",
    checkpointId: null,
    originMessageId: input.originMessageId ?? null,
    status: "active",
    supersededBy: null,
    createdAt: ts,
    updatedAt: ts,
  });

  db.prepare(
    `INSERT INTO memory_items (
       id, scope, topic_id, kind, summary, detail, source,
       checkpoint_id, origin_message_id, status, superseded_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)`,
  ).run(
    created.id,
    created.scope,
    created.topicId,
    created.kind,
    encodeText(created.summary),
    encodeText(created.detail),
    created.source,
    created.originMessageId,
    created.status,
    created.createdAt,
    created.updatedAt,
  );
  syncMemoryFtsRow(db, created.id, created.summary, created.detail);

  if (supersededTarget) {
    db.prepare(
      "UPDATE memory_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?",
    ).run(created.id, ts, supersededTarget.id);
    supersededTarget = getMemoryItemById(db, supersededTarget.id);
  }

  return { ok: true, item: created, supersededItem: supersededTarget };
}

export function bindMemoriesToCheckpoint(
  db: DatabaseSync,
  memoryIds: readonly string[],
  checkpointId: string,
): number {
  let bound = 0;
  const ts = nowIso();
  const stmt = db.prepare("UPDATE memory_items SET checkpoint_id = ?, updated_at = ? WHERE id = ?");
  for (const memoryId of memoryIds) {
    const info = stmt.run(checkpointId, ts, memoryId);
    if (info.changes > 0) bound += 1;
  }
  return bound;
}

export function createOwnerMemoryItem(
  db: DatabaseSync,
  input: {
    scope: MemoryScope;
    topicId?: string | null;
    kind: MemoryKind;
    summary: string;
    detail: string;
    checkpointId?: string | null;
    originMessageId?: string | null;
  },
): { ok: true; item: MemoryItem } | { ok: false; code: "topic_not_found" } {
  const topicId = input.scope === "global" ? null : (input.topicId ?? null);
  if (topicId) {
    const topicExists = db.prepare("SELECT id FROM topics WHERE id = ?").get(topicId);
    if (!topicExists) return { ok: false, code: "topic_not_found" };
  }
  const ts = nowIso();
  const created = memoryItemSchema.parse({
    id: randomUUID(),
    scope: input.scope,
    topicId,
    kind: input.kind,
    summary: deriveMemorySummary(input.summary),
    detail: clampDetail(input.detail),
    source: "owner",
    checkpointId: input.checkpointId ?? null,
    originMessageId: input.originMessageId ?? null,
    status: "active",
    supersededBy: null,
    createdAt: ts,
    updatedAt: ts,
  });
  db.prepare(
    `INSERT INTO memory_items (
       id, scope, topic_id, kind, summary, detail, source,
       checkpoint_id, origin_message_id, status, superseded_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    created.id,
    created.scope,
    created.topicId,
    created.kind,
    encodeText(created.summary),
    encodeText(created.detail),
    created.source,
    created.checkpointId,
    created.originMessageId,
    created.status,
    created.createdAt,
    created.updatedAt,
  );
  syncMemoryFtsRow(db, created.id, created.summary, created.detail);
  return { ok: true, item: created };
}

export function updateOwnerMemoryItem(
  db: DatabaseSync,
  memoryId: string,
  patch: {
    summary?: string;
    detail?: string;
    pinAsRule?: boolean;
    status?: MemoryStatus;
  },
): MemoryItem | null {
  const existing = getMemoryItemById(db, memoryId);
  if (!existing) return null;
  const ts = nowIso();
  const nextSummary =
    patch.summary !== undefined ? deriveMemorySummary(patch.summary) : existing.summary;
  const nextDetail = patch.detail !== undefined ? clampDetail(patch.detail) : existing.detail;
  const nextKind: MemoryKind = patch.pinAsRule === true ? "rule" : existing.kind;
  const nextSource = patch.pinAsRule === true ? "owner" : existing.source;
  const nextStatus: MemoryStatus = patch.status ?? existing.status;
  const nextSupersededBy = nextStatus === "active" ? null : existing.supersededBy;

  const row = db
    .prepare(
      `UPDATE memory_items
       SET kind = ?, summary = ?, detail = ?, source = ?, status = ?, superseded_by = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    )
    .get(
      nextKind,
      encodeText(nextSummary),
      encodeText(nextDetail),
      nextSource,
      nextStatus,
      nextSupersededBy,
      ts,
      memoryId,
    );
  const updated = row ? rowToMemoryItem(row) : existing;
  syncMemoryFtsRow(db, updated.id, updated.summary, updated.detail);
  return updated;
}

export function deleteOwnerMemoryItem(
  db: DatabaseSync,
  memoryId: string,
): { ok: true; item: MemoryItem; restoredIds: string[] } | { ok: false; code: "memory_not_found" } {
  const existing = getMemoryItemById(db, memoryId);
  if (!existing) return { ok: false, code: "memory_not_found" };
  const ts = nowIso();
  const restoredRows = db
    .prepare("SELECT id FROM memory_items WHERE superseded_by = ?")
    .all(memoryId);
  const restoredIds = restoredRows.map((row) => String(row.id));

  db.prepare(
    "UPDATE memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE superseded_by = ?",
  ).run(ts, memoryId);
  db.prepare("DELETE FROM memory_items WHERE id = ?").run(memoryId);
  deleteMemoryFtsRow(db, memoryId);
  return { ok: true, item: existing, restoredIds };
}

export function listActiveRulesForPrompt(
  db: DatabaseSync,
  topicId?: string | null,
): { globalRules: MemoryItem[]; topicRules: MemoryItem[] } {
  const globalRules = db
    .prepare(
      "SELECT * FROM memory_items WHERE scope = 'global' AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 20",
    )
    .all()
    .map(rowToMemoryItem);
  const topicRules = topicId
    ? db
        .prepare(
          "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 20",
        )
        .all(topicId)
        .map(rowToMemoryItem)
    : [];
  return { globalRules, topicRules };
}

export function listActiveExperienceIndexForPrompt(
  db: DatabaseSync,
  topicId: string,
  limit = 12,
): MemorySummaryItem[] {
  return db
    .prepare(
      "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT ?",
    )
    .all(topicId, limit)
    .map(rowToMemoryItem)
    .map(toSummaryItem);
}

export function upsertCompiledLawMemories(
  db: DatabaseSync,
  input: { topicId: string; specs: readonly LawSpec[]; checkpointId?: string | null },
): MemoryItem[] {
  if (input.specs.length === 0) return [];
  const existing = listActiveRulesForPrompt(db, input.topicId).topicRules;
  const existingKeys = new Set<string>();
  for (const item of existing) {
    try {
      const parsed = JSON.parse(item.detail) as Partial<LawSpec>;
      if (parsed.family && parsed.scope && parsed.pattern) {
        existingKeys.add(
          canonicalLawKey({
            family: parsed.family,
            scope: parsed.scope,
            pattern: parsed.pattern,
          }),
        );
      }
    } catch {
      // ignore non-JSON rules
    }
  }
  const inserted: MemoryItem[] = [];
  const ts = nowIso();
  for (const spec of input.specs) {
    const key = canonicalLawKey(spec);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const encoded = encodeLawRule(spec);
    const item = memoryItemSchema.parse({
      id: randomUUID(),
      scope: "topic",
      topicId: input.topicId,
      kind: "rule",
      summary: encoded.summary,
      detail: encoded.detail,
      source: "owner",
      checkpointId: input.checkpointId ?? null,
      originMessageId: null,
      status: "active",
      supersededBy: null,
      createdAt: ts,
      updatedAt: ts,
    });
    db.prepare(
      `INSERT INTO memory_items (
         id, scope, topic_id, kind, summary, detail, source,
         checkpoint_id, origin_message_id, status, superseded_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
    ).run(
      item.id,
      item.scope,
      item.topicId,
      item.kind,
      encodeText(item.summary),
      encodeText(item.detail),
      item.source,
      item.checkpointId,
      item.status,
      item.createdAt,
      item.updatedAt,
    );
    syncMemoryFtsRow(db, item.id, item.summary, item.detail);
    inserted.push(item);
  }
  return inserted;
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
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
import { memoryItemFromRow } from "./row-mappers.js";
import { SnapshotStore } from "./snapshot-store.js";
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

const clampDetail = (text: string): string => {
  const chars = [...text];
  return chars.length <= MAX_MEMORY_DETAIL_CHARS
    ? text
    : chars.slice(0, MAX_MEMORY_DETAIL_CHARS).join("");
};

const toSummaryItem = (item: MemoryItem): MemorySummaryItem =>
  memorySummaryItemSchema.parse({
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

function syncMemoryFtsRow(
  db: DatabaseSync,
  memoryId: string,
  summary: string,
  detail: string,
): void {
  stmt(db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
  stmt(db, "INSERT INTO memory_items_fts (memory_id, summary, detail) VALUES (?, ?, ?)").run(
    memoryId,
    summary,
    detail,
  );
}

function deleteMemoryFtsRow(db: DatabaseSync, memoryId: string): void {
  stmt(db, "DELETE FROM memory_items_fts WHERE memory_id = ?").run(memoryId);
}

function insertMemoryRow(db: DatabaseSync, item: MemoryItem): MemoryItem {
  stmt(
    db,
    `INSERT INTO memory_items (
       id, scope, topic_id, kind, summary, detail, source,
       checkpoint_id, origin_message_id, status, superseded_by,
       snapshot_id, supersedes_target_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    item.id,
    item.scope,
    item.topicId,
    item.kind,
    encodeText(item.summary),
    encodeText(item.detail),
    item.source,
    item.checkpointId,
    item.originMessageId,
    item.status,
    item.snapshotId,
    item.supersedesTargetId,
    item.createdAt,
    item.updatedAt,
  );
  syncMemoryFtsRow(db, item.id, item.summary, item.detail);
  return item;
}

const escapeLike = (term: string) => `%${term.replace(/[\\%_]/g, "\\$&")}%`;
const escapeFtsPhrase = (term: string) => `"${term.replaceAll('"', '""')}"`;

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

interface ListMemoryFilter {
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

  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((tok) => [...tok].length >= 3)) {
    const ftsQuery = tokens.map(escapeFtsPhrase).join(" AND ");
    const whereSql = ["memory_items_fts MATCH ?", ...conditions].join(" AND ");
    return stmt(
      db,
      `SELECT m.* FROM memory_items_fts f JOIN memory_items m ON m.id = f.memory_id
       WHERE ${whereSql} ORDER BY bm25(memory_items_fts), m.updated_at DESC LIMIT ?`,
    )
      .all(ftsQuery, ...params, limit)
      .map(memoryItemFromRow);
  }

  for (const tok of tokens) {
    const pat = escapeLike(tok);
    conditions.push("(f.summary LIKE ? ESCAPE '\\' OR f.detail LIKE ? ESCAPE '\\')");
    params.push(pat, pat);
  }
  const whereSql = `WHERE ${conditions.join(" AND ")}`;
  return stmt(
    db,
    `SELECT m.* FROM memory_items_fts f JOIN memory_items m ON m.id = f.memory_id
     ${whereSql} ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`,
  )
    .all(...params, limit)
    .map(memoryItemFromRow);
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
  const items = listMemoryItems(db, {
    scope,
    ...(effectiveTopicId && scope !== "global" ? { topicId: effectiveTopicId } : {}),
    status: input.includeSuperseded ? "all" : "active",
    q: input.query,
    limit: Math.min(20, Math.max(1, input.limit ?? 10)),
  });
  const filtered =
    input.actorRole !== "secretary"
      ? items.filter((item) => item.scope === "global" || item.topicId === input.actorTopicId)
      : items;
  return { ok: true, items: filtered.map(toSummaryItem) };
}

export function readMemoryItemForActor(
  db: DatabaseSync,
  input: { id: string; actorTopicId?: string },
): { ok: true; item: MemoryItem } | { ok: false; code: "memory_not_found" | "cross_topic_denied" } {
  const item = getMemoryItemById(db, input.id);
  if (!item || item.status === "staged" || item.status === "dropped") {
    return { ok: false, code: "memory_not_found" };
  }
  if (
    item.scope === "topic" &&
    input.actorTopicId !== undefined &&
    item.topicId !== input.actorTopicId
  ) {
    return { ok: false, code: "cross_topic_denied" };
  }
  return { ok: true, item };
}

function resolveSupersedesTarget(
  db: DatabaseSync,
  supersedesId: string,
  actorRole: "secretary" | "coworker" | "subagent",
  actorTopicId?: string,
  snapshotId?: string | null,
):
  | { ok: true; item: MemoryItem }
  | {
      ok: false;
      code: "memory_not_found" | "owner_rule_immutable" | "scope_forbidden" | "already_superseded";
    } {
  const target = getMemoryItemById(db, supersedesId);
  if (!target || target.status === "dropped") return { ok: false, code: "memory_not_found" };
  if (target.status === "staged") {
    if (!snapshotId) return { ok: false, code: "memory_not_found" };
    const visibleSnapshots = new Set(
      SnapshotStore.listAncestorChain(db, snapshotId).map((s) => s.id),
    );
    if (!target.snapshotId || !visibleSnapshots.has(target.snapshotId)) {
      return { ok: false, code: "memory_not_found" };
    }
  }
  if (target.kind === "rule") return { ok: false, code: "owner_rule_immutable" };
  if (actorRole !== "secretary" && (target.scope !== "topic" || target.topicId !== actorTopicId)) {
    return { ok: false, code: "scope_forbidden" };
  }
  if (target.status === "superseded") return { ok: false, code: "already_superseded" };
  return { ok: true, item: target };
}

function resolveAgentMemoryScope(
  db: DatabaseSync,
  input: {
    scope?: MemoryScope;
    topicId?: string;
    actorRole: "secretary" | "coworker" | "subagent";
    actorTopicId?: string;
  },
):
  | { ok: true; scope: MemoryScope; topicId: string | null }
  | { ok: false; code: "scope_forbidden" | "topic_not_found" } {
  const requestedScope = input.scope ?? (input.topicId || input.actorTopicId ? "topic" : "global");
  if (input.actorRole !== "secretary") {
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
    if (!targetTopicId || !stmt(db, "SELECT id FROM topics WHERE id = ?").get(targetTopicId)) {
      return { ok: false, code: "topic_not_found" };
    }
  }
  return { ok: true, scope: requestedScope, topicId: targetTopicId };
}

export function upsertAgentMemoryItem(
  db: DatabaseSync,
  input: {
    summary: string;
    detail: string;
    scope?: MemoryScope;
    topicId?: string;
    actorRole: "secretary" | "coworker" | "subagent";
    actorTopicId?: string;
    originMessageId?: string | null;
    supersedesId?: string;
    snapshotId?: string | null;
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
  const scopeRes = resolveAgentMemoryScope(db, input);
  if (!scopeRes.ok) return scopeRes;
  const snapshotId = input.snapshotId?.trim() || null;
  let supersededTarget: MemoryItem | null = null;
  if (input.supersedesId) {
    const targetRes = resolveSupersedesTarget(
      db,
      input.supersedesId,
      input.actorRole,
      input.actorTopicId,
      snapshotId,
    );
    if (!targetRes.ok) return targetRes;
    supersededTarget = targetRes.item;
  }
  const ts = nowIso();
  const isStaged = snapshotId !== null;
  const created = insertMemoryRow(
    db,
    memoryItemSchema.parse({
      id: randomUUID(),
      scope: scopeRes.scope,
      topicId: scopeRes.topicId,
      kind: "experience",
      summary: deriveMemorySummary(input.summary),
      detail: clampDetail(input.detail),
      source: "agent_inferred",
      checkpointId: null,
      originMessageId: input.originMessageId ?? null,
      status: isStaged ? "staged" : "active",
      supersededBy: null,
      snapshotId,
      supersedesTargetId: isStaged ? (supersededTarget?.id ?? null) : null,
      createdAt: ts,
      updatedAt: ts,
    }),
  );
  if (supersededTarget && !isStaged) {
    stmt(
      db,
      "UPDATE memory_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?",
    ).run(created.id, ts, supersededTarget.id);
    supersededTarget = getMemoryItemById(db, supersededTarget.id);
  }
  return { ok: true, item: created, supersededItem: isStaged ? null : supersededTarget };
}

export function bindMemoriesToCheckpoint(
  db: DatabaseSync,
  memoryIds: readonly string[],
  checkpointId: string,
): number {
  let bound = 0;
  const ts = nowIso();
  const s = stmt(db, "UPDATE memory_items SET checkpoint_id = ?, updated_at = ? WHERE id = ?");
  for (const memoryId of memoryIds) {
    if (Number(s.run(checkpointId, ts, memoryId).changes) > 0) bound += 1;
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
  if (topicId && !stmt(db, "SELECT id FROM topics WHERE id = ?").get(topicId)) {
    return { ok: false, code: "topic_not_found" };
  }
  const ts = nowIso();
  const created = insertMemoryRow(
    db,
    memoryItemSchema.parse({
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
    }),
  );
  return { ok: true, item: created };
}

export function updateOwnerMemoryItem(
  db: DatabaseSync,
  memoryId: string,
  patch: { summary?: string; detail?: string; pinAsRule?: boolean; status?: MemoryStatus },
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
  const updated = row ? memoryItemFromRow(row) : existing;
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
  const restoredIds = stmt(db, "SELECT id FROM memory_items WHERE superseded_by = ?")
    .all(memoryId)
    .map((r) => String(r.id));
  stmt(
    db,
    "UPDATE memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE superseded_by = ?",
  ).run(ts, memoryId);
  stmt(db, "DELETE FROM memory_items WHERE id = ?").run(memoryId);
  deleteMemoryFtsRow(db, memoryId);
  return { ok: true, item: existing, restoredIds };
}

export function revertAgentMemoryItem(
  db: DatabaseSync,
  memoryId: string,
  options?: { doNotRestoreIds?: ReadonlySet<string>; cutoffCreatedAt?: string },
): { ok: true; item: MemoryItem; restoredIds: string[] } | { ok: false; code: "memory_not_found" } {
  const existing = getMemoryItemById(db, memoryId);
  if (existing?.source !== "agent_inferred" || existing.kind === "rule") {
    return { ok: false, code: "memory_not_found" };
  }
  const ts = nowIso();
  const prevRows = stmt(db, "SELECT id, created_at FROM memory_items WHERE superseded_by = ?").all(
    memoryId,
  );
  const restoredIds: string[] = [];
  for (const row of prevRows) {
    const prevId = String(row.id);
    const prevCreatedAt = String(row.created_at ?? "");
    const blockedBySet = Boolean(options?.doNotRestoreIds?.has(prevId));
    const blockedByCutoff = Boolean(
      options?.cutoffCreatedAt && prevCreatedAt >= options.cutoffCreatedAt,
    );
    if (blockedBySet || blockedByCutoff) {
      stmt(db, "UPDATE memory_items SET superseded_by = NULL, updated_at = ? WHERE id = ?").run(
        ts,
        prevId,
      );
      continue;
    }
    stmt(
      db,
      "UPDATE memory_items SET status = 'active', superseded_by = NULL, updated_at = ? WHERE id = ?",
    ).run(ts, prevId);
    restoredIds.push(prevId);
  }
  stmt(db, "UPDATE memory_items SET status = 'superseded', updated_at = ? WHERE id = ?").run(
    ts,
    memoryId,
  );
  const updated = getMemoryItemById(db, memoryId) ?? existing;
  syncMemoryFtsRow(db, updated.id, updated.summary, updated.detail);
  return { ok: true, item: updated, restoredIds };
}

export function listActiveRulesForPrompt(db: DatabaseSync, topicId?: string | null) {
  const globalRules = stmt(
    db,
    "SELECT * FROM memory_items WHERE scope = 'global' AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 20",
  )
    .all()
    .map(memoryItemFromRow);
  const topicRules = topicId
    ? stmt(
        db,
        "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'rule' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 20",
      )
        .all(topicId)
        .map(memoryItemFromRow)
    : [];
  return { globalRules, topicRules };
}

export function listActiveExperienceIndexForPrompt(
  db: DatabaseSync,
  topicId: string,
  limit = 12,
): MemorySummaryItem[] {
  return stmt(
    db,
    "SELECT * FROM memory_items WHERE scope = 'topic' AND topic_id = ? AND kind = 'experience' AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT ?",
  )
    .all(topicId, limit)
    .map(memoryItemFromRow)
    .map(toSummaryItem);
}

export function listAgentMemoriesAfterCheckpoint(
  db: DatabaseSync,
  topicId: string,
  afterCreatedAt: string,
  excludeCheckpointId: string,
): MemoryItem[] {
  return stmt(
    db,
    `SELECT * FROM memory_items
     WHERE scope = 'topic'
       AND topic_id = ?
       AND source = 'agent_inferred'
       AND kind <> 'rule'
       AND status = 'active'
       AND created_at >= ?
       AND (checkpoint_id IS NULL OR checkpoint_id <> ?)
     ORDER BY created_at DESC, rowid DESC`,
  )
    .all(topicId, afterCreatedAt, excludeCheckpointId)
    .map(memoryItemFromRow);
}

function promoteStagedSnapshotsInternal(
  db: DatabaseSync,
  snapshotIds: readonly string[],
  checkpointId: string | null = null,
): { promotedIds: string[]; supersededIds: string[] } {
  if (snapshotIds.length === 0) return { promotedIds: [], supersededIds: [] };
  const queryStmt = stmt(
    db,
    `SELECT id, supersedes_target_id, created_at, rowid FROM memory_items
     WHERE snapshot_id = ? AND status = 'staged'
     ORDER BY created_at ASC, rowid ASC`,
  );
  const stagedRows = snapshotIds
    .flatMap((sid) => queryStmt.all(sid))
    .sort(
      (a, b) =>
        String(a.created_at).localeCompare(String(b.created_at)) ||
        Number(a.rowid) - Number(b.rowid),
    );
  if (stagedRows.length === 0) return { promotedIds: [], supersededIds: [] };
  const ts = nowIso();
  const activateStmt = stmt(
    db,
    `UPDATE memory_items
     SET status = 'active', snapshot_id = NULL, checkpoint_id = COALESCE(checkpoint_id, ?), updated_at = ?
     WHERE id = ? AND status = 'staged'`,
  );
  const settleStmt = stmt(
    db,
    "UPDATE memory_items SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active'",
  );
  const promotedIds: string[] = [];
  const pendingSupersedes: Array<{ id: string; targetId: string }> = [];
  for (const row of stagedRows) {
    const id = String(row.id);
    if (Number(activateStmt.run(checkpointId, ts, id).changes) === 0) continue;
    promotedIds.push(id);
    if (row.supersedes_target_id) {
      pendingSupersedes.push({ id, targetId: String(row.supersedes_target_id) });
    }
  }
  const supersededIds: string[] = [];
  for (const pair of pendingSupersedes) {
    if (Number(settleStmt.run(pair.id, ts, pair.targetId).changes) > 0) {
      supersededIds.push(pair.targetId);
    }
  }
  return { promotedIds, supersededIds };
}

/** Snapshot-scoped memory lifecycle writes (same-file sole SQL writer of memory_items). */
export const SnapshotMemoryOps = Object.freeze({
  promoteForSnapshot(
    db: DatabaseSync,
    snapshotId: string,
    checkpointId: string | null = null,
  ): { promotedIds: string[]; supersededIds: string[] } {
    return promoteStagedSnapshotsInternal(db, [snapshotId], checkpointId);
  },

  promoteForSnapshots(
    db: DatabaseSync,
    snapshotIds: readonly string[],
    checkpointId: string | null = null,
  ): { promotedIds: string[]; supersededIds: string[] } {
    return promoteStagedSnapshotsInternal(db, snapshotIds, checkpointId);
  },

  reparentForSnapshot(db: DatabaseSync, childSnapshotId: string, parentSnapshotId: string): number {
    const res = stmt(
      db,
      "UPDATE memory_items SET snapshot_id = ?, updated_at = ? WHERE snapshot_id = ? AND status = 'staged'",
    ).run(parentSnapshotId, nowIso(), childSnapshotId);
    return Number(res.changes);
  },

  dropForSnapshots(db: DatabaseSync, snapshotIds: readonly string[]): number {
    if (snapshotIds.length === 0) return 0;
    const ts = nowIso();
    const dropStmt = stmt(
      db,
      "UPDATE memory_items SET status = 'dropped', snapshot_id = NULL, updated_at = ? WHERE snapshot_id = ? AND status = 'staged'",
    );
    let dropped = 0;
    for (const snapshotId of snapshotIds) {
      dropped += Number(dropStmt.run(ts, snapshotId).changes);
    }
    return dropped;
  },
});

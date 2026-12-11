import type { DatabaseSync } from "node:sqlite";
import {
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemorySummaryItem,
  memorySummaryItemSchema,
} from "../contracts/index.js";
import { listMemoryItems } from "./memory.js";
import { memoryItemFromRow } from "./row-mappers.js";
import { SnapshotStore } from "./snapshot-store.js";
import { stmt } from "./sql-primitives.js";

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

function collectAncestorStagedOverlay(
  db: DatabaseSync,
  snapshotId: string,
): { ancestorIdSet: Set<string>; stagedItems: MemoryItem[]; maskedIds: Set<string> } {
  const chain = SnapshotStore.listAncestorChain(db, snapshotId);
  const ancestorIdSet = new Set(chain.map((s) => s.id));
  const stagedItems: MemoryItem[] = [];
  const maskedIds = new Set<string>();
  const queryStmt = stmt(
    db,
    "SELECT * FROM memory_items WHERE snapshot_id = ? AND status = 'staged' ORDER BY updated_at DESC, rowid DESC",
  );
  for (const snap of chain) {
    for (const row of queryStmt.all(snap.id)) {
      const item = memoryItemFromRow(row);
      stagedItems.push(item);
      if (item.supersedesTargetId) maskedIds.add(item.supersedesTargetId);
    }
  }
  return { ancestorIdSet, stagedItems, maskedIds };
}

function matchesFilterAndQuery(
  item: MemoryItem,
  filter: {
    scope?: MemoryScope | "all";
    topicId?: string;
    kind?: MemoryKind | "all";
    tokens: readonly string[];
  },
): boolean {
  if (filter.scope && filter.scope !== "all" && item.scope !== filter.scope) return false;
  if (filter.topicId) {
    const allowGlobal = !filter.scope || filter.scope === "all";
    if (item.topicId !== filter.topicId && !(allowGlobal && item.scope === "global")) {
      return false;
    }
  }
  if (filter.kind && filter.kind !== "all" && item.kind !== filter.kind) return false;
  if (filter.tokens.length === 0) return true;
  const hay = `${item.summary}\n${item.detail}`.toLowerCase();
  return filter.tokens.every((tok) => hay.includes(tok));
}

/**
 * Read-only visibility view for a snapshot:
 * returns mainline `active` (optionally `superseded`) ∪ ancestor-chain `staged`,
 * masking out any row targeted by an ancestor `staged` row's `supersedesTargetId`.
 */
export function listVisibleMemoryItemsForSnapshot(
  db: DatabaseSync,
  input: {
    snapshotId: string;
    scope?: MemoryScope | "all";
    topicId?: string;
    kind?: MemoryKind | "all";
    includeSuperseded?: boolean;
    q?: string;
    limit?: number;
  },
): MemoryItem[] {
  const limit = Math.min(200, Math.max(1, input.limit ?? 100));
  const { stagedItems, maskedIds } = collectAncestorStagedOverlay(db, input.snapshotId);
  const tokens = (input.q?.trim() ?? "").toLowerCase().split(/\s+/).filter(Boolean);

  const mainline = listMemoryItems(db, {
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.topicId ? { topicId: input.topicId } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    status: input.includeSuperseded ? "all" : "active",
    ...(input.q ? { q: input.q } : {}),
    limit: 200,
  });

  const merged: MemoryItem[] = [];
  const seen = new Set<string>();
  const addIfVisible = (item: MemoryItem) => {
    if (seen.has(item.id)) return;
    if (!input.includeSuperseded && maskedIds.has(item.id)) return;
    seen.add(item.id);
    merged.push(item);
  };

  for (const item of stagedItems) {
    if (
      matchesFilterAndQuery(item, {
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.topicId ? { topicId: input.topicId } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        tokens,
      })
    ) {
      addIfVisible(item);
    }
  }
  for (const item of mainline) {
    addIfVisible(item);
  }

  merged.sort((a, b) => a.kind.localeCompare(b.kind) || b.updatedAt.localeCompare(a.updatedAt));
  return merged.slice(0, limit);
}

export function searchMemoryItemsForSnapshot(
  db: DatabaseSync,
  input: {
    snapshotId: string;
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
  }
  const items = listVisibleMemoryItemsForSnapshot(db, {
    snapshotId: input.snapshotId,
    scope,
    ...(effectiveTopicId && scope !== "global" ? { topicId: effectiveTopicId } : {}),
    ...(input.includeSuperseded ? { includeSuperseded: true } : {}),
    q: input.query,
    limit: Math.min(20, Math.max(1, input.limit ?? 10)),
  });
  const filtered =
    input.actorRole !== "secretary"
      ? items.filter((item) => item.scope === "global" || item.topicId === input.actorTopicId)
      : items;
  return { ok: true, items: filtered.map(toSummaryItem) };
}

export function readMemoryItemForSnapshot(
  db: DatabaseSync,
  input: { snapshotId: string; id: string; actorTopicId?: string },
): { ok: true; item: MemoryItem } | { ok: false; code: "memory_not_found" | "cross_topic_denied" } {
  const row = stmt(db, "SELECT * FROM memory_items WHERE id = ?").get(input.id);
  if (!row) return { ok: false, code: "memory_not_found" };
  const item = memoryItemFromRow(row);
  if (item.status === "dropped") return { ok: false, code: "memory_not_found" };
  const { ancestorIdSet, maskedIds } = collectAncestorStagedOverlay(db, input.snapshotId);
  if (item.status === "staged" && (!item.snapshotId || !ancestorIdSet.has(item.snapshotId))) {
    return { ok: false, code: "memory_not_found" };
  }
  if (maskedIds.has(item.id)) return { ok: false, code: "memory_not_found" };
  if (
    item.scope === "topic" &&
    input.actorTopicId !== undefined &&
    item.topicId !== input.actorTopicId
  ) {
    return { ok: false, code: "cross_topic_denied" };
  }
  return { ok: true, item };
}

export function listVisibleExperienceIndexForSnapshot(
  db: DatabaseSync,
  topicId: string,
  snapshotId: string,
  limit = 12,
): MemorySummaryItem[] {
  const items = listVisibleMemoryItemsForSnapshot(db, {
    snapshotId,
    scope: "topic",
    topicId,
    kind: "experience",
    limit,
  });
  return items.map(toSummaryItem);
}

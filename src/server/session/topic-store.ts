import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CAPABILITY_PACK_IDS, type CapabilityPackId } from "../../shared/agent-primitives.js";
import {
  type AttentionItem,
  type AttentionItemStatus,
  type AttentionItemType,
  attentionItemSchema,
} from "../../shared/attention-protocol.js";
import { type Topic, topicSchema } from "../../shared/session-protocol.js";
import { encodeText, nowIso, stmt } from "../infra/sql-primitives.js";
import { attentionFromRow, topicFromRow } from "./row-mappers.js";
import type { AttentionCreateInput } from "./session-types.js";

export function createTopicStore(db: DatabaseSync) {
  function getTopic(topicId: string): Topic | null {
    const row = stmt(db, "SELECT * FROM topics WHERE id = ?").get(topicId);
    return row ? topicFromRow(row) : null;
  }

  return {
    createTopic(input: {
      id?: string;
      title: string;
      capabilityPackIds?: readonly CapabilityPackId[];
      autoDispatch?: boolean;
      memoryDoc?: string;
      workspacePath?: string | null;
    }): Topic {
      const ts = nowIso();
      const topic = topicSchema.parse({
        id: input.id ?? randomUUID(),
        title: input.title,
        capabilityPackIds: [...(input.capabilityPackIds ?? CAPABILITY_PACK_IDS)],
        autoDispatch: input.autoDispatch ?? false,
        memoryDoc: "",
        workspacePath: input.workspacePath ?? null,
        archivedAt: null,
        createdAt: ts,
        updatedAt: ts,
      });
      stmt(
        db,
        `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, workspace_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        topic.id,
        encodeText(topic.title),
        JSON.stringify(topic.capabilityPackIds),
        topic.autoDispatch ? 1 : 0,
        topic.workspacePath,
        topic.createdAt,
        topic.updatedAt,
      );
      return topic;
    },

    getTopic,

    listTopics(): Topic[] {
      return stmt(db, "SELECT * FROM topics ORDER BY rowid").all().map(topicFromRow);
    },

    updateTopic(
      topicId: string,
      patch: {
        title?: string;
        autoDispatch?: boolean;
        capabilityPackIds?: readonly CapabilityPackId[];
        memoryDoc?: string;
        workspacePath?: string | null;
        archived?: boolean;
      },
    ): Topic | null {
      const existing = getTopic(topicId);
      if (!existing) return null;
      const ts = nowIso();
      const nextArchivedAt =
        patch.archived === true
          ? (existing.archivedAt ?? ts)
          : patch.archived === false
            ? null
            : existing.archivedAt;
      const nextAutoDispatch = patch.autoDispatch ?? existing.autoDispatch;
      const nextCapabilityPackIds = patch.capabilityPackIds
        ? [...patch.capabilityPackIds]
        : existing.capabilityPackIds;
      const row = stmt(
        db,
        `UPDATE topics
       SET title = ?, auto_dispatch = ?, capability_pack_ids = ?, workspace_path = ?, archived_at = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
      ).get(
        encodeText(patch.title ?? existing.title),
        nextAutoDispatch ? 1 : 0,
        JSON.stringify(nextCapabilityPackIds),
        patch.workspacePath !== undefined ? patch.workspacePath : existing.workspacePath,
        nextArchivedAt,
        ts,
        topicId,
      );
      return row ? topicFromRow(row) : null;
    },

    getTopicFocusLease(topicId: string): number | null {
      const row = stmt(db, "SELECT focus_expires_at_ms FROM topics WHERE id = ?").get(topicId);
      return row && row.focus_expires_at_ms != null ? Number(row.focus_expires_at_ms) : null;
    },

    setTopicFocusLease(topicId: string, expiresAtMs: number): void {
      stmt(db, "UPDATE topics SET focus_expires_at_ms = ? WHERE id = ?").run(
        Math.trunc(expiresAtMs),
        topicId,
      );
    },

    deleteTopicFocusLease(topicId: string): void {
      stmt(db, "UPDATE topics SET focus_expires_at_ms = NULL WHERE id = ?").run(topicId);
    },

    getAttentionItem(id: string): AttentionItem | null {
      const row = stmt(db, "SELECT * FROM attention_items WHERE id = ?").get(id);
      return row ? attentionFromRow(row) : null;
    },

    createAttentionItem(input: AttentionCreateInput): AttentionItem {
      const ts = nowIso();
      const item = attentionItemSchema.parse({
        id: randomUUID(),
        type: input.type,
        status: "open",
        topicId: input.topicId,
        workerSessionId: input.workerSessionId ?? null,
        payload: input.payload ?? {},
        createdAt: ts,
        updatedAt: ts,
        resolvedAt: null,
      });
      stmt(
        db,
        `INSERT INTO attention_items (id, type, status, topic_id, worker_session_id, payload_json, created_at, updated_at, resolved_at)
       VALUES (?, ?, 'open', ?, ?, ?, ?, ?, NULL)`,
      ).run(
        item.id,
        item.type,
        item.topicId,
        item.workerSessionId,
        JSON.stringify(item.payload),
        ts,
        ts,
      );
      return item;
    },

    listAttentionItems(filter?: {
      status?: AttentionItemStatus;
      topicId?: string;
    }): AttentionItem[] {
      if (filter?.status && filter?.topicId) {
        return stmt(
          db,
          "SELECT * FROM attention_items WHERE status = ? AND topic_id = ? ORDER BY created_at DESC, rowid DESC",
        )
          .all(filter.status, filter.topicId)
          .map(attentionFromRow);
      }
      if (filter?.status) {
        return stmt(
          db,
          "SELECT * FROM attention_items WHERE status = ? ORDER BY created_at DESC, rowid DESC",
        )
          .all(filter.status)
          .map(attentionFromRow);
      }
      if (filter?.topicId) {
        return stmt(
          db,
          "SELECT * FROM attention_items WHERE topic_id = ? ORDER BY created_at DESC, rowid DESC",
        )
          .all(filter.topicId)
          .map(attentionFromRow);
      }
      return stmt(db, "SELECT * FROM attention_items ORDER BY created_at DESC, rowid DESC")
        .all()
        .map(attentionFromRow);
    },

    resolveAttentionItem(id: string, status: "resolved" | "dismissed"): AttentionItem | null {
      const ts = nowIso();
      const row = stmt(
        db,
        "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ? AND status = 'open' RETURNING *",
      ).get(status, ts, ts, id);
      return row ? attentionFromRow(row) : null;
    },

    findOpenAttentionForWorker(
      workerSessionId: string,
      type: AttentionItemType,
      blocker?: string,
    ): AttentionItem | null {
      const rows = stmt(
        db,
        "SELECT * FROM attention_items WHERE worker_session_id = ? AND type = ? AND status = 'open' ORDER BY created_at DESC",
      )
        .all(workerSessionId, type)
        .map(attentionFromRow);
      if (!blocker) return rows[0] ?? null;
      return (
        rows.find(
          (item) => item.type !== "APPROVAL_DISPATCH" && item.payload.blocker === blocker,
        ) ?? null
      );
    },

    resolveOpenAttentionForWorker(
      workerSessionId: string,
      type: AttentionItemType,
      status: "resolved" | "dismissed",
    ): number {
      const ts = nowIso();
      const res = stmt(
        db,
        "UPDATE attention_items SET status = ?, resolved_at = ?, updated_at = ? WHERE worker_session_id = ? AND type = ? AND status = 'open'",
      ).run(status, ts, ts, workerSessionId, type);
      return Number(res.changes);
    },
  };
}

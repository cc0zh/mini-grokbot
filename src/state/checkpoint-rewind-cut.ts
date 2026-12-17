import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { Checkpoint, RewindThreadCut } from "../contracts/workspace-schemas.js";
import { listWorkerThreadIdsByTopic } from "./mailbox-store.js";
import { decodeText, stmt } from "./sql-primitives.js";
import { getTaskMeta, isMessageExcludedByRewind } from "./task-meta.js";
import type { WorkspaceManifestEntry } from "./workspace-fs.js";
import { filterManifestByWorkspaceIgnore } from "./workspace-ignore.js";

export function readCheckpointTreeManifest(
  target: Checkpoint,
  workspacePath: string | null | undefined,
):
  | { ok: true; treeManifest: Record<string, WorkspaceManifestEntry> }
  | { ok: false; code: "workspace_not_bound" | "manifest_missing" } {
  if (!workspacePath || !existsSync(workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const manifestFile = path.join(workspacePath, ".desk", "checkpoints", `${target.id}.json`);
  if (!existsSync(manifestFile)) return { ok: false, code: "manifest_missing" };
  try {
    const parsed = JSON.parse(readFileSync(manifestFile, "utf8")) as {
      treeManifest?: Record<string, WorkspaceManifestEntry>;
    };
    return {
      ok: true,
      treeManifest: filterManifestByWorkspaceIgnore(workspacePath, parsed.treeManifest ?? {}),
    };
  } catch {
    return { ok: false, code: "manifest_missing" };
  }
}

export type TopicThreadConsistentCut = RewindThreadCut;

function formatCutSnippet(
  role: SQLOutputValue | undefined,
  rawText: SQLOutputValue | undefined,
): string | null {
  const prefix = role === "assistant" ? "[AI]" : "[你]";
  const clean = String(decodeText(rawText)).replace(/\s+/g, " ").trim().slice(0, 80);
  return clean ? `${prefix} ${clean}` : null;
}

function expandKeptWithCompletedTurnReplies(
  db: DatabaseSync,
  threadId: string,
  seedIds: readonly string[],
): { keptIds: Set<string>; anchorMessageId: string | null } {
  const seedSet = new Set(seedIds);
  if (seedSet.size === 0) return { keptIds: seedSet, anchorMessageId: null };
  const findPairedAsst = stmt(
    db,
    `SELECT m.id FROM messages m
     JOIN runs r ON r.thread_id = m.thread_id AND r.id = m.run_id
     WHERE m.thread_id = ? AND m.role = 'assistant' AND r.input_message_id = ?`,
  );
  for (const msgId of seedIds) {
    for (const row of findPairedAsst.all(threadId, msgId)) {
      seedSet.add(String(row.id));
    }
  }
  const ordered = stmt(db, "SELECT id FROM messages WHERE thread_id = ? ORDER BY position ASC")
    .all(threadId)
    .map((r) => String(r.id))
    .filter((id) => seedSet.has(id));
  return { keptIds: new Set(ordered), anchorMessageId: ordered.at(-1) ?? null };
}

export function resolveCheckpointKeptMessageIds(
  db: DatabaseSync,
  workspacePath: string,
  target: Checkpoint,
): { keptIds: Set<string>; anchorMessageId: string | null } {
  if (!target.taskId) return { keptIds: new Set(), anchorMessageId: null };
  if (target.transcriptRelPath) {
    const abs = path.join(workspacePath, ...target.transcriptRelPath.split("/"));
    if (existsSync(abs)) {
      try {
        const raw = JSON.parse(readFileSync(abs, "utf8")) as {
          messages?: Array<{ id?: unknown }>;
        };
        if (Array.isArray(raw.messages)) {
          const ids = raw.messages
            .map((m) => (typeof m?.id === "string" ? m.id : null))
            .filter((id): id is string => Boolean(id));
          if (ids.length > 0) {
            return expandKeptWithCompletedTurnReplies(db, target.taskId, ids);
          }
        }
      } catch {
        // Fallback to DB timestamp lookup below
      }
    }
  }
  const rows = stmt(
    db,
    "SELECT id FROM messages WHERE thread_id = ? AND created_at <= ? ORDER BY position ASC",
  ).all(target.taskId, target.createdAt);
  const ids = rows.map((r) => String(r.id));
  return expandKeptWithCompletedTurnReplies(db, target.taskId, ids);
}

/**
 * Computes a Topic-wide consistent cut across all worker threads in `targetCheckpoint.topicId`.
 * Never includes `secretary`, `standalone`, or worker threads from other topics.
 */
export function computeTopicConsistentCut(
  db: DatabaseSync,
  workspacePath: string,
  targetCheckpoint: Checkpoint,
): TopicThreadConsistentCut[] {
  const workerThreadIds = listWorkerThreadIdsByTopic(db, targetCheckpoint.topicId);
  const cuts: TopicThreadConsistentCut[] = [];

  for (const threadId of workerThreadIds) {
    const meta = getTaskMeta(db, threadId);
    const rows = stmt(
      db,
      "SELECT id, text, role, created_at FROM messages WHERE thread_id = ? ORDER BY position ASC",
    ).all(threadId);

    const excludedMessageIds: string[] = [];
    const snippets: string[] = [];

    if (targetCheckpoint.taskId && threadId === targetCheckpoint.taskId) {
      const kept = resolveCheckpointKeptMessageIds(db, workspacePath, targetCheckpoint);
      for (const row of rows) {
        const msgId = String(row.id);
        if (kept.keptIds.has(msgId)) continue;
        if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
        excludedMessageIds.push(msgId);
        if (snippets.length < 6) {
          const snippet = formatCutSnippet(row.role, row.text);
          if (snippet) snippets.push(snippet);
        }
      }
      cuts.push({
        threadId,
        anchorMessageId: kept.anchorMessageId,
        keptMessageIds: [...kept.keptIds],
        excludedMessageIds,
        snippets,
      });
      continue;
    }

    const keptMessageIds: string[] = [];
    for (const row of rows) {
      const msgId = String(row.id);
      const createdAt = String(row.created_at);
      if (createdAt <= targetCheckpoint.createdAt) {
        keptMessageIds.push(msgId);
        continue;
      }
      if (isMessageExcludedByRewind(msgId, meta?.rewoundMessageGroups)) continue;
      excludedMessageIds.push(msgId);
      if (snippets.length < 6) {
        const snippet = formatCutSnippet(row.role, row.text);
        if (snippet) snippets.push(snippet);
      }
    }
    cuts.push({
      threadId,
      anchorMessageId: keptMessageIds.at(-1) ?? null,
      keptMessageIds,
      excludedMessageIds,
      snippets,
    });
  }

  return cuts;
}

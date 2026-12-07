import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type DeskExportPageMarkdownResponse,
  type DeskPageDetail,
  deskPageDetailSchema,
  type Page,
  type PageBlock,
  type PageBlockRevision,
  type PageBlockSuggestion,
  type PageChange,
  type PageKind,
  type PageWriteResult,
  pageAnnotationSchema,
  pageBlockRevisionSchema,
  pageBlockSchema,
  pageBlockSuggestionSchema,
  pageCheckStateSchema,
  pageSchema,
  type TopicPage,
  topicPageSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

export const nowIso = () => new Date().toISOString();

export const decodeOptionalText = (stored: unknown): string => {
  const raw = String(stored ?? "");
  return raw === "" ? "" : String(decodeText(raw));
};

export function derivePageTitle(blocks: readonly string[]): string {
  const firstLine =
    blocks[0]
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  return firstLine.replace(/^#+\s*/, "").slice(0, 80);
}

export function chooseKindForNewTopicPage(db: DatabaseSync, topicId: string): PageKind {
  const hasHub = db
    .prepare("SELECT 1 FROM pages WHERE topic_id = ? AND kind = 'hub' LIMIT 1")
    .get(topicId);
  return hasHub ? "subpage" : "hub";
}

export function readPageBlocks(db: DatabaseSync, pageId: string): PageBlock[] {
  return db
    .prepare(
      `SELECT id, text, block_version AS blockVersion, last_edited_by AS lastEditedBy, locked
       FROM page_blocks WHERE page_id = ? ORDER BY position`,
    )
    .all(pageId)
    .map((row) =>
      pageBlockSchema.parse({
        id: row.id,
        text: decodeText(row.text),
        blockVersion: Number(row.blockVersion ?? 1),
        lastEditedBy: row.lastEditedBy ?? "coworker",
        locked: Number(row.locked ?? 0) === 1,
      }),
    );
}

export function recordBlockRevision(
  db: DatabaseSync,
  input: {
    pageId: string;
    blockId: string;
    prevText: string;
    nextText: string;
    editedBy: "user" | "coworker";
    reason: string;
    runId?: string | null;
    now: string;
  },
): void {
  if (input.prevText === input.nextText) return;
  db.prepare(
    `INSERT INTO page_block_revisions (id, page_id, block_id, prev_text, next_text, edited_by, reason, run_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.pageId,
    input.blockId,
    encodeText(input.prevText),
    encodeText(input.nextText),
    input.editedBy,
    encodeText(input.reason),
    input.runId ?? null,
    input.now,
  );
}

export function assertPageTopicAccess(
  db: DatabaseSync,
  pageId: string,
  actorTopicId?: string,
): { ok: true } | { ok: false; code: "page_not_found" | "cross_topic_denied" } {
  const row = db.prepare("SELECT topic_id AS topicId FROM pages WHERE id = ?").get(pageId);
  if (!row) return { ok: false, code: "page_not_found" };
  if (actorTopicId !== undefined && String(row.topicId) !== actorTopicId) {
    return { ok: false, code: "cross_topic_denied" };
  }
  return { ok: true };
}

export function readPage(db: DatabaseSync, threadId: string): Page | null {
  const page = db
    .prepare(
      `SELECT id, thread_id AS threadId, kind, title, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId
       FROM pages WHERE thread_id = ?
       ORDER BY CASE WHEN kind = 'hub' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .get(threadId);
  if (!page) return null;
  const blocks = readPageBlocks(db, String(page.id));
  return pageSchema.parse({
    id: page.id,
    threadId: page.threadId ?? null,
    kind: page.kind ?? "hub",
    title: decodeOptionalText(page.title),
    version: page.version,
    blocks,
    updatedAt: page.updatedAt,
    updatedByRunId: page.updatedByRunId ?? null,
  });
}

export function readPageById(db: DatabaseSync, pageId: string): TopicPage | null {
  const row = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, kind, title, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId FROM pages WHERE id = ?`,
    )
    .get(pageId);
  if (!row) return null;
  const blocks = readPageBlocks(db, String(row.id));
  return topicPageSchema.parse({
    id: row.id,
    topicId: row.topicId,
    threadId: row.threadId ?? null,
    kind: row.kind ?? "hub",
    title: decodeOptionalText(row.title),
    version: row.version,
    blocks,
    updatedAt: row.updatedAt,
    updatedByRunId: row.updatedByRunId ?? null,
  });
}

export function getPageTopicId(db: DatabaseSync, pageId: string): string | null {
  const row = db.prepare("SELECT topic_id AS topicId FROM pages WHERE id = ?").get(pageId);
  return row ? String(row.topicId) : null;
}

export function readPageDetail(db: DatabaseSync, pageId: string): DeskPageDetail | null {
  const row = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, kind, title, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId, last_changed_block_ids AS lastChangedBlockIds,
        last_change_summary AS lastChangeSummary
       FROM pages WHERE id = ?`,
    )
    .get(pageId);
  if (!row) return null;
  const blocks = readPageBlocks(db, pageId);
  const checkStates = db
    .prepare(
      `SELECT pc.page_id AS pageId, pc.block_id AS blockId, pc.checked, pc.updated_at AS updatedAt
       FROM page_checkstates pc
       JOIN page_blocks pb ON pb.page_id = pc.page_id AND pb.id = pc.block_id
       WHERE pc.page_id = ? ORDER BY pb.position`,
    )
    .all(pageId)
    .map((item) =>
      pageCheckStateSchema.parse({
        pageId: item.pageId,
        blockId: item.blockId,
        checked: Number(item.checked) === 1,
        updatedAt: item.updatedAt,
      }),
    );
  const annotations = db
    .prepare(
      `SELECT id, page_id AS pageId, block_id AS blockId, body, status, created_at AS createdAt, updated_at AS updatedAt
       FROM page_annotations WHERE page_id = ? ORDER BY created_at, id`,
    )
    .all(pageId)
    .map((item) =>
      pageAnnotationSchema.parse({
        id: item.id,
        pageId: item.pageId,
        blockId: item.blockId,
        body: decodeText(item.body),
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }),
    );
  const revisions: PageBlockRevision[] = db
    .prepare(
      `SELECT id, page_id AS pageId, block_id AS blockId, prev_text AS prevText, next_text AS nextText,
        edited_by AS editedBy, reason, run_id AS runId, created_at AS createdAt
       FROM page_block_revisions WHERE page_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 40`,
    )
    .all(pageId)
    .map((item) =>
      pageBlockRevisionSchema.parse({
        id: item.id,
        pageId: item.pageId,
        blockId: item.blockId,
        prevText: decodeText(item.prevText),
        nextText: decodeText(item.nextText),
        editedBy: item.editedBy,
        reason: decodeOptionalText(item.reason),
        runId: item.runId ?? null,
        createdAt: item.createdAt,
      }),
    );
  const suggestions: PageBlockSuggestion[] = db
    .prepare(
      `SELECT id, page_id AS pageId, block_id AS blockId, proposed_text AS proposedText,
        reason, status, created_at AS createdAt, updated_at AS updatedAt
       FROM page_block_suggestions WHERE page_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 40`,
    )
    .all(pageId)
    .map((item) =>
      pageBlockSuggestionSchema.parse({
        id: item.id,
        pageId: item.pageId,
        blockId: item.blockId,
        proposedText: decodeText(item.proposedText),
        reason: decodeOptionalText(item.reason),
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }),
    );
  return deskPageDetailSchema.parse({
    id: row.id,
    topicId: row.topicId,
    threadId: row.threadId ?? null,
    kind: row.kind ?? "hub",
    title: decodeOptionalText(row.title),
    version: row.version,
    blocks,
    updatedAt: row.updatedAt,
    updatedByRunId: row.updatedByRunId ?? null,
    checkStates,
    annotations,
    revisions,
    suggestions,
    lastChangedBlockIds: JSON.parse(String(row.lastChangedBlockIds ?? "[]")),
    lastChangeSummary: decodeOptionalText(row.lastChangeSummary),
  });
}

export function listPagesByTopic(db: DatabaseSync, topicId: string): TopicPage[] {
  const rows = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, kind, title, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId FROM pages WHERE topic_id = ?
       ORDER BY CASE WHEN kind = 'hub' THEN 0 ELSE 1 END, updated_at DESC, id DESC`,
    )
    .all(topicId);
  return rows.map((row) => {
    const blocks = readPageBlocks(db, String(row.id));
    return topicPageSchema.parse({
      id: row.id,
      topicId: row.topicId,
      threadId: row.threadId ?? null,
      kind: row.kind ?? "hub",
      title: decodeOptionalText(row.title),
      version: row.version,
      blocks,
      updatedAt: row.updatedAt,
      updatedByRunId: row.updatedByRunId ?? null,
    });
  });
}

export type TopicPageReadResult =
  | { ok: true; page: TopicPage }
  | { ok: false; code: "page_not_found" | "cross_topic_denied" };

export function readPageByIdForTopic(
  db: DatabaseSync,
  pageId: string,
  actorTopicId: string,
): TopicPageReadResult {
  const page = readPageById(db, pageId);
  if (!page) return { ok: false, code: "page_not_found" };
  if (page.topicId !== actorTopicId) return { ok: false, code: "cross_topic_denied" };
  return { ok: true, page };
}

export function checkPageChange(page: Page | null, change: PageChange): PageWriteResult {
  if (change.operation === "create") {
    return page ? { accepted: false, code: "page_exists" } : { accepted: true };
  }
  if (!page) return { accepted: false, code: "page_not_found" };
  if (page.version !== change.expectedVersion) return { accepted: false, code: "stale_version" };
  if (change.operation === "replace_block") {
    if (!page.blocks.some(({ id }) => id === change.blockId)) {
      return { accepted: false, code: "unknown_block" };
    }
    return { accepted: true };
  }
  if (change.operation === "insert_block") {
    if (change.afterBlockId !== null && !page.blocks.some(({ id }) => id === change.afterBlockId)) {
      return { accepted: false, code: "unknown_block" };
    }
    return { accepted: true };
  }
  if (!page.blocks.some(({ id }) => id === change.blockId)) {
    return { accepted: false, code: "unknown_block" };
  }
  if (page.blocks.length <= 1) {
    return { accepted: false, code: "cannot_delete_last_block" };
  }
  return { accepted: true };
}

export function renderPageMarkdown(detail: DeskPageDetail): DeskExportPageMarkdownResponse {
  const checkMap = new Map(detail.checkStates.map((item) => [item.blockId, item.checked]));
  const renderedBlocks = detail.blocks.map((block) => {
    const match = /^(?:-\s*\[([ xX])\]\s*|\[([ xX])\]\s*|(☐)\s*|(☑)\s*)(.+)$/s.exec(block.text);
    if (!match) return block.text;
    const initialChecked =
      match[1]?.toLowerCase() === "x" || match[2]?.toLowerCase() === "x" || Boolean(match[4]);
    const checked = checkMap.has(block.id) ? Boolean(checkMap.get(block.id)) : initialChecked;
    return `- [${checked ? "x" : " "}] ${match[5] ?? block.text}`;
  });
  const body = renderedBlocks.join("\n\n");
  const trimmedTitle = detail.title.trim();
  const hasLeadingHeading = trimmedTitle.length > 0 && /^#\s+/.test(renderedBlocks[0] ?? "");
  const markdown =
    trimmedTitle.length > 0 && !hasLeadingHeading ? `# ${trimmedTitle}\n\n${body}` : body;
  const safeBase = (trimmedTitle || detail.id).replace(/[\\/:*?"<>|]+/g, "-").slice(0, 80);
  return {
    pageId: detail.id,
    title: detail.title,
    filename: `${safeBase}.md`,
    markdown,
  };
}

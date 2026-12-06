import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type DeskPageDetail,
  deskPageDetailSchema,
  type Page,
  type PageAnnotation,
  type PageAnnotationStatus,
  type PageBlock,
  type PageBlockMutation,
  type PageBlockRevision,
  type PageBlockSuggestion,
  type PageChange,
  type PageCheckState,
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

const nowIso = () => new Date().toISOString();
const decodeOptionalText = (stored: unknown): string => {
  const raw = String(stored ?? "");
  return raw === "" ? "" : String(decodeText(raw));
};

function derivePageTitle(blocks: readonly string[]): string {
  const firstLine =
    blocks[0]
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "";
  return firstLine.replace(/^#+\s*/, "").slice(0, 80);
}

function chooseKindForNewTopicPage(db: DatabaseSync, topicId: string): PageKind {
  const hasHub = db
    .prepare("SELECT 1 FROM pages WHERE topic_id = ? AND kind = 'hub' LIMIT 1")
    .get(topicId);
  return hasHub ? "subpage" : "hub";
}

function readPageBlocks(db: DatabaseSync, pageId: string): PageBlock[] {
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

function recordBlockRevision(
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

// Only called inside the transaction completing the Run. As in Rakazo @ 903a9e3,
// packages/adapters/src/runs/tools/run-tools-pages.ts, compare the version in the write itself.
export function commitPage(
  db: DatabaseSync,
  threadId: string,
  runId: string,
  now: string,
  change: PageChange,
): Page | null {
  if (change.operation === "create") {
    const thread = db
      .prepare("SELECT session_kind AS sessionKind, topic_id AS topicId FROM threads WHERE id = ?")
      .get(threadId);
    if (thread?.sessionKind !== "worker" || typeof thread.topicId !== "string") {
      return null;
    }
    const existingForThread = db
      .prepare("SELECT 1 FROM pages WHERE thread_id = ? LIMIT 1")
      .get(threadId);
    if (existingForThread) return null;
    const pageId = randomUUID();
    const kind = chooseKindForNewTopicPage(db, thread.topicId);
    const title = derivePageTitle(change.blocks);
    db.prepare(`
      INSERT INTO pages (id, topic_id, thread_id, kind, title, version, updated_at, updated_by_run_id, last_changed_block_ids, last_change_summary)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, '[]', ?)
    `).run(pageId, thread.topicId, threadId, kind, encodeText(title), now, runId, encodeText(""));
    const insert = db.prepare(
      "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'coworker', 0)",
    );
    for (const [position, text] of change.blocks.entries()) {
      insert.run(pageId, randomUUID(), position, encodeText(text));
    }
  } else if (change.operation === "replace_block") {
    const existingBlock = db
      .prepare(
        `SELECT pb.page_id AS pageId, pb.text FROM page_blocks pb
         JOIN pages p ON p.id = pb.page_id
         WHERE p.thread_id = ? AND p.version = ? AND pb.id = ?`,
      )
      .get(threadId, change.expectedVersion, change.blockId);
    if (!existingBlock) return null;
    const pageId = String(existingBlock.pageId);
    const prevText = String(decodeText(existingBlock.text));
    const moved = db
      .prepare(`
      UPDATE pages SET version = version + 1, updated_at = ?, updated_by_run_id = ?,
        last_changed_block_ids = ?, last_change_summary = ?
      WHERE id = ? AND version = ?
      RETURNING id
    `)
      .get(
        now,
        runId,
        JSON.stringify([change.blockId]),
        encodeText("已原地修订 1 个区块"),
        pageId,
        change.expectedVersion,
      );
    if (!moved) return null;
    db.prepare(
      "UPDATE page_blocks SET text = ?, block_version = block_version + 1, last_edited_by = 'coworker' WHERE page_id = ? AND id = ?",
    ).run(encodeText(change.text), pageId, change.blockId);
    recordBlockRevision(db, {
      pageId,
      blockId: change.blockId,
      prevText,
      nextText: change.text,
      editedBy: "coworker",
      reason: "Coworker 原地修订",
      runId,
      now,
    });
  } else {
    const targetPage = db
      .prepare(
        `SELECT id FROM pages WHERE thread_id = ? AND version = ?
         ORDER BY CASE WHEN kind = 'hub' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
      )
      .get(threadId, change.expectedVersion);
    if (!targetPage) return null;
    const pageId = String(targetPage.id);
    const moved = db
      .prepare(`
      UPDATE pages SET version = version + 1, updated_at = ?, updated_by_run_id = ?
      WHERE id = ? AND version = ?
      RETURNING id
    `)
      .get(now, runId, pageId, change.expectedVersion);
    if (!moved) return null;
    const existing = db
      .prepare("SELECT id, position FROM page_blocks WHERE page_id = ? ORDER BY position")
      .all(pageId)
      .map((row) => ({ id: String(row.id), position: Number(row.position) }));

    if (change.operation === "insert_block") {
      let insertAt = 0;
      if (change.afterBlockId !== null) {
        const idx = existing.findIndex((block) => block.id === change.afterBlockId);
        if (idx === -1) return null;
        insertAt = idx + 1;
      }
      const newBlockId = randomUUID();
      if (insertAt < existing.length) {
        const offset = existing.length + 1;
        db.prepare(
          "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position >= ?",
        ).run(offset, pageId, insertAt);
        db.prepare(
          "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'coworker', 0)",
        ).run(pageId, newBlockId, insertAt, encodeText(change.text));
        db.prepare(
          "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position >= ?",
        ).run(offset - 1, pageId, insertAt + offset);
      } else {
        db.prepare(
          "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'coworker', 0)",
        ).run(pageId, newBlockId, insertAt, encodeText(change.text));
      }
      db.prepare(
        "UPDATE pages SET last_changed_block_ids = ?, last_change_summary = ? WHERE id = ?",
      ).run(JSON.stringify([newBlockId]), encodeText("已新增 1 个区块"), pageId);
    } else {
      const targetIndex = existing.findIndex((block) => block.id === change.blockId);
      if (existing.length <= 1 || targetIndex === -1) {
        return null;
      }
      const deletedPos = existing[targetIndex]?.position ?? targetIndex;
      db.prepare("DELETE FROM page_blocks WHERE page_id = ? AND id = ?").run(
        pageId,
        change.blockId,
      );
      if (deletedPos < existing.length - 1) {
        const offset = existing.length + 1;
        db.prepare(
          "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position > ?",
        ).run(offset, pageId, deletedPos);
        db.prepare(
          "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position > ?",
        ).run(offset + 1, pageId, deletedPos + offset);
      }
      db.prepare(
        "UPDATE pages SET last_changed_block_ids = '[]', last_change_summary = ? WHERE id = ?",
      ).run(encodeText("已删除 1 个区块"), pageId);
    }
  }
  return readPage(db, threadId);
}

export function commitPageWithPresetBlocks(
  db: DatabaseSync,
  threadId: string,
  runId: string,
  now: string,
  preset: {
    pageId: string;
    kind?: PageKind;
    title?: string;
    blocks: ReadonlyArray<{ id: string; text: string }>;
  },
): Page | null {
  if (preset.blocks.length === 0) return null;
  const thread = db
    .prepare("SELECT session_kind AS sessionKind, topic_id AS topicId FROM threads WHERE id = ?")
    .get(threadId);
  if (thread?.sessionKind !== "worker" || typeof thread.topicId !== "string") {
    return null;
  }
  const existing = db.prepare("SELECT 1 FROM pages WHERE id = ? LIMIT 1").get(preset.pageId);
  if (existing) return null;
  const kind = preset.kind ?? chooseKindForNewTopicPage(db, thread.topicId);
  const title = preset.title?.trim() || derivePageTitle(preset.blocks.map((b) => b.text));
  db.prepare(`
      INSERT INTO pages (id, topic_id, thread_id, kind, title, version, updated_at, updated_by_run_id, last_changed_block_ids, last_change_summary)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, '[]', ?)
    `).run(
    preset.pageId,
    thread.topicId,
    threadId,
    kind,
    encodeText(title),
    now,
    runId,
    encodeText(""),
  );
  const insert = db.prepare(
    "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'coworker', 0)",
  );
  for (const [position, block] of preset.blocks.entries()) {
    insert.run(preset.pageId, block.id, position, encodeText(block.text));
  }
  return readPageById(db, preset.pageId);
}

export type CommitPageBatchResult =
  | { ok: true; page: DeskPageDetail; changedBlockIds: string[]; suggestedBlockIds: string[] }
  | {
      ok: false;
      code: "page_not_found" | "stale_version" | "unknown_block" | "cannot_delete_last_block";
    };

export function commitPageBatch(
  db: DatabaseSync,
  input: {
    pageId: string;
    expectedVersion: number;
    runId?: string;
    now?: string;
    changes: readonly PageBlockMutation[];
    presetInsertIds?: readonly (string | undefined)[];
    changeSummary?: string;
    expectedBlockVersions?: Readonly<Record<string, number>>;
    explicitBlockIds?: ReadonlySet<string>;
    reason?: string;
  },
): CommitPageBatchResult {
  if (input.changes.length === 0) {
    const existingPage = readPageDetail(db, input.pageId);
    return existingPage
      ? { ok: true, page: existingPage, changedBlockIds: [], suggestedBlockIds: [] }
      : { ok: false, code: "page_not_found" };
  }
  const pageRow = db
    .prepare(
      "SELECT id, thread_id AS threadId, version, updated_by_run_id AS updatedByRunId FROM pages WHERE id = ?",
    )
    .get(input.pageId);
  if (!pageRow) return { ok: false, code: "page_not_found" };

  const currentPageVersion = Number(pageRow.version);
  const allowBlockLevelMerge = input.expectedBlockVersions !== undefined;
  if (!allowBlockLevelMerge && currentPageVersion !== input.expectedVersion) {
    return { ok: false, code: "stale_version" };
  }

  const threadId = pageRow.threadId ? String(pageRow.threadId) : null;
  let effectiveRunId = pageRow.updatedByRunId ? String(pageRow.updatedByRunId) : null;
  if (input.runId && threadId) {
    const hasRun = db
      .prepare("SELECT 1 FROM runs WHERE thread_id = ? AND id = ?")
      .get(threadId, input.runId);
    if (hasRun) effectiveRunId = input.runId;
  }

  const blockRows = db
    .prepare(
      `SELECT id, text, block_version AS blockVersion, last_edited_by AS lastEditedBy, locked
       FROM page_blocks WHERE page_id = ? ORDER BY position`,
    )
    .all(input.pageId);
  const blockIds = blockRows.map((item) => String(item.id));
  const blockMetaMap = new Map(
    blockRows.map((item) => [
      String(item.id),
      {
        text: String(decodeText(item.text)),
        blockVersion: Number(item.blockVersion ?? 1),
        lastEditedBy: String(item.lastEditedBy ?? "coworker"),
        locked: Number(item.locked ?? 0) === 1,
      },
    ]),
  );

  const planned = input.changes.map((change, idx) => ({
    change,
    newBlockId:
      change.operation === "insert_block"
        ? (input.presetInsertIds?.[idx] ?? randomUUID())
        : undefined,
  }));

  const virtualIds = [...blockIds];
  for (const step of planned) {
    const { change, newBlockId } = step;
    if (!allowBlockLevelMerge && change.expectedVersion !== input.expectedVersion) {
      return { ok: false, code: "stale_version" };
    }
    if (change.operation === "replace_block") {
      if (!virtualIds.includes(change.blockId)) return { ok: false, code: "unknown_block" };
    } else if (change.operation === "insert_block") {
      if (change.afterBlockId === null) {
        if (newBlockId) virtualIds.unshift(newBlockId);
      } else {
        const idx = virtualIds.indexOf(change.afterBlockId);
        if (idx === -1) return { ok: false, code: "unknown_block" };
        if (newBlockId) virtualIds.splice(idx + 1, 0, newBlockId);
      }
    } else {
      const idx = virtualIds.indexOf(change.blockId);
      if (idx === -1) return { ok: false, code: "unknown_block" };
      if (virtualIds.length <= 1) return { ok: false, code: "cannot_delete_last_block" };
      virtualIds.splice(idx, 1);
    }
  }

  const ts = input.now ?? nowIso();
  const moved = db
    .prepare(
      `UPDATE pages SET version = version + 1, updated_at = ?, updated_by_run_id = ?
       WHERE id = ? AND version = ? RETURNING id`,
    )
    .get(ts, effectiveRunId, input.pageId, currentPageVersion);
  if (!moved) return { ok: false, code: "stale_version" };

  const changedIds = new Set<string>();
  const suggestedIds = new Set<string>();
  const revisionReason = input.reason?.trim() || input.changeSummary?.trim() || "Coworker 原地修订";

  for (const { change, newBlockId } of planned) {
    if (change.operation === "replace_block") {
      const meta = blockMetaMap.get(change.blockId);
      const expectedBv = input.expectedBlockVersions?.[change.blockId];
      const versionCollided = expectedBv !== undefined && meta && meta.blockVersion !== expectedBv;
      const userOwnedUnannotated =
        meta?.lastEditedBy === "user" && !input.explicitBlockIds?.has(change.blockId);
      const isProtected = Boolean(meta?.locked || versionCollided || userOwnedUnannotated);

      if (isProtected && meta) {
        const suggestionReason = meta.locked
          ? "该区块已锁定，已将修订保存为建议供你确认"
          : versionCollided
            ? "检测到你刚编辑过此区块，已将 Coworker 修订转为建议以避免覆盖"
            : "该区块由你亲手编辑，已将 Coworker 修订转为建议供你确认";
        db.prepare(
          `INSERT INTO page_block_suggestions (id, page_id, block_id, proposed_text, reason, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
        ).run(
          randomUUID(),
          input.pageId,
          change.blockId,
          encodeText(change.text),
          encodeText(suggestionReason),
          ts,
          ts,
        );
        suggestedIds.add(change.blockId);
        continue;
      }

      db.prepare(
        "UPDATE page_blocks SET text = ?, block_version = block_version + 1, last_edited_by = 'coworker' WHERE page_id = ? AND id = ?",
      ).run(encodeText(change.text), input.pageId, change.blockId);
      if (meta) {
        recordBlockRevision(db, {
          pageId: input.pageId,
          blockId: change.blockId,
          prevText: meta.text,
          nextText: change.text,
          editedBy: "coworker",
          reason: revisionReason,
          runId: effectiveRunId,
          now: ts,
        });
        meta.text = change.text;
        meta.blockVersion += 1;
        meta.lastEditedBy = "coworker";
      }
      changedIds.add(change.blockId);
      continue;
    }

    const existing = db
      .prepare("SELECT id, position FROM page_blocks WHERE page_id = ? ORDER BY position")
      .all(input.pageId)
      .map((item) => ({ id: String(item.id), position: Number(item.position) }));

    if (change.operation === "insert_block") {
      const insertAt =
        change.afterBlockId === null
          ? 0
          : existing.findIndex((block) => block.id === change.afterBlockId) + 1;
      const insertedId = newBlockId ?? randomUUID();
      if (insertAt < existing.length) {
        const offset = existing.length + 1;
        db.prepare(
          "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position >= ?",
        ).run(offset, input.pageId, insertAt);
        db.prepare(
          "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'coworker', 0)",
        ).run(input.pageId, insertedId, insertAt, encodeText(change.text));
        db.prepare(
          "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position >= ?",
        ).run(offset - 1, input.pageId, insertAt + offset);
      } else {
        db.prepare(
          "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'coworker', 0)",
        ).run(input.pageId, insertedId, insertAt, encodeText(change.text));
      }
      changedIds.add(insertedId);
    } else {
      const meta = blockMetaMap.get(change.blockId);
      const expectedBv = input.expectedBlockVersions?.[change.blockId];
      const versionCollided = expectedBv !== undefined && meta && meta.blockVersion !== expectedBv;
      const userOwnedUnannotated =
        meta?.lastEditedBy === "user" && !input.explicitBlockIds?.has(change.blockId);
      const isProtected = Boolean(meta?.locked || versionCollided || userOwnedUnannotated);

      if (isProtected && meta) {
        const suggestionReason = meta.locked
          ? "该区块已锁定，Coworker 提议删除，已转为建议供你确认"
          : versionCollided
            ? "检测到你刚编辑过此区块，已拦截 Coworker 删除并转为建议"
            : "该区块由你亲手编辑，已拦截 Coworker 删除并转为建议供你确认";
        db.prepare(
          `INSERT INTO page_block_suggestions (id, page_id, block_id, proposed_text, reason, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
        ).run(
          randomUUID(),
          input.pageId,
          change.blockId,
          encodeText(""),
          encodeText(suggestionReason),
          ts,
          ts,
        );
        suggestedIds.add(change.blockId);
        continue;
      }

      const targetIndex = existing.findIndex((block) => block.id === change.blockId);
      const deletedPos = existing[targetIndex]?.position ?? targetIndex;
      db.prepare("DELETE FROM page_blocks WHERE page_id = ? AND id = ?").run(
        input.pageId,
        change.blockId,
      );
      changedIds.delete(change.blockId);
      if (deletedPos < existing.length - 1) {
        const offset = existing.length + 1;
        db.prepare(
          "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position > ?",
        ).run(offset, input.pageId, deletedPos);
        db.prepare(
          "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position > ?",
        ).run(offset + 1, input.pageId, deletedPos + offset);
      }
    }
  }

  const changedBlockIds = [...changedIds];
  const suggestedBlockIds = [...suggestedIds];
  const summary =
    input.changeSummary?.trim() ||
    (changedBlockIds.length > 0 && suggestedBlockIds.length > 0
      ? `已原地修订 ${changedBlockIds.length} 个区块，另有 ${suggestedBlockIds.length} 处转为建议`
      : suggestedBlockIds.length > 0
        ? `已生成 ${suggestedBlockIds.length} 条块级修订建议`
        : changedBlockIds.length > 0
          ? `已原地修订 ${changedBlockIds.length} 个区块`
          : "已完成块级结构调整");
  db.prepare(
    "UPDATE pages SET last_changed_block_ids = ?, last_change_summary = ? WHERE id = ?",
  ).run(JSON.stringify(changedBlockIds), encodeText(summary), input.pageId);

  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail, changedBlockIds, suggestedBlockIds };
}

export function createTopicPageByUser(
  db: DatabaseSync,
  input: {
    topicId: string;
    kind: PageKind;
    title: string;
    blocks?: readonly string[];
    threadId?: string | null;
    now?: string;
  },
): { ok: true; page: DeskPageDetail } | { ok: false; code: "topic_not_found" | "hub_page_exists" } {
  const topic = db.prepare("SELECT 1 FROM topics WHERE id = ?").get(input.topicId);
  if (!topic) return { ok: false, code: "topic_not_found" };
  if (input.kind === "hub") {
    const existingHub = db
      .prepare("SELECT 1 FROM pages WHERE topic_id = ? AND kind = 'hub' LIMIT 1")
      .get(input.topicId);
    if (existingHub) return { ok: false, code: "hub_page_exists" };
  }
  const ts = input.now ?? nowIso();
  const pageId = randomUUID();
  const trimmedTitle = input.title.trim();
  const initialBlocks =
    input.blocks && input.blocks.length > 0 ? [...input.blocks] : [`# ${trimmedTitle}`];
  db.prepare(
    `INSERT INTO pages (id, topic_id, thread_id, kind, title, version, updated_at, updated_by_run_id, last_changed_block_ids, last_change_summary)
     VALUES (?, ?, ?, ?, ?, 1, ?, NULL, '[]', ?)`,
  ).run(
    pageId,
    input.topicId,
    input.threadId ?? null,
    input.kind,
    encodeText(trimmedTitle),
    ts,
    encodeText(""),
  );
  const insertBlock = db.prepare(
    `INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked)
     VALUES (?, ?, ?, ?, 1, 'user', 0)`,
  );
  for (const [position, text] of initialBlocks.entries()) {
    insertBlock.run(pageId, randomUUID(), position, encodeText(text));
  }
  const detail = readPageDetail(db, pageId);
  if (!detail) return { ok: false, code: "topic_not_found" };
  return { ok: true, page: detail };
}

export function editPageBlockByUser(
  db: DatabaseSync,
  input: {
    pageId: string;
    blockId: string;
    text?: string;
    locked?: boolean;
    expectedBlockVersion?: number;
    now?: string;
  },
):
  | { ok: true; page: DeskPageDetail }
  | { ok: false; code: "page_not_found" | "unknown_block" | "stale_block_version" } {
  const page = db.prepare("SELECT id FROM pages WHERE id = ?").get(input.pageId);
  if (!page) return { ok: false, code: "page_not_found" };
  const block = db
    .prepare(
      `SELECT position, text, block_version AS blockVersion, last_edited_by AS lastEditedBy, locked
       FROM page_blocks WHERE page_id = ? AND id = ?`,
    )
    .get(input.pageId, input.blockId);
  if (!block) return { ok: false, code: "unknown_block" };
  const currentBlockVersion = Number(block.blockVersion ?? 1);
  if (
    input.expectedBlockVersion !== undefined &&
    currentBlockVersion !== input.expectedBlockVersion
  ) {
    return { ok: false, code: "stale_block_version" };
  }
  const ts = input.now ?? nowIso();
  const prevText = String(decodeText(block.text));
  const nextText = input.text !== undefined ? input.text : prevText;
  const nextLocked =
    input.locked !== undefined ? (input.locked ? 1 : 0) : Number(block.locked ?? 0);
  const textChanged = input.text !== undefined && nextText !== prevText;
  const nextEditedBy = textChanged ? "user" : String(block.lastEditedBy ?? "coworker");
  const nextBlockVersion = textChanged ? currentBlockVersion + 1 : currentBlockVersion;

  db.prepare(
    `UPDATE page_blocks
     SET text = ?, block_version = ?, last_edited_by = ?, locked = ?
     WHERE page_id = ? AND id = ?`,
  ).run(
    encodeText(nextText),
    nextBlockVersion,
    nextEditedBy,
    nextLocked,
    input.pageId,
    input.blockId,
  );

  if (textChanged) {
    recordBlockRevision(db, {
      pageId: input.pageId,
      blockId: input.blockId,
      prevText,
      nextText,
      editedBy: "user",
      reason: "手动编辑",
      runId: null,
      now: ts,
    });
  }

  if (textChanged && Number(block.position) === 0) {
    const derivedTitle = derivePageTitle([nextText]);
    db.prepare(
      "UPDATE pages SET title = ?, version = version + 1, updated_at = ? WHERE id = ?",
    ).run(encodeText(derivedTitle), ts, input.pageId);
  } else {
    db.prepare("UPDATE pages SET version = version + 1, updated_at = ? WHERE id = ?").run(
      ts,
      input.pageId,
    );
  }
  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail };
}

export function insertPageBlockByUser(
  db: DatabaseSync,
  input: {
    pageId: string;
    afterBlockId: string | null;
    text: string;
    now?: string;
  },
): { ok: true; page: DeskPageDetail } | { ok: false; code: "page_not_found" | "unknown_block" } {
  const page = db.prepare("SELECT id FROM pages WHERE id = ?").get(input.pageId);
  if (!page) return { ok: false, code: "page_not_found" };
  const existing = db
    .prepare("SELECT id, position FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(input.pageId)
    .map((item) => ({ id: String(item.id), position: Number(item.position) }));

  let insertAt = 0;
  if (input.afterBlockId !== null) {
    const idx = existing.findIndex((block) => block.id === input.afterBlockId);
    if (idx === -1) return { ok: false, code: "unknown_block" };
    insertAt = idx + 1;
  }
  const newBlockId = randomUUID();
  if (insertAt < existing.length) {
    const offset = existing.length + 1;
    db.prepare(
      "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position >= ?",
    ).run(offset, input.pageId, insertAt);
    db.prepare(
      "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'user', 0)",
    ).run(input.pageId, newBlockId, insertAt, encodeText(input.text));
    db.prepare(
      "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position >= ?",
    ).run(offset - 1, input.pageId, insertAt + offset);
  } else {
    db.prepare(
      "INSERT INTO page_blocks (page_id, id, position, text, block_version, last_edited_by, locked) VALUES (?, ?, ?, ?, 1, 'user', 0)",
    ).run(input.pageId, newBlockId, insertAt, encodeText(input.text));
  }
  const ts = input.now ?? nowIso();
  db.prepare("UPDATE pages SET version = version + 1, updated_at = ? WHERE id = ?").run(
    ts,
    input.pageId,
  );
  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail };
}

export function deletePageBlockByUser(
  db: DatabaseSync,
  input: {
    pageId: string;
    blockId: string;
    now?: string;
  },
):
  | { ok: true; page: DeskPageDetail }
  | { ok: false; code: "page_not_found" | "unknown_block" | "cannot_delete_last_block" } {
  const page = db.prepare("SELECT id FROM pages WHERE id = ?").get(input.pageId);
  if (!page) return { ok: false, code: "page_not_found" };
  const existing = db
    .prepare("SELECT id, position FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(input.pageId)
    .map((item) => ({ id: String(item.id), position: Number(item.position) }));
  const targetIndex = existing.findIndex((block) => block.id === input.blockId);
  if (targetIndex === -1) return { ok: false, code: "unknown_block" };
  if (existing.length <= 1) return { ok: false, code: "cannot_delete_last_block" };
  const deletedPos = existing[targetIndex]?.position ?? targetIndex;
  db.prepare("DELETE FROM page_blocks WHERE page_id = ? AND id = ?").run(
    input.pageId,
    input.blockId,
  );
  if (deletedPos < existing.length - 1) {
    const offset = existing.length + 1;
    db.prepare(
      "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position > ?",
    ).run(offset, input.pageId, deletedPos);
    db.prepare(
      "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position > ?",
    ).run(offset + 1, input.pageId, deletedPos + offset);
  }
  const ts = input.now ?? nowIso();
  db.prepare("UPDATE pages SET version = version + 1, updated_at = ? WHERE id = ?").run(
    ts,
    input.pageId,
  );
  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail };
}

export function revertPageBlockRevision(
  db: DatabaseSync,
  input: {
    pageId: string;
    blockId: string;
    revisionId?: string;
    now?: string;
  },
):
  | { ok: true; page: DeskPageDetail }
  | { ok: false; code: "page_not_found" | "unknown_block" | "revision_not_found" } {
  const page = db.prepare("SELECT id FROM pages WHERE id = ?").get(input.pageId);
  if (!page) return { ok: false, code: "page_not_found" };
  const block = db
    .prepare("SELECT text FROM page_blocks WHERE page_id = ? AND id = ?")
    .get(input.pageId, input.blockId);
  if (!block) return { ok: false, code: "unknown_block" };

  const rev = input.revisionId
    ? db
        .prepare(
          "SELECT id, prev_text AS prevText FROM page_block_revisions WHERE page_id = ? AND block_id = ? AND id = ?",
        )
        .get(input.pageId, input.blockId, input.revisionId)
    : db
        .prepare(
          `SELECT id, prev_text AS prevText FROM page_block_revisions
           WHERE page_id = ? AND block_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(input.pageId, input.blockId);
  if (!rev) return { ok: false, code: "revision_not_found" };

  const ts = input.now ?? nowIso();
  const prevText = String(decodeText(block.text));
  const restoredText = String(decodeText(rev.prevText));

  db.prepare(
    `UPDATE page_blocks
     SET text = ?, block_version = block_version + 1, last_edited_by = 'user'
     WHERE page_id = ? AND id = ?`,
  ).run(encodeText(restoredText), input.pageId, input.blockId);

  recordBlockRevision(db, {
    pageId: input.pageId,
    blockId: input.blockId,
    prevText,
    nextText: restoredText,
    editedBy: "user",
    reason: "一键撤销修订",
    runId: null,
    now: ts,
  });

  db.prepare("UPDATE pages SET version = version + 1, updated_at = ? WHERE id = ?").run(
    ts,
    input.pageId,
  );
  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail };
}

export function resolvePageBlockSuggestion(
  db: DatabaseSync,
  input: {
    pageId: string;
    suggestionId: string;
    decision: "accept" | "dismiss";
    now?: string;
  },
):
  | { ok: true; page: DeskPageDetail }
  | { ok: false; code: "page_not_found" | "suggestion_not_found" | "suggestion_not_open" } {
  const page = db.prepare("SELECT id FROM pages WHERE id = ?").get(input.pageId);
  if (!page) return { ok: false, code: "page_not_found" };
  const suggestion = db
    .prepare(
      `SELECT id, block_id AS blockId, proposed_text AS proposedText, status
       FROM page_block_suggestions WHERE page_id = ? AND id = ?`,
    )
    .get(input.pageId, input.suggestionId);
  if (!suggestion) return { ok: false, code: "suggestion_not_found" };
  if (String(suggestion.status) !== "open") return { ok: false, code: "suggestion_not_open" };

  const ts = input.now ?? nowIso();
  const nextStatus = input.decision === "accept" ? "accepted" : "dismissed";
  db.prepare(
    "UPDATE page_block_suggestions SET status = ?, updated_at = ? WHERE page_id = ? AND id = ?",
  ).run(nextStatus, ts, input.pageId, input.suggestionId);

  if (input.decision === "accept") {
    const blockId = String(suggestion.blockId);
    const block = db
      .prepare("SELECT text FROM page_blocks WHERE page_id = ? AND id = ?")
      .get(input.pageId, blockId);
    if (block) {
      const prevText = String(decodeText(block.text));
      const proposedText = String(decodeText(suggestion.proposedText));
      if (proposedText === "") {
        deletePageBlockByUser(db, { pageId: input.pageId, blockId, now: ts });
      } else {
        db.prepare(
          `UPDATE page_blocks
           SET text = ?, block_version = block_version + 1, last_edited_by = 'user'
           WHERE page_id = ? AND id = ?`,
        ).run(encodeText(proposedText), input.pageId, blockId);
        recordBlockRevision(db, {
          pageId: input.pageId,
          blockId,
          prevText,
          nextText: proposedText,
          editedBy: "user",
          reason: "采纳 Coworker 修订建议",
          runId: null,
          now: ts,
        });
        db.prepare("UPDATE pages SET version = version + 1, updated_at = ? WHERE id = ?").run(
          ts,
          input.pageId,
        );
      }
    }
  }

  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail };
}

export type TopicPageWriteResult =
  | { ok: true; page: Page }
  | {
      ok: false;
      code:
        | "thread_not_found"
        | "secretary_forbidden"
        | "cross_topic_denied"
        | "page_write_rejected";
    };

export function commitPageForTopic(
  db: DatabaseSync,
  input: {
    actorTopicId: string;
    threadId: string;
    runId: string;
    now?: string;
    change: PageChange;
  },
): TopicPageWriteResult {
  const thread = db
    .prepare("SELECT session_kind AS sessionKind, topic_id AS topicId FROM threads WHERE id = ?")
    .get(input.threadId);
  if (!thread) return { ok: false, code: "thread_not_found" };
  if (thread.sessionKind === "secretary") return { ok: false, code: "secretary_forbidden" };
  if (String(thread.topicId) !== input.actorTopicId) {
    return { ok: false, code: "cross_topic_denied" };
  }
  const page = commitPage(db, input.threadId, input.runId, input.now ?? nowIso(), input.change);
  return page ? { ok: true, page } : { ok: false, code: "page_write_rejected" };
}

function assertPageTopicAccess(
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

export function setPageBlockCheckState(
  db: DatabaseSync,
  input: {
    pageId: string;
    blockId: string;
    checked: boolean;
    actorTopicId?: string;
    now?: string;
  },
):
  | { ok: true; checkState: PageCheckState }
  | { ok: false; code: "page_not_found" | "cross_topic_denied" | "unknown_block" } {
  const access = assertPageTopicAccess(db, input.pageId, input.actorTopicId);
  if (!access.ok) return access;
  const block = db
    .prepare("SELECT 1 FROM page_blocks WHERE page_id = ? AND id = ?")
    .get(input.pageId, input.blockId);
  if (!block) return { ok: false, code: "unknown_block" };
  const updatedAt = input.now ?? nowIso();
  db.prepare(
    `INSERT INTO page_checkstates (page_id, block_id, checked, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(page_id, block_id) DO UPDATE SET
       checked = excluded.checked,
       updated_at = excluded.updated_at`,
  ).run(input.pageId, input.blockId, input.checked ? 1 : 0, updatedAt);
  return {
    ok: true,
    checkState: pageCheckStateSchema.parse({
      pageId: input.pageId,
      blockId: input.blockId,
      checked: input.checked,
      updatedAt,
    }),
  };
}

export function listPageCheckStates(
  db: DatabaseSync,
  pageId: string,
  actorTopicId?: string,
):
  | { ok: true; checkStates: PageCheckState[] }
  | { ok: false; code: "page_not_found" | "cross_topic_denied" } {
  const access = assertPageTopicAccess(db, pageId, actorTopicId);
  if (!access.ok) return access;
  const rows = db
    .prepare(
      `SELECT pc.page_id AS pageId, pc.block_id AS blockId, pc.checked, pc.updated_at AS updatedAt
       FROM page_checkstates pc
       JOIN page_blocks pb ON pb.page_id = pc.page_id AND pb.id = pc.block_id
       WHERE pc.page_id = ? ORDER BY pb.position`,
    )
    .all(pageId);
  return {
    ok: true,
    checkStates: rows.map((row) =>
      pageCheckStateSchema.parse({
        pageId: row.pageId,
        blockId: row.blockId,
        checked: Number(row.checked) === 1,
        updatedAt: row.updatedAt,
      }),
    ),
  };
}

export function addPageAnnotation(
  db: DatabaseSync,
  input: {
    pageId: string;
    blockId: string;
    body: string;
    actorTopicId?: string;
    now?: string;
  },
):
  | { ok: true; annotation: PageAnnotation }
  | { ok: false; code: "page_not_found" | "cross_topic_denied" | "unknown_block" } {
  const access = assertPageTopicAccess(db, input.pageId, input.actorTopicId);
  if (!access.ok) return access;
  const block = db
    .prepare("SELECT 1 FROM page_blocks WHERE page_id = ? AND id = ?")
    .get(input.pageId, input.blockId);
  if (!block) return { ok: false, code: "unknown_block" };
  const ts = input.now ?? nowIso();
  const id = randomUUID();
  const annotation = pageAnnotationSchema.parse({
    id,
    pageId: input.pageId,
    blockId: input.blockId,
    body: input.body,
    status: "open",
    createdAt: ts,
    updatedAt: ts,
  });
  db.prepare(
    `INSERT INTO page_annotations (id, page_id, block_id, body, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'open', ?, ?)`,
  ).run(id, input.pageId, input.blockId, encodeText(annotation.body), ts, ts);
  return { ok: true, annotation };
}

export function listPageAnnotations(
  db: DatabaseSync,
  pageId: string,
  actorTopicId?: string,
):
  | { ok: true; annotations: PageAnnotation[] }
  | { ok: false; code: "page_not_found" | "cross_topic_denied" } {
  const access = assertPageTopicAccess(db, pageId, actorTopicId);
  if (!access.ok) return access;
  const rows = db
    .prepare(
      `SELECT id, page_id AS pageId, block_id AS blockId, body, status, created_at AS createdAt, updated_at AS updatedAt
       FROM page_annotations WHERE page_id = ? ORDER BY created_at, id`,
    )
    .all(pageId);
  return {
    ok: true,
    annotations: rows.map((row) =>
      pageAnnotationSchema.parse({
        id: row.id,
        pageId: row.pageId,
        blockId: row.blockId,
        body: decodeText(row.body),
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }),
    ),
  };
}

export function deletePageAnnotation(
  db: DatabaseSync,
  input: {
    pageId: string;
    annotationId: string;
    actorTopicId?: string;
  },
):
  | { ok: true; id: string }
  | { ok: false; code: "page_not_found" | "cross_topic_denied" | "annotation_not_found" } {
  const access = assertPageTopicAccess(db, input.pageId, input.actorTopicId);
  if (!access.ok) return access;
  const deleted = db
    .prepare("DELETE FROM page_annotations WHERE page_id = ? AND id = ?")
    .run(input.pageId, input.annotationId);
  return deleted.changes > 0
    ? { ok: true, id: input.annotationId }
    : { ok: false, code: "annotation_not_found" };
}

export function updatePageAnnotationsStatus(
  db: DatabaseSync,
  input: {
    pageId: string;
    annotationIds: readonly string[];
    status: PageAnnotationStatus;
    now?: string;
  },
): PageAnnotation[] {
  if (input.annotationIds.length === 0) return [];
  const ts = input.now ?? nowIso();
  const stmt = db.prepare(
    `UPDATE page_annotations SET status = ?, updated_at = ?
     WHERE page_id = ? AND id = ?
     RETURNING id, page_id AS pageId, block_id AS blockId, body, status, created_at AS createdAt, updated_at AS updatedAt`,
  );
  const updated: PageAnnotation[] = [];
  for (const annotationId of input.annotationIds) {
    const row = stmt.get(input.status, ts, input.pageId, annotationId);
    if (row) {
      updated.push(
        pageAnnotationSchema.parse({
          id: row.id,
          pageId: row.pageId,
          blockId: row.blockId,
          body: decodeText(row.body),
          status: row.status,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        }),
      );
    }
  }
  return updated;
}

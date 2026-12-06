import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type DeskPageDetail,
  deskPageDetailSchema,
  type Page,
  type PageAnnotation,
  type PageAnnotationStatus,
  type PageBlockMutation,
  type PageChange,
  type PageCheckState,
  type PageWriteResult,
  pageAnnotationSchema,
  pageCheckStateSchema,
  pageSchema,
  type TopicPage,
  topicPageSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

const nowIso = () => new Date().toISOString();
const decodeSummaryText = (stored: unknown): string => {
  const raw = String(stored ?? "");
  return raw === "" ? "" : String(decodeText(raw));
};

export function readPage(db: DatabaseSync, threadId: string): Page | null {
  const page = db
    .prepare(
      `SELECT id, thread_id AS threadId, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId FROM pages WHERE thread_id = ?`,
    )
    .get(threadId);
  if (!page) return null;
  const blocks = db
    .prepare("SELECT id, text FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(String(page.id))
    .map(({ id, text }) => ({ id, text: decodeText(text) }));
  return pageSchema.parse({ ...page, blocks });
}

export function readPageById(db: DatabaseSync, pageId: string): TopicPage | null {
  const row = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId FROM pages WHERE id = ?`,
    )
    .get(pageId);
  if (!row) return null;
  const blocks = db
    .prepare("SELECT id, text FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(String(row.id))
    .map(({ id, text }) => ({ id, text: decodeText(text) }));
  return topicPageSchema.parse({ ...row, blocks });
}

export function getPageTopicId(db: DatabaseSync, pageId: string): string | null {
  const row = db.prepare("SELECT topic_id AS topicId FROM pages WHERE id = ?").get(pageId);
  return row ? String(row.topicId) : null;
}

export function readPageDetail(db: DatabaseSync, pageId: string): DeskPageDetail | null {
  const row = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId, last_changed_block_ids AS lastChangedBlockIds,
        last_change_summary AS lastChangeSummary
       FROM pages WHERE id = ?`,
    )
    .get(pageId);
  if (!row) return null;
  const blocks = db
    .prepare("SELECT id, text FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(pageId)
    .map(({ id, text }) => ({ id, text: decodeText(text) }));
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
  return deskPageDetailSchema.parse({
    id: row.id,
    topicId: row.topicId,
    threadId: row.threadId,
    version: row.version,
    blocks,
    updatedAt: row.updatedAt,
    updatedByRunId: row.updatedByRunId,
    checkStates,
    annotations,
    lastChangedBlockIds: JSON.parse(String(row.lastChangedBlockIds ?? "[]")),
    lastChangeSummary: decodeSummaryText(row.lastChangeSummary),
  });
}

export function listPagesByTopic(db: DatabaseSync, topicId: string): TopicPage[] {
  const rows = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId FROM pages WHERE topic_id = ?
       ORDER BY updated_at DESC, id DESC`,
    )
    .all(topicId);
  const blockStmt = db.prepare(
    "SELECT id, text FROM page_blocks WHERE page_id = ? ORDER BY position",
  );
  return rows.map((row) => {
    const blocks = blockStmt
      .all(String(row.id))
      .map(({ id, text }) => ({ id, text: decodeText(text) }));
    return topicPageSchema.parse({ ...row, blocks });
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
  const row = db
    .prepare(
      `SELECT id, topic_id AS topicId, thread_id AS threadId, version, updated_at AS updatedAt,
        updated_by_run_id AS updatedByRunId FROM pages WHERE id = ?`,
    )
    .get(pageId);
  if (!row) return { ok: false, code: "page_not_found" };
  if (String(row.topicId) !== actorTopicId) return { ok: false, code: "cross_topic_denied" };
  const blocks = db
    .prepare("SELECT id, text FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(String(row.id))
    .map(({ id, text }) => ({ id, text: decodeText(text) }));
  return { ok: true, page: topicPageSchema.parse({ ...row, blocks }) };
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
    const pageId = randomUUID();
    const created = db
      .prepare(`
      INSERT INTO pages (id, topic_id, thread_id, version, updated_at, updated_by_run_id, last_changed_block_ids, last_change_summary)
      VALUES (?, ?, ?, 1, ?, ?, '[]', ?) ON CONFLICT(thread_id) DO NOTHING
    `)
      .run(pageId, thread.topicId, threadId, now, runId, encodeText(""));
    if (!created.changes) return null;
    const insert = db.prepare(
      "INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)",
    );
    for (const [position, text] of change.blocks.entries()) {
      insert.run(pageId, randomUUID(), position, encodeText(text));
    }
  } else if (change.operation === "replace_block") {
    const moved = db
      .prepare(`
      UPDATE pages SET version = version + 1, updated_at = ?, updated_by_run_id = ?,
        last_changed_block_ids = ?, last_change_summary = ?
      WHERE thread_id = ? AND version = ?
        AND EXISTS (SELECT 1 FROM page_blocks WHERE page_id = pages.id AND id = ?)
      RETURNING id
    `)
      .get(
        now,
        runId,
        JSON.stringify([change.blockId]),
        encodeText("已原地修订 1 个区块"),
        threadId,
        change.expectedVersion,
        change.blockId,
      );
    if (!moved) return null;
    db.prepare("UPDATE page_blocks SET text = ? WHERE page_id = ? AND id = ?").run(
      encodeText(change.text),
      String(moved.id),
      change.blockId,
    );
  } else {
    const moved = db
      .prepare(`
      UPDATE pages SET version = version + 1, updated_at = ?, updated_by_run_id = ?
      WHERE thread_id = ? AND version = ?
      RETURNING id
    `)
      .get(now, runId, threadId, change.expectedVersion);
    if (!moved) return null;
    const pageId = String(moved.id);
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
      // Shift surviving blocks in-place so existing block_ids are never deleted and
      // page_checkstates / page_annotations remain intact.
      if (insertAt < existing.length) {
        const offset = existing.length + 1;
        db.prepare(
          "UPDATE page_blocks SET position = position + ? WHERE page_id = ? AND position >= ?",
        ).run(offset, pageId, insertAt);
        db.prepare("INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)").run(
          pageId,
          newBlockId,
          insertAt,
          encodeText(change.text),
        );
        db.prepare(
          "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position >= ?",
        ).run(offset - 1, pageId, insertAt + offset);
      } else {
        db.prepare("INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)").run(
          pageId,
          newBlockId,
          insertAt,
          encodeText(change.text),
        );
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
  preset: { pageId: string; blocks: ReadonlyArray<{ id: string; text: string }> },
): Page | null {
  if (preset.blocks.length === 0) return null;
  const thread = db
    .prepare("SELECT session_kind AS sessionKind, topic_id AS topicId FROM threads WHERE id = ?")
    .get(threadId);
  if (thread?.sessionKind !== "worker" || typeof thread.topicId !== "string") {
    return null;
  }
  const created = db
    .prepare(`
      INSERT INTO pages (id, topic_id, thread_id, version, updated_at, updated_by_run_id, last_changed_block_ids, last_change_summary)
      VALUES (?, ?, ?, 1, ?, ?, '[]', ?) ON CONFLICT(thread_id) DO NOTHING
    `)
    .run(preset.pageId, thread.topicId, threadId, now, runId, encodeText(""));
  if (!created.changes) return null;
  const insert = db.prepare(
    "INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)",
  );
  for (const [position, block] of preset.blocks.entries()) {
    insert.run(preset.pageId, block.id, position, encodeText(block.text));
  }
  return readPage(db, threadId);
}

export type CommitPageBatchResult =
  | { ok: true; page: DeskPageDetail; changedBlockIds: string[] }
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
  },
): CommitPageBatchResult {
  if (input.changes.length === 0) {
    const existingPage = readPageDetail(db, input.pageId);
    return existingPage
      ? { ok: true, page: existingPage, changedBlockIds: [] }
      : { ok: false, code: "page_not_found" };
  }
  const pageRow = db
    .prepare(
      "SELECT id, thread_id AS threadId, version, updated_by_run_id AS updatedByRunId FROM pages WHERE id = ?",
    )
    .get(input.pageId);
  if (!pageRow) return { ok: false, code: "page_not_found" };
  if (Number(pageRow.version) !== input.expectedVersion) {
    return { ok: false, code: "stale_version" };
  }

  const threadId = String(pageRow.threadId);
  let effectiveRunId = String(pageRow.updatedByRunId);
  if (input.runId) {
    const hasRun = db
      .prepare("SELECT 1 FROM runs WHERE thread_id = ? AND id = ?")
      .get(threadId, input.runId);
    if (hasRun) effectiveRunId = input.runId;
  }

  const blockIds = db
    .prepare("SELECT id FROM page_blocks WHERE page_id = ? ORDER BY position")
    .all(input.pageId)
    .map((item) => String(item.id));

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
    if (change.expectedVersion !== input.expectedVersion) {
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
    .get(ts, effectiveRunId, input.pageId, input.expectedVersion);
  if (!moved) return { ok: false, code: "stale_version" };

  const changedIds = new Set<string>();
  for (const { change, newBlockId } of planned) {
    if (change.operation === "replace_block") {
      db.prepare("UPDATE page_blocks SET text = ? WHERE page_id = ? AND id = ?").run(
        encodeText(change.text),
        input.pageId,
        change.blockId,
      );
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
        db.prepare("INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)").run(
          input.pageId,
          insertedId,
          insertAt,
          encodeText(change.text),
        );
        db.prepare(
          "UPDATE page_blocks SET position = position - ? WHERE page_id = ? AND position >= ?",
        ).run(offset - 1, input.pageId, insertAt + offset);
      } else {
        db.prepare("INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)").run(
          input.pageId,
          insertedId,
          insertAt,
          encodeText(change.text),
        );
      }
      changedIds.add(insertedId);
    } else {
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
  const summary =
    input.changeSummary?.trim() ||
    (changedBlockIds.length > 0
      ? `已原地修订 ${changedBlockIds.length} 个区块`
      : "已完成块级结构调整");
  db.prepare(
    "UPDATE pages SET last_changed_block_ids = ?, last_change_summary = ? WHERE id = ?",
  ).run(JSON.stringify(changedBlockIds), encodeText(summary), input.pageId);

  const detail = readPageDetail(db, input.pageId);
  if (!detail) return { ok: false, code: "page_not_found" };
  return { ok: true, page: detail, changedBlockIds };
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

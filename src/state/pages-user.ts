import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type DeskPageDetail,
  type PageAnnotation,
  type PageAnnotationStatus,
  type PageCheckState,
  type PageKind,
  pageAnnotationSchema,
  pageCheckStateSchema,
} from "../contracts/index.js";
import {
  assertPageTopicAccess,
  derivePageTitle,
  nowIso,
  readPageDetail,
  recordBlockRevision,
} from "./pages-read.js";
import { decodeText, encodeText } from "./storage-text.js";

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

export function deleteTopicSubpageByUser(
  db: DatabaseSync,
  pageId: string,
):
  | { ok: true; pageId: string; topicId: string }
  | { ok: false; code: "page_not_found" | "cannot_delete_hub_page" } {
  const row = db.prepare("SELECT id, topic_id, kind FROM pages WHERE id = ?").get(pageId);
  if (!row) return { ok: false, code: "page_not_found" };
  if (row.kind === "hub") return { ok: false, code: "cannot_delete_hub_page" };
  db.prepare("UPDATE attention_items SET page_id = NULL WHERE page_id = ?").run(pageId);
  db.prepare("DELETE FROM page_annotations WHERE page_id = ?").run(pageId);
  db.prepare("DELETE FROM page_checkstates WHERE page_id = ?").run(pageId);
  db.prepare("DELETE FROM page_block_revisions WHERE page_id = ?").run(pageId);
  db.prepare("DELETE FROM page_block_suggestions WHERE page_id = ?").run(pageId);
  db.prepare("DELETE FROM page_blocks WHERE page_id = ?").run(pageId);
  db.prepare("DELETE FROM pages WHERE id = ?").run(pageId);
  return { ok: true, pageId: String(row.id), topicId: String(row.topic_id) };
}

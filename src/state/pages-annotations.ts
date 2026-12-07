import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type PageAnnotation,
  type PageAnnotationStatus,
  type PageCheckState,
  pageAnnotationSchema,
  pageCheckStateSchema,
} from "../contracts/index.js";
import { assertPageTopicAccess, nowIso } from "./pages-read.js";
import { decodeText, encodeText } from "./storage-text.js";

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

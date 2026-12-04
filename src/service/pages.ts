import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Page, type PageChange, type PageWriteResult, pageSchema } from "../contracts.js";
import { decodeText, encodeText } from "./storage-text.js";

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

export function checkPageChange(page: Page | null, change: PageChange): PageWriteResult {
  if (change.operation === "create") {
    return page ? { accepted: false, code: "page_exists" } : { accepted: true };
  }
  if (!page) return { accepted: false, code: "page_not_found" };
  if (page.version !== change.expectedVersion) return { accepted: false, code: "stale_version" };
  if (!page.blocks.some(({ id }) => id === change.blockId)) {
    return { accepted: false, code: "unknown_block" };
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
    const pageId = randomUUID();
    const created = db
      .prepare(`
      INSERT INTO pages (id, thread_id, version, updated_at, updated_by_run_id)
      VALUES (?, ?, 1, ?, ?) ON CONFLICT(thread_id) DO NOTHING
    `)
      .run(pageId, threadId, now, runId);
    if (!created.changes) return null;
    const insert = db.prepare(
      "INSERT INTO page_blocks (page_id, id, position, text) VALUES (?, ?, ?, ?)",
    );
    for (const [position, text] of change.blocks.entries()) {
      insert.run(pageId, randomUUID(), position, encodeText(text));
    }
  } else {
    const moved = db
      .prepare(`
      UPDATE pages SET version = version + 1, updated_at = ?, updated_by_run_id = ?
      WHERE thread_id = ? AND version = ?
        AND EXISTS (SELECT 1 FROM page_blocks WHERE page_id = pages.id AND id = ?)
      RETURNING id
    `)
      .get(now, runId, threadId, change.expectedVersion, change.blockId);
    if (!moved) return null;
    db.prepare("UPDATE page_blocks SET text = ? WHERE page_id = ? AND id = ?").run(
      encodeText(change.text),
      String(moved.id),
      change.blockId,
    );
  }
  return readPage(db, threadId);
}

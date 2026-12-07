import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  DeskPageDetail,
  Page,
  PageBlockMutation,
  PageChange,
  PageKind,
} from "../contracts/index.js";
import {
  chooseKindForNewTopicPage,
  derivePageTitle,
  nowIso,
  readPage,
  readPageById,
  readPageDetail,
  recordBlockRevision,
} from "./pages-read.js";
import { decodeText, encodeText } from "./storage-text.js";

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

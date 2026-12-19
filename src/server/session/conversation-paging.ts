import { createHash } from "node:crypto";
import { decodeText, encodeText, type Row, stmt } from "../infra/sql-primitives.js";
import type { SqliteExecutor } from "../infra/sqlite-executor.js";
import {
  type ConversationRead,
  type ConversationSearch,
  conversationReadSchema,
  conversationSearchSchema,
  type MessagePage,
  type TranscriptPagingPort,
} from "../tools/transcript-paging.js";

const PAGE_CHARS = 4096;
const NEIGHBOR_CHARS = 512;
const SNIPPET_CHARS = 240;

// Only the host emits MATCH operators. A quoted phrase is a single term even on relaxation.
function queryGroups(query: string) {
  const groups: string[][] = [[]];
  for (const token of query.matchAll(/"([^"]*)"|[^\s"]+/gu)) {
    const current = groups.at(-1);
    const word = (token[1] ?? token[0]).trim();
    if (token[1] === undefined && word === "OR") {
      if (current?.length) groups.push([]);
    } else if ((token[1] !== undefined || word !== "AND") && /[\p{L}\p{N}]/u.test(word)) {
      current?.push(word);
    }
  }
  return groups.filter((group) => group.length);
}

function location(row: Row) {
  return {
    messageId: String(row.id),
    position: Number(row.position),
    role: row.role === "user" ? ("user" as const) : ("assistant" as const),
    createdAt: String(row.created_at),
  };
}

function readPage(row: Row, offset: number, size: number): MessagePage {
  const original = decodeText(row.text);
  // Offsets count code points. Avoid allocating one array element per character
  // for an entire archived transcript just to read a small page.
  let start = 0;
  let end = 0;
  let index = 0;
  for (const char of original) {
    if (index >= offset + size) break;
    end += char.length;
    if (index < offset) start = end;
    index++;
  }
  return {
    ...location(row),
    text: original.slice(start, end),
    offset,
    nextOffset: end < original.length ? index : null,
  };
}

function excerpt(text: string, terms: readonly string[]) {
  let marked = text;
  if (!text.includes("<b>")) {
    const lowered = text.toLowerCase();
    const term = terms.find((word) => lowered.includes(word.toLowerCase()));
    if (term) {
      const at = lowered.indexOf(term.toLowerCase());
      marked =
        text.slice(0, at) +
        "<b>" +
        text.slice(at, at + term.length) +
        "</b>" +
        text.slice(at + term.length);
    }
  }
  const start = Math.max(0, marked.indexOf("<b>") - 64);
  const end = start + SNIPPET_CHARS;
  return (start ? "…" : "") + marked.slice(start, end) + (marked.length > end ? "…" : "");
}

function search(
  executor: SqliteExecutor,
  threadId: string,
  input: ConversationSearch,
): ReturnType<TranscriptPagingPort["search"]> {
  const { query, role, since, until, limit = 8, cursor } = conversationSearchSchema.parse(input);
  const groups = queryGroups(query);
  const terms = groups.flat();
  if (!terms.length) return { ok: false, code: "invalid_query" };
  const start = since ? Date.parse(since) : null;
  const end = until ? Date.parse(until.length === 10 ? `${until}T23:59:59.999Z` : until) : null;
  if (start !== null && end !== null && start > end) return { ok: false, code: "invalid_query" };

  const key = createHash("sha256")
    .update(JSON.stringify([threadId, groups, role, start, end]))
    .digest("hex")
    .slice(0, 24);
  let before = Number.MAX_SAFE_INTEGER;
  if (cursor) {
    const parts = cursor.split(".");
    before = Number(parts[1]);
    if (parts.length !== 2 || parts[0] !== key || !Number.isSafeInteger(before) || before <= 0) {
      return { ok: false, code: "invalid_cursor" };
    }
  }
  const filters = `m.thread_id = ? AND (? IS NULL OR m.role = ?)
    AND (? IS NULL OR julianday(m.created_at) >= julianday(? / 1000.0, 'unixepoch'))
    AND (? IS NULL OR julianday(m.created_at) <= julianday(? / 1000.0, 'unixepoch'))`;
  const { db } = executor;
  const lookup = (alternatives: string[][], literal: boolean) => {
    const expression = alternatives
      .map((group) => group.map((word) => `"${word.replaceAll('"', '""')}"`).join(" AND "))
      .join(" OR ");
    const match = literal
      ? `(${alternatives.map((group) => `(${group.map(() => "instr(lower(json_extract(m.text, '$')), lower(json_extract(?, '$'))) > 0").join(" AND ")})`).join(" OR ")})`
      : "messages_fts MATCH json_extract(?, '$')";
    const join = literal ? "" : "JOIN messages_fts ON messages_fts.rowid = m.message_rowid";
    const source = `FROM session_live_messages m ${join} WHERE ${filters} AND ${match}`;
    const args = [
      threadId,
      role ?? null,
      role ?? null,
      start,
      start,
      end,
      end,
      ...(literal ? alternatives.flat().map(encodeText) : [encodeText(expression)]),
    ];
    const total = Number(db.prepare(`SELECT count(*) AS n ${source}`).get(...args)?.n);
    const snippet = literal ? "m.text" : "snippet(messages_fts, 0, '<b>', '</b>', '…', 24)";
    const rows = total
      ? db
          .prepare(
            `SELECT m.id, m.role, m.position, m.created_at, ${snippet} AS excerpt
       ${source} AND m.position < ? ORDER BY m.position DESC LIMIT ?`,
          )
          .all(...args, before, limit + 1)
      : [];
    const items = rows.slice(0, limit).map((row) => ({
      ...location(row),
      snippet: excerpt(literal ? decodeText(row.excerpt) : String(row.excerpt), terms),
    }));
    return {
      total,
      items,
      nextCursor: rows.length > limit ? `${key}.${items.at(-1)?.position}` : null,
    };
  };
  let page = lookup(groups, false);
  const relaxed = page.total === 0;
  if (relaxed) {
    // unicode61 treats uninterrupted CJK text as one token. Preserve AND groups
    // for literal CJK matches before relaxing a multi-term query into alternatives.
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query))
      page = lookup(groups, true);
    const anyTerm = terms.map((term) => [term]);
    if (!page.total && groups.some((group) => group.length > 1)) page = lookup(anyTerm, false);
    if (!page.total) page = lookup(anyTerm, true);
  }
  return { ok: true, relaxed: relaxed && page.total > 0, ...page };
}

function read(
  executor: SqliteExecutor,
  threadId: string,
  input: ConversationRead,
): ReturnType<TranscriptPagingPort["read"]> {
  const { message_id, around = 0, offset = 0 } = conversationReadSchema.parse(input);
  const select =
    "SELECT id, position, role, created_at, text FROM session_live_messages WHERE thread_id = ?";
  const row = stmt(executor.db, `${select} AND id = ?`).get(threadId, message_id);
  if (!row) return { ok: false, code: "message_not_found" };
  const neighbors = (prior: boolean) => {
    if (!around) return [];
    const order = prior ? "< ? ORDER BY position DESC" : "> ? ORDER BY position ASC";
    const rows = stmt(executor.db, `${select} AND position ${order} LIMIT ?`).all(
      threadId,
      Number(row.position),
      around,
    );
    return (prior ? rows.reverse() : rows).map((item) => readPage(item, 0, NEIGHBOR_CHARS));
  };
  return {
    ok: true,
    ...readPage(row, offset, PAGE_CHARS),
    before: neighbors(true),
    after: neighbors(false),
  };
}

export function bindTranscript(executor: SqliteExecutor, threadId: string): TranscriptPagingPort {
  return {
    search: (input) => executor.transaction(() => search(executor, threadId, input), "BEGIN"),
    read: (input) => executor.transaction(() => read(executor, threadId, input), "BEGIN"),
  };
}

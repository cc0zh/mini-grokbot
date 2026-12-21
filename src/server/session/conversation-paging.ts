import { createHash } from "node:crypto";
import {
  type ConversationRead,
  type ConversationSearch,
  conversationReadSchema,
  conversationSearchSchema,
} from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { decodeText, encodeText, type Row, stmt } from "../infra/sql-primitives.js";
import type { SqliteDatabase, SqliteExecutor } from "../infra/sqlite-executor.js";

export const TRANSCRIPT_INDEX_DDL = `
  CREATE TABLE IF NOT EXISTS session_message_media (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    description TEXT NOT NULL CHECK (json_type(description)='text'),
    seen INTEGER NOT NULL CHECK (seen IN (0,1)),
    PRIMARY KEY (thread_id,message_id,asset),
    FOREIGN KEY (thread_id,message_id) REFERENCES messages(thread_id,id) ON DELETE CASCADE
  ) STRICT;
  CREATE VIEW IF NOT EXISTS session_search_documents AS
    SELECT m.rowid AS docid, json_quote(json_extract(m.text,'$') || coalesce((
      SELECT char(10) || group_concat(json_extract(a.description,'$'),char(10))
      FROM session_message_media a WHERE a.thread_id=m.thread_id AND a.message_id=m.id
    ),'')) AS body FROM messages m;
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(words, chars, tokenize = 'unicode61');
  CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, words, chars)
      SELECT docid, transcript_words(body), transcript_chars(body) FROM session_search_documents WHERE docid=new.rowid;
  END;
  CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF text, rowid ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
    INSERT INTO messages_fts(rowid, words, chars)
      SELECT docid, transcript_words(body), transcript_chars(body) FROM session_search_documents WHERE docid=new.rowid;
  END;
  CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
  END;
  INSERT INTO messages_fts(rowid, words, chars)
    SELECT docid, transcript_words(body), transcript_chars(body) FROM session_search_documents
    WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = docid);
  CREATE TRIGGER IF NOT EXISTS messages_media_insert AFTER INSERT ON session_message_media BEGIN
    UPDATE messages SET text=text WHERE thread_id=new.thread_id AND id=new.message_id;
  END;
  CREATE TRIGGER IF NOT EXISTS messages_media_update AFTER UPDATE OF description ON session_message_media BEGIN
    UPDATE messages SET text=text WHERE thread_id=new.thread_id AND id=new.message_id;
  END;
  CREATE TRIGGER IF NOT EXISTS messages_media_delete AFTER DELETE ON session_message_media BEGIN
    UPDATE messages SET text=text WHERE thread_id=old.thread_id AND id=old.message_id;
  END;
`;

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const runs = /[\p{L}\p{N}\p{M}]+/gu;
type SearchColumn = "words" | "chars";

// Use the same token stream for triggers, backfill, MATCH and source-text highlighting.
// Positions are UTF-16 offsets into the original string, never into the space-separated index.
function* searchTokens(text: string, column: SearchColumn) {
  for (const match of text.matchAll(runs)) {
    const word = match[0];
    const at = match.index;
    if (!cjk.test(word)) {
      yield { token: word.toLowerCase(), start: at, end: at + word.length };
    } else if (column === "words") {
      for (const { segment, index, isWordLike } of segmenter.segment(word)) {
        if (isWordLike)
          yield {
            token: segment.toLowerCase(),
            start: at + index,
            end: at + index + segment.length,
          };
      }
    } else {
      let start = 0;
      let offset = 0;
      for (const char of word) {
        if (cjk.test(char)) {
          if (offset > start)
            yield {
              token: word.slice(start, offset).toLowerCase(),
              start: at + start,
              end: at + offset,
            };
          yield { token: char, start: at + offset, end: at + offset + char.length };
          start = offset + char.length;
        }
        offset += char.length;
      }
      if (offset > start)
        yield { token: word.slice(start).toLowerCase(), start: at + start, end: at + offset };
    }
  }
}

export function prepareTranscriptIndex(db: SqliteDatabase) {
  for (const column of ["words", "chars"] as const) {
    db.function(`transcript_${column}`, { deterministic: true }, (value) =>
      Array.from(searchTokens(decodeText(value), column), ({ token }) => token).join(" "),
    );
  }
  const columns = stmt(db, "PRAGMA table_info(messages_fts)").all();
  if (columns.length === 1 && columns[0]?.name === "text") {
    // Only the derived index is disposable. DDL, trigger replacement and backfill
    // run under the same BEGIN IMMEDIATE as the rest of the session migration.
    db.exec(`DROP TRIGGER IF EXISTS messages_fts_insert;
      DROP TRIGGER IF EXISTS messages_fts_update;
      DROP TRIGGER IF EXISTS messages_fts_delete;
      DROP TABLE messages_fts;`);
  }
}

const SEARCH_PAGE_SIZE = 8;
const OUTPUT_TOKEN_BUDGET = 3000;
const HALF_LIFE_MS = 30 * 86_400_000;
const MAX_MONTHS = 24;
const READ_TOKEN_BUDGET = 4000;
const READ_OVERHEAD_TOKENS = 300;
const MAX_AROUND = 3;

const tokens = (value: unknown) => estimateTextTokens(JSON.stringify(value));
function rankScore(bm25: number, ageMs: number) {
  return -bm25 * 0.5 ** (Math.max(0, ageMs) / HALF_LIFE_MS);
}

function location(row: Row) {
  return {
    messageId: String(row.id),
    position: Number(row.position),
    role: row.role === "user" ? ("user" as const) : ("assistant" as const),
    createdAt: String(row.created_at),
  };
}

function queryTerms(query: string, column: SearchColumn) {
  const terms: { words: string[]; operator: "AND" | "OR" }[] = [];
  let operator: "AND" | "OR" = "AND";
  for (const part of query.matchAll(/"([^"]*)"?|([^\s"]+)/gu)) {
    if (part[2] === "OR" || part[2] === "AND") {
      operator = part[2];
      continue;
    }
    const words = Array.from(searchTokens(part[1] ?? part[0], column), (t) => t.token);
    if (!words.length) continue;
    terms.push({ words, operator });
    operator = "AND";
  }
  return { column, terms };
}

type Query = ReturnType<typeof queryTerms>;

function expression({ column, terms }: Query, relaxed: boolean) {
  // Only letter/number tokens emitted by searchTokens can enter an FTS phrase.
  const fragments = terms.map(
    ({ words, operator }, i) => `${i ? `${relaxed ? "OR" : operator} ` : ""}"${words.join(" ")}"*`,
  );
  return `${column} : (${fragments.join(" ")})`;
}

function hitSpan(body: string, { column, terms }: Query) {
  const stream = Array.from(searchTokens(body, column));
  for (const [i, first] of stream.entries()) {
    for (const { words } of terms) {
      if (
        words.every((word, j) =>
          j === words.length - 1
            ? stream[i + j]?.token.startsWith(word)
            : stream[i + j]?.token === word,
        )
      ) {
        return [first.start, stream[i + words.length - 1]?.end ?? first.end] as const;
      }
    }
  }
  return [0, 0] as const;
}

function safeOffset(text: string, at: number) {
  const index = Math.min(text.length, Math.max(0, at));
  const unit = text.charCodeAt(index);
  return index > 0 &&
    unit >= 0xdc00 &&
    unit <= 0xdfff &&
    /[\uD800-\uDBFF]/u.test(text.charAt(index - 1))
    ? index - 1
    : index;
}

function excerpt(body: string, [at, end]: readonly [number, number], limit: number) {
  const room = limit - 9;
  const start = safeOffset(
    body,
    Math.max(0, Math.min(at - Math.floor(room / 3), body.length - room)),
  );
  const stop = safeOffset(body, start + room);
  const hitEnd = Math.min(stop, end);
  const marked =
    body.slice(start, at) +
    (at < hitEnd ? `<b>${body.slice(at, hitEnd)}</b>` : "") +
    body.slice(hitEnd, stop);
  return (start ? "…" : "") + marked.replace(/\s+/gu, " ").trim() + (stop < body.length ? "…" : "");
}

function decodeCursor(cursor: string, key: string) {
  try {
    const raw = Buffer.from(cursor, "base64url");
    if (raw.toString("base64url") !== cursor) return;
    const tuple: unknown = JSON.parse(raw.toString("utf8"));
    if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[2] !== key) return;
    const [offset, nowMs] = tuple;
    if (Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(nowMs) && nowMs >= 0) {
      return { offset: Number(offset), nowMs: Number(nowMs) };
    }
  } catch {
    return;
  }
}

function byMonth(rows: readonly Row[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const month = String(row.created_at).slice(0, 7);
    counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  const months = [...counts].sort(([a], [b]) => b.localeCompare(a));
  const earlier = months.slice(MAX_MONTHS).reduce((n, [, count]) => n + count, 0);
  return { ...Object.fromEntries(months.slice(0, MAX_MONTHS)), ...(earlier ? { earlier } : {}) };
}

export interface TranscriptMessageLocation {
  readonly messageId: string;
  readonly position: number;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
}

type TranscriptSearchPage = {
  readonly ok: true;
  readonly total: number;
  readonly by_month: Readonly<Record<string, number>>;
  readonly relaxed: boolean;
  readonly items: readonly (TranscriptMessageLocation & { readonly snippet: string })[];
  readonly nextCursor: string | null;
};

type TranscriptMessagePage = TranscriptMessageLocation & {
  readonly media?: readonly { asset: string; description: string; seen: boolean }[];
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number | null;
};

function search(
  executor: SqliteExecutor,
  threadId: string,
  input: ConversationSearch,
  now: () => number,
): TranscriptSearchPage | { ok: false; code: "invalid_cursor" | "invalid_query" } {
  const {
    query,
    role,
    since,
    until,
    limit = SEARCH_PAGE_SIZE,
    cursor,
  } = conversationSearchSchema.parse(input);
  const start = since ? Date.parse(since) : null;
  const end = until ? Date.parse(until.length === 10 ? `${until}T23:59:59.999Z` : until) : null;
  if (start !== null && end !== null && start > end) return { ok: false, code: "invalid_query" };
  const key = createHash("sha256")
    .update(JSON.stringify([threadId, query, role, start, end]))
    .digest("base64url")
    .slice(0, 16);
  const page = cursor ? decodeCursor(cursor, key) : { offset: 0, nowMs: now() };
  if (!page) return { ok: false, code: "invalid_cursor" };
  const { offset, nowMs } = page;
  const queries = [queryTerms(query, "words"), queryTerms(query, "chars")].filter(
    (q) => q.terms.length,
  );
  if (!queries.length) return { ok: false, code: "invalid_query" };
  const { db } = executor;
  const lookup = stmt(
    db,
    `SELECT m.id, m.role, m.position, m.created_at, bm25(messages_fts) AS bm
    FROM messages_fts JOIN session_live_messages m ON messages_fts.rowid = m.message_rowid
    WHERE messages_fts MATCH json_extract(?, '$') AND m.thread_id = ? AND (? IS NULL OR m.role = ?)
    AND (? IS NULL OR julianday(m.created_at) >= julianday(? / 1000.0, 'unixepoch'))
    AND (? IS NULL OR julianday(m.created_at) <= julianday(? / 1000.0, 'unixepoch'))`,
  );
  // A strict char phrase is stronger evidence than any relaxed word hit.
  for (const relaxed of [false, true]) {
    for (const stage of queries) {
      if (relaxed && !stage.terms.slice(1).some((t) => t.operator === "AND")) continue;
      const rows = lookup.all(
        encodeText(expression(stage, relaxed)),
        threadId,
        role ?? null,
        role ?? null,
        start,
        start,
        end,
        end,
      );
      if (!rows.length) continue;
      const ranked = rows
        .map((row) => {
          const time = Date.parse(String(row.created_at));
          const bm = Number(row.bm);
          return { row, time, score: relaxed ? -bm : rankScore(bm, nowMs - time) };
        })
        .sort(
          (a, b) =>
            b.score - a.score || b.time - a.time || Number(b.row.position) - Number(a.row.position),
        );
      const by_month = byMonth(rows);
      const get = stmt(
        db,
        "SELECT d.body AS text FROM session_live_messages m JOIN session_search_documents d ON d.docid=m.message_rowid WHERE m.thread_id=? AND m.id=?",
      );
      const hits = ranked.slice(offset, offset + limit).map(({ row }) => {
        const body = decodeText(get.get(threadId, String(row.id))?.text);
        return { info: location(row), body, span: hitSpan(body, stage) };
      });
      for (const size of [200, 160, 120, 80, 40]) {
        const items = hits.map(({ info, body, span }) => ({
          ...info,
          snippet: excerpt(body, span, size),
        }));
        for (;;) {
          const next = offset + items.length;
          const nextCursor =
            next < rows.length
              ? Buffer.from(JSON.stringify([next, nowMs, key])).toString("base64url")
              : null;
          const result = {
            ok: true as const,
            relaxed,
            total: rows.length,
            by_month,
            items,
            nextCursor,
          };
          if (tokens(result) <= OUTPUT_TOKEN_BUDGET || items.length <= 1) return result;
          if (size !== 40) break;
          items.pop();
        }
      }
    }
  }
  return { ok: true, total: 0, relaxed: false, by_month: {}, items: [], nextCursor: null };
}

function readPage(
  row: Row,
  offset: number,
  media: NonNullable<TranscriptMessagePage["media"]>,
): TranscriptMessagePage {
  const text = decodeText(row.text);
  const start = safeOffset(text, offset);
  const page = (end: number) => ({
    ...(media.length ? { media } : {}),
    ...location(row),
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
  });
  // Account for JSON escaping as well as the UTF-16 cursor. A bounded binary
  // search avoids scanning a multi-megabyte message on every continuation.
  let low = start;
  let high = Math.min(text.length, start + READ_TOKEN_BUDGET * 4);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (tokens(page(safeOffset(text, mid))) <= READ_TOKEN_BUDGET - READ_OVERHEAD_TOKENS) low = mid;
    else high = mid - 1;
  }
  return page(safeOffset(text, low));
}

function read(
  executor: SqliteExecutor,
  threadId: string,
  input: ConversationRead,
):
  | (TranscriptMessagePage & {
      readonly ok: true;
      readonly omitted: number;
      readonly before: readonly TranscriptMessagePage[];
      readonly after: readonly TranscriptMessagePage[];
    })
  | { ok: false; code: "message_not_found" } {
  const { message_id, around = MAX_AROUND, offset = 0 } = conversationReadSchema.parse(input);
  const count = Math.min(MAX_AROUND, Math.max(0, around));
  const select =
    "SELECT id, position, role, created_at, text FROM session_live_messages WHERE thread_id = ?";
  const row = stmt(executor.db, `${select} AND id = ?`).get(threadId, message_id);
  if (!row) return { ok: false, code: "message_not_found" };
  const media = stmt(
    executor.db,
    "SELECT asset,description,seen FROM session_message_media WHERE thread_id=? AND message_id=? ORDER BY asset",
  )
    .all(threadId, message_id)
    .map((item) => ({
      asset: String(item.asset),
      description: decodeText(item.description),
      seen: Boolean(item.seen),
    }));
  // Always leave space for the original message, even for verbose descriptions.
  for (const item of media) {
    while (item.description.length > 0 && tokens(item) > Math.floor(1200 / media.length)) {
      item.description = item.description.slice(
        0,
        safeOffset(item.description, Math.floor(item.description.length / 2)),
      );
    }
  }
  const target = readPage(row, offset, media);
  const before: TranscriptMessagePage[] = [];
  const after: TranscriptMessagePage[] = [];
  const result = { ok: true as const, ...target, before, after, omitted: 0 };
  if (offset > 0 || target.nextOffset !== null || !count) return result;
  const side = (order: string, kept: TranscriptMessagePage[]) => ({
    rows: stmt(executor.db, `${select} AND position ${order} LIMIT ?`).all(
      threadId,
      target.position,
      count,
    ),
    kept,
    open: true,
  });
  const sides = [side("< ? ORDER BY position DESC", before), side("> ? ORDER BY position", after)];
  let used = tokens(target) + READ_OVERHEAD_TOKENS;
  for (let i = 0; i < count; i++) {
    for (const current of sides) {
      const item = current.rows[i];
      if (!item) continue;
      const neighbor = {
        ...location(item),
        text: decodeText(item.text),
        offset: 0,
        nextOffset: null,
      };
      const cost = tokens(neighbor);
      if (!current.open || used + cost > READ_TOKEN_BUDGET) {
        current.open = false;
        result.omitted++;
      } else {
        used += cost;
        current.kept.push(neighbor);
      }
    }
  }
  before.reverse();
  return result;
}

export function bindTranscript(
  executor: SqliteExecutor,
  threadId: string,
  now: () => number = Date.now,
) {
  return {
    search: (input: ConversationSearch) =>
      executor.transaction(() => search(executor, threadId, input, now), "BEGIN"),
    read: (input: ConversationRead) =>
      executor.transaction(() => read(executor, threadId, input), "BEGIN"),
  };
}

import type { DatabaseSync } from "node:sqlite";
import { decodeText } from "../infra/sql-primitives.js";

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
export type SearchColumn = "words" | "chars";

// Use the same token stream for triggers, backfill, MATCH and source-text highlighting.
// Positions are UTF-16 offsets into the original string, never into the space-separated index.
export function* searchTokens(text: string, column: SearchColumn) {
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

export function prepareTranscriptIndex(db: DatabaseSync) {
  for (const column of ["words", "chars"] as const) {
    db.function(`transcript_${column}`, { deterministic: true }, (value) =>
      Array.from(searchTokens(decodeText(value), column), ({ token }) => token).join(" "),
    );
  }
  const columns = db.prepare("PRAGMA table_info(messages_fts)").all();
  if (columns.length === 1 && columns[0]?.name === "text") {
    // Only the derived index is disposable. DDL, trigger replacement and backfill
    // run under the same BEGIN IMMEDIATE as the rest of the session migration.
    db.exec(`DROP TRIGGER IF EXISTS messages_fts_insert;
      DROP TRIGGER IF EXISTS messages_fts_update;
      DROP TRIGGER IF EXISTS messages_fts_delete;
      DROP TABLE messages_fts;`);
  }
}

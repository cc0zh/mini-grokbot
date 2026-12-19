import { join } from "node:path";
import { expect, it } from "vitest";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import {
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
} from "../http/openai-stream-fixture.js";
import { createTurnProject, createTurnTempDir } from "../http/turn-service-fixture.js";
import { encodeText } from "../infra/sql-primitives.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { conversationReadSchema, conversationSearchSchema } from "../tools/transcript-paging.js";
import { rankScore } from "./conversation-paging.js";
import { sessionReadOp } from "./session-settlement.js";
import { createSessionStore } from "./session-store.js";

it("searches prefixes and phrases with role, inclusive UTC dates, relaxation and ranked paging", () => {
  const db = openDatabase(":memory:");
  try {
    const store = createSessionStore(db);
    const threadId = store.ensureSecretarySession().id;
    const { inputMessage, runId } = store.startRun({
      threadId,
      userText: "alpha beta in sequence",
      submissionId: "test",
    });
    store.completeRun({ threadId, runId, replyText: "alpha and beta later" });
    const id = store.appendUserMessage(threadId, "alpha priority");
    const chinese = store.appendUserMessage(
      threadId,
      "当时讨论过数据库迁移细节，最后采用 SQLite。",
    );
    const port = store.sessions.transcript(threadId);
    const date = inputMessage.createdAt.slice(0, 10);
    expect(port.search({ query: "alpha beta" })).toMatchObject({ total: 2, relaxed: false });
    expect(port.search({ query: '"alpha beta"' })).toMatchObject({
      total: 1,
      relaxed: false,
      items: [
        {
          messageId: inputMessage.id,
          snippet: "<b>alpha beta</b> in sequence",
          position: 1,
          role: "user",
          createdAt: inputMessage.createdAt,
        },
      ],
    });
    expect(port.search({ query: "beta OR priority" })).toMatchObject({ total: 3, relaxed: false });
    expect(
      port.search({ query: "alpha AND beta", role: "assistant", since: date, until: date }),
    ).toMatchObject({ total: 1 });
    expect(port.search({ query: "alpha", until: "2009-12-31" })).toMatchObject({ total: 0 });
    expect(port.search({ query: "beta missing" })).toMatchObject({ total: 2, relaxed: true });
    expect(port.search({ query: "迁移 SQLite" })).toMatchObject({
      items: [{ messageId: chinese }],
      total: 1,
      relaxed: false,
    });
    const exact = store.appendUserMessage(threadId, "迁移 SQLite");
    expect(port.search({ query: "迁移 SQLite" })).toMatchObject({
      items: [{ messageId: exact }, { messageId: chinese }],
      total: 2,
      relaxed: false,
    });
    expect(port.search({ query: "prio" })).toMatchObject({ total: 1, relaxed: false });
    expect(port.search({ query: '") * (' })).toMatchObject({ ok: false, code: "invalid_query" });
    const first = port.search({ query: "alpha", limit: 1 });
    if (!first.ok || !first.nextCursor) throw new Error("missing cursor");
    expect(first).toMatchObject({ total: 3, items: [{ messageId: id }] });
    expect(JSON.parse(Buffer.from(first.nextCursor, "base64url").toString())).toEqual([
      1,
      expect.any(Number),
      expect.stringMatching(/^[\w-]{16}$/u),
    ]);
    const cursor = first.nextCursor;
    const next = port.search({ query: "alpha", cursor, limit: 2 });
    expect(next).toMatchObject({
      total: 3,
      items: [{ position: 2 }, { position: 1 }],
      nextCursor: null,
    });
    expect(port.search({ query: "beta", cursor })).toEqual({ ok: false, code: "invalid_cursor" });
    expect(port.search({ query: "alpha", cursor: "bad" })).toEqual({
      ok: false,
      code: "invalid_cursor",
    });
    for (let i = 0; i < 25; i++) store.appendUserMessage(threadId, "alphabet");
    expect(port.search({ query: "alpha" })).toMatchObject({ total: 28 });
    for (const limit of [undefined, 20]) {
      const page = port.search({ query: "alphabet", limit });
      expect(page.ok && page.items.length).toBe(limit ?? 8);
    }
  } finally {
    db.close();
  }
});

it("excludes all rewound groups from direct reads, neighboring pages, cursor continuation and relaxed results", () => {
  const db = openDatabase(":memory:");
  try {
    const store = createSessionStore(db);
    const topic = store.createTopic({
      title: "project",
      capabilityPackIds: [],
      autoDispatch: false,
    });
    const threadId = store.createWorkerSession({ name: "a", topicId: topic.id }).id;
    const other = store.createWorkerSession({ name: "b", topicId: topic.id }).id;
    const foreign = store.appendUserMessage(other, "shared confidential");
    store.tasks.ensure({ taskId: threadId });
    const add = (text: string) => store.appendUserMessage(threadId, text);
    const one = add("shared remain");
    const hidden = add("shared abandoned");
    const original = `${"🤖".repeat(4095)}原🚩文\0${"other".repeat(1612)}`;
    const center = add(original);
    const hidden2 = add("shared confidential");
    const last = add("shared final");
    const pages = store.sessions.transcript(threadId);
    const before = pages.search({ query: "shared", limit: 1 });
    if (!before.ok || !before.nextCursor) throw new Error("expected continuation");
    for (const id of [hidden, hidden2]) {
      store.tasks.update([], threadId, {
        addRewoundGroup: {
          checkpointId: `cp-${id}`,
          anchorMessageId: one,
          excludedMessageIds: [id],
        },
      });
    }
    for (const id of [hidden, hidden2, foreign]) {
      expect(pages.read({ message_id: id, around: 3 })).toEqual({
        ok: false,
        code: "message_not_found",
      });
    }
    expect(pages.search({ query: "shared", cursor: before.nextCursor })).toMatchObject({
      total: 2,
      items: [{ messageId: one }],
      nextCursor: null,
    });
    expect(pages.search({ query: "confidential abandoned" })).toMatchObject({
      items: [],
      total: 0,
    });
    expect(pages.search({ query: "confid" })).toMatchObject({ items: [], total: 0 });
    const page = pages.read({ message_id: center, around: 1 });
    expect(page).toMatchObject({
      ok: true,
      nextOffset: expect.any(Number),
      before: [],
      after: [],
    });
    if (!page.ok) throw new Error("unreadable live message");
    expect(page.nextOffset).toBe(page.text.length);
    expect(page.text.endsWith("🤖")).toBe(true);
    expect(pages.read({ message_id: center, offset: 1 })).toMatchObject({
      offset: 0,
      before: [],
      after: [],
    });
    expect(sessionReadOp(store, { threadId, messageId: hidden })).toEqual({
      ok: false,
      code: "message_not_found",
    });
    expect(sessionReadOp(store, { threadId })).toMatchObject({
      messages: [{ id: one }, { id: center }, { id: last }],
    });
    let joined = page.text;
    let offset = page.nextOffset;
    while (offset !== null) {
      const next = pages.read({ message_id: center, offset });
      if (!next.ok) throw new Error("failed to read continuation");
      expect(next.offset).toBe(offset);
      expect([next.before, next.after]).toEqual([[], []]);
      expect(estimateTextTokens(JSON.stringify(next))).toBeLessThanOrEqual(4000);
      joined += next.text;
      offset = next.nextOffset;
    }
    expect(joined).toBe(original);
    expect(pages.read({ message_id: center, offset: 1_000_000 })).toMatchObject({
      text: "",
      nextOffset: null,
    });
  } finally {
    db.close();
  }
});

it("backfills an existing database exactly once and follows insert, update and delete", () => {
  const file = join(createTurnTempDir(), "messages.sqlite");
  const db = openDatabase(file);
  const store = createSessionStore(db);
  const id = store.ensureSecretarySession().id;
  let messageId = "";
  try {
    db.exec(
      "DROP TRIGGER messages_fts_insert; DROP TRIGGER messages_fts_update; DROP TRIGGER messages_fts_delete; DROP TABLE messages_fts",
    );
    messageId = store.appendUserMessage(id, "beforeupgrade 南京市工作");
    db.exec(
      "CREATE VIRTUAL TABLE messages_fts USING fts5(text); INSERT INTO messages_fts(rowid,text) SELECT rowid,text FROM messages; CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid,text) VALUES(new.rowid,new.text); END;",
    );
  } finally {
    db.close();
  }
  for (let i = 0; i < 2; i++) {
    const next = openDatabase(file);
    try {
      const live = createSessionStore(next);
      const pages = live.sessions.transcript(id);
      expect(pages.search({ query: "beforeupgrade" })).toMatchObject({ total: 1, relaxed: false });
      expect(next.prepare("SELECT words,chars FROM messages_fts").get()).toMatchObject({
        words: expect.stringContaining("beforeupgrade"),
        chars: "beforeupgrade 南 京 市 工 作",
      });
      expect(pages.search({ query: "京市工" })).toMatchObject({ total: 1, relaxed: false });
      expect(next.prepare("SELECT count(*) n FROM messages_fts").get()?.n).toBe(1);
      if (i === 0) continue;
      next
        .prepare("UPDATE messages SET text=? WHERE id=?")
        .run(encodeText("editedcommitted"), messageId);
      expect(pages.search({ query: "beforeupgrade" })).toMatchObject({ total: 0 });
      expect(pages.search({ query: "editedcommitted" })).toMatchObject({
        total: 1,
        relaxed: false,
      });
      next.prepare("DELETE FROM messages WHERE id=?").run(messageId);
      expect(next.prepare("SELECT count(*) n FROM messages_fts").get()?.n).toBe(0);
    } finally {
      next.close();
    }
  }
});

it("binds each role's own archived transcript under the actual sorted read-only tools", async () => {
  const captures: unknown[] = [];
  let persisted = "";
  const fx = await createTurnProject(
    modelTransport(({ secretary, body, results }) => {
      const tools = body.tools?.map((t) => t.function?.name);
      expect(tools).toEqual([...(tools ?? [])].sort());
      if (secretary) {
        expect(tools).toContain("conversation_read");
        expect(tools).toContain("conversation_search");
        if (!results.length) return sseToolCall("conversation_search", { query: "findarchived" });
        captures.push(JSON.parse(readWireMsgText(results.at(-1))));
        return sseText("收悉");
      }
      expect(tools).toContain("conversation_search");
      expect(tools).toContain("conversation_read");
      if (!results.length) return sseToolCall("conversation_search", { query: "findarchived" });
      const result = JSON.parse(readWireMsgText(results.at(-1)));
      captures.push(result);
      if (results.length === 1)
        return sseToolCall("conversation_read", {
          message_id: result.items[0].messageId,
          around: 0,
        });
      return sseText("已核对");
    }),
    { capabilityPackIds: [] },
  );
  const id = await fx.coworker();
  persisted = fx.store.appendUserMessage(id, "findarchived original");
  fx.store.sessions.setHandoffBoundary(id, "摘要", persisted);
  await fx.sendAndWait(id, "找原话");
  expect(captures).toMatchObject([
    { total: 1, items: [{ messageId: persisted }] },
    { messageId: persisted, text: "findarchived original" },
  ]);
  await fx.sendAndWait("secretary", "看看");
  expect(captures.at(-1)).toMatchObject({ ok: true, total: 0 });
  for (const args of [
    { query: "" },
    { query: "a".repeat(201) },
    { query: "hey", limit: 21 },
    { query: "x", role: "system" },
    { query: "q", threadId: "other" },
  ])
    expect(conversationSearchSchema.safeParse(args).success).toBe(false);
  for (const args of [{ around: 1.2 }, { offset: -1 }, { threadId: "other" }])
    expect(conversationReadSchema.safeParse({ message_id: persisted, ...args }).success).toBe(
      false,
    );
});

it("decays strict BM25 over 30 days, ranks relaxed without age, and caps facets and snippets", () => {
  const db = openDatabase(":memory:");
  try {
    const store = createSessionStore(db);
    const thread = store.ensureSecretarySession().id;
    const pages = store.sessions.transcript(thread);
    const at = db.prepare("UPDATE messages SET created_at=? WHERE id=?");
    const add = (text: string, when: number) => {
      const id = store.appendUserMessage(thread, text);
      at.run(new Date(when).toISOString(), id);
      return id;
    };
    const month = 30 * 86400000;
    expect(rankScore(-2, month)).toBe(1);
    expect(rankScore(-2, -1)).toBe(2);
    const now = Date.now();
    const old = add("amber amber amber", now - 8 * month);
    const recent = add("amber fast response", now);
    for (let i = 0; i < 26; i++) add(`查询 ${"界".repeat(300)}`, Date.UTC(2020, i, 2));
    expect(pages.search({ query: "amber" })).toMatchObject({
      relaxed: false,
      items: [{ messageId: recent }, { messageId: old }],
    });
    expect(pages.search({ query: "amber missing" })).toMatchObject({
      relaxed: true,
      items: [{ messageId: old }, { messageId: recent }],
    });
    const result = pages.search({ query: "查询", limit: 20 });
    if (!result.ok) throw new Error(result.code);
    expect(result.by_month.earlier).toBe(2);
    expect(Object.keys(result.by_month)).toHaveLength(25);
    expect(result.items).toHaveLength(20);
    expect(result.items[0]?.snippet.length).toBeLessThan(200);
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(3000);
  } finally {
    db.close();
  }
});

it("alternates nearest neighbours and stops a side at its first oversized message", () => {
  const db = openDatabase(":memory:");
  try {
    const store = createSessionStore(db);
    const thread = store.ensureSecretarySession().id;
    const add = (text: string) => store.appendUserMessage(thread, text);
    add("far");
    add("甲".repeat(3500));
    const near = add("near");
    const message_id = add("target");
    const after = [add("right"), add("farther"), add("third")];
    add("fourth");
    for (const around of [undefined, 9])
      expect(store.sessions.transcript(thread).read({ message_id, around })).toMatchObject({
        before: [{ messageId: near }],
        after: after.map((messageId) => ({ messageId })),
        omitted: 2,
      });
    expect(store.sessions.transcript(thread).read({ message_id, around: -5 })).toMatchObject({
      before: [],
      after: [],
      omitted: 0,
    });
  } finally {
    db.close();
  }
});

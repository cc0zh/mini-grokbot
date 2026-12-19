import { join } from "node:path";
import { expect, it } from "vitest";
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
import { createSessionStore } from "./session-store.js";

it("searches exact words and phrases with role, inclusive UTC dates, relaxation and stable keyset paging", () => {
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
      relaxed: true,
    });
    const exact = store.appendUserMessage(threadId, "迁移 SQLite");
    expect(port.search({ query: "迁移 SQLite" })).toMatchObject({
      items: [{ messageId: exact }],
      total: 1,
      relaxed: false,
    });
    expect(port.search({ query: "prio" })).toMatchObject({ total: 1, relaxed: true });
    expect(port.search({ query: '") * (' })).toMatchObject({ ok: false, code: "invalid_query" });
    const first = port.search({ query: "alpha", limit: 1 });
    if (!first.ok || !first.nextCursor) throw new Error("missing cursor");
    expect(first).toMatchObject({ total: 3, items: [{ messageId: id }] });
    store.appendUserMessage(threadId, "alpha added later");
    const cursor = first.nextCursor;
    const next = port.search({ query: "alpha", cursor, limit: 2 });
    expect(next).toMatchObject({
      total: 4,
      items: [{ position: 2 }, { position: 1 }],
      nextCursor: null,
    });
    expect(port.search({ query: "beta", cursor })).toEqual({ ok: false, code: "invalid_cursor" });
    expect(port.search({ query: "alpha", cursor: "bad" })).toEqual({
      ok: false,
      code: "invalid_cursor",
    });
    for (let i = 0; i < 25; i++) store.appendUserMessage(threadId, "alphabet");
    expect(port.search({ query: "alpha" })).toMatchObject({ total: 4 });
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
      nextOffset: 4096,
      before: [{ messageId: one }],
      after: [{ messageId: last }],
    });
    if (!page.ok) throw new Error("unreadable live message");
    let joined = page.text;
    let offset = page.nextOffset;
    while (offset !== null) {
      const next = pages.read({ message_id: center, offset });
      if (!next.ok) throw new Error("failed to read continuation");
      expect(next.offset).toBe(offset);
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
    messageId = store.appendUserMessage(id, "beforeupgrade");
  } finally {
    db.close();
  }
  for (let i = 0; i < 2; i++) {
    const next = openDatabase(file);
    try {
      const live = createSessionStore(next);
      const pages = live.sessions.transcript(id);
      expect(pages.search({ query: "beforeupgrade" })).toMatchObject({ total: 1, relaxed: false });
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

it("binds only the worker's own archived transcript under the actual sorted read-only tools", async () => {
  const captures: unknown[] = [];
  let persisted = "";
  const fx = await createTurnProject(
    modelTransport(({ secretary, body, results }) => {
      const tools = body.tools?.map((t) => t.function?.name);
      expect(tools).toEqual([...(tools ?? [])].sort());
      if (secretary) {
        expect(tools).not.toContain("conversation_read");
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
  for (const args of [
    { query: "" },
    { query: "a".repeat(201) },
    { query: "hey", limit: 21 },
    { query: "x", role: "system" },
    { query: "q", threadId: "other" },
  ])
    expect(conversationSearchSchema.safeParse(args).success).toBe(false);
  for (const args of [{ around: 4 }, { offset: -1 }, { threadId: "other" }])
    expect(conversationReadSchema.safeParse({ message_id: persisted, ...args }).success).toBe(
      false,
    );
});

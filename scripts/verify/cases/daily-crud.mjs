import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildSecretaryUserPrompt,
  SECRETARY_SYSTEM_PROMPT,
} from "../../../dist/runtime/desk-context.js";
import {
  enqueuePendingUserMessage,
  getAutoRetryCount,
  getTakeoverBaseline,
  listPendingUpdates,
  setAutoRetryCount,
  setTakeoverBaseline,
  shiftPendingUserMessage,
  upsertPendingUpdate,
} from "../../../dist/state/runtime-state.js";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "daily-crud-test-token";

async function api(app, method, path, body) {
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  if (text && (res.headers.get("content-type") ?? "").includes("application/json")) {
    json = JSON.parse(text);
  }
  return { status: res.status, json, text };
}

export default async function verifyDailyCrud() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-m2-"));
  const dbPath = join(dir, "desk.sqlite");
  let service = createService({ dbPath, accessToken: TOKEN, env: TEST_LIVE_ENV });

  try {
    // 1. Runtime badge metadata strips secrets & surfaces aiMode=live + modelId
    const snap0 = await api(service.app, "GET", "/api/v1/desk");
    assert.equal(snap0.status, 200);
    assert.deepEqual(snap0.json.runtime, { aiMode: "live", modelId: TEST_LIVE_ENV.OPENAI_MODEL });
    assert.equal("apiKey" in snap0.json.runtime, false);
    assert.equal("baseUrl" in snap0.json.runtime, false);

    // 2. Create topic, rename, edit memoryDoc with CJK/quotes/newlines, reject surrogate & NUL
    const createdTopic = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "初始主题",
      memoryDoc: "初始记忆",
    });
    assert.equal(createdTopic.status, 201);
    const topicId = createdTopic.json.id;
    assert.equal(createdTopic.json.archivedAt, null);

    const updatedMemory = '核心约定：\n- 第一条 "严格不丢消息"\n- 第二条 📌 仅做本地私有部署';
    const patched = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      title: "重构后主题 📌",
      memoryDoc: updatedMemory,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.title, "重构后主题 📌");
    assert.equal(patched.json.memoryDoc, updatedMemory);
    assert.equal(patched.json.archivedAt, null);

    const nulRejected = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      memoryDoc: "bad\u0000text",
    });
    assert.equal(nulRejected.status, 400);
    assert.equal(nulRejected.json.error.code, "invalid_request");

    const surrogateRejected = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      title: "bad-\ud800-surrogate",
    });
    assert.equal(surrogateRejected.status, 400);
    assert.equal(surrogateRejected.json.error.code, "invalid_request");

    // 3. Archive & restore topic
    const archived = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      archived: true,
    });
    assert.equal(archived.status, 200);
    assert(typeof archived.json.archivedAt === "string" && archived.json.archivedAt.length > 0);

    const restored = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      archived: false,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.archivedAt, null);

    // 4. Removed Page routes return 404
    const pageGone = await api(service.app, "GET", "/api/v1/desk/pages/nonexistent");
    assert.equal(pageGone.status, 404);

    // 5. KV Cache ordering: <history> precedes <desk-situation> in Secretary prompt
    const built = buildSecretaryUserPrompt({
      history: [{ author: "user", id: "m1", text: "你好", createdAt: "2026-01-01T00:00:00.000Z" }],
      situation: service.desk.getSituationSnapshot(),
      currentText: "请汇总现状",
      systemPrompt: SECRETARY_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });
    const histIdx = built.userPrompt.indexOf("<history>");
    const sitIdx = built.userPrompt.indexOf("<desk-situation");
    const reqIdx = built.userPrompt.indexOf("<request>");
    assert(
      histIdx >= 0 && sitIdx > histIdx && reqIdx > sitIdx,
      "history must precede dynamic situation",
    );

    // 6. Persisted runtime maps survive Coordinator restart on the same SQLite DB
    const worker = service.desk.store.createWorkerSession({
      topicId,
      name: "持久测试-Worker",
    });
    service.desk.store.transaction(() => {
      upsertPendingUpdate(service.desk.store.db ?? service.desk.db, "worker:test-1", {
        kind: "worker_done",
        wakeSecretary: false,
        topicId,
        topicTitle: "重构后主题 📌",
        workerSessionId: worker.id,
        workerName: worker.name,
        summary: "持久化回调",
        blocker: null,
        timestamp: new Date().toISOString(),
      });
      enqueuePendingUserMessage(service.desk.db, {
        threadId: worker.id,
        submissionId: "sub-q-1",
        text: "排队中的追问 📌",
        message: {
          author: "user",
          id: "q-msg-1",
          text: "排队中的追问 📌",
          createdAt: new Date().toISOString(),
        },
      });
      setTakeoverBaseline(service.desk.db, worker.id, "base-msg-1");
      setAutoRetryCount(service.desk.db, worker.id, 1);
    });
    service.close();

    service = createService({ dbPath, accessToken: TOKEN, env: TEST_LIVE_ENV });
    const reopenedUpdates = listPendingUpdates(service.desk.db);
    assert.equal(reopenedUpdates.length, 1);
    assert.equal(reopenedUpdates[0]?.dedupKey, "worker:test-1");
    assert.equal(getTakeoverBaseline(service.desk.db, worker.id), "base-msg-1");
    assert.equal(getAutoRetryCount(service.desk.db, worker.id), 1);
    const shifted = shiftPendingUserMessage(service.desk.db, worker.id);
    assert.equal(shifted?.text, "排队中的追问 📌");
  } finally {
    service.close();
  }

  // Verify live mode snapshot strips secrets & surfaces only aiMode/modelId + DB FKs remain clean
  const liveDbPath = join(dir, "live-meta.sqlite");
  const liveService = createService({
    dbPath: liveDbPath,
    accessToken: TOKEN,
    env: {
      AI_MODE: "live",
      OPENAI_API_KEY: "secret-key-must-never-leak",
      OPENAI_BASE_URL: "https://example.invalid/v1",
      OPENAI_MODEL: "gpt-showcase-test",
    },
  });
  try {
    const snap = await api(liveService.app, "GET", "/api/v1/desk");
    assert.equal(snap.status, 200);
    assert.deepEqual(snap.json.runtime, { aiMode: "live", modelId: "gpt-showcase-test" });
    assert.equal(JSON.stringify(snap.json).includes("secret-key-must-never-leak"), false);
  } finally {
    liveService.close();
  }

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    checkDb.close();
  }

  await rm(dir, { recursive: true, force: true });
}

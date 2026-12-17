import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-daily-crud-"));
  const dbPath = join(dir, "desk.sqlite");
  let service = createService({
    dbPath,
    accessToken: TOKEN,
    env: TEST_LIVE_ENV,
  });

  try {
    // 1. Runtime badge metadata strips secrets & surfaces aiMode=live + modelId
    const snap0 = await api(service.app, "GET", "/api/v1/desk");
    assert.equal(snap0.status, 200);
    assert.deepEqual(snap0.json.runtime, {
      aiMode: "live",
      modelId: TEST_LIVE_ENV.OPENAI_MODEL,
    });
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
    assert.equal(patched.json.archivedAt, null);

    const seededMem = await api(
      service.app,
      "GET",
      `/api/v1/desk/memory?scope=topic&topicId=${encodeURIComponent(topicId)}`,
    );
    assert.equal(seededMem.status, 200);
    assert(seededMem.json.items.some((m) => m.detail.includes("初始记忆")));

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

    // 5. KV Cache ordering: <history> precedes <desk-situation> and <request> in Secretary prompt
    const recordedBodies = [];
    let kvUpstreamError;
    const kvUpstream = createServer(async (req, res) => {
      try {
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/chat/completions");
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        recordedBodies.push(body);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta, finish_reason = null) => {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-${randomUUID().slice(0, 8)}`,
              object: "chat.completion.chunk",
              created: 1,
              model: TEST_LIVE_ENV.OPENAI_MODEL,
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`,
          );
        };
        chunk({ role: "assistant" });
        chunk({ content: "收到，已记录。" });
        chunk({}, "stop");
        res.end("data: [DONE]\n\n");
      } catch (error) {
        kvUpstreamError ??= error;
        if (!res.headersSent) res.writeHead(400);
        res.end();
      }
    });
    const kvDbPath = join(dir, "kv-order.sqlite");
    let kvService;
    try {
      kvUpstream.listen(0, "127.0.0.1");
      await once(kvUpstream, "listening");
      kvService = createService({
        dbPath: kvDbPath,
        accessToken: TOKEN,
        env: {
          ...TEST_LIVE_ENV,
          OPENAI_BASE_URL: `http://127.0.0.1:${kvUpstream.address().port}`,
          DESK_DISABLE_SCHEDULE_RUNNER: "1",
          DESK_DISABLE_WATCHDOG: "1",
        },
      });
      const waitForBotCount = async (expectedBotCount) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          if (kvUpstreamError) throw kvUpstreamError;
          const snap = await api(kvService.app, "GET", "/api/v1/desk/sessions/secretary");
          assert.equal(snap.status, 200);
          const botCount = snap.json.messages.filter((m) => m.author === "assistant").length;
          if (botCount >= expectedBotCount) return snap.json;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`timed out waiting for ${expectedBotCount} secretary replies`);
      };
      const t1 = await api(kvService.app, "POST", "/api/v1/desk/sessions/secretary/messages", {
        submissionId: randomUUID(),
        text: "你好",
      });
      assert.equal(t1.status, 200);
      await waitForBotCount(1);

      const t2 = await api(kvService.app, "POST", "/api/v1/desk/sessions/secretary/messages", {
        submissionId: randomUUID(),
        text: "请汇总现状",
      });
      assert.equal(t2.status, 200);
      await waitForBotCount(2);

      const turn2Msgs = recordedBodies.at(-1)?.messages ?? [];
      const msgText = (m) =>
        typeof m?.content === "string"
          ? m.content
          : Array.isArray(m?.content)
            ? m.content.map((p) => p?.text ?? "").join("")
            : "";
      const histIdx = turn2Msgs.findIndex((m) => msgText(m).includes("你好"));
      const finalMsgText = msgText(turn2Msgs.at(-1));
      const sitIdx = finalMsgText.indexOf("<desk-situation");
      const reqIdx = finalMsgText.indexOf("<request>");
      assert(
        histIdx >= 0 && histIdx < turn2Msgs.length - 1 && sitIdx >= 0 && reqIdx > sitIdx,
        "history must precede dynamic situation and request",
      );
    } finally {
      kvService?.close();
      await new Promise((resolve) => kvUpstream.close(resolve));
    }

    // 6. Persisted runtime maps survive Coordinator restart on the same SQLite DB
    const workerId = `worker-${randomUUID()}`;
    const now = new Date().toISOString();
    service.close();
    const seedDb = new DatabaseSync(dbPath);
    try {
      seedDb
        .prepare(
          `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, auto_retry_count, run_epoch, created_at, updated_at)
           VALUES (?, '持久测试-Worker', 'coworker', ?, NULL, 'idle', ?, ?, ?, ?)`,
        )
        .run(workerId, topicId, 1, 3, now, now);
      seedDb
        .prepare(
          `INSERT INTO session_mailbox (target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at)
           VALUES ('secretary', 'parent_notice', 'worker:test-1', 'fp-persist-1', 0, 20, ?, ?, ?, ?)`,
        )
        .run(
          JSON.stringify(""),
          JSON.stringify({
            kind: "worker_done",
            wakeSecretary: false,
            topicId,
            topicTitle: "重构后主题 📌",
            workerSessionId: workerId,
            workerName: "持久测试-Worker",
            summary: "持久化回调",
            blocker: null,
            timestamp: now,
          }),
          now,
          now,
        );
      seedDb
        .prepare(
          `INSERT INTO session_mailbox (target_thread_id, signal_kind, dedup_key, fingerprint, wake, priority, text, payload_json, created_at, updated_at)
           VALUES (?, 'human_turn', ?, '', 1, 100, ?, ?, ?, ?)`,
        )
        .run(
          workerId,
          "sub-q-1:test",
          JSON.stringify("排队中的追问 📌"),
          JSON.stringify({
            submissionId: "sub-q-1",
            message: {
              author: "user",
              id: "q-msg-1",
              text: "排队中的追问 📌",
              createdAt: now,
            },
          }),
          now,
          now,
        );
    } finally {
      seedDb.close();
    }

    service = createService({ dbPath, accessToken: TOKEN, env: TEST_LIVE_ENV });
    const restartedSnap = await api(service.app, "GET", "/api/v1/desk");
    assert.equal(restartedSnap.status, 200);
    assert(
      restartedSnap.json.topics.some((t) => t.workers.some((w) => w.id === workerId)),
      "reopened service must expose persisted worker thread",
    );
    service.close();

    const reopenedDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const pendingRows = reopenedDb
        .prepare(
          "SELECT dedup_key, payload_json FROM session_mailbox WHERE signal_kind = 'parent_notice' AND target_thread_id = 'secretary'",
        )
        .all();
      assert.equal(pendingRows.length, 1);
      assert.equal(pendingRows[0]?.dedup_key, "worker:test-1");
      assert.equal(JSON.parse(String(pendingRows[0]?.payload_json)).summary, "持久化回调");
      const threadRow = reopenedDb
        .prepare("SELECT run_epoch, auto_retry_count FROM threads WHERE id = ?")
        .get(workerId);
      assert.equal(Number(threadRow?.run_epoch), 3);
      assert.equal(Number(threadRow?.auto_retry_count), 1);
      const queuedRow = reopenedDb
        .prepare(
          "SELECT text FROM session_mailbox WHERE signal_kind = 'human_turn' AND target_thread_id = ? ORDER BY id ASC LIMIT 1",
        )
        .get(workerId);
      assert.equal(queuedRow, undefined, "startup reconcile clears stale human_turn entries");
    } finally {
      reopenedDb.close();
    }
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
    assert.deepEqual(snap.json.runtime, {
      aiMode: "live",
      modelId: "gpt-showcase-test",
    });
    assert.equal(JSON.stringify(snap.json).includes("secret-key-must-never-leak"), false);
  } finally {
    liveService.close();
  }

  // 8. Same-millisecond runs: getLatestRun must break ties by insertion order (rowid DESC), not UUID
  const sameMsDbPath = join(dir, "same-ms-runs.sqlite");
  const initSameMs = createService({
    dbPath: sameMsDbPath,
    accessToken: TOKEN,
    env: TEST_LIVE_ENV,
  });
  try {
    const initDesk = await api(initSameMs.app, "GET", "/api/v1/desk");
    assert.equal(initDesk.status, 200);
  } finally {
    initSameMs.close();
  }
  const sameMsTs = "2026-01-01T00:00:00.000Z";
  const earlierRunId = "ffff0000-0000-4000-8000-000000000001";
  const laterRunId = "00000000-0000-4000-8000-000000000002";
  const seedDb = new DatabaseSync(sameMsDbPath);
  try {
    const insertRun = seedDb.prepare(
      "INSERT INTO runs (thread_id, id, input_message_id, owner_kind, status, started_at, ended_at) VALUES ('secretary', ?, ?, 'human', 'completed', ?, ?)",
    );
    insertRun.run(earlierRunId, "msg-earlier", sameMsTs, sameMsTs);
    insertRun.run(laterRunId, "msg-later", sameMsTs, sameMsTs);
  } finally {
    seedDb.close();
  }
  const sameMsService = createService({
    dbPath: sameMsDbPath,
    accessToken: TOKEN,
    env: TEST_LIVE_ENV,
  });
  try {
    const secSnap = await api(sameMsService.app, "GET", "/api/v1/desk/sessions/secretary");
    assert.equal(secSnap.status, 200);
    assert.equal(secSnap.json.runs.length, 2);
    assert.equal(secSnap.json.runs[0]?.id, earlierRunId);
    assert.equal(secSnap.json.runs[1]?.id, laterRunId);
    assert.equal(
      secSnap.json.latestRun?.id,
      laterRunId,
      "same-millisecond runs must resolve latestRun by rowid DESC rather than lexicographical UUID",
    );
  } finally {
    sameMsService.close();
  }

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    checkDb.close();
  }

  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
}

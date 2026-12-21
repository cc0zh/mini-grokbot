import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { describe, expect, it, onTestFinished } from "vitest";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { sessionEnvironment } from "../session/session-policies.js";
import {
  checkpointText,
  readWireMsgText,
  sseText,
  sseToolCall,
  type WireReq,
} from "./openai-stream-fixture.js";
import { resolveServerConfig } from "./server-config.js";
import { createService } from "./service.js";
import { createTurnProject, createTurnTempDir, waitForDesk } from "./turn-service-fixture.js";

describe("transport createService end-to-end orchestration invariants", () => {
  it("validates the discriminator alongside strict payloads and keeps refinements and defaults", async () => {
    const { post, topicId, action } = await createTurnProject(async () => sseText("ok"));
    const memory = (body: unknown) => post("/api/v1/desk/memory", body);
    const create = { action: "create", scope: "topic", summary: " 规则 ", detail: "细节" };
    expect((await memory(create)).status).toBe(400);
    expect((await memory({ ...create, topicId, extra: true })).status).toBe(400);
    const created = await memory({ ...create, topicId });
    expect(created.status).toBe(201);
    const item = await created.json();
    expect(item).toMatchObject({ summary: "规则", kind: "rule" });
    const update = { action: "update", memoryId: item.id };
    expect((await memory(update)).status).toBe(400);
    expect((await memory({ ...update, summary: "更新" })).status).toBe(200);
    expect((await memory({ action: "delete", memoryId: "missing" })).status).toBe(404);
    expect(
      (await action({ action: "open_memory_mirror", scope: "topic", topicId, file: "RULES.md" }))
        .status,
    ).toBe(200);
    expect((await action({ action: "open_workspace", topicId, path: "../escape" })).status).toBe(
      400,
    );
    expect(
      (await action({ action: "open_workspace", topicId, path: ".desk/private" })).status,
    ).toBe(403);
    expect((await action({ action: "constructor" })).status).toBe(400);
  });

  it("starts the watchdog, schedule runner and one deep-idle deadline and clears them on close", async () => {
    const clock = createDeterministicVirtualClock();
    const service = createService({
      dbPath: ":memory:",
      accessToken: "test-polling",
      clock,
      // Distinct intervals identify each runner without a global timer probe.
      env: {
        AI_MODE: "disabled",
        DESK_WATCHDOG_POLL_MS: "1000",
        DESK_SCHEDULE_POLL_MS: "2000",
      },
    });
    onTestFinished(service.close);
    clock.advanceByMs(3_000);
    await Promise.resolve();
    expect(clock.pendingDelays().sort((a, b) => a - b)).toEqual([1_000, 2_000, 1_800_000]);
    service.close();
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("replays orphan tool receipts from a progress-bearing failed run, allows 1 retryBudget auto-resume, and preserves rules on handoffSession", async () => {
    const ws = createTurnTempDir();
    writeFileSync(path.join(ws, "note.txt"), "initial\n", "utf8");

    let targetTopicId = "";
    let secCallNum = 0;
    let workerCallNum = 0;
    let secCallbackWithBudgetSeen = false;
    let replayedReceiptSeenInRetry = false;

    const llmFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const bodyRaw = await request.text();
      if (bodyRaw.includes("<context-compaction>")) {
        return sseText(checkpointText("已完成 #1。"));
      }
      const sessionHdr = request.headers.get("x-magpie-session");
      if (sessionHdr === "desk:secretary") {
        secCallNum += 1;
        if (secCallNum === 1) {
          return sseToolCall("dispatch_worker", {
            topicId: targetTopicId,
            brief: "Update note.txt",
            prompt: "Write updated-by-run-1 to note.txt",
            agentType: "general",
          });
        }
        if (secCallNum === 2) {
          return sseText("已安排驻场同事处理 note.txt。");
        }
        if (bodyRaw.includes("<desk-updates>") && !secCallbackWithBudgetSeen) {
          const wsMatch = /workerSessionId=\\?"([^"\\]+)\\?"/.exec(bodyRaw);
          if (
            wsMatch?.[1] &&
            (bodyRaw.includes('retryBudget=\\"1\\"') || bodyRaw.includes('retryBudget="1"'))
          ) {
            secCallbackWithBudgetSeen = true;
            return sseToolCall("dispatch_worker", {
              topicId: targetTopicId,
              workerSessionId: wsMatch[1],
              brief: "Resume after mid-run error",
              prompt: "Verify note.txt and finish.",
            });
          }
        }
        return sseText("已完成收尾汇总。");
      }

      // Data-plane coworker session
      workerCallNum += 1;
      if (workerCallNum === 1) {
        return sseToolCall("write_project_file", {
          path: "note.txt",
          content: "updated-by-run-1\n",
        });
      }
      if (workerCallNum === 2) {
        return Response.json(
          { error: { message: "400 synthetic mid-run model failure" } },
          { status: 400 },
        );
      }
      if (bodyRaw.includes("write_project_file") && bodyRaw.includes("note.txt")) {
        replayedReceiptSeenInRetry = true;
      }
      return sseText("已在续跑轮确认 note.txt 写入完成。");
    };
    const syntheticKey = ["unit", "svc", "key"].join("-");
    const svc = createService({
      llmFetch,
      dbPath: ":memory:",
      accessToken: "unit-access-token",
      builtinSkillsDir: null,
      globalSkillsDir: null,
      env: {
        OPENAI_BASE_URL: "https://model.invalid/v1",
        OPENAI_API_KEY: syntheticKey,
        OPENAI_MODEL: "unit-model",
        DESK_LLM_RETRY_BASE_MS: "0",
        DESK_LLM_STREAM_MAX_RETRIES: "0",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(svc.close);

    const topic = svc.desk.createTopic({
      title: "Resilience Service Topic",
      workspacePath: ws,
      autoDispatch: true,
      capabilityPackIds: ["project_fs", "topic_memory"],
    });
    targetTopicId = topic.id;

    const ruleRes = await svc.app.request("/api/v1/desk/memory", {
      method: "POST",
      headers: {
        Authorization: "Bearer unit-access-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "create",
        scope: "topic",
        topicId: topic.id,
        kind: "rule",
        summary: "Preserve audit trail in handoff",
        detail: "Never lose active rules across handoff compaction.",
      }),
    });
    expect(ruleRes.status).toBe(201);

    const sendRes = await svc.desk.sendMessage("secretary", {
      submissionId: "sub_sec_start",
      text: "Please update note.txt in Resilience Service Topic",
    });
    expect(sendRes.status).toBe(200);

    await waitForDesk(svc.desk.events, () => {
      const workers = svc.desk.store.transaction(() => svc.desk.store.listWorkerSessions(topic.id));
      const w = workers[0];
      const secIdle = svc.desk.store.transaction(
        () => svc.desk.store.getActiveRunId("secretary") === null,
      );
      return Boolean(w && w.workerState === "done" && workerCallNum >= 3 && secIdle);
    });

    expect(readFileSync(path.join(ws, "note.txt"), "utf8")).toBe("updated-by-run-1\n");
    expect(secCallbackWithBudgetSeen).toBe(true);
    expect(replayedReceiptSeenInRetry).toBe(true);

    const workers = svc.desk.store.transaction(() => svc.desk.store.listWorkerSessions(topic.id));
    const workerId = workers[0]?.id ?? "";
    expect(workerId.length).toBeGreaterThan(0);

    // Force session handoff compaction and verify active rule + modified file anchor survive in summary
    const handoff = await svc.desk.handoffSession({
      threadId: workerId,
      reason: "unit_compaction_check",
    });
    expect(handoff.status).toBe(200);
    if (handoff.status === 200) {
      expect(handoff.data.handoffSummary).toContain("Preserve audit trail in handoff");
      expect(handoff.data.handoffSummary).toContain("note.txt");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("wires webCapabilityOptions into worker turns cleanly offline while preserving SSRF blocked_ip enforcement", async () => {
    const ws = createTurnTempDir();
    const observedToolPayloads: Array<Record<string, unknown>> = [];
    let workerTurnPhase = 0;

    const llmFetch: typeof fetch = async (input, init) => {
      const body = (await new Request(input, init).json()) as WireReq;
      const last = body.messages?.at(-1);
      if (last?.role === "tool") {
        const raw = readWireMsgText(last);
        observedToolPayloads.push(JSON.parse(raw) as Record<string, unknown>);
        return sseText("done");
      }
      workerTurnPhase += 1;
      if (workerTurnPhase === 1) {
        return sseToolCall("web_search", {
          query: "hermetic sqlite fallback",
        });
      }
      return sseToolCall("web_fetch", {
        url: "http://rebind.example.test/secret",
      });
    };
    let ddgHits = 0;
    let ssrfFetchHits = 0;
    const syntheticKey = ["unit", "svc", "web"].join("-");
    const svc = createService({
      llmFetch,
      dbPath: ":memory:",
      accessToken: "unit-web-token",
      builtinSkillsDir: null,
      globalSkillsDir: null,
      webCapabilityOptions: {
        retryDelayMs: 0,
        lookupImpl: async (hostname) =>
          hostname === "rebind.example.test"
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("rebind.example.test")) {
            ssrfFetchHits += 1;
            return new Response("leaked", { status: 200 });
          }
          if (url.includes("mcp.exa.ai")) {
            return new Response("gateway timeout", { status: 504 });
          }
          if (url.includes("duckduckgo.com")) {
            ddgHits += 1;
            return new Response(
              '<html><body><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsqlite.org%2Fwal.html">SQLite WAL</a><a class="result__snippet">Write-Ahead Logging</a></body></html>',
              { status: 200, headers: { "Content-Type": "text/html" } },
            );
          }
          return new Response("not found", { status: 404 });
        },
      },
      env: {
        OPENAI_BASE_URL: "https://model.invalid/v1",
        OPENAI_API_KEY: syntheticKey,
        OPENAI_MODEL: "unit-model",
        DESK_LLM_RETRY_BASE_MS: "0",
        DESK_LLM_STREAM_MAX_RETRIES: "0",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(svc.close);

    const topic = svc.desk.createTopic({
      title: "Hermetic Web Capability Topic",
      workspacePath: ws,
      autoDispatch: true,
      capabilityPackIds: ["web_search_fetch"],
    });
    const worker = svc.desk.store.createWorkerSession({
      topicId: topic.id,
      name: "HermeticWebWorker",
    });

    const r1 = await svc.desk.sendMessage(worker.id, {
      submissionId: "sub_web_1",
      text: "search sqlite wal",
    });
    expect(r1.status).toBe(200);
    await waitForDesk(
      svc.desk.events,
      () =>
        observedToolPayloads.length >= 1 &&
        svc.desk.store.transaction(() => svc.desk.store.getActiveRunId(worker.id) === null),
    );

    expect(ddgHits).toBe(1);
    expect(observedToolPayloads[0]?.ok).toBe(true);
    expect(observedToolPayloads[0]?.source).toBe("direct_fetch");

    const r2 = await svc.desk.sendMessage(worker.id, {
      submissionId: "sub_web_2",
      text: "fetch rebind target",
    });
    expect(r2.status).toBe(200);
    await waitForDesk(
      svc.desk.events,
      () =>
        observedToolPayloads.length >= 2 &&
        svc.desk.store.transaction(() => svc.desk.store.getActiveRunId(worker.id) === null),
    );

    expect(ssrfFetchHits).toBe(0);
    expect(observedToolPayloads[1]).toEqual({
      ok: false,
      code: "blocked_ip",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("keeps secret environment entries, raw attachment writes and filesystem tools out of the desk", async () => {
    const env = {
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
      DESK_DISABLE_WATCHDOG: "1",
      OPENAI_MODEL: "demo",
      OPENAI_API_KEY: "synthetic-test-key",
      UNRELATED_PRIVATE_VALUE: "private-sentinel",
    };
    const clean = sessionEnvironment(env);
    expect(clean).not.toHaveProperty("OPENAI_API_KEY");
    expect(clean).not.toHaveProperty("UNRELATED_PRIVATE_VALUE");
    expect(clean.OPENAI_MODEL).toBe("demo");

    const svc = createService({ dbPath: ":memory:", accessToken: "synthetic-test-auth", env });
    onTestFinished(svc.close);
    expect(svc.desk).not.toHaveProperty("ctx");
    expect(svc.desk).not.toHaveProperty("env");
    expect(svc.desk).not.toHaveProperty("memory");
    expect(svc.desk).not.toHaveProperty("attachments");
    expect(svc.desk).not.toHaveProperty("workspaceHooks");

    const snap = svc.desk.getDeskSnapshot();
    expect(snap.runtime.modelId).toBe("demo");
    expect(JSON.stringify(snap)).not.toContain("synthetic-test-key");
    expect(JSON.stringify(snap)).not.toContain("private-sentinel");

    const missingAtt = await svc.desk.sendMessage("secretary", {
      submissionId: "sub_missing_att",
      text: "",
      attachments: ["0".repeat(64)],
    });
    expect(missingAtt).toEqual({ status: 400, code: "attachment_not_found" });
  });

  it("rejects JSON payloads containing NUL (\\u0000) or lone UTF-16 surrogates (\\ud800) with HTTP 400 across mutation endpoints", async () => {
    const token = "roundtrip-guard-token";
    const svc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "disabled",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(svc.close);

    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    const topicOk = svc.desk.createTopic({ title: "Clean Topic" });

    const malformedBodies: Array<{
      method: string;
      path: string;
      rawBody: string;
    }> = [
      {
        method: "POST",
        path: "/api/v1/desk/topics",
        rawBody: '{"title":"nul\\u0000topic"}',
      },
      {
        method: "POST",
        path: "/api/v1/desk/topics",
        rawBody: '{"title":"surrogate\\ud800topic"}',
      },
      {
        method: "PATCH",
        path: `/api/v1/desk/topics/${topicOk.id}`,
        rawBody: '{"title":"patch\\ud800bad"}',
      },
      {
        method: "POST",
        path: "/api/v1/desk/sessions",
        rawBody: `{"topicId":"${topicOk.id}","name":"worker\\u0000bad"}`,
      },
      {
        method: "POST",
        path: "/api/v1/desk/sessions/secretary/messages",
        rawBody: '{"submissionId":"sub-bad-1","text":"hello\\ud800world"}',
      },
      {
        method: "POST",
        path: "/api/v1/desk/sessions/secretary/messages",
        rawBody: '{"submissionId":"sub-bad-2","text":"hello\\u0000world"}',
      },
      {
        method: "POST",
        path: "/api/v1/desk/memory",
        rawBody:
          '{"action":"create","scope":"global","kind":"rule","summary":"bad\\ud800rule","detail":"ok"}',
      },
      {
        method: "POST",
        path: "/api/v1/desk/schedules",
        rawBody: `{"action":"create","topicId":"${topicOk.id}","name":"sched\\u0000bad","kind":"periodic","intervalMinutes":15,"taskPrompt":"check"}`,
      },
    ];

    for (const item of malformedBodies) {
      const res = await svc.app.request(item.path, {
        method: item.method,
        headers,
        body: item.rawBody,
      });
      expect(res.status, `${item.method} ${item.path} with ${item.rawBody}`).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("invalid_request");
    }

    // PATCH memoryDoc NUL rejection, Topic CRUD / CJK / archive-restore, runtime secret stripping, /pages/* 404, and unknown attachment SHA 400
    const liveSvc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "live",
        OPENAI_API_KEY: "secret-key-must-never-leak",
        OPENAI_BASE_URL: "https://example.invalid/v1",
        OPENAI_MODEL: "gpt-showcase-test",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(liveSvc.close);

    const snap0 = await liveSvc.app.request("/api/v1/desk", { headers });
    expect(snap0.status).toBe(200);
    const snap0Json = (await snap0.json()) as {
      runtime: Record<string, unknown>;
    };
    expect(snap0Json.runtime).toEqual({
      aiMode: "live",
      modelId: "gpt-showcase-test",
    });
    expect("apiKey" in snap0Json.runtime).toBe(false);
    expect("baseUrl" in snap0Json.runtime).toBe(false);
    expect(JSON.stringify(snap0Json).includes("secret-key-must-never-leak")).toBe(false);

    const createdRes = await liveSvc.app.request("/api/v1/desk/topics", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "初始主题", memoryDoc: "初始记忆" }),
    });
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as { id: string; archivedAt: string | null };
    expect(createdJson.archivedAt).toBeNull();

    const memListRes = await liveSvc.app.request(
      `/api/v1/desk/memory?scope=topic&topicId=${encodeURIComponent(createdJson.id)}`,
      { headers },
    );
    expect(memListRes.status).toBe(200);
    const memListJson = (await memListRes.json()) as { items: Array<{ detail: string }> };
    expect(memListJson.items.some((m) => m.detail.includes("初始记忆"))).toBe(true);

    const updatedMemory = '核心约定：\n- 第一条 "严格不丢消息"\n- 第二条 📌 仅做本地私有部署';
    const patchedRes = await liveSvc.app.request(`/api/v1/desk/topics/${createdJson.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "重构后主题 📌", memoryDoc: updatedMemory }),
    });
    expect(patchedRes.status).toBe(200);
    const patchedJson = (await patchedRes.json()) as { title: string; archivedAt: string | null };
    expect(patchedJson.title).toBe("重构后主题 📌");
    expect(patchedJson.archivedAt).toBeNull();

    const nulMemPatch = await liveSvc.app.request(`/api/v1/desk/topics/${createdJson.id}`, {
      method: "PATCH",
      headers,
      body: '{"memoryDoc":"bad\\u0000text"}',
    });
    expect(nulMemPatch.status).toBe(400);

    const archivedRes = await liveSvc.app.request(`/api/v1/desk/topics/${createdJson.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ archived: true }),
    });
    expect(archivedRes.status).toBe(200);
    const archivedJson = (await archivedRes.json()) as { archivedAt: string | null };
    expect(typeof archivedJson.archivedAt === "string" && archivedJson.archivedAt.length > 0).toBe(
      true,
    );

    const restoredRes = await liveSvc.app.request(`/api/v1/desk/topics/${createdJson.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ archived: false }),
    });
    expect(restoredRes.status).toBe(200);
    expect(((await restoredRes.json()) as { archivedAt: string | null }).archivedAt).toBeNull();

    const pageGone = await liveSvc.app.request("/api/v1/desk/pages/nonexistent", { headers });
    expect(pageGone.status).toBe(404);

    const unknownAttSend = await liveSvc.app.request("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        submissionId: "sub-bad-att",
        text: "",
        attachments: ["a".repeat(64)],
      }),
    });
    expect(unknownAttSend.status).toBe(400);
    expect(((await unknownAttSend.json()) as { error: { code: string } }).error.code).toBe(
      "attachment_not_found",
    );
  });

  it("enforces Bearer authentication with Cache-Control: no-store across /api/v1/desk and /api/v1/desk/memory while serving schema-valid 200 responses to authorized callers", async () => {
    const token = `auth-${Math.random().toString(36).slice(2)}`;
    const privateText = "只给授权人员的内部纪要：核对口令 🚀";
    const { httpEndpoints } = await import("../../shared/http.js");
    const { CAPABILITY_PACK_IDS } = await import("../../shared/agent-primitives.js");
    const { createTopic, deskSnapshot, deskListMemory, deskMutateMemory } = httpEndpoints;

    const svc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "disabled",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(svc.close);

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    const createdTopicRes = await svc.app.request(createTopic.path, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "私有鉴权主题",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
      }),
    });
    expect(createdTopicRes.status).toBe(201);
    const createdTopic = createTopic.json[201].parse(await createdTopicRes.json());

    const createdMemoryRes = await svc.app.request(deskMutateMemory.path, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "create",
        scope: "topic",
        topicId: createdTopic.id,
        kind: "rule",
        summary: privateText,
        detail: privateText,
      }),
    });
    expect(createdMemoryRes.status).toBe(201);

    const topicMemoryPath = `${deskListMemory.path}?scope=topic&topicId=${encodeURIComponent(createdTopic.id)}`;

    for (const unauthHeaders of [{}, { Authorization: "Bearer local-wrong-credential" }]) {
      for (const reqPath of [deskSnapshot.path, topicMemoryPath]) {
        const res = await svc.app.request(reqPath, { headers: unauthHeaders });
        expect(res.status).toBe(401);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.text()).toBe('{"error":{"code":"unauthorized"}}');
      }
    }

    const okSnap = await svc.app.request(deskSnapshot.path, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okSnap.status).toBe(200);
    const snap = deskSnapshot.json[200].parse(await okSnap.json());
    expect(snap.topics.some((t) => t.id === createdTopic.id)).toBe(true);

    const okMemory = await svc.app.request(topicMemoryPath, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okMemory.status).toBe(200);
    const mem = deskListMemory.json[200].parse(await okMemory.json());
    expect(mem.items.some((m) => m.summary === privateText)).toBe(true);

    let seededTables = 0;
    const seededSvc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "disabled",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
      onSeedDatabase: (db) => {
        const row = db
          .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'")
          .get() as { cnt: number };
        seededTables = Number(row.cnt);
      },
    });
    onTestFinished(seededSvc.close);
    expect(seededTables).toBeGreaterThan(0);
  });
  it("dispatches /api/v1/desk/actions directly to domain operations and enforces 1:1 action-to-response schemas", async () => {
    const token = "action-1to1-token";
    const { deskActions, httpEndpoints } = await import("../../shared/http.js");
    const svc = createService({
      dbPath: ":memory:",
      accessToken: token,
      env: {
        AI_MODE: "disabled",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(svc.close);

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const topic = svc.desk.createTopic({ title: "Action 1:1 Topic" });
    const sessionRes = await svc.app.request(httpEndpoints.deskCreateSession.path, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, name: "Worker-1to1" }),
    });
    expect(sessionRes.status).toBe(201);
    const worker = httpEndpoints.deskCreateSession.json[201].parse(await sessionRes.json());

    const act = (body: unknown) =>
      svc.app.request(httpEndpoints.deskAction.path, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(body),
      });
    for (const payload of [
      { action: "constructor" },
      { action: "stop_worker", threadId: worker.id },
      { action: "stop_worker", workerId: worker.id, path: "extra.ts" },
    ]) {
      const rejected = await act(payload);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual({ error: { code: "invalid_request" } });
    }

    const stopRes = await act({ action: "stop_worker", workerId: worker.id });
    expect(stopRes.status).toBe(200);
    const stopped = deskActions.stop_worker.responseSchema.parse(await stopRes.json());
    expect(stopped.workerSession.id).toBe(worker.id);

    // Cross-action response isolation: valid open_workspace payload is rejected by stop_worker schema
    expect(
      deskActions.stop_worker.responseSchema.safeParse({ opened: true, path: "a.ts" }).success,
    ).toBe(false);
    expect(deskActions.open_workspace.responseSchema.safeParse(stopped).success).toBe(false);
  });
  it("rejects BOM and malformed ports before creating a service and exposes only the model hostname for logging", async () => {
    await expect(resolveServerConfig({ "\uFEFFPORT": "3000" })).rejects.toThrow(/UTF-8 BOM/);
    for (const PORT of ["", "   ", "-1", "65536", "3000.5"])
      await expect(resolveServerConfig({ PORT })).rejects.toThrow(/PORT must be an integer/);
    const env = {
      OPENAI_BASE_URL: "https://example.invalid/private/v1",
      OPENAI_MODEL: "test",
      OPENAI_API_KEY: "secret",
    };
    expect(await resolveServerConfig(env)).toMatchObject({
      port: 3000,
      modelHost: "example.invalid",
      dbPath: "./.desk/mini-grokbot.sqlite",
    });
    expect((await resolveServerConfig({ ...env, PORT: "0" })).port).toBe(0);
  });

  it("streams an authenticated Desk event over HTTP and returns 409 when its cursor is evicted", async () => {
    const token = "desk-events-http";
    const service = createService({
      accessToken: token,
      dbPath: ":memory:",
      env: {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    onTestFinished(service.close);
    const bus = service.desk.events;
    const url = "/api/v1/desk/events";
    const headers = { Authorization: `Bearer ${token}` };
    const stream = await service.app.request(url, { headers, signal: AbortSignal.timeout(5000) });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toMatch(/^text\/event-stream\b/);
    if (!stream.body) throw new Error("Missing SSE body");
    const delta = { threadId: "worker", role: "coworker", runId: "r", delta: "推送成功" } as const;
    const reader = stream.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(
        new EventSourceParserStream({
          onComment(comment) {
            if (comment === "connected") bus.publish("desk.text_delta", delta);
          },
        }),
      )
      .getReader();
    const { value } = await reader.read().finally(() => reader.cancel());
    expect(value).toMatchObject({ event: "desk.text_delta", id: `${bus.eventEpoch}:1` });
    expect(JSON.parse(value?.data ?? "")).toEqual(delta);
    for (let i = 0; i < 4100; i++) bus.publish("desk.text_delta", delta);
    const evicted = await service.app.request(url, {
      headers: { ...headers, "Last-Event-ID": value?.id ?? "" },
      signal: AbortSignal.timeout(5000),
    });
    expect(evicted.status).toBe(409);
    expect(await evicted.json()).toEqual({ error: { code: "event_cursor_reset" } });
  });
});

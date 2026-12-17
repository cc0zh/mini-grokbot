import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { createService } from "./service.js";

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

async function waitForCondition(desk: DeskCoordinator, predicate: () => boolean): Promise<void> {
  if (predicate()) return;
  const ac = new AbortController();
  const cursor = desk.events.cursor();
  try {
    for await (const _evt of desk.events.follow(cursor, ac.signal)) {
      if (predicate()) {
        ac.abort();
        return;
      }
    }
  } finally {
    ac.abort();
  }
}

function writeOpenAiToolCallSse(
  res: import("node:http").ServerResponse,
  callId: string,
  name: string,
  argsObj: Record<string, unknown>,
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${callId}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name, arguments: JSON.stringify(argsObj) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 15 },
    })}\n\ndata: [DONE]\n\n`,
  );
  res.end();
}

function writeOpenAiTextSse(res: import("node:http").ServerResponse, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-text",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 12 },
    })}\n\ndata: [DONE]\n\n`,
  );
  res.end();
}

describe("transport createService end-to-end orchestration invariants", () => {
  const tempDirs: string[] = [];
  const services: Array<{ close(): void }> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (services.length > 0) services.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replays orphan tool receipts from a progress-bearing failed run, allows 1 retryBudget auto-resume, and preserves rules on handoffSession", async () => {
    const ws = makeTempDir("mgb-svc-ws-");
    writeFileSync(path.join(ws, "note.txt"), "initial\n", "utf8");

    let targetTopicId = "";
    let secCallNum = 0;
    let workerCallNum = 0;
    let secCallbackWithBudgetSeen = false;
    let replayedReceiptSeenInRetry = false;

    const llmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        const sessionHdr = String(req.headers["x-magpie-session"] ?? "");

        if (sessionHdr === "desk:secretary") {
          secCallNum += 1;
          if (secCallNum === 1) {
            writeOpenAiToolCallSse(res, "call_sec_init", "dispatch_worker", {
              topicId: targetTopicId,
              brief: "Update note.txt",
              prompt: "Write updated-by-run-1 to note.txt",
              agentType: "general",
            });
            return;
          }
          if (secCallNum === 2) {
            writeOpenAiTextSse(res, "已安排驻场同事处理 note.txt。");
            return;
          }
          if (bodyRaw.includes("<desk-updates>") && !secCallbackWithBudgetSeen) {
            const wsMatch = /workerSessionId=\\?"([^"\\]+)\\?"/.exec(bodyRaw);
            if (
              wsMatch?.[1] &&
              (bodyRaw.includes('retryBudget=\\"1\\"') || bodyRaw.includes('retryBudget="1"'))
            ) {
              secCallbackWithBudgetSeen = true;
              writeOpenAiToolCallSse(res, "call_sec_retry", "dispatch_worker", {
                topicId: targetTopicId,
                workerSessionId: wsMatch[1],
                brief: "Resume after mid-run error",
                prompt: "Verify note.txt and finish.",
              });
              return;
            }
          }
          writeOpenAiTextSse(res, "已完成收尾汇总。");
          return;
        }

        // Data-plane coworker session
        workerCallNum += 1;
        if (workerCallNum === 1) {
          writeOpenAiToolCallSse(res, "call_w_write", "write_project_file", {
            path: "note.txt",
            content: "updated-by-run-1\n",
          });
          return;
        }
        if (workerCallNum === 2) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: "400 synthetic mid-run model failure" },
            }),
          );
          return;
        }
        if (bodyRaw.includes("write_project_file") && bodyRaw.includes("note.txt")) {
          replayedReceiptSeenInRetry = true;
        }
        writeOpenAiTextSse(res, "已在续跑轮确认 note.txt 写入完成。");
      });
    });

    await once(llmServer.listen(0, "127.0.0.1"), "listening");
    const port = (llmServer.address() as AddressInfo).port;

    try {
      const syntheticKey = ["unit", "svc", "key"].join("-");
      const svc = createService({
        dbPath: ":memory:",
        accessToken: "unit-access-token",
        builtinSkillsDir: null,
        globalSkillsDir: null,
        env: {
          OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OPENAI_API_KEY: syntheticKey,
          OPENAI_MODEL: "unit-model",
          DESK_LLM_RETRY_BASE_MS: "0",
          DESK_LLM_STREAM_MAX_RETRIES: "0",
          DESK_DISABLE_SCHEDULE_RUNNER: "1",
          DESK_DISABLE_WATCHDOG: "1",
          DESK_DISABLE_MEMORY_COMPACTION: "1",
        },
      });
      services.push(svc);

      const topic = svc.desk.createTopic({
        title: "Resilience Service Topic",
        workspacePath: ws,
        autoDispatch: true,
        capabilityPackIds: ["project_fs", "topic_memory"],
      });
      targetTopicId = topic.id;

      svc.desk.createMemory({
        scope: "topic",
        topicId: topic.id,
        kind: "rule",
        summary: "Preserve audit trail in handoff",
        detail: "Never lose active rules across handoff compaction.",
      });

      const sendRes = await svc.desk.sendMessage("secretary", {
        submissionId: "sub_sec_start",
        text: "Please update note.txt in Resilience Service Topic",
      });
      expect(sendRes.status).toBe(200);

      await waitForCondition(svc.desk, () => {
        const workers = svc.desk.store.transaction(() =>
          svc.desk.store.listWorkerSessions(topic.id),
        );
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
      const handoff = svc.desk.handoffSession(workerId, "unit_compaction_check");
      expect(handoff.status).toBe(200);
      if (handoff.status === 200) {
        expect(handoff.data.handoffSummary).toContain("Preserve audit trail in handoff");
        expect(handoff.data.handoffSummary).toContain("note.txt");
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      await closeServer(llmServer);
    }
  });

  it("wires webCapabilityOptions into worker turns cleanly offline while preserving SSRF blocked_ip enforcement", async () => {
    const ws = makeTempDir("mgb-svc-web-");
    const observedToolPayloads: Array<Record<string, unknown>> = [];
    let workerTurnPhase = 0;

    const llmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        const last = body.messages?.at(-1);
        if (last?.role === "tool") {
          const raw =
            typeof last.content === "string"
              ? last.content
              : Array.isArray(last.content)
                ? last.content
                    .map((p) =>
                      typeof p === "object" && p && "text" in p
                        ? String((p as { text?: unknown }).text ?? "")
                        : "",
                    )
                    .join("")
                : "";
          observedToolPayloads.push(JSON.parse(raw) as Record<string, unknown>);
          writeOpenAiTextSse(res, "done");
          return;
        }
        workerTurnPhase += 1;
        if (workerTurnPhase === 1) {
          writeOpenAiToolCallSse(res, "call_web_search", "web_search", {
            query: "hermetic sqlite fallback",
          });
          return;
        }
        writeOpenAiToolCallSse(res, "call_web_ssrf", "web_fetch", {
          url: "http://rebind.example.test/secret",
        });
      });
    });

    await once(llmServer.listen(0, "127.0.0.1"), "listening");
    const port = (llmServer.address() as AddressInfo).port;

    try {
      let ddgHits = 0;
      let ssrfFetchHits = 0;
      const syntheticKey = ["unit", "svc", "web"].join("-");
      const svc = createService({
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
          OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OPENAI_API_KEY: syntheticKey,
          OPENAI_MODEL: "unit-model",
          DESK_LLM_RETRY_BASE_MS: "0",
          DESK_LLM_STREAM_MAX_RETRIES: "0",
          DESK_DISABLE_SCHEDULE_RUNNER: "1",
          DESK_DISABLE_WATCHDOG: "1",
          DESK_DISABLE_MEMORY_COMPACTION: "1",
        },
      });
      services.push(svc);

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
      await waitForCondition(
        svc.desk,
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
      await waitForCondition(
        svc.desk,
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
    } finally {
      await closeServer(llmServer);
    }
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
    services.push(svc);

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
    services.push(liveSvc);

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
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { DispatchPolicy } from "../../../dist/governance/execution-policies.js";
import { TurnKernel } from "../../../dist/governance/turn-kernel.js";
import { createAgentTurnDriver } from "../../../dist/runtime/agent-turn-driver.js";
import {
  formatDeskUpdatesEnvelope,
  WORKER_SYSTEM_PROMPT,
} from "../../../dist/runtime/desk-context.js";
import {
  computeLlmStreamRetryDelayMs,
  createTurnThinkSplitter,
  DEFAULT_LLM_STREAM_MAX_RETRIES,
  isTransientLlmStreamError,
} from "../../../dist/runtime/llm-stream-retry.js";
import { runProjectScript } from "../../../dist/runtime/project-exec.js";
import { runTappedProjectScript } from "../../../dist/runtime/trace-tap.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import { extractInspectableText } from "../../../dist/state/receipt-analysis.js";
import { createService } from "../../../dist/transport/service.js";
import { reduceLiveStreams } from "../../../dist/web/state/live-stream-reducer.js";
import { runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 60 };
const sha256Hex = (s) => createHash("sha256").update(s).digest("hex");

function writeSseChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function verifyStreamTransientClassifierAndZeroDuplicationSplitter() {
  assert.equal(DEFAULT_LLM_STREAM_MAX_RETRIES, 2);
  assert(
    WORKER_SYSTEM_PROMPT.includes("6,000 字符以内"),
    "WORKER_SYSTEM_PROMPT must include static <6,000 char scout report density budget",
  );

  runProperty(
    "s7-transient-vs-permanent-classifier-and-zero-duplication-splitter",
    20,
    (rng, idx) => ({
      idx,
      partialLen: 1_200 + Math.floor(rng() * 7_000),
      jitterSample: rng(),
      transientIdx: idx % 8,
      permanentIdx: idx % 7,
    }),
    (s) => {
      const transientSamples = [
        "unexpected EOF",
        "502 Bad Gateway: you can retry your request",
        "HTTP 429 Too Many Requests",
        "503 Service Unavailable",
        "504 Gateway Timeout",
        "500 Internal Server Error",
        "TypeError: fetch failed (ECONNRESET)",
        "Stream ended without finish_reason",
      ];
      const permanentSamples = [
        "400 Bad Request: invalid parameter",
        "401 Unauthorized: invalid_api_key",
        "403 CIRCUIT_BREAKER_TRIPPED: budget tripped",
        "HTTP 403 Forbidden",
        "404 Not Found: model_not_found",
        "422 Unprocessable Entity",
        "maximum context length exceeded",
      ];

      assert.equal(isTransientLlmStreamError(transientSamples[s.transientIdx], "error"), true);
      assert.equal(isTransientLlmStreamError(transientSamples[s.transientIdx], "aborted"), false);
      assert.equal(isTransientLlmStreamError(permanentSamples[s.permanentIdx], "error"), false);

      const d0 = computeLlmStreamRetryDelayMs(0, {
        baseDelayMs: 400,
        jitterRatio: 0.15,
        random: () => s.jitterSample,
      });
      const d1 = computeLlmStreamRetryDelayMs(1, {
        baseDelayMs: 400,
        jitterRatio: 0.15,
        random: () => s.jitterSample,
      });
      assert(d0 >= 340 && d0 <= 460, `attempt 0 delay ${d0}ms out of 400ms ±15%`);
      assert(d1 >= 850 && d1 <= 1150, `attempt 1 delay ${d1}ms out of 1000ms ±15%`);

      // Simulate Attempt 1 emitting partial thinking + 7,486 chars of body text before mid-stream EOF
      let liveUi = reduceLiveStreams(
        {},
        {
          type: "run_started",
          evt: { threadId: "w-s7", runId: `run-${s.idx}`, role: "coworker", topicId: "t-s7" },
        },
      );
      const splitter = createTurnThinkSplitter({
        onThinkingDelta: (delta, meta) => {
          liveUi = reduceLiveStreams(liveUi, {
            type: "thinking_delta",
            evt: {
              threadId: "w-s7",
              runId: `run-${s.idx}`,
              role: "coworker",
              delta,
              ...(meta?.reset ? { reset: true } : {}),
            },
          });
        },
        onTextDelta: (delta, meta) => {
          liveUi = reduceLiveStreams(liveUi, {
            type: "text_delta",
            evt: {
              threadId: "w-s7",
              runId: `run-${s.idx}`,
              role: "coworker",
              delta,
              ...(meta?.reset ? { reset: true } : {}),
            },
          });
        },
      });

      splitter.resetTurn();
      splitter.pushTextDelta(`<think>STALE_THINK_${s.idx}</think>\n`);
      splitter.pushTextDelta(`STALE_PARTIAL_${s.idx}_${"X".repeat(s.partialLen)}`);
      assert(liveUi["w-s7"].text.includes(`STALE_PARTIAL_${s.idx}_`));
      assert(liveUi["w-s7"].thinking.includes(`STALE_THINK_${s.idx}`));

      // Mid-stream EOF triggers resetFailedAttempt() before Attempt 2 streams clean output
      splitter.resetFailedAttempt();
      const cleanThink = `CLEAN_THINK_${s.idx}`;
      const cleanBody = `CLEAN_FINAL_REPORT_${s.idx}`;
      splitter.pushTextDelta(`<think>${cleanThink}</think>\n${cleanBody.slice(0, 10)}`);
      splitter.pushTextDelta(cleanBody.slice(10));
      const flushed = splitter.flushTurn(null);
      const finalized = splitter.finalize();

      assert.equal(
        flushed.turnBody,
        cleanBody,
        "persisted turnBody must have 0 chars from Attempt 1",
      );
      assert.equal(
        finalized.thinkingText,
        cleanThink,
        "persisted thinkingText must have 0 chars from Attempt 1",
      );
      assert.equal(
        liveUi["w-s7"].text,
        cleanBody,
        "live UI stream text must cleanly replace Attempt 1",
      );
      assert.equal(
        liveUi["w-s7"].thinking,
        cleanThink,
        "live UI stream thinking must cleanly replace Attempt 1",
      );
    },
  );
}

async function verifyLoopbackStreamRetryAndPermanentCircuitBreaker() {
  const prevBaseMs = process.env.DESK_LLM_RETRY_BASE_MS;
  process.env.DESK_LLM_RETRY_BASE_MS = "5";

  let mode = "eof_then_502_then_ok";
  let requestCount = 0;

  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "stage7-test-model" }] }));
      return;
    }
    req.resume();
    req.on("end", () => {
      requestCount += 1;
      if (mode === "circuit_breaker_403") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "403 CIRCUIT_BREAKER_TRIPPED: token cap reached", code: "403" },
          }),
        );
        return;
      }
      if (mode === "bad_request_400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "400 invalid request schema" } }));
        return;
      }
      if (mode === "eof_then_502_then_ok") {
        if (requestCount === 1) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          writeSseChunk(res, {
            id: "chatcmpl-a1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: `PARTIAL_ATTEMPT_1_${"P".repeat(7468)}` },
                finish_reason: null,
              },
            ],
          });
          setTimeout(() => {
            res.destroy();
          }, 8).unref();
          return;
        }
        if (requestCount === 2) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: "502 Bad Gateway: upstream reset, you can retry your request" },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        writeSseChunk(res, {
          id: "chatcmpl-a3",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "CLEAN_RECOVERED_REPORT_V3" },
              finish_reason: null,
            },
          ],
        });
        writeSseChunk(res, {
          id: "chatcmpl-a3",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 32, completion_tokens: 12, total_tokens: 44 },
        });
        res.end("data: [DONE]\n\n");
      }
    });
  });

  await once(server.listen(0, "127.0.0.1"), "listening");
  const port = server.address().port;
  const env = {
    AI_MODE: "live",
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_API_KEY: "sk-stage7-loopback-key",
    OPENAI_MODEL: "stage7-test-model",
  };
  const driver = createAgentTurnDriver({
    env,
    capabilityRegistry: createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]),
  });

  const makeTurnReq = (runId, onTextDelta) => ({
    runId,
    threadId: "worker-s7-loopback",
    trustLevel: "delegated",
    history: [],
    handoffSummary: null,
    hardRules: { global: [], topic: [] },
    promptSpec: {
      plane: "data",
      sessionKind: "coworker",
      agentType: "scout",
      topic: {
        id: "topic-s7",
        title: "Stage 7 Stream Resilience",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: null,
        archivedAt: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
      workerName: "Scout",
      isHumanTurn: false,
      memoryIndex: [],
      recentCheckpoints: [],
      inputText: "执行只读侦察并输出结构化结论",
    },
    toolSpec: {
      plane: "data",
      sessionKind: "coworker",
      agentType: "scout",
      topic: {
        id: "topic-s7",
        title: "Stage 7 Stream Resilience",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: null,
        archivedAt: null,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
      toolHandlers: {},
      handlers: {
        memorySearch: () => ({ items: [] }),
        memoryRead: () => null,
        resolveTargetTopicId: () => "topic-s7",
      },
    },
    signal: new AbortController().signal,
    onTextDelta,
  });

  try {
    // 1. Mid-stream EOF (7,486 chars already emitted) -> 502 -> 200 OK clean recovery with 0 duplication
    let liveState = reduceLiveStreams(
      {},
      {
        type: "run_started",
        evt: {
          threadId: "worker-s7-loopback",
          runId: "run-recover",
          role: "coworker",
          topicId: "topic-s7",
        },
      },
    );
    requestCount = 0;
    mode = "eof_then_502_then_ok";
    const recovered = await driver.executeTurn(
      makeTurnReq("run-recover", (delta, meta) => {
        liveState = reduceLiveStreams(liveState, {
          type: "text_delta",
          evt: {
            threadId: "worker-s7-loopback",
            runId: "run-recover",
            role: "coworker",
            delta,
            ...(meta?.reset ? { reset: true } : {}),
          },
        });
      }),
    );
    assert.equal(
      requestCount,
      3,
      "must retry Attempt 1 EOF and Attempt 2 502 then succeed on Attempt 3",
    );
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.finalTurnText, "CLEAN_RECOVERED_REPORT_V3");
    assert.equal(recovered.finalTurnText.includes("PARTIAL_ATTEMPT_1_"), false);
    assert.equal(liveState["worker-s7-loopback"].text, "CLEAN_RECOVERED_REPORT_V3");

    // 2. HTTP 403 CIRCUIT_BREAKER_TRIPPED fails immediately on Attempt 1 with 0 retries
    requestCount = 0;
    mode = "circuit_breaker_403";
    const cbRes = await driver.executeTurn(makeTurnReq("run-cb-403"));
    assert.equal(cbRes.status, "error");
    assert.equal(requestCount, 1, "403 CIRCUIT_BREAKER_TRIPPED must never retry");

    // 3. HTTP 400 Bad Request fails immediately on Attempt 1 with 0 retries
    requestCount = 0;
    mode = "bad_request_400";
    const badReqRes = await driver.executeTurn(makeTurnReq("run-bad-400"));
    assert.equal(badReqRes.status, "error");
    assert.equal(requestCount, 1, "400 Bad Request must never retry");
  } finally {
    if (prevBaseMs === undefined) delete process.env.DESK_LLM_RETRY_BASE_MS;
    else process.env.DESK_LLM_RETRY_BASE_MS = prevBaseMs;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function verifyProgressBearingModelErrorRetryBudgetAndSqliteFence() {
  const coworkerCaps = DispatchPolicy.resolveCapabilities("coworker");

  runProperty(
    "s7-progress-bearing-model-error-retry-budget-and-reason-sanitization",
    18,
    (rng, idx) => ({
      idx,
      hasProgress: idx % 3 !== 0,
      usedRetries: idx % 4 === 3 ? 1 : 0,
      isCircuitBreaker: idx % 5 === 4,
      secretSuffix: Math.floor(rng() * 900_000) + 100_000,
    }),
    (s) => {
      const rawError = s.isCircuitBreaker
        ? `403 CIRCUIT_BREAKER_TRIPPED Bearer secret_${s.secretSuffix}`
        : `model_error: stream codec error after Bearer secret_${s.secretSuffix}`;
      const reduced = TurnKernel.reduceTurnFailure(
        {
          threadId: `wrk-${s.idx}`,
          sessionKind: "coworker",
          runId: `run-${s.idx}`,
          currentEpoch: 2,
          ownerKind: "secretary",
          capabilities: coworkerCaps,
          topicId: "topic-s7",
          topicTitle: "Stage 7 Recovery",
          workerName: "Scout",
          parentThreadId: "secretary",
          originalTask: "深度侦察仓库瓶颈",
          rawError,
          stopReason: "error",
          livenessReason: null,
          aborted: false,
          usedRetries: s.usedRetries,
          maxRetries: 1,
          hasBudgetProgress: s.hasProgress,
          blockedToolAttempts: [],
        },
        "2026-12-16T01:00:00.000Z",
      );

      if (s.isCircuitBreaker) {
        assert.equal(reduced.failReason, "model_config");
        assert.equal(reduced.retryBudget, 0, "circuit breaker must always clamp retryBudget=0");
      } else if (s.hasProgress && s.usedRetries < 1) {
        assert.equal(reduced.failReason, "model_error");
        assert.equal(
          reduced.retryBudget,
          1,
          "progress-bearing model_error with usedRetries=0 must grant retryBudget=1",
        );
      } else {
        assert.equal(reduced.retryBudget, 0);
      }

      const update = reduced.parentNotice?.update;
      assert(update, "delegated coworker failure must emit parentNotice");
      assert(update.reason, "worker_error notice must carry sanitized reason");
      assert.equal(
        update.reason.includes(`secret_${s.secretSuffix}`),
        false,
        "reason must redact Bearer secrets",
      );

      const xml = formatDeskUpdatesEnvelope([update]);
      assert(xml.includes('reason="'), "<desk-updates> must render reason attribute");
      assert(xml.includes("异常原因："), "<desk-updates> body must surface concise reason line");
    },
  );

  // Full end-to-end SQLite fence test via real loopback HTTP + createService:
  // Coworker executes 1 real tool call -> fails with model_error -> SQLite fences autoRetryCount=1 & wakes Secretary with retryBudget="1" -> Secretary resumes same workerSessionId -> finishes cleanly!
  const prevBaseMs = process.env.DESK_LLM_RETRY_BASE_MS;
  process.env.DESK_LLM_RETRY_BASE_MS = "5";
  const dir = mkdtempSync(join(tmpdir(), "mgb-s7-e2e-fence-"));
  const wsDir = join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "target.ts"), "export const stage = 7;\n", "utf8");

  let workerModelFailures = 0;
  let secretarySawRetryBudgetOne = false;
  let secretarySawReasonAttr = false;

  const llmServer = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "s7-e2e-model" }] }));
      return;
    }
    let bodyText = "";
    req.on("data", (c) => {
      bodyText += c;
    });
    req.on("end", () => {
      const parsed = JSON.parse(bodyText);
      const sessionHdr = String(req.headers["x-magpie-session"] ?? "");
      const msgList = Array.isArray(parsed.messages) ? parsed.messages : [];
      const lastRole = msgList.at(-1)?.role;
      const userTexts = msgList
        .filter((m) => m?.role === "user")
        .map((m) =>
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
              ? m.content.map((part) => part?.text ?? "").join("")
              : "",
        )
        .join("\n");

      if (sessionHdr === "desk:secretary") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (lastRole === "tool") {
          writeSseChunk(res, {
            id: "sec-ack",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "已派发后台任务。" },
                finish_reason: "stop",
              },
            ],
          });
          res.end("data: [DONE]\n\n");
          return;
        }
        const lastUserMsg = [...msgList].reverse().find((m) => m?.role === "user");
        const activeUserText =
          typeof lastUserMsg?.content === "string"
            ? lastUserMsg.content
            : Array.isArray(lastUserMsg?.content)
              ? lastUserMsg.content.map((part) => part?.text ?? "").join("")
              : "";
        if (activeUserText.includes("<desk-updates")) {
          if (activeUserText.includes('retryBudget="1"')) secretarySawRetryBudgetOne = true;
          if (activeUserText.includes('reason="')) secretarySawReasonAttr = true;
          if (
            activeUserText.includes('kind="worker_error"') &&
            activeUserText.includes('retryBudget="1"')
          ) {
            const topicMatch = /topicId="([^"]+)"/.exec(activeUserText);
            const workerMatch = /workerSessionId="([^"]+)"/.exec(activeUserText);
            const tId = topicMatch?.[1] ?? "";
            const wId = workerMatch?.[1] ?? "";
            writeSseChunk(res, {
              id: "sec-resume",
              object: "chat.completion.chunk",
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_resume_w",
                        type: "function",
                        function: {
                          name: "dispatch_worker",
                          arguments: JSON.stringify({
                            topicId: tId,
                            workerSessionId: wId,
                            task: "基于已持久化的 tool_receipts 继续完成报告",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
            writeSseChunk(res, {
              id: "sec-resume",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            });
            res.end("data: [DONE]\n\n");
            return;
          }
          writeSseChunk(res, {
            id: "sec-done",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "后台侦察已自动恢复并完成交付。" },
                finish_reason: "stop",
              },
            ],
          });
          res.end("data: [DONE]\n\n");
          return;
        }

        const topicMatch = /<topic id="([^"]+)"/.exec(userTexts);
        const tId = topicMatch?.[1] ?? "";
        writeSseChunk(res, {
          id: "sec-init",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_init_w",
                    type: "function",
                    function: {
                      name: "dispatch_worker",
                      arguments: JSON.stringify({
                        topicId: tId,
                        agentType: "scout",
                        task: "读取 target.ts 并汇报结论",
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        writeSseChunk(res, {
          id: "sec-init",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        });
        res.end("data: [DONE]\n\n");
        return;
      }

      // Worker turn:
      const isResumeTurn = userTexts.includes("基于已持久化的 tool_receipts");
      if (!isResumeTurn && lastRole !== "tool") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        writeSseChunk(res, {
          id: "wrk-tool",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_read_target",
                    type: "function",
                    function: {
                      name: "read_project_file",
                      arguments: JSON.stringify({ path: "target.ts" }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        writeSseChunk(res, {
          id: "wrk-tool",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        });
        res.end("data: [DONE]\n\n");
        return;
      }

      // First run after tool execution: exhaust all 3 stream attempts (1 + 2 retries) with 502 so run settles as model_error with toolCallCount=1
      if (workerModelFailures < 3) {
        workerModelFailures += 1;
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "502 upstream gateway reset during synthesis" } }),
        );
        return;
      }

      // Resumed turn dispatched by Secretary: finishes cleanly from persisted tool_receipts!
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      writeSseChunk(res, {
        id: "wrk-finish",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "侦察完成：target.ts 导出 stage = 7。" },
            finish_reason: "stop",
          },
        ],
      });
      res.end("data: [DONE]\n\n");
    });
  });

  await once(llmServer.listen(0, "127.0.0.1"), "listening");
  const port = llmServer.address().port;
  const TOKEN = "s7-fence-token";
  const service = createService({
    dbPath: join(dir, "desk.sqlite"),
    accessToken: TOKEN,
    env: {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: "sk-s7-e2e",
      OPENAI_MODEL: "s7-e2e-model",
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });

  const api = async (method, path, body) => {
    const r = await service.app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json() };
  };

  try {
    const tRes = await api("POST", "/api/v1/desk/topics", {
      title: "Stage 7 Resume Topic",
      workspacePath: wsDir,
      autoDispatch: true,
    });
    assert.equal(tRes.status, 201);
    const topicId = tRes.json.id;

    const sendRes = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: "sub-s7-start",
      text: "请派 Scout 侦察 target.ts",
      topicId,
    });
    assert.equal(sendRes.status, 200);

    let finishedWorker = null;
    for (let i = 0; i < 120; i += 1) {
      const snap = await api("GET", "/api/v1/desk");
      const w = snap.json.topics.find((t) => t.id === topicId)?.workers?.[0];
      if (w?.workerState === "done" && w.lastReceipt?.status === "done") {
        finishedWorker = w;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert(
      finishedWorker,
      "Secretary must auto-resume progress-bearing failed Scout to completion",
    );
    assert.equal(
      workerModelFailures,
      3,
      "failed run must exhaust 1 + 2 transient stream retries first",
    );
    assert.equal(
      secretarySawRetryBudgetOne,
      true,
      "Secretary must receive retryBudget=1 on progress-bearing worker_error",
    );
    assert.equal(
      secretarySawReasonAttr,
      true,
      "Secretary must receive sanitized reason on worker_error",
    );
  } finally {
    service.close();
    if (prevBaseMs === undefined) delete process.env.DESK_LLM_RETRY_BASE_MS;
    else process.env.DESK_LLM_RETRY_BASE_MS = prevBaseMs;
    llmServer.closeAllConnections?.();
    await new Promise((resolve) => llmServer.close(resolve));
    rmSync(dir, RM_OPTS);
  }
}

function verifyInheritedReadPriorityAndPreviewUnwrap() {
  runProperty(
    "s7-inherited-read-explicit-priority-dedup-and-preview-json-unwrap",
    16,
    (rng, idx) => ({
      idx,
      grepFileCount: 5 + (idx % 4),
      grepLinesPerFile: 70 + Math.floor(rng() * 20),
    }),
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-s7-seed-${s.idx}-`));
      const wsDir = join(dir, "ws");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      const db = openDatabase(join(dir, "desk.sqlite"));
      const store = new DeskStore(db, dir);

      try {
        const primaryBody = `export function primaryTarget_${s.idx}() {\n  return "PRIMARY_CLEAN_RAW_TEXT_${s.idx}";\n}\n`;
        writeFileSync(join(wsDir, "src", "primary.ts"), primaryBody, "utf8");

        const grepMatches = [];
        for (let g = 0; g < s.grepFileCount; g += 1) {
          const rel = `src/noise_${g}.ts`;
          const lines = Array.from(
            { length: s.grepLinesPerFile },
            (_, ln) => `export const NOISE_${g}_${ln} = "${"N".repeat(48)}";`,
          ).join("\n");
          writeFileSync(join(wsDir, ...rel.split("/")), lines, "utf8");
          grepMatches.push({ path: rel, line: 10, text: lines.split("\n")[9] });
        }

        const previewWrapped = JSON.stringify({
          workspacePath: wsDir,
          preview: {
            path: "src/primary.ts",
            kind: "text",
            sizeBytes: Buffer.byteLength(primaryBody, "utf8"),
            truncated: false,
            content: primaryBody,
          },
        });
        assert.equal(
          extractInspectableText(previewWrapped),
          primaryBody,
          "extractInspectableText must unwrap preview.content to clean raw file text",
        );

        const topic = store.createTopic({
          title: `Seed Priority ${s.idx}`,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: wsDir,
        });
        const scout = store.createWorkerSession({
          topicId: topic.id,
          name: "Scout",
          sessionKind: "coworker",
          agentType: "scout",
          workerState: "running",
        });
        const run = store.startRun({
          threadId: scout.id,
          submissionId: `seed-run-${s.idx}`,
          userText: "inspect primary.ts and grep workspace",
          ownerKind: "secretary",
        });

        // seq 1: older read of primary.ts (partial), seq 2: full preview-wrapped read of primary.ts,
        // seq 3: huge grep_project_files output (>19,500 chars across noise files)
        store.receipts.recordTurnExecutions({
          threadId: scout.id,
          runId: run.runId,
          workspacePath: wsDir,
          executions: [
            {
              seq: 1,
              toolCallId: "c_old_read",
              toolName: "read_project_file",
              args: { path: "src/primary.ts", offset: 1, limit: 1 },
              ok: true,
              durationMs: 2,
              rawOutput: JSON.stringify({
                ok: true,
                path: "src/primary.ts",
                content: primaryBody.split("\n")[0],
              }),
            },
            {
              seq: 2,
              toolCallId: "c_full_preview",
              toolName: "read_project_file",
              args: { path: "src/primary.ts" },
              ok: true,
              durationMs: 3,
              rawOutput: previewWrapped,
            },
            {
              seq: 3,
              toolCallId: "c_huge_grep",
              toolName: "grep_project_files",
              args: { pattern: "NOISE_" },
              ok: true,
              durationMs: 5,
              rawOutput: JSON.stringify({
                ok: true,
                matches: [{ path: "src/primary.ts", line: 1, text: "primary" }, ...grepMatches],
              }),
            },
          ],
        });

        const slices = store.receipts.collectInheritedReadSlices({
          threadId: scout.id,
          validRunIds: new Set([run.runId]),
          workspacePath: wsDir,
          childExecutionRootDir: wsDir,
          maxTotalChars: 20_000,
        });

        assert(slices.length >= 1);
        assert.equal(
          slices[0].path,
          "src/primary.ts",
          "explicit read_project_file must take priority ahead of later grep_project_files",
        );
        assert.equal(
          slices.filter((sl) => sl.path === "src/primary.ts").length,
          1,
          "explicit reads must be deduplicated by path (newest read wins)",
        );
        assert.equal(
          slices[0].content.includes('"workspacePath"'),
          false,
          "seeded content must be clean raw file text, never JSON-escaped preview wrapper",
        );
        assert(slices[0].content.includes(`PRIMARY_CLEAN_RAW_TEXT_${s.idx}`));
      } finally {
        db.close();
        rmSync(dir, RM_OPTS);
      }
    },
  );
}

async function verifyPostScriptSelfMutationReadHashAdvance() {
  const samples = [];
  runProperty(
    "s7-post-script-self-mutation-read-hash-advance-vs-external-edit-guard",
    16,
    (rng, idx) => ({
      idx,
      useInheritedBaseline: idx % 2 === 1,
      token: `VAL_${idx}_${Math.floor(rng() * 100_000)}`,
    }),
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-s7-fmt-${s.idx}-`));
      const wsDir = join(dir, "ws");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      const db = openDatabase(join(dir, "desk.sqlite"));
      const store = new DeskStore(db, dir);

      try {
        const cleanFile = "src/formatted.ts";
        const extTouchedFile = "src/externally-modified.ts";
        const initialClean = `export const x="${s.token}" ;\n`;
        const initialExt = `export const ext="${s.token}" ;\n`;
        writeFileSync(join(wsDir, ...cleanFile.split("/")), initialClean, "utf8");
        writeFileSync(join(wsDir, ...extTouchedFile.split("/")), initialExt, "utf8");

        const topic = store.createTopic({
          title: `Script Advance ${s.idx}`,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          memoryDoc: "",
          workspacePath: wsDir,
        });
        const worker = store.createWorkerSession({
          topicId: topic.id,
          name: "Worker",
          sessionKind: "coworker",
          agentType: "general",
          workerState: "running",
        });
        const run = store.startRun({
          threadId: worker.id,
          submissionId: `fmt-run-${s.idx}`,
          userText: "format and edit",
          ownerKind: "secretary",
        });

        if (s.useInheritedBaseline) {
          store.sessions.mergeInheritedFileReads(worker.id, {
            [cleanFile]: {
              path: cleanFile,
              sha256: sha256Hex(initialClean),
              receiptId: "r_scout_1",
              sourceThreadId: "scout-parent",
              updatedAt: "2026-12-16T00:00:00.000Z",
            },
            [extTouchedFile]: {
              path: extTouchedFile,
              sha256: sha256Hex(initialExt),
              receiptId: "r_scout_2",
              sourceThreadId: "scout-parent",
              updatedAt: "2026-12-16T00:00:00.000Z",
            },
          });
        } else {
          store.receipts.recordTurnExecutions({
            threadId: worker.id,
            runId: run.runId,
            workspacePath: wsDir,
            executions: [
              {
                seq: 1,
                toolCallId: "c_r1",
                toolName: "read_project_file",
                args: { path: cleanFile },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, content: initialClean }),
              },
              {
                seq: 2,
                toolCallId: "c_r2",
                toolName: "read_project_file",
                args: { path: extTouchedFile },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, content: initialExt }),
              },
            ],
          });
        }

        // Concurrent external actor modifies extTouchedFile BEFORE run_project_script starts!
        writeFileSync(
          join(wsDir, ...extTouchedFile.split("/")),
          `export const ext="EXTERNAL_RACE_${s.token}";\n`,
          "utf8",
        );

        const preSnap = store.receipts.snapshotVerifiedReadBaselines({
          threadId: worker.id,
          workspacePath: wsDir,
        });

        // Now in-session formatter mutates BOTH files during run_project_script
        writeFileSync(
          join(wsDir, ...cleanFile.split("/")),
          `export const x = "${s.token}";\n`,
          "utf8",
        );
        writeFileSync(
          join(wsDir, ...extTouchedFile.split("/")),
          `export const ext = "EXTERNAL_RACE_${s.token}";\n`,
          "utf8",
        );

        const advanced = store.receipts.advanceScriptMutatedReadBaselines({
          threadId: worker.id,
          workspacePath: wsDir,
          preExecSnapshot: preSnap,
        });

        assert.deepEqual(
          advanced,
          [cleanFile],
          "only files whose pre-exec disk hash matched verified baseline may advance",
        );
        assert.equal(
          store.receipts.checkFileWriteFreshness({
            threadId: worker.id,
            workspacePath: wsDir,
            rawRelPath: cleanFile,
          }).ok,
          true,
          "script-formatted verified file must pass checkFileWriteFreshness without re-read",
        );
        const extCheck = store.receipts.checkFileWriteFreshness({
          threadId: worker.id,
          workspacePath: wsDir,
          rawRelPath: extTouchedFile,
        });
        assert.equal(extCheck.ok, false, "pre-script external edit must still block write");
        assert.equal(extCheck.code, "stale_file_write_blocked");

        if (samples.length < 2) samples.push(s.token);
      } finally {
        db.close();
        rmSync(dir, RM_OPTS);
      }
    },
  );

  // Also verify runTappedProjectScript + real runProjectScript surfaces scriptModifiedReadFiles metadata
  for (const token of samples) {
    const dir = mkdtempSync(join(tmpdir(), "mgb-s7-exec-live-"));
    const wsDir = join(dir, "ws");
    mkdirSync(wsDir, { recursive: true });
    const db = openDatabase(join(dir, "desk.sqlite"));
    const store = new DeskStore(db, dir);
    try {
      const targetRel = "app.ts";
      const rawContent = `export const v="${token}"  ;\n`;
      writeFileSync(join(wsDir, targetRel), rawContent, "utf8");
      writeFileSync(
        join(wsDir, "fmt.mjs"),
        'import { readFileSync, writeFileSync } from "node:fs"; const t = readFileSync("app.ts","utf8").replaceAll("  ;", ";"); writeFileSync("app.ts", t, "utf8");\n',
        "utf8",
      );
      const topic = store.createTopic({
        title: "Live Script Reconcile",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsDir,
      });
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "Worker",
        sessionKind: "coworker",
        agentType: "general",
        workerState: "running",
      });
      const run = store.startRun({
        threadId: worker.id,
        submissionId: "live-fmt-sub",
        userText: "run fmt.mjs",
        ownerKind: "secretary",
      });
      store.receipts.recordTurnExecutions({
        threadId: worker.id,
        runId: run.runId,
        workspacePath: wsDir,
        executions: [
          {
            seq: 1,
            toolCallId: "c_read_app",
            toolName: "read_project_file",
            args: { path: targetRel },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({ ok: true, content: rawContent }),
          },
        ],
      });

      const scriptOut = await runTappedProjectScript(
        { command: "node", args: ["fmt.mjs"] },
        () => runProjectScript({ rootDir: wsDir, command: "node", args: ["fmt.mjs"] }),
        undefined,
        undefined,
        {
          isStale: () => false,
          capturePreScriptReadState: () =>
            store.receipts.snapshotVerifiedReadBaselines({
              threadId: worker.id,
              workspacePath: wsDir,
            }),
          reconcilePostScriptReadState: (pre) =>
            store.receipts.advanceScriptMutatedReadBaselines({
              threadId: worker.id,
              workspacePath: wsDir,
              preExecSnapshot: pre,
            }),
        },
      );
      assert.equal(scriptOut.ok, true);
      assert.deepEqual(scriptOut.scriptModifiedReadFiles, ["app.ts"]);
      assert.equal(readFileSync(join(wsDir, targetRel), "utf8"), `export const v="${token}";\n`);
      assert.equal(
        store.receipts.checkFileWriteFreshness({
          threadId: worker.id,
          workspacePath: wsDir,
          rawRelPath: targetRel,
        }).ok,
        true,
      );
    } finally {
      db.close();
      rmSync(dir, RM_OPTS);
    }
  }
}

export default async function verifyStage7StreamResilienceAndSeeding() {
  verifyStreamTransientClassifierAndZeroDuplicationSplitter();
  await verifyLoopbackStreamRetryAndPermanentCircuitBreaker();
  await verifyProgressBearingModelErrorRetryBudgetAndSqliteFence();
  verifyInheritedReadPriorityAndPreviewUnwrap();
  await verifyPostScriptSelfMutationReadHashAdvance();
  console.log(
    "pbt stage7-stream-resilience-and-seeding: transient retry zero-duplication, progress retryBudget=1 fence, explicit-read seeding priority, and post-script hash advance PASS",
  );
}

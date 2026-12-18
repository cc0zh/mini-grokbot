import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { TodoPolicy } from "../../shared/session-protocol.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { createTopicCapabilityRegistry } from "../tools/tool-core.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createAgentTurnDriver } from "./session-driver.js";
import {
  AttentionPolicy,
  CompactionPolicy,
  DispatchPolicy,
  FailurePolicy,
  LivenessPolicy,
  RewindPolicy,
  TextSanitizationPolicy,
} from "./session-policies.js";
import { ReceiptSynthesisPolicy } from "./session-settlement.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type { AgentTurnDriver } from "./session-types.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("session-policies content, execution, liveness, todo & RunWatchdog invariants", () => {
  const clocks: Array<ReturnType<typeof createDeterministicVirtualClock>> = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (clocks.length > 0) clocks.pop()?.uninstall();
  });

  it("resolves exact RewindPolicy matrix across files_only, files_and_context, and full modes", () => {
    const filesOnly = RewindPolicy.resolvePlan("files_only");
    expect(filesOnly).toEqual({
      mode: "files_only",
      restoreFiles: true,
      cutContext: false,
      resetWorkerState: false,
      dismissReview: false,
      bounceTaskMeta: false,
      appendRewindNotice: true,
      clearHandoffPastCut: false,
    });

    for (const mode of ["files_and_context", "full"] as const) {
      expect(RewindPolicy.resolvePlan(mode)).toEqual({
        mode,
        restoreFiles: true,
        cutContext: true,
        resetWorkerState: true,
        dismissReview: true,
        bounceTaskMeta: true,
        appendRewindNotice: true,
        clearHandoffPastCut: true,
      });
    }
  });

  it("enforces CompactionPolicy 120K roll threshold, 20K tail cut on user boundaries, and native toolResult pairing", () => {
    expect(CompactionPolicy.DEFAULT_SESSION_ROLL_TOKENS).toBe(120_000);
    expect(CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS).toBe(20_000);

    expect(CompactionPolicy.resolveEffectiveRollThreshold({ contextWindow: 64_000 })).toBe(51_200);
    expect(
      CompactionPolicy.resolveEffectiveRollThreshold({
        contextWindow: 200_000,
      }),
    ).toBe(120_000);
    expect(
      CompactionPolicy.resolveEffectiveRollThreshold({
        configuredThreshold: 80_000,
        contextWindow: 200_000,
      }),
    ).toBe(80_000);

    expect(CompactionPolicy.shouldRollHandoff({ estimatedTokens: 119_999 })).toBe(false);
    expect(CompactionPolicy.shouldRollHandoff({ estimatedTokens: 120_000 })).toBe(true);
    expect(
      CompactionPolicy.shouldRollHandoff({
        estimatedTokens: 100,
        contextOverflow: true,
      }),
    ).toBe(true);

    const rng = makeRng(0xc09ac701);
    for (let trial = 0; trial < 32; trial += 1) {
      const turnCount = 3 + Math.floor(rng() * 8);
      const messages: Array<{ author: "user" | "assistant" }> = [];
      const tokens: number[] = [];
      for (let t = 0; t < turnCount; t += 1) {
        messages.push({ author: "user" });
        tokens.push(2_000 + Math.floor(rng() * 6_000));
        messages.push({ author: "assistant" });
        tokens.push(2_000 + Math.floor(rng() * 8_000));
      }
      const cut = CompactionPolicy.selectHandoffCutIndex({
        messages,
        tokensPerMessage: tokens,
        keepRecentTokens: 20_000,
      });
      expect(cut).toBeGreaterThanOrEqual(0);
      expect(cut).toBeLessThan(messages.length);
      expect(messages[cut]?.author).toBe("user");
    }

    const nativeMsgs = [
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult" },
      { role: "toolResult" },
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult" },
    ];
    const nativeCosts = [8000, 8000, 8000, 8000, 4000, 4000, 4000];
    const tailStart = CompactionPolicy.selectNativeMessageTailStart(
      nativeMsgs,
      nativeCosts,
      15_000,
    );
    expect(tailStart).toBe(4);
    expect(nativeMsgs[tailStart]?.role).not.toBe("toolResult");

    const chunkCosts = Array.from({ length: 24 }, () => 1000);
    const aligned = CompactionPolicy.selectChunkAlignedHistoryStart(chunkCosts, 10_000, 8);
    expect(aligned % 8).toBe(0);
    expect(aligned).toBe(16);
  });

  it("sanitizes plain text, strips HTML/code fences, clamps briefs, and synthesizes receipts", () => {
    const dirty = "### 结论\n```ts\nconst x = 1;\n```\n<script>alert(1)</script>完成 **修复**";
    const clean = TextSanitizationPolicy.sanitizePlainText(dirty, 120);
    expect(clean).not.toContain("<script>");
    expect(clean).not.toContain("```");
    expect(clean).toContain("结论");
    expect(clean).toContain("完成 修复");

    expect(
      TextSanitizationPolicy.clampBrief("好的，请帮我重构登录状态机并跑通测试。后续说明", 20),
    ).toBe("重构登录状态机并跑通测试");

    const waiting = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
      topicTitle: "认证重构",
      status: "completed",
      finalTurnText: "",
      lastAnyTurnText: "",
      errorMessage: null,
      evidence: {
        changedFiles: ["README.md"],
        fileMutations: [],
        scriptRuns: [],
        verificationNotes: [],
        currentTreeSha256: null,
        dispatchedWorkers: [],
        askRequest: {
          question: "使用哪种会话存储？",
          options: ["SQLite", "Memory"],
          receiptIds: [],
          mustAskHuman: true,
        },
      },
    });
    expect(waiting.escalated).toBe(true);
    expect(waiting.receipt.status).toBe("waiting_user");
    expect(waiting.decisionOptions).toEqual(["SQLite", "Memory"]);

    const truncated = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
      topicTitle: "认证重构",
      status: "truncated",
      finalTurnText: "已完成前半部分",
      lastAnyTurnText: "",
      errorMessage: "llm_turn_budget_exceeded",
      evidence: {
        changedFiles: ["src/auth.ts"],
        fileMutations: [{ seq: 1, path: "src/auth.ts" }],
        scriptRuns: [],
        verificationNotes: [],
        currentTreeSha256: null,
        dispatchedWorkers: [],
        askRequest: null,
      },
    });
    expect(truncated.receipt.status).toBe("error");
    expect(truncated.receipt.blocker).toBe("llm_turn_budget_exceeded");

    expect(() =>
      ReceiptSynthesisPolicy.finalizeControlReply({
        status: "completed",
        finalTurnText: "",
        lastAnyTurnText: "",
        errorMessage: null,
        dispatchedWorkers: [],
      }),
    ).toThrow(/empty_model_response/);
  });

  it("classifies transient HTTP 429/500/503/522 vs config 401/403/404 vs context overflow and redacts credentials", () => {
    expect(FailurePolicy.classify("HTTP 429 Too Many Requests", null, null, 0, 1)).toMatchObject({
      failReason: "model_error",
      isRetryable: true,
      retryBudget: 1,
    });
    expect(FailurePolicy.classify("500 Internal Server Error", null, null, 0, 1)).toMatchObject({
      failReason: "model_error",
      isRetryable: true,
      retryBudget: 1,
    });
    expect(FailurePolicy.classify("HTTP 522 connection timed out", null, null, 0, 1)).toMatchObject(
      {
        failReason: "timeout",
        isRetryable: true,
        retryBudget: 1,
      },
    );
    expect(
      FailurePolicy.classify("Processed 500 items then hit invariant bug", null, null, 0, 1),
    ).toMatchObject({
      failReason: "internal_error",
      isRetryable: false,
      retryBudget: 0,
    });
    expect(
      FailurePolicy.classify("HTTP 403 circuit_breaker forbidden", null, null, 0, 1),
    ).toMatchObject({
      failReason: "model_config",
      isRetryable: false,
      retryBudget: 0,
    });
    expect(FailurePolicy.classify("HTTP 404 model endpoint missing").failReason).toBe(
      "model_config",
    );
    expect(FailurePolicy.classify("model_error: 429 insufficient_quota")).toMatchObject({
      isRetryable: false,
      retryBudget: 0,
      shouldTriggerCompaction: false,
    });
    expect(FailurePolicy.classify("model_error: Throttling error: too many tokens")).toMatchObject({
      isRetryable: true,
      retryBudget: 1,
      shouldTriggerCompaction: false,
    });
    expect(FailurePolicy.classify("model_error: 413 Request entity too large")).toMatchObject({
      failReason: "context_overflow",
      shouldTriggerCompaction: true,
    });
    expect(
      FailurePolicy.classify("maximum context length exceeded", null, null, 0, 1),
    ).toMatchObject({
      failReason: "context_overflow",
      isRetryable: true,
      shouldTriggerCompaction: true,
    });
    expect(FailurePolicy.classify(null, null, "llm_turn_budget_exceeded", 0, 1)).toMatchObject({
      failReason: "model_output_truncated",
      isRetryable: true,
      retryBudget: 1,
      blocker: "llm_turn_budget_exceeded",
    });

    expect(
      FailurePolicy.hasProgressForBudgetRetry({
        changedFilesCount: 0,
        okToolCount: 3,
        anomalies: ["high_reread_churn"],
      }),
    ).toBe(false);
    expect(
      FailurePolicy.hasProgressForBudgetRetry({
        changedFilesCount: 1,
        okToolCount: 1,
        anomalies: ["high_reread_churn"],
      }),
    ).toBe(true);

    const sampleKeyA = ["s", "k-sampleSecretValue1234567890"].join("");
    const samplePat = ["github", "pat", "sampleValue123456789012345"].join("_");
    const rawDetail = `model_error: 401 Authorization: Bearer ${sampleKeyA} token=${samplePat} https://admin:pw99@api.local/v1?api_key=sekretVal`;
    const sanitized = FailurePolicy.sanitizeFailureDetail(rawDetail);
    expect(sanitized).not.toContain(sampleKeyA);
    expect(sanitized).not.toContain(samplePat);
    expect(sanitized).not.toContain("pw99");
    expect(sanitized).not.toContain("sekretVal");
  });

  it("enforces LivenessPolicy progress-leased renewal (240s->900s), parallel failure coalescing, 3rd warn/4th abort, and loop guards", () => {
    const start = 1_000_000;
    let st = LivenessPolicy.createState({
      threadId: "w-1",
      sessionKind: "coworker",
      nowMs: start,
    });
    expect(st.runLeaseDeadlineMs).toBe(start + 240_000);
    expect(st.hardRunDeadlineMs).toBe(start + 900_000);

    for (let step = 1; step <= 4; step += 1) {
      const now = start + step * 180_000;
      const r1 = LivenessPolicy.reduce(st, {
        type: "tool_execution_start",
        cause: "tool",
        nowMs: now,
      });
      expect(r1.decision).toBe("continue");
      const r2 = LivenessPolicy.reduce(r1.state, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: true,
        targetKey: `src/f${step}.ts`,
        observationHash: `obs-${step}`,
        nowMs: now + 1_000,
      });
      expect(r2.decision).toBe("continue");
      st = r2.state;
    }
    expect(st.leaseRenewalCount).toBeGreaterThan(0);
    expect(st.runLeaseDeadlineMs).toBe(start + 900_000);
    const keepalive = LivenessPolicy.reduce(st, {
      type: "stream_keepalive",
      cause: "model",
      nowMs: start + 890_000,
    });
    expect(keepalive.decision).toBe("continue");
    const hardWall = LivenessPolicy.reduce(keepalive.state, {
      type: "tick",
      nowMs: start + 900_000,
    });
    expect(hardWall.decision).toEqual({
      action: "abort",
      reason: "watchdog_run_hard",
    });

    let fst = LivenessPolicy.createState({
      threadId: "w-fail",
      sessionKind: "coworker",
      nowMs: 0,
    });
    for (let turn = 1; turn <= 3; turn += 1) {
      fst = LivenessPolicy.reduce(fst, {
        type: "turn_start",
        cause: "model",
        nowMs: turn * 100,
      }).state;
      const e1 = LivenessPolicy.reduce(fst, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: false,
        targetKey: `a-${turn}`,
        nowMs: turn * 100 + 10,
      });
      if (turn < 3) {
        expect(e1.decision).toBe("continue");
      } else {
        expect(e1.decision).toEqual({
          action: "warn",
          reason: "repeated_failure_streak_warning",
        });
      }
      const e2 = LivenessPolicy.reduce(e1.state, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: false,
        targetKey: `b-${turn}`,
        nowMs: turn * 100 + 20,
      });
      expect(e2.state.failureStreak).toBe(turn);
      fst = LivenessPolicy.reduce(e2.state, {
        type: "turn_end",
        cause: "model",
        nowMs: turn * 100 + 30,
      }).state;
    }
    fst = LivenessPolicy.reduce(fst, {
      type: "turn_start",
      cause: "model",
      nowMs: 500,
    }).state;
    const fourthFail = LivenessPolicy.reduce(fst, {
      type: "tool_execution_end",
      cause: "model",
      toolOk: false,
      targetKey: "a-4",
      nowMs: 510,
    });
    expect(fourthFail.decision).toEqual({
      action: "abort",
      reason: "repeated_failure_streak",
    });

    let loopSt = LivenessPolicy.createState({
      threadId: "w-loop",
      sessionKind: "coworker",
      nowMs: 0,
    });
    for (let k = 1; k <= 3; k += 1) {
      const res = LivenessPolicy.reduce(loopSt, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: true,
        targetKey: `t-${k}`,
        observationHash: "same-obs",
        nowMs: k * 10,
      });
      expect(res.decision).toBe("continue");
      loopSt = res.state;
    }
    const fourthSameObs = LivenessPolicy.reduce(loopSt, {
      type: "tool_execution_end",
      cause: "model",
      toolOk: true,
      targetKey: "t-4",
      observationHash: "same-obs",
      nowMs: 40,
    });
    expect(fourthSameObs.decision).toEqual({
      action: "abort",
      reason: "no_progress_loop",
    });
  });

  it("evaluates AttentionPolicy and DispatchPolicy invariants", () => {
    expect(
      AttentionPolicy.isBlocking({
        status: "open",
        type: "READY_FOR_REVIEW",
        payload: {},
      }),
    ).toBe(false);
    expect(
      AttentionPolicy.isBlocking({
        status: "open",
        type: "READY_FOR_REVIEW",
        payload: { workflowRunId: "wf-1" },
      }),
    ).toBe(true);
    expect(
      AttentionPolicy.isBlocking({
        status: "open",
        type: "NEED_DECISION",
        payload: {},
      }),
    ).toBe(true);

    expect(
      DispatchPolicy.evaluateApproval({
        topic: { autoDispatch: true },
        targetWorker: { id: "w-1" },
        topicWorkers: [{ id: "w-1" }],
        requestedBy: "secretary",
        activeHumanTurnWorkerIds: new Set(["w-1"]),
      }),
    ).toBe("deny");
  });

  it("normalizes arbitrary todo arrays: <=10 items, <=120 chars, unique IDs, completed->done, and <=1 in_progress", () => {
    const rng = makeRng(0x70d09011);
    const rawStatuses = ["pending", "in_progress", "done", "completed"] as const;

    for (let idx = 0; idx < 64; idx += 1) {
      const count = idx === 0 ? 0 : Math.floor(rng() * 18);
      const items: Array<{ id?: string; text: string; status: string }> = [];
      for (let i = 0; i < count; i += 1) {
        const blank = rng() < 0.2;
        const longText = rng() < 0.25 ? "步骤".repeat(80) : `Step ${idx}-${i}`;
        const dupId = rng() < 0.35 ? "t1" : rng() < 0.3 ? undefined : `custom-${i}`;
        const status = rawStatuses[Math.floor(rng() * rawStatuses.length)] ?? "pending";
        items.push({
          ...(dupId !== undefined ? { id: dupId } : {}),
          text: blank ? "   \t\n  " : `  ${longText}  `,
          status,
        });
      }

      const normalized = TodoPolicy.normalizeTodoWriteInput(items);
      expect(normalized.length).toBeLessThanOrEqual(TodoPolicy.MAX_TODO_ITEMS);

      const seenIds = new Set<string>();
      let inProgressCount = 0;
      for (const item of normalized) {
        expect(item.id.length).toBeGreaterThan(0);
        expect(seenIds.has(item.id)).toBe(false);
        seenIds.add(item.id);
        expect([...item.text].length).toBeGreaterThan(0);
        expect([...item.text].length).toBeLessThanOrEqual(TodoPolicy.MAX_TODO_TEXT_CHARS);
        expect(["pending", "in_progress", "done"]).toContain(item.status);
        if (item.status === "in_progress") inProgressCount += 1;
      }
      expect(inProgressCount).toBeLessThanOrEqual(1);

      const nonBlankCapped = items
        .map((it) => ({ ...it, text: it.text.trim() }))
        .filter((it) => it.text.length > 0)
        .slice(0, 10);
      const firstInProgressIdx = nonBlankCapped.findIndex((it) => it.status === "in_progress");
      if (firstInProgressIdx >= 0) {
        expect(normalized[firstInProgressIdx]?.status).toBe("in_progress");
      }

      const summary = TodoPolicy.formatTodoWriteSummary(normalized);
      expect(summary.length).toBeGreaterThan(0);
      if (normalized.length === 0) {
        expect(TodoPolicy.isTodoListAllDone(normalized)).toBe(false);
      } else {
        expect(TodoPolicy.isTodoListAllDone(normalized)).toBe(
          normalized.every((t) => t.status === "done"),
        );
      }
    }

    const fixed = TodoPolicy.normalizeTodoWriteInput([
      { id: "dup", text: "第一步：读取配置", status: "completed" },
      { id: "dup", text: "   ", status: "pending" },
      { id: "dup", text: "第二步：实现核心逻辑", status: "in_progress" },
      { text: "第三步：运行验证", status: "in_progress" },
    ]);
    expect(fixed).toHaveLength(3);
    expect(new Set(fixed.map((item) => item.id)).size).toBe(3);
    expect(fixed.map((item) => item.text)).toEqual([
      "第一步：读取配置",
      "第二步：实现核心逻辑",
      "第三步：运行验证",
    ]);
    expect(fixed.map((item) => item.status)).toEqual(["done", "in_progress", "pending"]);
    expect(TodoPolicy.isTodoListAllDone(fixed)).toBe(false);

    const allCompleted = TodoPolicy.normalizeTodoWriteInput(
      fixed.map((item, idx) => ({
        id: item.id,
        text: item.text,
        status: idx % 2 === 0 ? "completed" : "done",
      })),
    );
    expect(TodoPolicy.isTodoListAllDone(allCompleted)).toBe(true);
  });

  it("refreshes idle_model across SSE ': keepalive' heartbeat frames via real createAgentTurnDriver and defers idle_tool during long script execution while catching post-script silence", async () => {
    const clock = createDeterministicVirtualClock();
    clock.install();
    clocks.push(clock);

    let keepaliveStreamCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let keepaliveStreamStartedResolve!: () => void;
    const keepaliveStreamStarted = new Promise<void>((r) => {
      keepaliveStreamStartedResolve = r;
    });

    let longScriptEnteredResolve!: () => void;
    const longScriptEntered = new Promise<void>((r) => {
      longScriptEnteredResolve = r;
    });
    let releaseLongScript!: () => void;
    const longScriptGate = new Promise<void>((r) => {
      releaseLongScript = r;
    });
    let longScriptReturned = false;
    let postScriptModelHungResolve!: () => void;
    const postScriptModelHung = new Promise<void>((r) => {
      postScriptModelHungResolve = r;
    });

    const keepaliveHost = "watchdog-inproc.local";
    const realKeepaliveDriver = createAgentTurnDriver({
      env: {
        AI_MODE: "live",
        OPENAI_BASE_URL: `http://${keepaliveHost}/v1`,
        OPENAI_API_KEY: "wd-keepalive-key",
        OPENAI_MODEL: "wd-model",
        DESK_LLM_STREAM_MAX_RETRIES: "0",
      },
      capabilityRegistry: createTopicCapabilityRegistry(() => []),
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      );
      if (url.hostname !== keepaliveHost) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          keepaliveStreamCtrl = controller;
          keepaliveStreamStartedResolve();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    try {
      const driver: AgentTurnDriver = {
        getPaidLlmCallCount: () => 0,
        executeTurn: async (req) => {
          const input = req.promptSpec.plane === "data" ? req.promptSpec.inputText : "";
          if (input.includes("WATCHDOG_SSE_KEEPALIVE_SURVIVES")) {
            return realKeepaliveDriver.executeTurn(req);
          }

          if (input.includes("WATCHDOG_LONG_EXEC_SILENCE")) {
            req.onActivity?.({
              kind: "tool_execution_start",
              cause: "tool",
              toolName: "run_project_script",
              at: Date.now(),
            });
            if (req.toolSpec.plane === "data") req.toolSpec.onExecStart?.();
            try {
              longScriptEnteredResolve();
              await longScriptGate;
              expect(req.signal.aborted).toBe(false);
              longScriptReturned = true;
            } finally {
              if (req.toolSpec.plane === "data") req.toolSpec.onExecEnd?.();
            }
            req.onActivity?.({
              kind: "tool_execution_end",
              cause: "model",
              toolName: "run_project_script",
              isError: false,
              at: Date.now(),
            });

            postScriptModelHungResolve();
            await new Promise<void>((resolve) => {
              if (req.signal.aborted) {
                resolve();
                return;
              }
              req.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return {
              ...makeCompletedTurnResult(""),
              status: "aborted",
              stopReason: "aborted",
              errorMessage:
                req.signal.reason instanceof Error
                  ? req.signal.reason.message
                  : String(req.signal.reason ?? "aborted"),
            };
          }

          return makeCompletedTurnResult("ok");
        },
      };

      const env: NodeJS.ProcessEnv = {
        DESK_WORKER_IDLE_MS: "10000",
        DESK_WORKER_HARD_TIMEOUT_MS: "120000",
      };
      let engine!: ReturnType<typeof createSessionTurnEngine>;
      const fx = createNarrowRuntimeContextFixture({
        driver,
        env,
        onDrainMailbox: (t) => engine.drainMailbox(t),
        onSpawnDelegatedTurn: (wid, task, owner, opts) =>
          engine.spawnDelegatedTurn(wid, task, owner, opts),
      });
      fixtures.push(fx);
      engine = createSessionTurnEngine(fx.ctx);

      const topic = fx.ctx.createTopic({
        title: "Watchdog Deferral Topic",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
      });

      const wKeepalive = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "wd-keepalive-worker",
      });
      expect(
        (
          await engine.sendMessage(wKeepalive.id, {
            submissionId: randomUUID(),
            text: "WATCHDOG_SSE_KEEPALIVE_SURVIVES",
          })
        ).status,
      ).toBe(200);
      await keepaliveStreamStarted;
      await flushMicrotasks();

      const encoder = new TextEncoder();
      clock.advanceByMs(7_000);
      keepaliveStreamCtrl.enqueue(encoder.encode(": keepalive\n\n"));
      await flushMicrotasks();

      clock.advanceByMs(7_000);
      keepaliveStreamCtrl.enqueue(encoder.encode(": keepalive\n\n"));
      await flushMicrotasks();

      clock.advanceByMs(7_000);
      keepaliveStreamCtrl.enqueue(
        encoder.encode(
          'data: {"id":"chatcmpl-wd","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"KEEPALIVE_STREAM_SURVIVED_OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ),
      );
      keepaliveStreamCtrl.close();
      await flushMicrotasks(12);

      const kaRun = fx.store.getLatestRun(wKeepalive.id);
      expect(kaRun?.status).toBe("completed");
      expect(
        fx.store
          .listMessages(wKeepalive.id)
          .some((m) => m.author === "assistant" && m.text.includes("KEEPALIVE_STREAM_SURVIVED_OK")),
      ).toBe(true);

      const wWatchdog = fx.store.createWorkerSession({
        topicId: topic.id,
        name: "wd-worker",
      });
      expect(
        (
          await engine.sendMessage(wWatchdog.id, {
            submissionId: randomUUID(),
            text: "WATCHDOG_LONG_EXEC_SILENCE",
          })
        ).status,
      ).toBe(200);
      await longScriptEntered;
      await flushMicrotasks();

      clock.advanceByMs(18_000);
      await flushMicrotasks();
      expect(fx.store.getLatestRun(wWatchdog.id)?.status).toBe("running");

      releaseLongScript();
      await postScriptModelHung;
      await flushMicrotasks();
      expect(longScriptReturned).toBe(true);

      clock.advanceByMs(11_000);
      await flushMicrotasks(10);

      const wdRun = fx.store.getLatestRun(wWatchdog.id);
      expect(wdRun?.status).toBe("failed");
      if (wdRun?.status === "failed") {
        expect(wdRun.reason).toBe("timeout");
      }
      expect(fx.store.getWorkerSession(wWatchdog.id)?.workerState).not.toBe("running");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

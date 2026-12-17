import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../contracts/agent-primitives.js";
import type { AgentTurnDriver } from "../contracts/driver-port.js";
import { createDeterministicVirtualClock } from "../contracts/virtual-clock.js";
import { createKeepaliveTappedFetch } from "../runtime/trace-tap.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("RunWatchdog & SessionTurnEngine virtual-clock SSE keepalive refresh and long-exec deferral", () => {
  const clocks: Array<ReturnType<typeof createDeterministicVirtualClock>> = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (clocks.length > 0) clocks.pop()?.uninstall();
  });

  it("refreshes idle_model across SSE ': keepalive' heartbeat frames and defers idle_tool during long script execution while still catching post-script model silence with reason='timeout'", async () => {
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

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      executeTurn: async (req) => {
        const input = req.promptSpec.plane === "data" ? req.promptSpec.inputText : "";

        if (input.includes("WATCHDOG_SSE_KEEPALIVE_SURVIVES")) {
          const tappedFetch = createKeepaliveTappedFetch({
            throttleMs: 5_000,
            baseFetch: (async () => {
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
            }) as typeof fetch,
            onChunkActivity: () => {
              req.onActivity?.({
                kind: "stream_keepalive",
                cause: "model",
                at: Date.now(),
              });
            },
          });

          const res = await tappedFetch("http://watchdog-inproc.local/v1/chat/completions");
          const reader = res.body?.getReader();
          const decoder = new TextDecoder();
          let acc = "";
          while (reader) {
            if (req.signal.aborted) {
              return {
                ...makeCompletedTurnResult(""),
                status: "aborted",
                stopReason: "aborted",
              };
            }
            const { done, value } = await reader.read();
            if (done) break;
            acc += decoder.decode(value, { stream: true });
          }
          const contentMatch = /KEEPALIVE_STREAM_SURVIVED_OK/.exec(acc);
          return makeCompletedTurnResult(contentMatch?.[0] ?? "");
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

          // Simulate post-script upstream model hang until RunWatchdog aborts req.signal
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

    // 1. SSE ": keepalive" frames refresh idle_model past 10_000ms window (21_000ms virtual pre-token wait)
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
        'data: {"choices":[{"delta":{"content":"KEEPALIVE_STREAM_SURVIVED_OK"}}]}\n\ndata: [DONE]\n\n',
      ),
    );
    keepaliveStreamCtrl.close();
    await flushMicrotasks(10);

    const kaRun = fx.store.getLatestRun(wKeepalive.id);
    expect(kaRun?.status).toBe("completed");
    expect(
      fx.store
        .listMessages(wKeepalive.id)
        .some((m) => m.author === "assistant" && m.text.includes("KEEPALIVE_STREAM_SURVIVED_OK")),
    ).toBe(true);

    // 2. Long script exceeding idle_tool window (18_000ms > 10_000ms) extends watchdog instead of disposing it,
    //    and subsequent post-script model silence (11_000ms) triggers watchdog_idle_model -> status: "failed", reason: "timeout"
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

    // Advance 18_000ms (> 10_000ms idle window) while activeExecCount === 1 -> must NOT abort!
    clock.advanceByMs(18_000);
    await flushMicrotasks();
    expect(fx.store.getLatestRun(wWatchdog.id)?.status).toBe("running");

    releaseLongScript();
    await postScriptModelHung;
    await flushMicrotasks();
    expect(longScriptReturned).toBe(true);

    // Now activeExecCount === 0 and model stays silent past 10_000ms -> watchdog_idle_model aborts run!
    clock.advanceByMs(11_000);
    await flushMicrotasks(10);

    const wdRun = fx.store.getLatestRun(wWatchdog.id);
    expect(wdRun?.status).toBe("failed");
    if (wdRun?.status === "failed") {
      expect(wdRun.reason).toBe("timeout");
    }
    expect(fx.store.getWorkerSession(wWatchdog.id)?.workerState).not.toBe("running");
  });
});

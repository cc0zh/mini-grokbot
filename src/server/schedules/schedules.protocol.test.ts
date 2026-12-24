import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DecisionCard, ExecutionOutcome, Run, Schedule } from "../../shared/protocol.js";
import { grantModuleStorage } from "../core/capabilities.js";
import {
  type CoreRunTurnRequest,
  type CoreRunTurnResult,
  CoreSessionEngine,
} from "../core/session.js";
import { openKernelDb } from "../db.js";
import { sseText } from "../http/openai-stream-fixture.js";
import {
  createDeterministicGate,
  createInterleavingScheduler,
  exploreBoundedModel,
  flushMicrotasks,
  resolveFormalBounds,
  runPropertyTraces,
} from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createKeyedAsyncMutex } from "../infra/timers.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";
import { nextCronTimeMs } from "./cron.js";
import { createSchedulesModule } from "./module.js";
import { scheduleFixture, testManager } from "./schedule-fixture.js";
import type { ScheduleTickResult } from "./schedules.js";
import { SCHEDULE_TABLES, scheduleData } from "./store.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function makeStubTurnResult(
  req: CoreRunTurnRequest,
  now: number,
  opts?: {
    readonly status?: Run["status"];
    readonly replyText?: string | null;
    readonly decisionCard?: DecisionCard | null;
  },
): CoreRunTurnResult {
  const status = opts?.status ?? "completed";
  const decisionCard =
    opts?.decisionCard ??
    (status === "waiting_decision"
      ? {
          id: `dec_sch_${Math.random().toString(36).slice(2, 10)}`,
          title: "Schedule decision",
          blocks: [{ kind: "markdown", text: "Needs human confirmation" }],
          options: [{ id: "ok", label: "OK", tone: "primary" }],
          status: "pending",
        }
      : null);
  const replyText = opts?.replyText ?? (status === "completed" ? "ok" : null);
  const run: Run = {
    id: `run_sch_${Math.random().toString(36).slice(2, 10)}`,
    threadId: req.threadId,
    status,
    policy: req.policy ?? {},
    decision: decisionCard,
    usage: null,
    error: status === "failed" ? "injected_schedule_turn_failure" : null,
    startedAt: now,
    finishedAt: now,
  };
  const evidence = {
    runId: run.id,
    threadId: req.threadId,
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
  };
  let outcome: ExecutionOutcome;
  if (status === "waiting_decision" && decisionCard) {
    outcome = {
      kind: "waiting_decision",
      decisionId: decisionCard.id,
      decision: decisionCard,
      replyText,
      evidence,
    };
  } else if (status === "canceled") {
    outcome = {
      kind: "canceled",
      reason: "aborted",
      replyText,
      evidence,
    };
  } else if (status === "failed") {
    outcome = {
      kind: "failed",
      failureCode: "error",
      error: "injected_schedule_turn_failure",
      retryable: false,
      replyText,
      evidence,
    };
  } else {
    outcome = {
      kind: "completed",
      replyText,
      evidence,
    };
  }
  return {
    run,
    outcome,
    replyText,
    failureCode: status === "failed" ? "error" : status === "canceled" ? "aborted" : null,
    stopReason: status === "failed" ? "error" : status === "canceled" ? "aborted" : "stop",
    livenessReason: null,
    systemPromptHash: "stub-hash",
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    decisionCard,
  };
}

describe("Agent Scheduling & Task Queues Protocol (#2a)", () => {
  describe("createKeyedAsyncMutex — bounded interleaving & property traces", () => {
    it("BMC: enforces per-key mutual exclusion (Safety) and releases queued waiters after throw (Liveness)", async () => {
      type MutexAction =
        | { readonly kind: "enqueue"; readonly key: "k1" | "k2"; readonly taskId: number }
        | { readonly kind: "complete"; readonly taskId: number }
        | { readonly kind: "throw"; readonly taskId: number };

      interface MutexModelState {
        readonly mutex: ReturnType<typeof createKeyedAsyncMutex>;
        readonly scheduler: ReturnType<typeof createInterleavingScheduler>;
        readonly totalTasks: number;
        readonly activeByKey: Map<string, Set<number>>;
        readonly maxActiveByKey: Map<string, number>;
        readonly enqueued: Set<number>;
        readonly insideCs: Set<number>;
        readonly settled: Map<number, "resolved" | "rejected">;
        readonly duplicateSettlements: number[];
        readonly promises: Promise<void>[];
      }

      const taskSpec = resolveFormalBounds(
        [
          { taskId: 1, key: "k1" as const },
          { taskId: 2, key: "k1" as const },
          { taskId: 3, key: "k2" as const },
        ],
        [
          { taskId: 1, key: "k1" as const },
          { taskId: 2, key: "k1" as const },
          { taskId: 3, key: "k1" as const },
          { taskId: 4, key: "k2" as const },
        ],
      );

      const result = await exploreBoundedModel<MutexModelState, MutexAction>({
        name: "keyed-async-mutex-bmc",
        replayFromInitial: true,
        bounds: { maxDepth: 7, maxStates: 180, strategy: "bfs" },
        fullBounds: { maxDepth: 10, maxStates: 500, strategy: "bfs" },
        initialState() {
          return {
            mutex: createKeyedAsyncMutex(),
            scheduler: createInterleavingScheduler(),
            totalTasks: taskSpec.length,
            activeByKey: new Map(),
            maxActiveByKey: new Map(),
            enqueued: new Set(),
            insideCs: new Set(),
            settled: new Map(),
            duplicateSettlements: [],
            promises: [],
          };
        },
        stateKey(s) {
          const enq = [...s.enqueued].sort((a, b) => a - b).join(",");
          const active = [...s.insideCs].sort((a, b) => a - b).join(",");
          const done = [...s.settled.entries()]
            .sort(([a], [b]) => a - b)
            .map(([id, st]) => `${id}:${st === "resolved" ? "ok" : "err"}`)
            .join(",");
          return `e=[${enq}]|a=[${active}]|d=[${done}]`;
        },
        actions(s) {
          const acts: MutexAction[] = [];
          for (const spec of taskSpec) {
            if (!s.enqueued.has(spec.taskId)) {
              acts.push({ kind: "enqueue", key: spec.key, taskId: spec.taskId });
            }
          }
          for (const id of [...s.insideCs].sort((a, b) => a - b)) {
            if (s.scheduler.has(`cs:${id}`)) {
              acts.push({ kind: "complete", taskId: id });
              acts.push({ kind: "throw", taskId: id });
            }
          }
          return acts;
        },
        async apply(s, action) {
          if (action.kind === "enqueue") {
            s.enqueued.add(action.taskId);
            const p = s.mutex
              .withLock(action.key, async () => {
                const set = s.activeByKey.get(action.key) ?? new Set<number>();
                set.add(action.taskId);
                s.activeByKey.set(action.key, set);
                s.maxActiveByKey.set(
                  action.key,
                  Math.max(s.maxActiveByKey.get(action.key) ?? 0, set.size),
                );
                s.insideCs.add(action.taskId);
                try {
                  await s.scheduler.pause(`cs:${action.taskId}`);
                } finally {
                  set.delete(action.taskId);
                  s.insideCs.delete(action.taskId);
                }
              })
              .then(
                () => {
                  if (s.settled.has(action.taskId)) s.duplicateSettlements.push(action.taskId);
                  s.settled.set(action.taskId, "resolved");
                },
                () => {
                  if (s.settled.has(action.taskId)) s.duplicateSettlements.push(action.taskId);
                  s.settled.set(action.taskId, "rejected");
                },
              );
            s.promises.push(p);
            await flushMicrotasks(12);
            return s;
          }
          if (action.kind === "complete") {
            await s.scheduler.step(`cs:${action.taskId}`);
            await flushMicrotasks(12);
            return s;
          }
          await s.scheduler.stepWithFault(
            `cs:${action.taskId}`,
            new Error(`cs_fault_${action.taskId}`),
          );
          await flushMicrotasks(12);
          return s;
        },
        async quiesce(s) {
          await s.scheduler.drain({ order: "fifo" });
          await Promise.all(s.promises);
          await flushMicrotasks(8);
          return s;
        },
        invariants: [
          {
            name: "mutual_exclusion_per_key",
            check(s) {
              for (const [key, maxActive] of s.maxActiveByKey) {
                if (maxActive > 1) {
                  return `Key ${key} had ${maxActive} concurrent lock holders`;
                }
              }
              return true;
            },
          },
          {
            name: "no_duplicate_settlement",
            check: (s) =>
              s.duplicateSettlements.length === 0 ||
              `Duplicate settlement for tasks: ${s.duplicateSettlements.join(",")}`,
          },
        ],
        liveness: [
          {
            name: "all_enqueued_waiters_settle",
            check(s) {
              for (const id of s.enqueued) {
                if (!s.settled.has(id)) return `Task ${id} never settled`;
              }
              return true;
            },
          },
          {
            name: "locks_reacquirable_after_quiescence",
            async check(s) {
              for (const key of ["k1", "k2"]) {
                let acquired = false;
                await s.mutex.withLock(key, async () => {
                  acquired = true;
                });
                if (!acquired) return `Failed to reacquire lock for ${key}`;
              }
              return true;
            },
          },
        ],
      });

      expect(result.statesExplored).toBeGreaterThanOrEqual(20);
      expect(result.quiescentStatesChecked).toBeGreaterThanOrEqual(4);
    });

    it("property traces: independent keys proceed concurrently while per-key FIFO and error recovery hold", async () => {
      type TraceAction =
        | { readonly kind: "spawn"; readonly key: string; readonly shouldThrow: boolean }
        | { readonly kind: "step"; readonly index: number };

      interface TraceState {
        readonly mutex: ReturnType<typeof createKeyedAsyncMutex>;
        readonly scheduler: ReturnType<typeof createInterleavingScheduler>;
        readonly keys: readonly string[];
        readonly activeByKey: Map<string, number>;
        readonly maxActiveByKey: Map<string, number>;
        readonly enqueueOrderByKey: Map<string, number[]>;
        readonly enterOrderByKey: Map<string, number[]>;
        readonly settled: Map<number, "ok" | "err">;
        readonly expectedOutcome: Map<number, "ok" | "err">;
        readonly promises: Promise<void>[];
        nextTaskId: number;
        maxDistinctKeysConcurrent: number;
      }

      let observedParallelKeysAcrossRuns = false;

      const traceRes = await runPropertyTraces<TraceState, TraceAction>({
        name: "keyed-mutex-concurrency-and-fifo",
        baseSeed: "keyed-mutex-v1",
        bounds: { runs: 25, maxSteps: 28 },
        fullBounds: { runs: 100, maxSteps: 48 },
        setup(rng) {
          const keys = ["alpha", "beta", "gamma"];
          const s: TraceState = {
            mutex: createKeyedAsyncMutex(),
            scheduler: createInterleavingScheduler({ rng }),
            keys,
            activeByKey: new Map(),
            maxActiveByKey: new Map(),
            enqueueOrderByKey: new Map(),
            enterOrderByKey: new Map(),
            settled: new Map(),
            expectedOutcome: new Map(),
            promises: [],
            nextTaskId: 1,
            maxDistinctKeysConcurrent: 0,
          };
          return s;
        },
        nextAction(s, rng, step) {
          const pending = s.scheduler.pending();
          // Ensure early spawning across distinct keys so parallelism is exercised
          if (step < 4 || (pending.length < 3 && rng.bool(0.65))) {
            const key = step < 3 ? (s.keys[step % s.keys.length] ?? "alpha") : rng.pick(s.keys);
            return { kind: "spawn", key, shouldThrow: rng.bool(0.35) };
          }
          if (pending.length > 0) {
            return { kind: "step", index: rng.int(0, pending.length - 1) };
          }
          return { kind: "spawn", key: rng.pick(s.keys), shouldThrow: rng.bool(0.35) };
        },
        async apply(s, action) {
          if (action.kind === "spawn") {
            const taskId = s.nextTaskId++;
            const enq = s.enqueueOrderByKey.get(action.key) ?? [];
            enq.push(taskId);
            s.enqueueOrderByKey.set(action.key, enq);
            s.expectedOutcome.set(taskId, action.shouldThrow ? "err" : "ok");

            const p = s.mutex
              .withLock(action.key, async () => {
                const cur = (s.activeByKey.get(action.key) ?? 0) + 1;
                s.activeByKey.set(action.key, cur);
                s.maxActiveByKey.set(
                  action.key,
                  Math.max(s.maxActiveByKey.get(action.key) ?? 0, cur),
                );

                const activeDistinct = [...s.activeByKey.values()].filter((c) => c > 0).length;
                if (activeDistinct > s.maxDistinctKeysConcurrent) {
                  s.maxDistinctKeysConcurrent = activeDistinct;
                }
                if (activeDistinct >= 2) {
                  observedParallelKeysAcrossRuns = true;
                }

                const ent = s.enterOrderByKey.get(action.key) ?? [];
                ent.push(taskId);
                s.enterOrderByKey.set(action.key, ent);

                try {
                  await s.scheduler.pause(`t:${taskId}:${action.key}`);
                  if (action.shouldThrow) {
                    throw new Error(`boom_${taskId}`);
                  }
                } finally {
                  s.activeByKey.set(action.key, (s.activeByKey.get(action.key) ?? 1) - 1);
                }
              })
              .then(
                () => {
                  s.settled.set(taskId, "ok");
                },
                () => {
                  s.settled.set(taskId, "err");
                },
              );
            s.promises.push(p);
            await flushMicrotasks(10);
            return s;
          }

          await s.scheduler.step(action.index);
          await flushMicrotasks(10);
          return s;
        },
        async quiesce(s, rng) {
          await s.scheduler.drain({ order: "random", rng });
          await Promise.all(s.promises);
          await flushMicrotasks(8);
          return s;
        },
        invariants: [
          {
            name: "per_key_mutual_exclusion",
            check(s) {
              for (const [key, maxActive] of s.maxActiveByKey) {
                if (maxActive > 1) return `Key ${key} exceeded concurrency 1 (got ${maxActive})`;
              }
              return true;
            },
          },
          {
            name: "per_key_fifo_order",
            check(s) {
              for (const [key, entered] of s.enterOrderByKey) {
                const enqueued = s.enqueueOrderByKey.get(key) ?? [];
                for (let i = 0; i < entered.length; i += 1) {
                  if (entered[i] !== enqueued[i]) {
                    return `FIFO violated on ${key} at index ${i}: entered=${entered[i]}, expected=${enqueued[i]}`;
                  }
                }
              }
              return true;
            },
          },
        ],
        liveness: [
          {
            name: "every_waiter_reaches_expected_outcome",
            check(s) {
              for (const [id, expected] of s.expectedOutcome) {
                const actual = s.settled.get(id);
                if (actual !== expected) {
                  return `Task ${id} outcome mismatch: actual=${String(actual)} expected=${expected}`;
                }
              }
              return true;
            },
          },
          {
            name: "independent_keys_ran_concurrently",
            check: (s) =>
              s.maxDistinctKeysConcurrent >= 2 ||
              `Expected independent keys to overlap concurrently (maxDistinct=${s.maxDistinctKeysConcurrent})`,
          },
        ],
      });

      expect(traceRes.runsExecuted).toBeGreaterThanOrEqual(25);
      expect(observedParallelKeysAcrossRuns).toBe(true);
    });
  });

  describe("CoreSessionEngine concurrency semaphore — Safety & Liveness under interleaving", () => {
    it("enforces activeTurns <= maxConcurrentRuns and converges all turns despite faults & aborts", async () => {
      type SemAction =
        | {
            readonly kind: "launch";
            readonly threadIdx: number;
            readonly mode: "ok" | "http_500" | "fetch_throw";
          }
        | { readonly kind: "release_llm"; readonly index: number }
        | { readonly kind: "abort_turn"; readonly slotIdx: number };

      interface TrackedTurn {
        readonly id: number;
        readonly threadId: string;
        readonly controller: AbortController;
        readonly promise: Promise<CoreRunTurnResult>;
        settledResult: CoreRunTurnResult | null;
        settledError: unknown;
      }

      interface SemState {
        readonly maxConcurrentRuns: number;
        readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
        readonly db: ReturnType<typeof openKernelDb>;
        readonly engine: CoreSessionEngine;
        readonly scheduler: ReturnType<typeof createInterleavingScheduler>;
        readonly ws: string;
        readonly threadIds: readonly string[];
        readonly turns: TrackedTurn[];
        readonly activePerThread: Map<string, number>;
        activeLlm: number;
        maxObservedLlm: number;
        maxObservedPerThread: number;
        nextTurnSeq: number;
      }

      const traceRes = await runPropertyTraces<SemState, SemAction>({
        name: "session-concurrency-semaphore",
        baseSeed: "sem-protocol-v1",
        bounds: { runs: 15, maxSteps: 22 },
        fullBounds: { runs: 45, maxSteps: 36 },
        setup(rng) {
          const maxConcurrentRuns = 2;
          const ws = makeTempDir("mgb-sem-ws-");
          const clock = createDeterministicVirtualClock();
          const db = openKernelDb(":memory:", { clock });
          db.upsertTopic({ id: "t_sem", title: "Sem Topic", workspacePath: ws });
          const threadIds = ["th_0", "th_1", "th_2", "th_3", "th_4"];
          for (const tid of threadIds) {
            db.upsertThread({ id: tid, topicId: "t_sem", title: tid });
          }
          const scheduler = createInterleavingScheduler({ rng });
          const state: SemState = {
            maxConcurrentRuns,
            clock,
            db,
            engine: null as unknown as CoreSessionEngine,
            scheduler,
            ws,
            threadIds,
            turns: [],
            activePerThread: new Map(),
            activeLlm: 0,
            maxObservedLlm: 0,
            maxObservedPerThread: 0,
            nextTurnSeq: 1,
          };

          const engine = new CoreSessionEngine({
            db,
            baseUrl: "https://mock.local/v1",
            apiKey: "k",
            model: "m",
            maxConcurrentRuns,
            maxRetries: 0,
            idleTimeoutMs: 30_000,
            clock,
            llmFetch: async (_url, init) => {
              const body = JSON.parse(String(init.body ?? "{}")) as {
                messages: Array<{ role: string; content: string }>;
              };
              const lastUser =
                [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
              const modeMatch = lastUser.match(/MODE=(ok|http_500|fetch_throw):TID=(th_\d+)/);
              const mode = modeMatch?.[1] ?? "ok";
              const tid = modeMatch?.[2] ?? "th_0";

              state.activeLlm += 1;
              if (state.activeLlm > state.maxObservedLlm) {
                state.maxObservedLlm = state.activeLlm;
              }
              const perTh = (state.activePerThread.get(tid) ?? 0) + 1;
              state.activePerThread.set(tid, perTh);
              if (perTh > state.maxObservedPerThread) {
                state.maxObservedPerThread = perTh;
              }

              const label = `llm:${tid}:${state.nextTurnSeq++}`;
              const abortSignal = init.signal;
              try {
                await new Promise<void>((resolve, reject) => {
                  if (abortSignal?.aborted) {
                    reject(new Error("aborted"));
                    return;
                  }
                  const onAbort = () => reject(new Error("aborted"));
                  abortSignal?.addEventListener("abort", onAbort, { once: true });
                  void scheduler.pause(label).then(
                    () => {
                      abortSignal?.removeEventListener("abort", onAbort);
                      resolve();
                    },
                    (err) => {
                      abortSignal?.removeEventListener("abort", onAbort);
                      reject(err);
                    },
                  );
                });
                if (mode === "fetch_throw") {
                  throw new Error("fatal_transport_failure");
                }
                if (mode === "http_500") {
                  return new Response("internal error", { status: 500 });
                }
                return sseText(`done:${tid}`);
              } finally {
                state.activeLlm -= 1;
                state.activePerThread.set(tid, (state.activePerThread.get(tid) ?? 1) - 1);
              }
            },
          });

          (state as { engine: CoreSessionEngine }).engine = engine;
          return state;
        },
        nextAction(s, rng, step) {
          const pendingLlm = s.scheduler.pending();
          const unsettledTurns = s.turns
            .map((t, idx) => ({ t, idx }))
            .filter(({ t }) => t.settledResult === null && t.settledError === null);

          // Oversubscribe early to force queueing behind the semaphore
          if (step < 5) {
            return {
              kind: "launch",
              threadIdx: step % s.threadIds.length,
              mode: rng.pick(["ok", "ok", "http_500", "fetch_throw"]),
            };
          }

          const roll = rng.next();
          if (roll < 0.45 && s.turns.length < 18) {
            return {
              kind: "launch",
              threadIdx: rng.int(0, s.threadIds.length - 1),
              mode: rng.pick(["ok", "ok", "http_500", "fetch_throw"]),
            };
          }
          if (roll < 0.7 && unsettledTurns.length > 0) {
            const chosen = rng.pick(unsettledTurns);
            return { kind: "abort_turn", slotIdx: chosen.idx };
          }
          if (pendingLlm.length > 0) {
            return { kind: "release_llm", index: rng.int(0, pendingLlm.length - 1) };
          }
          return {
            kind: "launch",
            threadIdx: rng.int(0, s.threadIds.length - 1),
            mode: "ok",
          };
        },
        async apply(s, action) {
          if (action.kind === "launch") {
            const threadId = s.threadIds[action.threadIdx] ?? "th_0";
            const controller = new AbortController();
            const id = s.turns.length + 1;
            const tracked: TrackedTurn = {
              id,
              threadId,
              controller,
              promise: null as unknown as Promise<CoreRunTurnResult>,
              settledResult: null,
              settledError: null,
            };
            const promise = s.engine
              .runTurn({
                threadId,
                workspacePath: s.ws,
                inputText: `MODE=${action.mode}:TID=${threadId}`,
                signal: controller.signal,
              })
              .then(
                (res) => {
                  tracked.settledResult = res;
                  return res;
                },
                (err) => {
                  tracked.settledError = err;
                  throw err;
                },
              );
            // Attach rejection handler so Vitest never sees unhandled rejection
            void promise.catch(() => {});
            (tracked as { promise: Promise<CoreRunTurnResult> }).promise = promise;
            s.turns.push(tracked);
            await flushMicrotasks(16);
            return s;
          }

          if (action.kind === "abort_turn") {
            const target = s.turns[action.slotIdx];
            target?.controller.abort(new Error("user_cancel"));
            await flushMicrotasks(16);
            return s;
          }

          await s.scheduler.step(action.index);
          await flushMicrotasks(16);
          return s;
        },
        async quiesce(s, rng) {
          // Drain all parked LLM calls (including newly dequeued waiters) until every turn settles
          for (let round = 0; round < 64; round += 1) {
            if (s.scheduler.size() > 0) {
              await s.scheduler.drain({ order: "random", rng });
            }
            await flushMicrotasks(16);
            const allSettled = s.turns.every(
              (t) => t.settledResult !== null || t.settledError !== null,
            );
            if (allSettled && s.scheduler.size() === 0) break;
          }
          await Promise.allSettled(s.turns.map((t) => t.promise));
          await flushMicrotasks(12);
          return s;
        },
        teardown(s) {
          s.db.close();
        },
        invariants: [
          {
            name: "active_turns_never_exceeds_max_concurrent",
            check: (s) =>
              s.maxObservedLlm <= s.maxConcurrentRuns ||
              `Semaphore breached: maxObservedLlm=${s.maxObservedLlm} > maxConcurrentRuns=${s.maxConcurrentRuns}`,
          },
          {
            name: "single_active_turn_per_thread",
            check: (s) =>
              s.maxObservedPerThread <= 1 ||
              `Per-thread mutual exclusion breached: maxObservedPerThread=${s.maxObservedPerThread}`,
          },
        ],
        liveness: [
          {
            name: "all_turns_reach_terminal_state",
            check(s) {
              const terminal = new Set(["completed", "failed", "canceled"]);
              for (const t of s.turns) {
                if (t.settledError !== null) {
                  return `Turn ${t.id} rejected unexpectedly: ${String(t.settledError)}`;
                }
                if (!t.settledResult) {
                  return `Turn ${t.id} on ${t.threadId} did not settle`;
                }
                if (!terminal.has(t.settledResult.run.status)) {
                  return `Turn ${t.id} ended in non-terminal status=${t.settledResult.run.status}`;
                }
                const dbRun = s.db.getRun(t.settledResult.run.id);
                if (!dbRun || dbRun.status !== t.settledResult.run.status) {
                  return `DB run status mismatch for ${t.settledResult.run.id}: db=${dbRun?.status} res=${t.settledResult.run.status}`;
                }
              }
              return true;
            },
          },
          {
            name: "zero_leaked_semaphore_permits",
            async check(s) {
              // Launch maxConcurrentRuns fresh turns simultaneously and verify all acquire slots concurrently
              const probes = [0, 1].map((idx) =>
                s.engine.runTurn({
                  threadId: s.threadIds[idx] ?? `th_${idx}`,
                  workspacePath: s.ws,
                  inputText: `MODE=ok:TID=${s.threadIds[idx] ?? `th_${idx}`}`,
                }),
              );
              await s.scheduler.waitForCount(s.maxConcurrentRuns, 128);
              if (s.activeLlm !== s.maxConcurrentRuns) {
                return `Expected ${s.maxConcurrentRuns} active permits after quiescence, got ${s.activeLlm}`;
              }
              await s.scheduler.drain({ order: "fifo" });
              const results = await Promise.all(probes);
              for (const r of results) {
                if (r.run.status !== "completed") {
                  return `Post-quiescence probe failed with status=${r.run.status}`;
                }
              }
              return true;
            },
          },
          {
            name: "zero_leaked_virtual_timers",
            check: (s) =>
              s.clock.pendingDelays().length === 0 ||
              `Leaked virtual timers: ${JSON.stringify(s.clock.pendingDelays())}`,
          },
        ],
      });

      expect(traceRes.runsExecuted).toBeGreaterThanOrEqual(15);
    });
  });

  describe("Deterministic Virtual-Clock Schedule Engine (ScheduleManager & SchedulesModule)", () => {
    it("property traces: once/interval/cron schedules honor cadence across arbitrary virtual clock advances and leak zero timers on close", async () => {
      interface ScheduleSimState {
        readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
        readonly db: ReturnType<typeof openKernelDb>;
        readonly mod: ReturnType<typeof createSchedulesModule>;
        readonly ws: string;
        readonly onceId: string;
        readonly intervalId: string;
        readonly cronId: string;
        readonly fireTimesBySchedule: Map<string, number[]>;
        readonly expectedCronNextAtFire: Array<{
          readonly firedAt: number;
          readonly prevNextRunAt: number;
          readonly recomputedNextRunAt: number;
        }>;
        failNextTurn: boolean;
        onceSucceededCount: number;
      }

      type ClockAction =
        | { readonly kind: "advance"; readonly deltaMs: number }
        | { readonly kind: "toggle_fail"; readonly fail: boolean };

      const baseEpochMs = Date.UTC(2026, 5, 10, 8, 0, 0);

      const traceRes = await runPropertyTraces<ScheduleSimState, ClockAction>({
        name: "virtual-clock-schedule-engine",
        baseSeed: "schedule-clock-v1",
        bounds: { runs: 15, maxSteps: 20 },
        fullBounds: { runs: 50, maxSteps: 40 },
        setup() {
          const ws = makeTempDir("mgb-sch-clock-");
          writeFileSync(path.join(ws, "README.md"), "# schedule\n", "utf8");
          const clock = createDeterministicVirtualClock(10_000, baseEpochMs);
          const db = openKernelDb(":memory:", { clock });
          db.upsertTopic({ id: "t_sch", title: "Schedule Topic", workspacePath: ws });

          const fireTimesBySchedule = new Map<string, number[]>();
          const state: ScheduleSimState = {
            clock,
            db,
            mod: null as unknown as ReturnType<typeof createSchedulesModule>,
            ws,
            onceId: "",
            intervalId: "",
            cronId: "",
            fireTimesBySchedule,
            expectedCronNextAtFire: [],
            failNextTurn: false,
            onceSucceededCount: 0,
          };

          const manager = testManager({
            db,
            clock,
            tickIntervalMs: 30_000,
            probes: {
              workspace_tree: async () => "deterministic-tree-digest-v1",
            },
            engine: {
              async runTurn(req) {
                const now = clock.nowMs();
                const failed = state.failNextTurn;
                state.failNextTurn = false;
                const list = fireTimesBySchedule.get(req.inputText) ?? [];
                list.push(now);
                fireTimesBySchedule.set(req.inputText, list);
                if (!failed && req.inputText === "ONCE_JOB") {
                  state.onceSucceededCount += 1;
                }
                return makeStubTurnResult(req, now, { status: failed ? "failed" : "completed" });
              },
            },
          });

          const mod = createSchedulesModule({
            db: scheduleData(
              grantModuleStorage(
                db,
                "schedules",
                SCHEDULE_TABLES,
                "transaction",
                "afterCommit",
                "getTopic",
                "getThread",
                "upsertThread",
              ),
            ),
            schedules: manager,
            clock,
            autoStart: true,
            trackInFlight: (p) => p,
          });
          mod.start?.();

          const onceSch = manager.create({
            topicId: "t_sch",
            title: "Once",
            prompt: "ONCE_JOB",
            kind: "once",
            nextRunAt: baseEpochMs + 90_000,
          });
          const intervalSch = manager.create({
            topicId: "t_sch",
            title: "Interval",
            prompt: "INTERVAL_JOB",
            kind: "interval",
            intervalMs: 120_000,
            nextRunAt: baseEpochMs + 120_000,
          });
          const cronSch = manager.create({
            topicId: "t_sch",
            title: "Cron",
            prompt: "CRON_JOB",
            kind: "cron",
            cronExpr: "*/15 * * * *",
            timeZone: "UTC",
          });

          const mutable = state as {
            mod: ReturnType<typeof createSchedulesModule>;
            onceId: string;
            intervalId: string;
            cronId: string;
          };
          mutable.mod = mod;
          mutable.onceId = onceSch.id;
          mutable.intervalId = intervalSch.id;
          mutable.cronId = cronSch.id;
          return state;
        },
        nextAction(_s, rng, step) {
          if (step === 0) {
            // Advance just past the first due window (90s)
            return { kind: "advance", deltaMs: 90_000 };
          }
          if (rng.bool(0.15)) {
            return { kind: "toggle_fail", fail: true };
          }
          // Arbitrary clock advances between 15s and 20min
          const choices = [15_000, 30_000, 60_000, 120_000, 300_000, 900_000, 1_200_000];
          return { kind: "advance", deltaMs: rng.pick(choices) };
        },
        async apply(s, action) {
          if (action.kind === "toggle_fail") {
            s.failNextTurn = action.fail;
            return s;
          }

          const preCron = s.mod.manager.get(s.cronId);
          // Step in 30_000ms sub-slices when advancing by large deltas so interval ticks run deterministically
          // and async tick() completions flush between ticks
          let remaining = action.deltaMs;
          while (remaining > 0) {
            const stepMs = Math.min(remaining, 30_000);
            s.clock.advanceByMs(stepMs);
            await flushMicrotasks(24);
            remaining -= stepMs;
          }
          const postCron = s.mod.manager.get(s.cronId);
          if (
            preCron &&
            postCron &&
            postCron.lastRunAt !== preCron.lastRunAt &&
            postCron.lastRunAt
          ) {
            s.expectedCronNextAtFire.push({
              firedAt: postCron.lastRunAt,
              prevNextRunAt: preCron.nextRunAt,
              recomputedNextRunAt: postCron.nextRunAt,
            });
          }
          return s;
        },
        async quiesce(s) {
          // Ensure at least 20 minutes elapsed total so once, interval, and cron have all had a chance to fire
          const elapsed = s.clock.nowMs() - baseEpochMs;
          const needMs = Math.max(0, 20 * 60_000 - elapsed);
          let rem = needMs;
          while (rem > 0) {
            const stepMs = Math.min(rem, 30_000);
            s.clock.advanceByMs(stepMs);
            await flushMicrotasks(24);
            rem -= stepMs;
          }
          s.mod.close?.();
          await flushMicrotasks(8);
          return s;
        },
        teardown(s) {
          s.mod.close?.();
          s.db.close();
        },
        invariants: [
          {
            name: "once_succeeds_at_most_once",
            check(s) {
              if (s.onceSucceededCount > 1) {
                return `once schedule succeeded ${s.onceSucceededCount} times`;
              }
              const row = s.mod.manager.get(s.onceId);
              if (s.onceSucceededCount === 1 && row?.enabled !== false) {
                return "once schedule stayed enabled after successful execution";
              }
              return true;
            },
          },
          {
            name: "interval_minimum_spacing_respected",
            check(s) {
              const fires = s.fireTimesBySchedule.get("INTERVAL_JOB") ?? [];
              for (let i = 1; i < fires.length; i += 1) {
                const prev = fires[i - 1] ?? 0;
                const curr = fires[i] ?? 0;
                if (curr - prev < 120_000) {
                  return `Interval fired too early: delta=${curr - prev}ms < 120000ms`;
                }
              }
              return true;
            },
          },
          {
            name: "cron_advances_strictly_forward",
            check(s) {
              for (const rec of s.expectedCronNextAtFire) {
                if (rec.firedAt < rec.prevNextRunAt) {
                  return `Cron fired before due time: firedAt=${rec.firedAt} < nextRunAt=${rec.prevNextRunAt}`;
                }
                const expectedNext = nextCronTimeMs("*/15 * * * *", rec.firedAt, "UTC");
                if (rec.recomputedNextRunAt !== expectedNext) {
                  return `Cron nextRunAt mismatch: got=${rec.recomputedNextRunAt} expected=${expectedNext}`;
                }
              }
              return true;
            },
          },
        ],
        liveness: [
          {
            name: "all_schedule_kinds_fired_after_20m",
            check(s) {
              if (s.onceSucceededCount !== 1) {
                return `Expected once to succeed exactly once, got ${s.onceSucceededCount}`;
              }
              if ((s.fireTimesBySchedule.get("INTERVAL_JOB")?.length ?? 0) < 5) {
                return `Expected interval to fire >=5 times in 20m, got ${s.fireTimesBySchedule.get("INTERVAL_JOB")?.length ?? 0}`;
              }
              if ((s.fireTimesBySchedule.get("CRON_JOB")?.length ?? 0) < 1) {
                return `Expected cron */15 to fire >=1 time in 20m, got ${s.fireTimesBySchedule.get("CRON_JOB")?.length ?? 0}`;
              }
              return true;
            },
          },
          {
            name: "zero_leaked_virtual_timers_after_close",
            check: (s) =>
              s.clock.pendingDelays().length === 0 ||
              `Leaked virtual timers after close(): ${JSON.stringify(s.clock.pendingDelays())}`,
          },
        ],
      });

      expect(traceRes.runsExecuted).toBeGreaterThanOrEqual(15);
    });

    it("enforces tick re-entry protection and workspace tree-digest deduplication under virtual clock", async () => {
      const ws = makeTempDir("mgb-sch-reentry-");
      writeFileSync(path.join(ws, "app.ts"), "export const v = 1;\n", "utf8");

      const clock = createDeterministicVirtualClock(10_000, Date.UTC(2026, 6, 1, 0, 0, 0));
      const db = openKernelDb(":memory:", { clock });
      onTestFinished(() => db.close());

      db.upsertTopic({ id: "t_re", title: "Reentry Topic", workspacePath: ws });

      let activeExecs = 0;
      let maxActiveExecs = 0;
      let totalExecs = 0;
      let nextTurnShouldFail = false;
      const gate = createDeterministicGate<void>();
      let parkNext = true;
      let upsertWaiter: ReturnType<typeof createDeterministicGate<Schedule>> | null = null;
      const armUpsertWaiter = () => {
        upsertWaiter = createDeterministicGate<Schedule>();
        return upsertWaiter.promise;
      };

      const mgr = testManager({
        db,
        clock,
        tickIntervalMs: 10_000,
        onEvent(evt) {
          if (evt.type === "schedule.upsert" && upsertWaiter) {
            const target = upsertWaiter;
            upsertWaiter = null;
            target.resolve(evt.schedule);
          }
        },
        engine: {
          async runTurn(req) {
            activeExecs += 1;
            maxActiveExecs = Math.max(maxActiveExecs, activeExecs);
            totalExecs += 1;
            try {
              if (parkNext) {
                await gate.wait();
              }
              const status: Run["status"] = nextTurnShouldFail ? "failed" : "completed";
              nextTurnShouldFail = false;
              return makeStubTurnResult(req, clock.nowMs(), { status });
            } finally {
              activeExecs -= 1;
            }
          },
        },
      });
      onTestFinished(() => mgr.close());

      const sch: Schedule = mgr.create({
        topicId: "t_re",
        title: "Watch Workspace",
        prompt: "check changes",
        kind: "interval",
        intervalMs: 10_000,
        nextRunAt: clock.nowMs() + 10_000,
        onlyOnWorkspaceChange: true,
      });

      mgr.start();
      expect(clock.pendingDelays()).toEqual([10_000]);

      // Advance 10s -> first tick starts (computes real git tree sha256) and parks inside engine.runTurn
      clock.advanceByMs(10_000);
      await gate.arrived;
      expect(activeExecs).toBe(1);
      expect(totalExecs).toBe(1);

      // While first tick is parked, fire multiple virtual interval ticks AND explicit tick() calls
      clock.advanceByMs(30_000);
      const concurrentTick1 = await mgr.tick();
      const concurrentTick2 = await mgr.tick();
      await flushMicrotasks(16);

      // Safety: re-entry guard MUST reject overlapping ticks
      expect(concurrentTick1).toEqual([]);
      expect(concurrentTick2).toEqual([]);
      expect(maxActiveExecs).toBe(1);
      expect(totalExecs).toBe(1);

      // Release first execution -> finishes cleanly and persists workspace tree digest
      parkNext = false;
      const firstSettled = armUpsertWaiter();
      gate.resolve();
      const afterFirst = await firstSettled;
      await flushMicrotasks(8);
      expect(activeExecs).toBe(0);
      expect(afterFirst.lastWorkspaceDigest).toMatch(/^[0-9a-f]{64}$/);
      const firstDigest = afterFirst.lastWorkspaceDigest;

      // Advance past nextRunAt with UNCHANGED workspace -> MUST deduplicate and skip turn
      const skipSettled = armUpsertWaiter();
      clock.advanceByMs(10_000);
      await skipSettled;
      await flushMicrotasks(8);
      expect(totalExecs).toBe(1);

      // Direct runNow with unchanged workspace explicitly returns skippedReason: "workspace_unchanged"
      const skippedRes: ScheduleTickResult = await mgr.runNow(sch.id);
      expect(skippedRes.triggered).toBe(false);
      expect(skippedRes.skippedReason).toBe("workspace_unchanged");
      expect(skippedRes.digest).toBe(firstDigest);
      expect(totalExecs).toBe(1);

      // Mutate workspace file -> next scheduled tick MUST fire, but inject turn failure:
      // Failed turn MUST NOT advance lastWorkspaceDigest so subsequent tick retries!
      writeFileSync(path.join(ws, "app.ts"), "export const v = 2;\n", "utf8");
      nextTurnShouldFail = true;
      const failSettled = armUpsertWaiter();
      clock.advanceByMs(10_000);
      await failSettled;
      await flushMicrotasks(8);
      expect(totalExecs).toBe(2);
      expect(mgr.get(sch.id)?.lastWorkspaceDigest).toBe(firstDigest);

      // Next interval tick MUST retry because lastWorkspaceDigest was NOT overwritten by failed turn
      const retrySettled = armUpsertWaiter();
      clock.advanceByMs(10_000);
      await retrySettled;
      await flushMicrotasks(8);
      expect(totalExecs).toBe(3);
      const secondDigest = mgr.get(sch.id)?.lastWorkspaceDigest;
      expect(secondDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(secondDigest).not.toBe(firstDigest);

      // Subsequent tick with no further changes MUST skip again
      const secondSkipSettled = armUpsertWaiter();
      clock.advanceByMs(10_000);
      await secondSkipSettled;
      await flushMicrotasks(8);
      expect(totalExecs).toBe(3);

      // Close MUST clear all virtual timers (zero leaked timers)
      mgr.close();
      expect(clock.pendingDelays()).toEqual([]);

      // Advancing clock after close() MUST never fire again
      clock.advanceByMs(60_000);
      await flushMicrotasks(16);
      expect(totalExecs).toBe(3);
      expect(maxActiveExecs).toBe(1);
    });

    it("does not advance lastWorkspaceDigest or disable once schedules on waiting_decision or canceled outcomes", async () => {
      const ws = makeTempDir("mgb-sch-outcome-");
      writeFileSync(path.join(ws, "app.ts"), "export const v = 1;\n", "utf8");

      const clock = createDeterministicVirtualClock(10_000, Date.UTC(2026, 6, 1, 0, 0, 0));
      const db = openKernelDb(":memory:", { clock });
      onTestFinished(() => db.close());

      db.upsertTopic({ id: "t_out", title: "Outcome Topic", workspacePath: ws });

      let nextStatus: Run["status"] = "waiting_decision";
      const { manager: mgr, jobs } = scheduleFixture({
        db,
        clock,
        engine: {
          async runTurn(req) {
            return makeStubTurnResult(req, clock.nowMs(), { status: nextStatus });
          },
        },
      });
      onTestFinished(() => mgr.close());

      const watchSch = mgr.create({
        topicId: "t_out",
        title: "Watch Changes",
        prompt: "inspect workspace",
        kind: "interval",
        intervalMs: 60_000,
        onlyOnWorkspaceChange: true,
      });

      const onceSch = mgr.create({
        topicId: "t_out",
        title: "One Shot",
        prompt: "run once",
        kind: "once",
        nextRunAt: clock.nowMs(),
      });

      // 1. waiting_decision -> must NOT advance digest, must NOT disable once schedule
      nextStatus = "waiting_decision";
      const watchWait = await mgr.runNow(watchSch.id);
      expect(watchWait.triggered).toBe(true);
      expect(mgr.get(watchSch.id)?.lastWorkspaceDigest).toBeNull();

      const onceWait = await mgr.runNow(onceSch.id);
      expect(onceWait.triggered).toBe(true);
      expect(mgr.get(onceSch.id)?.enabled).toBe(true);

      expect((await mgr.runNow(onceSch.id)).skippedReason).toBe("in_flight");
      for (const id of [watchSch.id, onceSch.id]) {
        const active = mgr.activeOccurrence(id);
        if (!active) throw Error("Expected a waiting job");
        jobs.cancel(active);
      }
      // 2. canceled -> must NOT advance digest, must NOT disable once schedule
      nextStatus = "canceled";
      const watchCancel = await mgr.runNow(watchSch.id);
      expect(watchCancel.triggered).toBe(true);
      expect(mgr.get(watchSch.id)?.lastWorkspaceDigest).toBeNull();

      const onceCancel = await mgr.runNow(onceSch.id);
      expect(onceCancel.triggered).toBe(true);
      expect(mgr.get(onceSch.id)?.enabled).toBe(true);

      // 3. completed -> advances digest and disables once schedule
      nextStatus = "completed";
      const watchDone = await mgr.runNow(watchSch.id);
      expect(watchDone.triggered).toBe(true);
      expect(mgr.get(watchSch.id)?.lastWorkspaceDigest).toBe(watchDone.digest);

      const watchDedupe = await mgr.runNow(watchSch.id);
      expect(watchDedupe.triggered).toBe(false);
      expect(watchDedupe.skippedReason).toBe("workspace_unchanged");

      const onceDone = await mgr.runNow(onceSch.id);
      expect(onceDone.triggered).toBe(true);
      expect(mgr.get(onceSch.id)?.enabled).toBe(false);
    });
  });
});

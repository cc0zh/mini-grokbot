import assert from "node:assert/strict";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTurnThinkSplitter,
  wrapStreamFnWithTransientRetry,
} from "../infra/llm-stream-retry.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { dispatchWorker } from "./desk-operations.js";
import { createSessionRuntime, type SessionRuntime } from "./session-runtime.js";
import { SkillSessionManager } from "./session-skills.js";
import { createSessionStore } from "./session-store.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  EmpiricalTurnEvidence,
} from "./session-types.js";
import { transitionWorkerLifecycle } from "./worker-lifecycle.js";

const IS_FORMAL_FULL = process.env.FORMAL_FULL === "1";

const RETRY_DELAY_MS = 400;
const WATCHDOG_ADVANCE_MS = 125_000;

type ScenarioMode = "stream_retry_preempt" | "readonly_scout_wait" | "secretary_callback_handoff";

export interface EngineExploreConfig {
  readonly name: string;
  readonly mode: ScenarioMode;
  readonly maxHumanTurns: number;
  readonly maxStops: number;
  readonly maxTransientDrops: number;
  readonly maxStreamChunksPerRun: number;
  readonly maxTotalDeltas: number;
  readonly maxScouts: number;
  readonly allowAsyncScoutCascade: boolean;
  readonly enableWatchdogTimeout: boolean;
  readonly allowInterruptAfterCallbackDispatch?: boolean;
  readonly maxEpochFenceRaces?: number;
  readonly humanPreemptAfterCallbackDispatchOnly?: boolean;
  readonly minStates: number;
}

type EngineAction =
  | {
      readonly kind: "send_human";
      readonly target: "W1" | "secretary";
      readonly mode: "default" | "steer";
    }
  | { readonly kind: "stop_worker"; readonly target: "W1" | "W2" }
  | { readonly kind: "driver_delta"; readonly runAlias: string }
  | { readonly kind: "driver_transient_drop"; readonly runAlias: string }
  | { readonly kind: "clock_advance_retry" }
  | { readonly kind: "clock_advance_watchdog" }
  | { readonly kind: "driver_complete"; readonly runAlias: string }
  | { readonly kind: "driver_transient_fail"; readonly runAlias: string }
  | { readonly kind: "driver_ack_abort"; readonly runAlias: string }
  | { readonly kind: "fence_epoch_without_signal"; readonly runAlias: string }
  | { readonly kind: "driver_zombie_complete" | "driver_zombie_fail"; readonly runAlias: string }
  | { readonly kind: "spawn_scout_wait"; readonly runAlias: string }
  | { readonly kind: "spawn_scout_async"; readonly runAlias: string }
  | { readonly kind: "secretary_callback_dispatch"; readonly runAlias: string };

function createEngineVirtualClock() {
  const clock = createDeterministicVirtualClock();
  const queue: Array<() => void> = [];

  async function drain() {
    for (let turn = 0; turn < 128; turn++) {
      await Promise.resolve();
      await Promise.resolve();
      const task = queue.shift();
      if (!task) return;
      task();
    }
    throw new Error("Deferred actions did not converge");
  }

  return {
    ...clock,
    defer: (task: () => void) => queue.push(task),
    drain,
    async advanceMs(ms: number) {
      const end = clock.nowPerfMs() + ms;
      while (clock.nextDelayMs() <= end - clock.nowPerfMs()) {
        clock.advanceByMs(clock.nextDelayMs());
        await drain();
      }
      clock.advanceByMs(end - clock.nowPerfMs());
    },
    pendingImmediateCount: () => queue.length,
    hasShortRetryTimer: () => clock.pendingDelays().some((ms) => ms <= 5_000),
    hasLongWatchdogTimer: () => clock.pendingDelays().some((ms) => ms >= 20_000),
    timerSummarySignature: () =>
      clock
        .pendingDelays()
        .map((ms) => (ms <= 5_000 ? "retry" : "wd"))
        .sort()
        .join(","),
  };
}

interface ControlledTurnHandle {
  readonly runAlias: string;
  readonly runId: string;
  readonly threadId: string;
  readonly threadAlias: string;
  readonly request: AgentTurnExecutionRequest;
  phase: "streaming" | "retry_backoff";
  streamChunks: number;
  retriesUsed: number;
  spawnedScout: boolean;
  awaitingScoutWait: boolean;
  scoutOutcomeStatus: string | null;
  callbackDispatched: boolean;
  staleEpochFencedInDb: boolean;
  settledInDriver: boolean;
  readonly splitter: ReturnType<typeof createTurnThinkSplitter>;
  readonly rejectPromise: (error: Error) => void;
  readonly resolvePromise: (result: AgentTurnExecutionResult) => void;
}

function emptyEvidence(): EmpiricalTurnEvidence {
  return {
    dispatchedWorkers: [],
    changedFiles: [],
    verificationNotes: [],
    askRequest: null,
  };
}

function makeExecResult(params: {
  status: AgentTurnExecutionResult["status"];
  text: string;
  stopReason: string | null;
  errorMessage?: string | null;
  thinkingText?: string | null;
}): AgentTurnExecutionResult {
  return {
    status: params.status,
    finalTurnText: params.text,
    lastAnyTurnText: params.text,
    thinkingText: params.thinkingText ?? null,
    stopReason: params.stopReason,
    errorMessage: params.errorMessage ?? null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: emptyEvidence(),
  };
}

function formatActionLabel(act: EngineAction): string {
  switch (act.kind) {
    case "send_human":
      return `send_human(${act.target}, ${act.mode})`;
    case "stop_worker":
      return `stop_worker(${act.target})`;
    case "driver_delta":
      return `driver_delta(${act.runAlias})`;
    case "driver_transient_drop":
      return `driver_transient_drop(${act.runAlias})`;
    case "clock_advance_retry":
      return "clock_advance_retry(400ms)";
    case "clock_advance_watchdog":
      return "clock_advance_watchdog(125s)";
    case "driver_complete":
      return `driver_complete(${act.runAlias})`;
    case "driver_transient_fail":
      return `driver_transient_fail(${act.runAlias})`;
    case "driver_ack_abort":
      return `driver_ack_abort(${act.runAlias})`;
    case "fence_epoch_without_signal":
      return `fence_epoch_without_signal(${act.runAlias})`;
    case "driver_zombie_fail":
      return `driver_zombie_fail(${act.runAlias})`;
    case "driver_zombie_complete":
      return `driver_zombie_complete(${act.runAlias})`;
    case "spawn_scout_wait":
      return `spawn_scout_wait(${act.runAlias})`;
    case "spawn_scout_async":
      return `spawn_scout_async(${act.runAlias})`;
    case "secretary_callback_dispatch":
      return `secretary_callback_dispatch(${act.runAlias})`;
  }
}

interface ReplayHarness {
  readonly cfg: EngineExploreConfig;
  readonly topicId: string;
  readonly countQueuedHumanTurns: (tid: string) => number;
  readonly threadByAlias: Map<string, string>;
  readonly aliasByThread: Map<string, string>;
  readonly runByAlias: Map<string, string>;
  readonly aliasByRun: Map<string, string>;
  readonly handlesByRunAlias: Map<string, ControlledTurnHandle>;
  readonly finishedEventCountByRunAlias: Map<string, number>;
  readonly zombieAttemptedRuns: Set<string>;
  humanTurnsSent: number;
  stopsUsed: number;
  transientDropsUsed: number;
  watchdogFiresUsed: number;
  deltasUsed: number;
  scoutsSpawned: number;
  epochFenceRacesUsed: number;
  immediateViolation: string | null;
}

interface StepInspection {
  readonly signature: string;
  readonly violation: string | null;
  readonly interruptedAfterDispatch: boolean;
  readonly actions: readonly EngineAction[];
}

interface ReusableMemoryDb {
  readonly db: ReturnType<typeof openDatabase>;
  countQueuedHumanTurns(tid: string): number;
  resetClean(): void;
  close(): void;
}

function createReusableMemoryDb(): ReusableMemoryDb {
  const db = openDatabase(":memory:");
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('meta', 'sqlite_sequence') AND name NOT LIKE '%_fts%'",
    )
    .all() as Array<{ name: string }>;
  const beginStmt = db.prepare("BEGIN IMMEDIATE");
  const deferFkStmt = db.prepare("PRAGMA defer_foreign_keys = ON");
  const commitStmt = db.prepare("COMMIT");
  const clearStmts = rows.map((r) => db.prepare(`DELETE FROM "${r.name}"`));
  const countQueuedStmt = db.prepare(
    "SELECT COUNT(*) AS cnt FROM session_mailbox WHERE target_thread_id = ? AND signal_kind = 'human_turn'",
  );
  return {
    db,
    countQueuedHumanTurns(tid: string): number {
      const row = countQueuedStmt.get(tid) as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    },
    resetClean() {
      beginStmt.run();
      deferFkStmt.run();
      for (const s of clearStmts) s.run();
      commitStmt.run();
    },
    close() {
      db.close();
    },
  };
}

async function runReplaySession(
  trace: readonly EngineAction[],
  cfg: EngineExploreConfig,
  knownNodeSignatures: Map<string, string>,
  reusableDb: ReusableMemoryDb,
): Promise<StepInspection> {
  const clock = createEngineVirtualClock();
  reusableDb.resetClean();
  const { db } = reusableDb;
  const countQueuedHumanTurns = (tid: string): number => reusableDb.countQueuedHumanTurns(tid);

  const threadByAlias = new Map<string, string>([["secretary", "secretary"]]);
  const aliasByThread = new Map<string, string>([["secretary", "secretary"]]);
  const runByAlias = new Map<string, string>();
  const aliasByRun = new Map<string, string>();
  const handlesByRunAlias = new Map<string, ControlledTurnHandle>();
  const finishedEventCountByRunAlias = new Map<string, number>();
  const terminalRunFreeze = new Map<string, string>();
  const zombieAttemptedRuns = new Set<string>();

  let coworkerSeq = 0;
  let subagentSeq = 0;
  let runSeq = 0;

  const ensureThreadAlias = (threadId: string, sessionKindHint?: string): string => {
    const existing = aliasByThread.get(threadId);
    if (existing) return existing;
    const isSub = sessionKindHint === "subagent";
    if (isSub) subagentSeq += 1;
    else coworkerSeq += 1;
    const alias = isSub ? `S${subagentSeq}` : `W${coworkerSeq}`;
    aliasByThread.set(threadId, alias);
    threadByAlias.set(alias, threadId);
    return alias;
  };

  const ensureRunAlias = (runId: string): string => {
    const existing = aliasByRun.get(runId);
    if (existing) return existing;
    runSeq += 1;
    const alias = `R${runSeq}`;
    aliasByRun.set(runId, alias);
    runByAlias.set(alias, runId);
    return alias;
  };

  const driver: AgentTurnDriver = {
    executeTurn(request: AgentTurnExecutionRequest): Promise<AgentTurnExecutionResult> {
      const sessionKind =
        request.promptSpec.plane === "control"
          ? "secretary"
          : (request.promptSpec.sessionKind ?? "coworker");
      const threadAlias = ensureThreadAlias(request.threadId, sessionKind);
      const runAlias = ensureRunAlias(request.runId);
      return new Promise<AgentTurnExecutionResult>((resolve, reject) => {
        const handle: ControlledTurnHandle = {
          runAlias,
          runId: request.runId,
          threadId: request.threadId,
          threadAlias,
          request,
          phase: "streaming",
          streamChunks: 0,
          retriesUsed: 0,
          spawnedScout: false,
          awaitingScoutWait: false,
          scoutOutcomeStatus: null,
          callbackDispatched: false,
          staleEpochFencedInDb: false,
          settledInDriver: false,
          splitter: createTurnThinkSplitter({
            now: clock.nowPerfMs,
            onTextDelta: request.onTextDelta,
            onThinkingDelta: request.onThinkingDelta,
          }),
          resolvePromise: resolve,
          rejectPromise: reject,
        };
        request.setSteerHandler?.(() => !handle.settledInDriver && !request.signal.aborted);
        handlesByRunAlias.set(runAlias, handle);
      });
    },
  };

  const env: NodeJS.ProcessEnv = {
    AI_MODE: "live",
    OPENAI_MODEL: "formal-engine-model",
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
    DESK_MAX_CALLBACK_AUTO_RETRIES: "1",
  };

  const desk = createSessionRuntime({
    store: createSessionStore(db, null, env),
    driver,
    env,
    clock,
    defer: clock.defer,
    skillSessions: new SkillSessionManager({ globalSkillsDir: null, builtinSkillsDir: null }),
  });
  desk.events.subscribe(({ event, data }) => {
    const payload = data as { runId?: unknown };
    if (event === "desk.run_started" && typeof payload.runId === "string") {
      ensureRunAlias(payload.runId);
    } else if (event === "desk.run_finished" && typeof payload.runId === "string") {
      const rAlias = ensureRunAlias(payload.runId);
      finishedEventCountByRunAlias.set(rAlias, (finishedEventCountByRunAlias.get(rAlias) ?? 0) + 1);
    }
  });

  try {
    const topic = desk.createTopic({
      title: "Formal Engine Topic",
      autoDispatch: true,
    });

    if (cfg.mode === "stream_retry_preempt") {
      const created = desk.createCoworkerSession({
        topicId: topic.id,
        name: "Worker 1",
      });
      if (created.status !== 201) throw new Error("Failed to seed Worker 1");
      ensureThreadAlias(created.data.id, "coworker");
    } else if (cfg.mode === "readonly_scout_wait") {
      const disp = desk.store.transaction(() =>
        dispatchWorker(desk.store, {
          topicId: topic.id,
          task: "Coordinate parent analysis with scout subagent",
          requiresApproval: false,
          requestedBy: "secretary",
        }),
      );
      if (!disp.accepted) throw new Error("Failed to dispatch parent worker");
      const wAlias = ensureThreadAlias(disp.workerSessionId, "coworker");
      const wId = threadByAlias.get(wAlias) as string;
      await desk.sendMessage(wId, {
        text: "Start analysis and consult scout subagent",
        submissionId: "init-parent-sub-1",
      });
    } else {
      await desk.sendMessage("secretary", {
        text: "Run two-stage scout -> worker handoff",
        submissionId: "init-sec-sub-1",
      });
    }

    await clock.drain();

    const harness: ReplayHarness = {
      cfg,
      topicId: topic.id,
      countQueuedHumanTurns,
      threadByAlias,
      aliasByThread,
      runByAlias,
      aliasByRun,
      handlesByRunAlias,
      finishedEventCountByRunAlias,
      zombieAttemptedRuns,
      humanTurnsSent: 0,
      stopsUsed: 0,
      transientDropsUsed: 0,
      watchdogFiresUsed: 0,
      deltasUsed: 0,
      scoutsSpawned: 0,
      epochFenceRacesUsed: 0,
      immediateViolation: null,
    };

    const canonicalizeIdsInText = (raw: string): string => {
      let out = raw.replaceAll(topic.id, "T1");
      for (const [tid, alias] of aliasByThread.entries()) {
        if (tid !== "secretary") out = out.replaceAll(tid, alias);
      }
      for (const [rid, alias] of aliasByRun.entries()) {
        out = out.replaceAll(rid, alias);
      }
      return out;
    };

    const readCoherentDbState = () =>
      desk.store.transaction(() => {
        const allWorkers = desk.store.listWorkerSessions(topic.id, {
          includeSubagents: true,
          includeDismissed: true,
        });
        for (const w of allWorkers) {
          ensureThreadAlias(w.id, w.sessionKind);
        }
        const trackedAliases = [...threadByAlias.keys()].sort();
        const threads = trackedAliases.map((tAlias) => {
          const tid = threadByAlias.get(tAlias) as string;
          const epoch = desk.store.mailbox.getThreadEpoch(tid);
          const activeRun = desk.store.getActiveRunInfo(tid);
          const activeRunId = desk.store.getActiveRunId(tid);
          const queuedHumans = countQueuedHumanTurns(tid);
          const worker = tid === "secretary" ? null : desk.store.getWorkerSession(tid);
          const runs = desk.store.listRuns(tid, 50);
          const msgs = desk.store.listMessages(tid);
          const retryCount = desk.store.mailbox.getAutoRetryCount(tid);
          return {
            tAlias,
            tid,
            epoch,
            activeRun,
            activeRunId,
            queuedHumans,
            worker,
            runs,
            msgs,
            retryCount,
          };
        });
        const parentNotices = desk.store.mailbox.listParentNotices();
        return { allWorkers, threads, parentNotices };
      }, "BEGIN");

    const computeSignatureFromState = (dbState: ReturnType<typeof readCoherentDbState>): string => {
      const threadParts: string[] = [];
      for (const snap of dbState.threads) {
        const sigRuns = snap.runs.slice(0, 20);
        for (const r of [...sigRuns].reverse()) {
          ensureRunAlias(r.id);
        }
        const activeAlias = snap.activeRun ? ensureRunAlias(snap.activeRun.id) : "-";
        const execCnt = snap.activeRun?.activeExecCount ?? 0;
        const wState = snap.worker
          ? `${snap.worker.workerState}:${snap.worker.agentType}:d${snap.worker.depth}`
          : "ctrl";
        const runSummary = sigRuns
          .map((r) => {
            const failCode = r.status === "failed" ? r.reason : "-";
            return `${ensureRunAlias(r.id)}:${r.status}:${failCode}:${r.ownerKind[0]}`;
          })
          .join(",");
        const msgSummary = snap.msgs
          .map((m) => `${m.author[0]}:${canonicalizeIdsInText(m.text).slice(0, 18)}`)
          .join(",");
        threadParts.push(
          `${snap.tAlias}[${wState}|ep=${snap.epoch}|act=${activeAlias}(x${execCnt})|q=${snap.queuedHumans}|rt=${snap.retryCount}|runs=(${runSummary})|msgs=(${msgSummary})]`,
        );
      }

      const notices = dbState.parentNotices
        .map((n) => `${canonicalizeIdsInText(n.dedupKey)}:${n.wake ? 1 : 0}:${n.update.kind}`)
        .sort()
        .join(",");

      const handleParts = [...handlesByRunAlias.values()]
        .filter((h) => !h.settledInDriver)
        .sort((a, b) => a.runAlias.localeCompare(b.runAlias))
        .map(
          (h) =>
            `${h.runAlias}@${h.threadAlias}:${h.phase}:c${h.streamChunks}:r${h.retriesUsed}:sw${h.awaitingScoutWait ? 1 : 0}:ss${h.spawnedScout ? 1 : 0}:cd${h.callbackDispatched ? 1 : 0}:ab${h.request.signal.aborted ? 1 : 0}:ef${h.staleEpochFencedInDb ? 1 : 0}`,
        )
        .join(",");

      return [
        cfg.mode,
        ...threadParts,
        `notices=(${notices})`,
        `handles=(${handleParts})`,
        `imm=${clock.pendingImmediateCount()}`,
        `tmr=(${clock.timerSummarySignature()})`,
        `cnt=${harness.humanTurnsSent},${harness.stopsUsed},${harness.transientDropsUsed},${harness.watchdogFiresUsed},${harness.scoutsSpawned},${harness.epochFenceRacesUsed}`,
        `v=${harness.immediateViolation ?? ""}`,
      ].join("|");
    };

    const computeSignature = (): string => computeSignatureFromState(readCoherentDbState());

    const checkViolationFromState = (
      dbState: ReturnType<typeof readCoherentDbState>,
    ): string | null => {
      if (harness.immediateViolation) return harness.immediateViolation;

      for (const [rAlias, count] of finishedEventCountByRunAlias.entries()) {
        if (count > 1) {
          return `SAFETY: duplicate terminal desk.run_finished emitted ${count} times for ${rAlias}`;
        }
      }

      const workerById = new Map(dbState.allWorkers.map((w) => [w.id, w]));

      for (const snap of dbState.threads) {
        const { tAlias, runs, activeRunId, msgs, worker } = snap;
        const runningRows = runs.filter((r) => r.status === "running");
        if (runningRows.length > 1) {
          return `SAFETY: thread ${tAlias} has ${runningRows.length} concurrent running rows in SQLite`;
        }
        if ((runningRows[0]?.id ?? null) !== activeRunId) {
          return `SAFETY: getActiveRunId(${tAlias}) drifted from runs table`;
        }

        for (const r of runs) {
          const rAlias = ensureRunAlias(r.id);
          if (r.status !== "running") {
            const failCode = r.status === "failed" ? r.reason : "-";
            const frozen = `${r.status}:${failCode}`;
            const prev = terminalRunFreeze.get(rAlias);
            if (prev && prev !== frozen) {
              return `SAFETY: terminal run ${rAlias} mutated from ${prev} to ${frozen}`;
            }
            terminalRunFreeze.set(rAlias, frozen);
          }
          if (zombieAttemptedRuns.has(rAlias) && r.status === "completed") {
            return `SAFETY: zombie stale run ${rAlias} bypassed epoch fence and marked run completed`;
          }
        }

        for (const m of msgs) {
          if (m.author === "assistant" && m.text.includes("ZOMBIE_STALE_COMMIT")) {
            return `SAFETY: zombie stale driver output polluted committed messages on ${tAlias}`;
          }
        }

        if (worker && worker.depth >= 2 && worker.parentThreadId) {
          const parent = workerById.get(worker.parentThreadId);
          if (parent && (parent.workerState === "paused" || parent.dismissedAt !== null)) {
            if (worker.workerState === "running" || activeRunId !== null) {
              const pAlias = ensureThreadAlias(parent.id, parent.sessionKind);
              return `SAFETY: paused/dismissed parent ${pAlias} left child subagent ${tAlias} in running state`;
            }
          }
        }
      }

      const unsettledHandles = [...handlesByRunAlias.values()].filter((h) => !h.settledInDriver);
      const isQuiet =
        unsettledHandles.length === 0 &&
        clock.pendingImmediateCount() === 0 &&
        !clock.hasShortRetryTimer();

      if (isQuiet) {
        for (const snap of dbState.threads) {
          if (snap.activeRun !== null) {
            return `CONVERGENCE: thread ${snap.tAlias} stuck with activeRun ${ensureRunAlias(snap.activeRun.id)} in quiet state`;
          }
          if (snap.worker && snap.worker.workerState === "running") {
            return `CONVERGENCE: worker ${snap.tAlias} stuck in workerState='running' after all turns and timers drained`;
          }
          if (snap.queuedHumans > 0 && snap.worker?.workerState !== "paused") {
            return `CONVERGENCE: thread ${snap.tAlias} left ${snap.queuedHumans} undrained queued human turn(s) while idle`;
          }
        }
        for (const { wake, update } of dbState.parentNotices) {
          if (!wake) continue;
          const target = desk.store.sessions.resolveLiveTargetSessionId(update.targetSessionId);
          if (workerById.get(target)?.workerState !== "paused") {
            return "CONVERGENCE: undelivered wake notice for an idle recipient";
          }
        }
      }

      return null;
    };

    const checkDeterminismAtPrefix = (
      prefixKey: string,
      preloadedState?: ReturnType<typeof readCoherentDbState>,
    ): string => {
      const sig = preloadedState ? computeSignatureFromState(preloadedState) : computeSignature();
      const expected = knownNodeSignatures.get(prefixKey);
      if (expected !== undefined && expected !== sig) {
        throw new Error(
          `回放不确定: 路径 [${prefixKey || "<init>"}] 状态签名漂移\n期望: ${expected}\n实际: ${sig}`,
        );
      }
      knownNodeSignatures.set(prefixKey, sig);
      return sig;
    };

    const prefixLabels: string[] = [];
    for (let idx = 0; idx < trace.length; idx += 1) {
      const act = trace[idx] as EngineAction;
      if (idx === trace.length - 1 && idx > 0) {
        const before = readCoherentDbState();
        checkDeterminismAtPrefix(prefixLabels.join(" >> "), before);
        // Freeze terminal rows before the edge whose post-state is being checked.
        assert.equal(checkViolationFromState(before), null);
      }
      const late =
        act.kind === "driver_zombie_fail" || act.kind === "driver_zombie_complete"
          ? handlesByRunAlias.get(act.runAlias)
          : undefined;
      const fencedThread = late?.staleEpochFencedInDb ? late.threadId : undefined;
      const epoch = fencedThread ? desk.store.mailbox.getThreadEpoch(fencedThread) : 0;
      const previousActive = fencedThread ? desk.store.getActiveRunId(fencedThread) : null;
      await applyAction(act, desk, clock, harness);
      await clock.drain();
      if (fencedThread) {
        // Releasing the old handle may let the mailbox claim one new turn.
        const active = desk.store.getActiveRunId(fencedThread);
        const claimed = active !== null && active !== previousActive;
        assert.equal(
          desk.store.mailbox.getThreadEpoch(fencedThread),
          epoch + Number(claimed),
          "Late result changed the epoch without a mailbox claim",
        );
      }
      prefixLabels.push(formatActionLabel(act));
    }

    const finalState = readCoherentDbState();
    const finalSig = checkDeterminismAtPrefix(
      trace.length > 0 ? prefixLabels.join(" >> ") : "",
      finalState,
    );
    const finalViolation = checkViolationFromState(finalState);
    const actions = finalViolation ? [] : buildCandidateActions(desk, clock, harness, finalState);
    const previous = trace.at(-2);
    const last = trace.at(-1);
    const interruptedAfterDispatch =
      previous?.kind === "secretary_callback_dispatch" &&
      last?.kind === "send_human" &&
      last.target === "secretary" &&
      threadByAlias.has("W2") &&
      harness.handlesByRunAlias.get(previous.runAlias)?.request.signal.aborted === true;
    return { signature: finalSig, violation: finalViolation, actions, interruptedAfterDispatch };
  } finally {
    desk.shutdown();
  }
}

async function applyAction(
  act: EngineAction,
  desk: SessionRuntime,
  clock: ReturnType<typeof createEngineVirtualClock>,
  harness: ReplayHarness,
): Promise<void> {
  switch (act.kind) {
    case "send_human": {
      const tid = harness.threadByAlias.get(act.target);
      if (!tid) return;
      harness.humanTurnsSent += 1;
      await desk.sendMessage(tid, {
        text: `Human message #${harness.humanTurnsSent} (${act.mode})`,
        submissionId: `hum-${harness.humanTurnsSent}-${act.mode}`,
        ...(act.mode === "steer" ? { mode: "steer" as const } : {}),
      });
      return;
    }
    case "stop_worker": {
      const wid = harness.threadByAlias.get(act.target);
      if (!wid) return;
      harness.stopsUsed += 1;
      const res = desk.stopWorker({ workerId: wid, allowPreemptHuman: true });
      if (res.status === 200) {
        const remainingQueue = harness.countQueuedHumanTurns(wid);
        if (remainingQueue > 0) {
          harness.immediateViolation = `SAFETY: stopWorker(${act.target}) left ${remainingQueue} queued human turn(s) in mailbox`;
        }
      }
      return;
    }
    case "driver_delta": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (!h || h.settledInDriver || h.request.signal.aborted || h.phase !== "streaming") return;
      harness.deltasUsed += 1;
      h.streamChunks += 1;
      h.splitter.pushNativeThinking(`think-${h.runAlias}-${h.streamChunks}`);
      h.splitter.pushTextDelta(`chunk-${h.runAlias}-${h.streamChunks} `);
      return;
    }
    case "driver_transient_drop": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (!h || h.settledInDriver || h.request.signal.aborted || h.phase !== "streaming") return;
      harness.transientDropsUsed += 1;
      h.phase = "retry_backoff";
      // Feed one transport failure to the same retry loop as the session driver.
      // Its signal and virtual sleep decide whether a second stream ever opens.
      const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const retry = wrapStreamFnWithTransientRetry(
        (model) => {
          if (!h.retriesUsed) throw new Error("unexpected EOF");
          h.splitter.pushNativeThinking("retry-think");
          h.splitter.pushTextDelta("retry-body ");
          const recovered = createAssistantMessageEventStream();
          recovered.end({
            role: "assistant",
            model: model.id,
            api: model.api,
            provider: model.provider,
            content: [{ type: "text", text: "retry-body " }],
            stopReason: "stop",
            timestamp: clock.nowMs(),
            usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
          });
          return recovered;
        },
        {
          clock,
          signal: h.request.signal,
          policy: { maxRetries: 1, jitterRatio: 0 },
          onRetryAttemptStart: ({ attempt }) => {
            h.splitter.resetFailedAttempt();
            h.retriesUsed = attempt;
            h.phase = "streaming";
          },
        },
      );
      await retry(
        {
          provider: "offline",
          id: "formal",
          name: "formal",
          api: "openai-completions",
          input: ["text"],
          cost,
          reasoning: false,
          baseUrl: "https://model.invalid",
          contextWindow: 8192,
          maxTokens: 2048,
        },
        normalizeContext({ messages: [] }),
      );
      assert(clock.pendingDelays().includes(RETRY_DELAY_MS), "transient drop must arm a retry");
      return;
    }
    case "clock_advance_retry": {
      await clock.advanceMs(RETRY_DELAY_MS);
      return;
    }
    case "clock_advance_watchdog": {
      harness.watchdogFiresUsed += 1;
      await clock.advanceMs(WATCHDOG_ADVANCE_MS);
      return;
    }
    case "driver_complete": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (!h || h.settledInDriver || h.request.signal.aborted || h.phase !== "streaming") return;
      h.settledInDriver = true;
      if (
        harness.cfg.mode === "secretary_callback_handoff" &&
        h.threadAlias === "secretary" &&
        h.request.promptSpec.plane === "control" &&
        !h.request.promptSpec.isUpdatesTurn &&
        !h.callbackDispatched &&
        !harness.threadByAlias.has("W1")
      ) {
        if (h.request.toolSpec.plane === "control") {
          const dispRes = h.request.toolSpec.toolHandlers.dispatch_worker?.({
            topicId: harness.topicId,
            agentType: "scout",
            brief: "Phase 1 Scout",
            task: "Execute Phase 1 scout scan",
            prompt: "Execute Phase 1 scout scan",
            requiresApproval: false,
          }) as { accepted?: boolean; workerSessionId?: string } | undefined;
          if (dispRes?.accepted && dispRes.workerSessionId) {
            harness.aliasByThread.set(dispRes.workerSessionId, "W1");
            harness.threadByAlias.set("W1", dispRes.workerSessionId);
          }
          h.callbackDispatched = true;
        }
      }
      h.resolvePromise(
        makeExecResult({
          status: "completed",
          text: `Completed ${h.runAlias} on ${h.threadAlias} (scout=${h.scoutOutcomeStatus ?? "none"})`,
          stopReason: "stop",
          thinkingText: h.streamChunks > 0 ? `thought-${h.runAlias}` : null,
        }),
      );
      return;
    }
    case "driver_transient_fail": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (!h || h.settledInDriver || h.request.signal.aborted || h.phase !== "streaming") return;
      harness.transientDropsUsed += 1;
      h.settledInDriver = true;
      h.resolvePromise(
        makeExecResult({
          status: "error",
          text: "",
          stopReason: "error",
          errorMessage: "502 Bad Gateway: unexpected EOF after stream retries exhausted",
        }),
      );
      return;
    }
    case "driver_ack_abort": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (!h || h.settledInDriver || !h.request.signal.aborted) return;
      h.settledInDriver = true;
      h.resolvePromise(
        makeExecResult({
          status: "aborted",
          text: "",
          stopReason: "aborted",
          errorMessage: "aborted",
        }),
      );
      return;
    }
    case "fence_epoch_without_signal": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (
        !h ||
        h.settledInDriver ||
        h.request.signal.aborted ||
        h.staleEpochFencedInDb ||
        h.phase !== "streaming"
      ) {
        return;
      }
      harness.epochFenceRacesUsed += 1;
      h.staleEpochFencedInDb = true;
      desk.store.transaction(() => {
        if (h.threadAlias === "secretary") {
          for (const controlThreadId of desk.store.failOrphanControlRuns()) {
            desk.store.mailbox.bumpThreadEpoch(controlThreadId);
          }
          desk.store.mailbox.clearHumanTurns();
        } else {
          transitionWorkerLifecycle({ store: desk.store }, h.threadId, "workflow_startup_abort");
        }
      });
      return;
    }
    case "driver_zombie_fail":
    case "driver_zombie_complete": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (!h || h.settledInDriver || (!h.request.signal.aborted && !h.staleEpochFencedInDb)) return;
      h.settledInDriver = true;
      harness.zombieAttemptedRuns.add(h.runAlias);
      if (act.kind === "driver_zombie_fail") {
        h.rejectPromise(new Error(`ZOMBIE_STALE_COMMIT_${h.runAlias}`));
        return;
      }
      h.resolvePromise(
        makeExecResult({
          status: "completed",
          text: `ZOMBIE_STALE_COMMIT_${h.runAlias}`,
          stopReason: "stop",
        }),
      );
      return;
    }
    case "spawn_scout_wait": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (
        !h ||
        h.settledInDriver ||
        h.request.signal.aborted ||
        h.request.toolSpec.plane !== "data" ||
        h.spawnedScout
      ) {
        return;
      }
      harness.scoutsSpawned += 1;
      h.spawnedScout = true;
      h.awaitingScoutWait = true;
      const maybePromise = h.request.toolSpec.toolHandlers.spawn_subagent?.({
        agentType: "scout",
        mode: "scout",
        brief: `ScoutWait-${harness.scoutsSpawned}`,
        prompt: "Read-only synchronous verification subagent",
        wait: true,
      });
      void Promise.resolve(maybePromise)
        .then((res) => {
          const rec = res as { status?: string } | undefined;
          h.awaitingScoutWait = false;
          h.scoutOutcomeStatus = rec?.status ?? "done";
        })
        .catch(() => {
          h.awaitingScoutWait = false;
          h.scoutOutcomeStatus = "error";
        });
      return;
    }
    case "spawn_scout_async": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (
        !h ||
        h.settledInDriver ||
        h.request.signal.aborted ||
        h.request.toolSpec.plane !== "data" ||
        h.spawnedScout
      ) {
        return;
      }
      harness.scoutsSpawned += 1;
      h.spawnedScout = true;
      await Promise.resolve(
        h.request.toolSpec.toolHandlers.spawn_subagent?.({
          agentType: "scout",
          mode: "scout",
          brief: `ScoutAsync-${harness.scoutsSpawned}`,
          prompt: "Read-only background subagent",
          wait: false,
        }),
      );
      return;
    }
    case "secretary_callback_dispatch": {
      const h = harness.handlesByRunAlias.get(act.runAlias);
      if (
        !h ||
        h.settledInDriver ||
        h.request.signal.aborted ||
        h.callbackDispatched ||
        h.request.toolSpec.plane !== "control" ||
        h.request.promptSpec.plane !== "control" ||
        !h.request.promptSpec.isUpdatesTurn
      ) {
        return;
      }
      h.callbackDispatched = true;
      const w1Id = harness.threadByAlias.get("W1");
      const w1 = w1Id
        ? desk.store.transaction(() => desk.store.getWorkerSession(w1Id), "BEGIN")
        : null;
      if (w1 && (w1.workerState === "stalled" || w1.lastReceipt?.status === "error")) {
        h.request.toolSpec.toolHandlers.dispatch_worker?.({
          topicId: harness.topicId,
          workerSessionId: w1.id,
          task: "Retry after transient upstream failure",
          prompt: "Retry after transient upstream failure",
        });
      } else {
        const dispRes = h.request.toolSpec.toolHandlers.dispatch_worker?.({
          topicId: harness.topicId,
          agentType: "worker",
          brief: "Phase 2 Implementation Worker",
          task: "Implement changes based on Phase 1 scout findings",
          prompt: "Implement changes based on Phase 1 scout findings",
          requiresApproval: false,
        }) as { accepted?: boolean; workerSessionId?: string } | undefined;
        if (dispRes?.accepted && dispRes.workerSessionId) {
          harness.aliasByThread.set(dispRes.workerSessionId, "W2");
          harness.threadByAlias.set("W2", dispRes.workerSessionId);
        }
      }
      return;
    }
  }
}

function buildCandidateActions(
  _desk: SessionRuntime,
  clock: ReturnType<typeof createEngineVirtualClock>,
  harness: ReplayHarness,
  dbState: {
    readonly threads: ReadonlyArray<{
      readonly tAlias: string;
      readonly activeRunId: string | null;
      readonly queuedHumans: number;
      readonly worker: { readonly workerState: string } | null;
    }>;
  },
): EngineAction[] {
  const { cfg } = harness;
  const actions: EngineAction[] = [];
  const threadSnapByAlias = new Map(dbState.threads.map((t) => [t.tAlias, t]));

  const openHandles = [...harness.handlesByRunAlias.values()]
    .filter((h) => !h.settledInDriver)
    .sort((a, b) => a.runAlias.localeCompare(b.runAlias));

  // 1. Aborted or DB-epoch-fenced handles MUST test cooperative ack_abort and late completion or failure
  const staleHandles = openHandles.filter(
    (h) => h.request.signal.aborted || h.staleEpochFencedInDb,
  );
  if (staleHandles.length > 0) {
    const firstStale = staleHandles[0] as ControlledTurnHandle;
    if (firstStale.request.signal.aborted) {
      actions.push({ kind: "driver_ack_abort", runAlias: firstStale.runAlias });
    }
    actions.push({ kind: "driver_zombie_fail", runAlias: firstStale.runAlias });
    actions.push({
      kind: "driver_zombie_complete",
      runAlias: firstStale.runAlias,
    });
    return actions;
  }

  // 2. Virtual clock timer firing (400ms transient retry timer & optional 125s RunWatchdog timer)
  if (clock.hasShortRetryTimer()) {
    actions.push({ kind: "clock_advance_retry" });
  }
  const hasUncommittedCallbackDispatch =
    cfg.allowInterruptAfterCallbackDispatch !== true &&
    openHandles.some((h) => h.threadAlias === "secretary" && h.callbackDispatched);
  if (
    cfg.enableWatchdogTimeout &&
    !hasUncommittedCallbackDispatch &&
    harness.watchdogFiresUsed < 1 &&
    openHandles.length > 0 &&
    clock.hasLongWatchdogTimer()
  ) {
    actions.push({ kind: "clock_advance_watchdog" });
  }

  // 3. Human message submission / preemption / mailbox queueing
  if (harness.humanTurnsSent < cfg.maxHumanTurns) {
    if (cfg.mode === "secretary_callback_handoff") {
      const secHandle = openHandles.find((h) => h.threadAlias === "secretary");
      const secActive = Boolean(threadSnapByAlias.get("secretary")?.activeRunId);
      const callbackGateOk =
        cfg.humanPreemptAfterCallbackDispatchOnly !== true ||
        Boolean(secHandle?.callbackDispatched);
      const canPreemptSec =
        callbackGateOk &&
        (cfg.allowInterruptAfterCallbackDispatch === true || !secHandle?.callbackDispatched);
      if (canPreemptSec) {
        if (cfg.humanPreemptAfterCallbackDispatchOnly === true && secHandle?.callbackDispatched) {
          return [
            {
              kind: "send_human",
              target: "secretary",
              mode: "default",
            },
          ];
        }
        actions.push({
          kind: "send_human",
          target: "secretary",
          mode: "default",
        });
        if (secActive && cfg.humanPreemptAfterCallbackDispatchOnly !== true) {
          actions.push({
            kind: "send_human",
            target: "secretary",
            mode: "steer",
          });
        }
      }
    } else if (harness.threadByAlias.has("W1")) {
      const w1Active = Boolean(threadSnapByAlias.get("W1")?.activeRunId);
      actions.push({ kind: "send_human", target: "W1", mode: "default" });
      if (w1Active) {
        actions.push({ kind: "send_human", target: "W1", mode: "steer" });
      }
    }
  }

  // 4. User stopWorker cancellation (including cascade to child subagents)
  if (harness.stopsUsed < cfg.maxStops) {
    for (const target of ["W1", "W2"] as const) {
      const snap = threadSnapByAlias.get(target);
      if (!snap) continue;
      if (snap.worker && (snap.worker.workerState === "running" || snap.queuedHumans > 0)) {
        actions.push({ kind: "stop_worker", target });
      }
    }
  }

  // 5. Per-handle driver actions (stream delta, transient drop, spawn scout, secretary callback dispatch, finish)
  const maxFenceRaces = cfg.maxEpochFenceRaces ?? 1;
  for (const h of openHandles) {
    if (h.phase !== "streaming" || h.awaitingScoutWait) continue;

    if (h.streamChunks < cfg.maxStreamChunksPerRun && harness.deltasUsed < cfg.maxTotalDeltas) {
      actions.push({ kind: "driver_delta", runAlias: h.runAlias });
    }
    if (harness.transientDropsUsed < cfg.maxTransientDrops && h.retriesUsed === 0) {
      actions.push({ kind: "driver_transient_drop", runAlias: h.runAlias });
    }

    if (
      cfg.mode === "readonly_scout_wait" &&
      h.threadAlias === "W1" &&
      !h.spawnedScout &&
      harness.scoutsSpawned < cfg.maxScouts
    ) {
      actions.push({ kind: "spawn_scout_wait", runAlias: h.runAlias });
      if (cfg.allowAsyncScoutCascade) {
        actions.push({ kind: "spawn_scout_async", runAlias: h.runAlias });
      }
    }

    if (
      cfg.mode === "secretary_callback_handoff" &&
      h.threadAlias === "secretary" &&
      h.request.promptSpec.plane === "control" &&
      h.request.promptSpec.isUpdatesTurn &&
      !h.callbackDispatched
    ) {
      actions.push({
        kind: "secretary_callback_dispatch",
        runAlias: h.runAlias,
      });
    }

    if (
      cfg.mode === "secretary_callback_handoff" &&
      h.threadAlias === "W1" &&
      harness.transientDropsUsed < cfg.maxTransientDrops
    ) {
      actions.push({ kind: "driver_transient_fail", runAlias: h.runAlias });
    }

    if (
      harness.epochFenceRacesUsed < maxFenceRaces &&
      !h.staleEpochFencedInDb &&
      !h.callbackDispatched &&
      (h.threadAlias === "secretary" || h.threadAlias.startsWith("S"))
    ) {
      actions.push({
        kind: "fence_epoch_without_signal",
        runAlias: h.runAlias,
      });
    }

    actions.push({ kind: "driver_complete", runAlias: h.runAlias });
  }

  return actions;
}

export async function exploreEngineConfig(
  cfg: EngineExploreConfig,
  sharedReusableDb?: ReusableMemoryDb,
): Promise<{ states: number; counterexample?: string }> {
  const reusableDb = sharedReusableDb ?? createReusableMemoryDb();
  try {
    const knownNodeSignatures = new Map<string, string>();
    const initInspect = await runReplaySession([], cfg, knownNodeSignatures, reusableDb);
    if (initInspect.violation) {
      return { states: 1, counterexample: `=> ${initInspect.violation}` };
    }

    const parent = new Map<string, [prevKey: string, label: string] | null>([
      [initInspect.signature, null],
    ]);
    let frontier: Array<{
      trace: readonly EngineAction[];
      sig: string;
      next: readonly EngineAction[];
    }> = [{ trace: [], sig: initInspect.signature, next: initInspect.actions }];

    let coveredDispatchInterrupt = false;
    while (frontier.length > 0) {
      const nextFrontier: typeof frontier = [];
      for (const node of frontier) {
        for (const act of node.next) {
          const nextTrace = [...node.trace, act];
          const label = formatActionLabel(act);
          const inspected = await runReplaySession(nextTrace, cfg, knownNodeSignatures, reusableDb);
          coveredDispatchInterrupt ||= inspected.interruptedAfterDispatch;
          const nk = inspected.signature;
          if (inspected.violation) {
            const steps: string[] = [];
            for (let at = parent.get(node.sig); at; at = parent.get(at[0])) {
              steps.unshift(at[1]);
            }
            steps.push(label);
            return {
              states: parent.size + 1,
              counterexample: [
                ...steps.map((t, i) => `${i + 1}. ${t}`),
                `=> ${inspected.violation}`,
              ].join("\n"),
            };
          }
          if (parent.has(nk)) continue;
          parent.set(nk, [node.sig, label]);
          nextFrontier.push({
            trace: nextTrace,
            sig: nk,
            next: inspected.actions,
          });
        }
      }
      frontier = nextFrontier;
    }

    if (cfg.allowInterruptAfterCallbackDispatch) {
      assert(coveredDispatchInterrupt, "Expected secretary preemption after W2 dispatch");
    }
    return { states: parent.size };
  } finally {
    if (!sharedReusableDb) {
      reusableDb.close();
    }
  }
}

const FAST_CONFIGS: readonly EngineExploreConfig[] = [
  {
    name: "engine-stream-retry-preempt-fast",
    mode: "stream_retry_preempt",
    maxHumanTurns: 1,
    maxStops: 0,
    maxTransientDrops: 1,
    maxStreamChunksPerRun: 0,
    maxTotalDeltas: 0,
    maxScouts: 0,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: true,
    maxEpochFenceRaces: 1,
    minStates: 8,
  },
  {
    name: "engine-readonly-scout-wait-fast",
    mode: "readonly_scout_wait",
    maxHumanTurns: 0,
    maxStops: 1,
    maxTransientDrops: 0,
    maxStreamChunksPerRun: 0,
    maxTotalDeltas: 0,
    maxScouts: 1,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: false,
    maxEpochFenceRaces: 1,
    minStates: 8,
  },
  {
    name: "engine-secretary-callback-handoff-fast",
    mode: "secretary_callback_handoff",
    maxHumanTurns: 0,
    maxStops: 0,
    maxTransientDrops: 0,
    maxStreamChunksPerRun: 0,
    maxTotalDeltas: 0,
    maxScouts: 0,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: false,
    maxEpochFenceRaces: 0,
    minStates: 4,
  },
  {
    name: "secretary-callback-interrupt-after-dispatch-no-orphan-worker-fast",
    mode: "secretary_callback_handoff",
    maxHumanTurns: 1,
    maxStops: 0,
    maxTransientDrops: 0,
    maxStreamChunksPerRun: 0,
    maxTotalDeltas: 0,
    maxScouts: 0,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: false,
    allowInterruptAfterCallbackDispatch: true,
    maxEpochFenceRaces: 0,
    humanPreemptAfterCallbackDispatchOnly: true,
    minStates: 7,
  },
];

const FULL_CONFIGS: readonly EngineExploreConfig[] = [
  {
    name: "engine-stream-retry-preempt-full",
    mode: "stream_retry_preempt",
    maxHumanTurns: 3,
    maxStops: 1,
    maxTransientDrops: 1,
    maxStreamChunksPerRun: 1,
    maxTotalDeltas: 2,
    maxScouts: 0,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: true,
    minStates: 250,
  },
  {
    name: "engine-readonly-scout-wait-full",
    mode: "readonly_scout_wait",
    maxHumanTurns: 0,
    maxStops: 1,
    maxTransientDrops: 1,
    maxStreamChunksPerRun: 1,
    maxTotalDeltas: 2,
    maxScouts: 1,
    allowAsyncScoutCascade: true,
    enableWatchdogTimeout: false,
    minStates: 140,
  },
  {
    name: "engine-secretary-callback-handoff-full",
    mode: "secretary_callback_handoff",
    maxHumanTurns: 1,
    maxStops: 1,
    maxTransientDrops: 1,
    maxStreamChunksPerRun: 1,
    maxTotalDeltas: 1,
    maxScouts: 0,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: false,
    minStates: 120,
  },
  {
    name: "secretary-callback-interrupt-after-dispatch-no-orphan-worker",
    mode: "secretary_callback_handoff",
    maxHumanTurns: 1,
    maxStops: 0,
    maxTransientDrops: 0,
    maxStreamChunksPerRun: 0,
    maxTotalDeltas: 0,
    maxScouts: 0,
    allowAsyncScoutCascade: false,
    enableWatchdogTimeout: false,
    allowInterruptAfterCallbackDispatch: true,
    minStates: 10,
  },
];

describe("SessionTurnEngine & DeskCoordinator real-instance bounded model checking", () => {
  const activeConfigs = IS_FORMAL_FULL ? FULL_CONFIGS : FAST_CONFIGS;
  const sharedDb = createReusableMemoryDb();

  afterAll(() => {
    sharedDb.close();
  });

  for (const cfg of activeConfigs) {
    it(`verifies safety, replay determinism, and quiescent convergence for ${cfg.name}`, async () => {
      const res = await exploreEngineConfig(cfg, sharedDb);
      expect(res.counterexample).toBeUndefined();
      expect(res.states).toBeGreaterThan(cfg.minStates);
    }, 120_000);
  }
});

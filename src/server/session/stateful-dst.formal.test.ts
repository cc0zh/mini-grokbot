import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { attentionItemSchema } from "../../shared/attention-protocol.js";
import {
  type RunOwnerKind,
  type SessionKind,
  workerReceiptSchema,
} from "../../shared/session-protocol.js";
import type { Checkpoint } from "../../shared/workspace-protocol.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { runProperty } from "../infra/pbt-test-fixture.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import {
  applyPreparedRewindFs,
  commitPreparedCheckpoint,
  deleteRewindJournal,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "../workspace/checkpoints.js";
import { getWorkspaceEngine } from "../workspace/workspace-engine.js";
import { scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { dispatchWorker, recordWorkerReceipt, stopWorkerOp } from "./desk-actions.js";
import { type DeskRuntimeContext, sealRoleKind, unsealRoleKind } from "./desk-types.js";
import type { TypedToolHandlerMap } from "./driver-port.js";
import { DispatchPolicy } from "./execution-policies.js";
import { resolveRoleSpec } from "./role-specs.js";
import { deliverSignal, steerWorkerOp } from "./session-mailbox.js";
import { SessionStore } from "./session-store.js";
import { reconcileOrphansOnStartupOp } from "./startup-recovery.js";
import { TaskWatchdog } from "./task-watchdog.js";
import { TurnKernel } from "./turn-kernel.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

const COMMAND_KINDS = [
  "dispatch_worker",
  "human_signal",
  "steer_worker",
  "mid_turn_tool",
  "stale_zombie_attack",
  "stop_worker",
  "complete_fiber",
  "checkpoint_and_rewind",
  "watchdog_tick",
  "crash_recover",
] as const;

type DstCommandKind = (typeof COMMAND_KINDS)[number];
type DstOutcomeKind = "done" | "waiting_user" | "error";

interface DstStep {
  readonly kind: DstCommandKind;
  readonly slot: number;
  readonly alt: boolean;
  readonly steerable: boolean;
  readonly crashMidRewind: boolean;
  readonly outcome: DstOutcomeKind;
  readonly clockDeltaMs: number;
  readonly nonce: string;
}

interface DstSample {
  readonly trial: number;
  readonly steps: DstStep[];
}

function* shrinkCommandSequence(sample: DstSample): Iterable<DstSample> {
  const steps = sample.steps;
  if (!Array.isArray(steps) || steps.length <= 1) return;
  for (let len = 1; len < steps.length; len += Math.max(1, Math.floor(steps.length / 6))) {
    yield { ...sample, steps: steps.slice(0, len) };
  }
  for (let i = 0; i < steps.length; i += 1) {
    if (steps.length > 2) {
      yield { ...sample, steps: [...steps.slice(0, i), ...steps.slice(i + 1)] };
    }
  }
}

interface TurnAdmittedInfo {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly runId: string;
  readonly epoch: number;
  readonly ownerKind: RunOwnerKind;
  readonly inputText: string;
  readonly inputMessageId: string;
}

interface SimulatedFiber extends TurnAdmittedInfo {
  readonly fence: EpochFenceToken;
  readonly toolHandlers: TypedToolHandlerMap;
  readonly onExecStart?: (() => void) | undefined;
  readonly onExecEnd?: (() => void) | undefined;
  readonly controller: AbortController;
  readonly steeredTexts: string[];
  execDepth: number;
}

function createDstContext(
  store: SessionStore,
  dir: string,
  liveHandles: LiveHandleRegistry,
  events: DeskEventBus,
  noticesLog: Array<{ dedupKey: string; kind: string }>,
): DeskRuntimeContext {
  let focusLeaseUntilMs = 0;
  return {
    store,
    driver: {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "",
      formatDeskDispatch: () => "",
      executeTurn: async () => {
        throw new Error("sync_dst_never_calls_upstream_driver");
      },
    },
    events,
    env: {},
    globalMemoryDir: null,
    defaultWorkspacesDir: dir,
    liveHandles,
    workspace: getWorkspaceEngine(store),
    snapshots: getWorkspaceEngine(store).snapshots,
    createTopic: (input) => ({
      ...store.createTopic({
        title: input.title,
        ...(input.capabilityPackIds !== undefined
          ? { capabilityPackIds: input.capabilityPackIds }
          : {}),
        ...(input.autoDispatch !== undefined ? { autoDispatch: input.autoDispatch } : {}),
        ...(input.memoryDoc !== undefined ? { memoryDoc: input.memoryDoc } : {}),
        ...(input.workspacePath !== undefined ? { workspacePath: input.workspacePath } : {}),
      }),
      workers: [],
      workflowRuns: [],
    }),
    isClosed: () => false,
    readWatchdogLimits: () => ({
      idleWindowMs: { idle_model: 45_000, idle_text: 30_000, idle_tool: 25_000 },
      runTimeoutMs: 240_000,
      chainTimeoutMs: 360_000,
    }),
    touchTopicFocusLease: (_tid, nowMs = Date.now()) => {
      focusLeaseUntilMs = Math.max(focusLeaseUntilMs, nowMs + 60_000);
      return focusLeaseUntilMs;
    },
    emitUpdate: () => {},
    emitStreamEvent: () => {},
    enqueueParentNotice: (dedupKey, update) => {
      const targetId = update.targetSessionId ?? "secretary";
      const existing = store.mailbox.getParentNoticeMeta(targetId, dedupKey);
      const coalesced = TurnKernel.decideNoticeCoalescing(targetId, existing, update);
      if (coalesced.action === "upsert") {
        store.mailbox.upsertParentNotice({
          targetThreadId: targetId,
          dedupKey,
          fingerprint: coalesced.fingerprint,
          wake: coalesced.wake,
          update,
        });
      }
      noticesLog.push({ dedupKey, kind: update.kind });
    },
    drainMailbox: () => {},
    runGuarded: (_label, fn) => {
      fn().catch(() => {});
    },
    spawnDelegatedTurn: async () => {},
  };
}

function assertStepSafetyInvariants(params: {
  db: SqliteDatabase;
  store: SessionStore;
  wsDir: string;
  trackedThreads: Set<string>;
  maxEpochSeen: Map<string, number>;
  zombieFibers: SimulatedFiber[];
  pendingCrashRewind: { active: boolean; targetFiles: Map<string, string> | null };
  expectedWorkspaceFiles: Map<string, string>;
  stepLabel: string;
}): void {
  const {
    db,
    store,
    wsDir,
    trackedThreads,
    maxEpochSeen,
    zombieFibers,
    pendingCrashRewind,
    expectedWorkspaceFiles,
    stepLabel,
  } = params;

  const duplicateRunning = db
    .prepare(
      "SELECT thread_id, COUNT(*) AS cnt FROM runs WHERE status = 'running' GROUP BY thread_id HAVING cnt > 1",
    )
    .all();
  assert.deepEqual(
    duplicateRunning,
    [],
    `[S1] duplicate running runs detected after ${stepLabel}: ${JSON.stringify(duplicateRunning)}`,
  );

  for (const tid of trackedThreads) {
    const curEpoch = store.mailbox.getThreadEpoch(tid);
    const prevMax = maxEpochSeen.get(tid) ?? 0;
    assert(
      curEpoch >= prevMax,
      `[S2] run_epoch regressed on ${tid} after ${stepLabel}: ${curEpoch} < ${prevMax}`,
    );
    maxEpochSeen.set(tid, curEpoch);
  }

  for (const z of zombieFibers) {
    assert.equal(
      store.mailbox.isFenceCurrent(z.fence),
      false,
      `[S3] zombie fiber fence must never remain current (${z.threadId}@epoch=${z.epoch}) after ${stepLabel}`,
    );
  }
  const leakedTopics = store.listTopics().filter((t) => t.title.includes("ZOMBIE_"));
  assert.equal(leakedTopics.length, 0, `[S3] zombie topic mutation leaked after ${stepLabel}`);
  for (const topic of store.listTopics()) {
    for (const w of store.listWorkerSessions(topic.id)) {
      const todos = store.tasks.get(w.id)?.todos ?? [];
      assert.equal(
        todos.some((t) => t.text.includes("ZOMBIE_")),
        false,
        `[S3] zombie todo mutation leaked on ${w.id} after ${stepLabel}`,
      );
    }
  }

  for (const topic of store.listTopics()) {
    for (const w of store.listWorkerSessions(topic.id)) {
      const activeRun = store.getActiveRunInfo(w.id);
      const taskMeta = store.tasks.get(w.id);
      const expectedExec = activeRun?.activeExecCount ?? 0;
      assert(expectedExec >= 0, `[S4] negative activeExecCount on ${w.id} after ${stepLabel}`);
      if (taskMeta) {
        assert.equal(
          taskMeta.activeExecCount,
          expectedExec,
          `[S4] TaskMeta.activeExecCount drifted from runs.active_exec_count on ${w.id} after ${stepLabel}`,
        );
      }
      if (activeRun) {
        assert.equal(
          w.workerState,
          "running",
          `[S4] worker ${w.id} has active run ${activeRun.id} but workerState=${w.workerState} after ${stepLabel}`,
        );
      }
    }
  }

  const allAttention = store.listAttentionItems();
  const openRestartByWorker = new Set<string>();
  for (const item of allAttention) {
    const parsed = attentionItemSchema.safeParse(item);
    assert.equal(
      parsed.success,
      true,
      `[S5] attention item failed strict schema after ${stepLabel}: ${JSON.stringify(item)}`,
    );
    assert(
      !JSON.stringify(item.payload).includes("ZOMBIE_"),
      `[S5] zombie attention payload leaked after ${stepLabel}`,
    );
    if (
      item.status === "open" &&
      item.type === "STALLED_OR_ERROR" &&
      item.payload.blocker === "restart_interrupted" &&
      item.workerSessionId
    ) {
      assert.equal(
        openRestartByWorker.has(item.workerSessionId),
        false,
        `[S5] duplicate open restart_interrupted attention for ${item.workerSessionId} after ${stepLabel}`,
      );
      openRestartByWorker.add(item.workerSessionId);
    }
  }

  const manifest = scanWorkspaceManifest(wsDir);
  for (const rel of Object.keys(manifest)) {
    assert.equal(
      rel.startsWith(".desk"),
      false,
      `[S6] .desk internal metadata leaked into workspace manifest: ${rel}`,
    );
  }
  if (!pendingCrashRewind.active) {
    for (const [rel, content] of expectedWorkspaceFiles.entries()) {
      assert.equal(
        existsSync(join(wsDir, rel)),
        true,
        `[S6] expected workspace file missing (${rel}) after ${stepLabel}`,
      );
      assert.equal(
        readFileSync(join(wsDir, rel), "utf8"),
        content,
        `[S6] workspace file content drifted (${rel}) after ${stepLabel}`,
      );
    }
  }
}

describe("Stateful Deterministic Simulation Testing (DST) concurrency, fencing, rewind & recovery", () => {
  it("stateful-dst-interleaved-concurrency-fencing-rewind-watchdog-and-crash-recovery", async () => {
    const outcomes: readonly DstOutcomeKind[] = ["done", "waiting_user", "error"];
    await runProperty(
      "stateful-dst-interleaved-concurrency-fencing-rewind-watchdog-and-crash-recovery",
      IS_FORMAL_FULL ? 24 : 3,
      (rng, idx): DstSample => {
        const stepCount = IS_FORMAL_FULL ? 26 + Math.floor(rng() * 13) : 12 + Math.floor(rng() * 5);
        const steps: DstStep[] = [];
        for (let s = 0; s < stepCount; s += 1) {
          const kind = COMMAND_KINDS[Math.floor(rng() * COMMAND_KINDS.length)] ?? "dispatch_worker";
          const outcome = outcomes[Math.floor(rng() * outcomes.length)] ?? "done";
          steps.push({
            kind,
            slot: Math.floor(rng() * 5),
            alt: rng() > 0.5,
            steerable: rng() > 0.3,
            crashMidRewind: rng() > 0.45,
            outcome,
            clockDeltaMs: 5_000 + Math.floor(rng() * 45_000),
            nonce: `${idx}-${s}-${Math.floor(rng() * 10_000)}`,
          });
        }
        return { trial: idx, steps };
      },
      async (sample) => {
        const dir = mkdtempSync(join(tmpdir(), `mgb-dst-${sample.trial}-`));
        try {
          const wsDir = join(dir, "ws");
          mkdirSync(wsDir, { recursive: true });
          const db = openDatabase(IS_FORMAL_FULL ? join(dir, "dst.sqlite") : ":memory:");
          const store = new SessionStore(db);
          store.ensureSecretarySession();

          const liveHandles = new LiveHandleRegistry();
          const events = new DeskEventBus();
          const noticesLog: Array<{ dedupKey: string; kind: string }> = [];
          const ctx = createDstContext(store, dir, liveHandles, events, noticesLog);
          const watchdog = new TaskWatchdog(ctx, { stallThresholdMs: 30_000 });

          const topicAuto = store.createTopic({
            title: "DST-Auto",
            workspacePath: wsDir,
            autoDispatch: true,
          });
          const topicGated = store.createTopic({
            title: "DST-Gated",
            autoDispatch: false,
          });

          const secSpec = resolveRoleSpec("secretary");
          const wrkSpec = resolveRoleSpec("coworker");

          let virtualNowMs = Date.now() + 60_000;
          const trackedThreads = new Set<string>(["secretary"]);
          const maxEpochSeen = new Map<string, number>([
            ["secretary", store.mailbox.getThreadEpoch("secretary")],
          ]);
          const inFlightFibers: SimulatedFiber[] = [];
          const zombieFibers: SimulatedFiber[] = [];
          const recordedSubmissions: Array<{
            threadId: string;
            submissionId: string;
            text: string;
          }> = [];
          const checkpoints: Array<{ cp: Checkpoint; snapshot: Map<string, string> }> = [];
          const expectedWorkspaceFiles = new Map<string, string>();
          const pendingCrashRewind: { active: boolean; targetFiles: Map<string, string> | null } = {
            active: false,
            targetFiles: null,
          };

          writeFileSync(join(wsDir, "seed.txt"), "baseline-v0", "utf8");
          expectedWorkspaceFiles.set("seed.txt", "baseline-v0");
          const initCp = commitPreparedCheckpoint(
            db,
            prepareCheckpointDiffAssets({
              topicId: topicAuto.id,
              workspacePath: wsDir,
              baselineManifest: {},
              currentManifest: scanWorkspaceManifest(wsDir),
              kind: "manual",
              intentSummary: "baseline-seed",
            }),
          );
          checkpoints.push({ cp: initCp, snapshot: new Map(expectedWorkspaceFiles) });

          const registerFiber = (turn: TurnAdmittedInfo, steerable: boolean): SimulatedFiber => {
            trackedThreads.add(turn.threadId);
            const spec = turn.sessionKind === "coworker" ? wrkSpec : secSpec;
            const prepared = spec.prepareTurnInput(ctx, {
              ...turn,
              roleKind: sealRoleKind(turn.sessionKind),
            });
            const controller = new AbortController();
            const steeredTexts: string[] = [];
            liveHandles.register({
              threadId: turn.threadId,
              runId: turn.runId,
              epoch: turn.epoch,
              controller,
            });
            if (steerable) {
              liveHandles.setSteerHandler(turn.threadId, turn.runId, (txt) => {
                steeredTexts.push(txt);
                return true;
              });
            }
            const fiber: SimulatedFiber = {
              ...turn,
              fence: mintEpochFenceToken(turn.threadId, turn.epoch),
              toolHandlers: prepared.toolSpec.toolHandlers,
              onExecStart:
                prepared.toolSpec.plane === "data" ? prepared.toolSpec.onExecStart : undefined,
              onExecEnd:
                prepared.toolSpec.plane === "data" ? prepared.toolSpec.onExecEnd : undefined,
              controller,
              steeredTexts,
              execDepth: 0,
            };
            inFlightFibers.push(fiber);
            return fiber;
          };

          const retireExistingFibersToZombie = (threadId: string): void => {
            for (let i = inFlightFibers.length - 1; i >= 0; i -= 1) {
              const cur = inFlightFibers[i];
              if (cur && cur.threadId === threadId) {
                inFlightFibers.splice(i, 1);
                liveHandles.release(cur.threadId, cur.runId);
                zombieFibers.push(cur);
              }
            }
          };

          const settleFiber = (
            fiber: SimulatedFiber,
            outcomeKind: DstOutcomeKind,
            nonce: string,
          ): void => {
            if (fiber.execDepth > 0) {
              while (fiber.execDepth > 0) {
                fiber.onExecEnd?.();
                fiber.execDepth -= 1;
              }
            }
            liveHandles.release(fiber.threadId, fiber.runId);

            if (fiber.sessionKind !== "coworker") {
              const committed = store.fencedTransaction(fiber.fence, () => {
                store.mailbox.bumpThreadEpoch(fiber.threadId);
                return store.completeRun({
                  threadId: fiber.threadId,
                  runId: fiber.runId,
                  replyText: `sec-reply-${nonce}`,
                });
              });
              if (!committed.committed) {
                zombieFibers.push(fiber);
              }
              return;
            }

            const workerRow = store.getWorkerSession(fiber.threadId);
            const topicRow = workerRow ? store.getTopic(workerRow.topicId) : null;
            const caps = DispatchPolicy.resolveCapabilities("coworker");
            const receipt = workerReceiptSchema.parse(
              outcomeKind === "waiting_user"
                ? {
                    status: "waiting_user",
                    summary: `need-decision-${nonce}`,
                    needs_user_input: "请选择方案 A 或 B",
                  }
                : outcomeKind === "error"
                  ? {
                      status: "error",
                      summary: `err-${nonce}`,
                      blocker: "simulated_worker_error",
                    }
                  : {
                      status: "done",
                      summary: `done-${nonce}`,
                      changedFiles: ["seed.txt"],
                    },
            );

            const reduced = TurnKernel.reduceTurnCompletion(
              {
                threadId: fiber.threadId,
                sessionKind: "coworker",
                runId: fiber.runId,
                currentEpoch: fiber.epoch,
                ownerKind: fiber.ownerKind,
                capabilities: caps,
                topicId: workerRow?.topicId ?? topicAuto.id,
                topicTitle: topicRow?.title ?? topicAuto.title,
                workerName: workerRow?.name ?? "Worker",
                parentThreadId: workerRow?.parentThreadId ?? "secretary",
                originalTask: fiber.inputText,
                receipt,
                checkpointId: null,
                needsMirrorSync: false,
                escalated: false,
                blockedToolAttempts: [],
                childDispatches: [],
                createdAttentionId: null,
              },
              new Date(virtualNowMs).toISOString(),
            );

            const tx = store.fencedTransaction(fiber.fence, () => {
              store.mailbox.bumpThreadEpoch(fiber.threadId);
              if (outcomeKind === "error") {
                store.failRun(fiber.threadId, fiber.runId, "model_error");
              } else {
                store.completeRun({
                  threadId: fiber.threadId,
                  runId: fiber.runId,
                  replyText: receipt.summary,
                });
              }
              recordWorkerReceipt(store, fiber.threadId, receipt, {
                emitAttention: Boolean(reduced.attentionPlan?.create),
                ...(outcomeKind === "waiting_user"
                  ? { extraPayload: { options: ["方案 A", "方案 B"] } }
                  : {}),
              });
              if (
                reduced.resetAutoRetryCount &&
                caps.emitParentNoticeOnDelegatedEnd &&
                fiber.ownerKind !== "human" &&
                receipt.status === "done"
              ) {
                store.tasks.setUndeliveredCompletion(fiber.threadId, true);
              }
              return true;
            });

            if (!tx.committed) {
              zombieFibers.push(fiber);
              return;
            }
            if (reduced.parentNotice) {
              ctx.enqueueParentNotice(`worker:${fiber.threadId}`, reduced.parentNotice.update);
              store.transaction(() => store.tasks.setUndeliveredCompletion(fiber.threadId, false));
            }
          };

          const drainQueuedHumanTurnIfIdle = (threadId: string, steerable: boolean): void => {
            const claimed = store.transaction((): TurnAdmittedInfo | null => {
              if (store.getActiveRunId(threadId)) return null;
              const next = store.mailbox.shiftHumanTurn(threadId);
              const sessionKind = next ? store.getThreadKind(threadId) : null;
              if (!next || !sessionKind) return null;
              if (resolveRoleSpec(sessionKind).capabilities.recordStructuredReceipt) {
                store.updateWorkerState(threadId, "running");
                store.tasks.touchHeartbeat(threadId);
              }
              const fence = store.mailbox.bumpAndMintFence(threadId);
              const started = store.startRun({
                threadId,
                submissionId: next.submissionId,
                userText: next.text,
                ownerKind: "human",
              });
              return {
                threadId,
                sessionKind,
                runId: started.runId,
                epoch: fence.expectedEpoch,
                ownerKind: "human",
                inputText: next.text,
                inputMessageId: started.inputMessage.id,
              };
            });
            if (!claimed) return;
            retireExistingFibersToZombie(claimed.threadId);
            registerFiber(claimed, steerable);
          };

          for (let stepIdx = 0; stepIdx < sample.steps.length; stepIdx += 1) {
            const step = sample.steps[stepIdx];
            if (!step) continue;
            virtualNowMs += 1_000;
            const stepLabel = `step#${stepIdx}(${step.kind})`;

            switch (step.kind) {
              case "dispatch_worker": {
                const targetTopic = step.alt ? topicAuto : topicGated;
                const dispatched = dispatchWorker(store, {
                  topicId: targetTopic.id,
                  task: `task-${step.nonce}`,
                  requestedBy: "secretary",
                });
                if (!targetTopic.autoDispatch) {
                  assert.equal(dispatched.accepted, false);
                  if (!dispatched.accepted) {
                    assert.equal(dispatched.code, "approval_required");
                  }
                } else if (dispatched.accepted) {
                  const wid = dispatched.workerSessionId;
                  trackedThreads.add(wid);
                  const started = store.transaction(() => {
                    const fence = store.mailbox.bumpAndMintFence(wid);
                    const run = store.startRun({
                      threadId: wid,
                      submissionId: `disp-${step.nonce}`,
                      userText: `task-${step.nonce}`,
                      ownerKind: "secretary",
                    });
                    return { fence, run };
                  });
                  registerFiber(
                    {
                      threadId: wid,
                      sessionKind: "coworker",
                      runId: started.run.runId,
                      epoch: started.fence.expectedEpoch,
                      ownerKind: "secretary",
                      inputText: started.run.inputMessage.text,
                      inputMessageId: started.run.inputMessage.id,
                    },
                    step.steerable,
                  );
                }
                break;
              }

              case "human_signal": {
                if (recordedSubmissions.length > 0 && step.slot === 0) {
                  const prev = recordedSubmissions[recordedSubmissions.length - 1];
                  if (!prev) break;
                  const replayRes = deliverSignal(ctx, prev.threadId, prev.text, "human", {
                    submissionId: prev.submissionId,
                  });
                  assert.equal(replayRes.ok, true, `replay failed: ${JSON.stringify(replayRes)}`);
                  if (replayRes.ok) {
                    assert.equal(replayRes.delivered, "replay");
                  }

                  const conflictRes = deliverSignal(
                    ctx,
                    prev.threadId,
                    `mutated-${prev.text}`,
                    "human",
                    { submissionId: prev.submissionId },
                  );
                  assert.equal(conflictRes.ok, false);
                  if (!conflictRes.ok) {
                    assert.equal(conflictRes.status, 409);
                    assert.equal(conflictRes.code, "submission_conflict");
                  }
                  break;
                }

                const workers = store.listWorkerSessions(topicAuto.id);
                const chosenWorker = workers[step.slot % Math.max(1, workers.length)];
                const targetThread = step.alt && chosenWorker ? chosenWorker.id : "secretary";
                const submissionId = `human-sub-${step.nonce}`;
                const text = `human-msg-${step.nonce}`;
                const res = deliverSignal(ctx, targetThread, text, "human", {
                  submissionId,
                  onAdmittedHumanTurn: (admitted) => {
                    retireExistingFibersToZombie(admitted.threadId);
                    registerFiber(
                      {
                        threadId: admitted.threadId,
                        sessionKind: unsealRoleKind(admitted.roleKind),
                        runId: admitted.runId,
                        epoch: admitted.epoch,
                        ownerKind: "human",
                        inputText: admitted.inputMessage.text,
                        inputMessageId: admitted.inputMessage.id,
                      },
                      step.steerable,
                    );
                  },
                });
                assert.equal(res.ok, true, `human_signal failed: ${JSON.stringify(res)}`);
                recordedSubmissions.push({ threadId: targetThread, submissionId, text });
                break;
              }

              case "steer_worker": {
                const workers = store.listWorkerSessions(topicAuto.id);
                const target = workers[step.slot % Math.max(1, workers.length)];
                if (!target) break;
                const activeRun = store.getActiveRunInfo(target.id);
                const steerRes = steerWorkerOp(ctx, target.id, `steer-${step.nonce}`);
                if (activeRun?.ownerKind === "human") {
                  assert.equal(steerRes.ok, false);
                  if (!steerRes.ok) assert.equal(steerRes.code, "worker_human_busy");
                } else if (!activeRun || target.workerState !== "running") {
                  assert.equal(steerRes.ok, false);
                  if (!steerRes.ok) assert.equal(steerRes.code, "worker_not_running");
                }
                break;
              }

              case "mid_turn_tool": {
                const fiber = inFlightFibers[step.slot % Math.max(1, inFlightFibers.length)];
                if (!fiber) break;
                if (fiber.sessionKind === "coworker") {
                  if (step.alt) {
                    fiber.onExecStart?.();
                    fiber.execDepth += 1;
                    const runExec = store.getActiveRunInfo(fiber.threadId)?.activeExecCount ?? 0;
                    const metaExec = store.tasks.get(fiber.threadId)?.activeExecCount ?? 0;
                    assert.equal(runExec, fiber.execDepth);
                    assert.equal(metaExec, fiber.execDepth);
                  } else {
                    const updatedTodo = (await Promise.resolve(
                      fiber.toolHandlers.todo_write?.({
                        todos: [
                          {
                            id: "dst-step",
                            text: `progress-${step.nonce}`,
                            status: "in_progress",
                          },
                        ],
                      }),
                    )) as { ok?: boolean } | undefined;
                    assert.equal(
                      updatedTodo?.ok,
                      true,
                      `todo_write failed: ${JSON.stringify(updatedTodo)}`,
                    );
                  }
                } else {
                  const listed = await Promise.resolve(fiber.toolHandlers.list_topics?.({}));
                  assert(Array.isArray(listed));
                }
                break;
              }

              case "stale_zombie_attack": {
                const z = zombieFibers[step.slot % Math.max(1, zombieFibers.length)];
                if (!z) break;
                if (z.sessionKind === "coworker") {
                  assert.deepEqual(
                    await Promise.resolve(
                      z.toolHandlers.spawn_subagent?.({
                        brief: "zombie",
                        prompt: "must block stale epoch",
                      }),
                    ),
                    {
                      accepted: false,
                      code: "unavailable",
                      reason: "stale_epoch",
                    },
                  );
                  assert.equal("memory_upsert" in z.toolHandlers, false);
                  const zombieTodo = (await Promise.resolve(
                    z.toolHandlers.todo_write?.({
                      todos: [{ id: "z", text: `ZOMBIE_TODO_${step.nonce}`, status: "pending" }],
                    }),
                  )) as { ok?: boolean; code?: string } | undefined;
                  assert.equal(zombieTodo?.ok, false);
                  assert.equal(zombieTodo?.code, "stale_epoch");
                  assert.deepEqual(
                    await Promise.resolve(
                      z.toolHandlers.ask?.({
                        question: `ZOMBIE_ASK_${step.nonce}`,
                        mustAskHuman: true,
                      }),
                    ),
                    { accepted: false, route: "human_attention", code: "stale_epoch" },
                  );
                  const execBefore = store.getActiveRunInfo(z.threadId)?.activeExecCount ?? 0;
                  z.onExecStart?.();
                  assert.equal(
                    store.getActiveRunInfo(z.threadId)?.activeExecCount ?? 0,
                    execBefore,
                  );
                } else {
                  assert.deepEqual(
                    await Promise.resolve(
                      z.toolHandlers.create_topic?.({ title: `ZOMBIE_TOPIC_${step.nonce}` }),
                    ),
                    {
                      ok: false,
                      code: "stale_epoch",
                    },
                  );
                  assert.deepEqual(
                    await Promise.resolve(
                      z.toolHandlers.dispatch_worker?.({
                        topicId: topicAuto.id,
                        brief: "zombie",
                        prompt: `ZOMBIE_TASK_${step.nonce}`,
                        task: `ZOMBIE_TASK_${step.nonce}`,
                      }),
                    ),
                    { accepted: false, code: "stale_epoch" },
                  );
                }
                const zombieTx = store.fencedTransaction(z.fence, () => {
                  store.appendUserMessage(z.threadId, `ZOMBIE_MSG_${step.nonce}`);
                  return true;
                });
                assert.equal(zombieTx.committed, false);
                break;
              }

              case "stop_worker": {
                const workerFibers = inFlightFibers.filter((f) => f.sessionKind === "coworker");
                const targetFiber = workerFibers[step.slot % Math.max(1, workerFibers.length)];
                if (!targetFiber) break;
                const stopped = stopWorkerOp(ctx, targetFiber.threadId);
                if (targetFiber.ownerKind === "human") {
                  assert.equal(stopped.status, 409);
                  if ("code" in stopped) {
                    assert.equal(stopped.code, "worker_human_busy");
                  }
                  assert.equal(targetFiber.controller.signal.aborted, false);
                } else {
                  assert.equal(stopped.status, 200);
                  assert.equal(targetFiber.controller.signal.aborted, true);
                  retireExistingFibersToZombie(targetFiber.threadId);
                }
                break;
              }

              case "complete_fiber": {
                if (inFlightFibers.length === 0) break;
                const idx = step.slot % inFlightFibers.length;
                const [fiber] = inFlightFibers.splice(idx, 1);
                if (!fiber) break;
                settleFiber(fiber, step.outcome, step.nonce);
                drainQueuedHumanTurnIfIdle(fiber.threadId, step.steerable);
                break;
              }

              case "checkpoint_and_rewind": {
                if (pendingCrashRewind.active && pendingCrashRewind.targetFiles) {
                  const rolled = rollForwardRewindJournals(db);
                  assert(rolled >= 1);
                  expectedWorkspaceFiles.clear();
                  for (const [k, v] of pendingCrashRewind.targetFiles.entries()) {
                    expectedWorkspaceFiles.set(k, v);
                  }
                  pendingCrashRewind.active = false;
                  pendingCrashRewind.targetFiles = null;
                  break;
                }
                const baseline = scanWorkspaceManifest(wsDir);
                const fileRel = `artifact-${step.slot}.txt`;
                const content = `content-${step.nonce}`;
                writeFileSync(join(wsDir, fileRel), content, "utf8");
                expectedWorkspaceFiles.set(fileRel, content);
                const current = scanWorkspaceManifest(wsDir);
                const preparedCp = prepareCheckpointDiffAssets({
                  topicId: topicAuto.id,
                  workspacePath: wsDir,
                  baselineManifest: baseline,
                  currentManifest: current,
                  kind: "manual",
                  intentSummary: `cp-${step.nonce}`,
                });
                const cp = commitPreparedCheckpoint(db, preparedCp);
                checkpoints.push({ cp, snapshot: new Map(expectedWorkspaceFiles) });

                if (checkpoints.length >= 2 && step.alt) {
                  const targetEntry = checkpoints[checkpoints.length - 2];
                  if (!targetEntry) break;
                  const beforeRewindManifest = scanWorkspaceManifest(wsDir);
                  const prep = prepareCheckpointRewind(targetEntry.cp, wsDir, beforeRewindManifest);
                  assert.equal(
                    prep.ok,
                    true,
                    `prepareCheckpointRewind failed: ${JSON.stringify(prep)}`,
                  );
                  if (!prep.ok) break;
                  const journalId = `rj-${step.nonce}`;
                  recordRewindJournal(db, {
                    id: journalId,
                    topicId: topicAuto.id,
                    checkpointId: targetEntry.cp.id,
                    stageDir: prep.plan.stageDir,
                    payload: {
                      stagedWrites: prep.plan.stagedWrites.map((w) => ({
                        relPath: w.relPath,
                        stageAbs: w.stageAbs,
                        targetAbs: w.targetAbs,
                      })),
                      toDelete: prep.plan.toDelete.map((d) => ({
                        relPath: d.relPath,
                        absPath: d.absPath,
                        rootRealPath: d.rootRealPath,
                      })),
                    },
                  });
                  if (step.crashMidRewind) {
                    pendingCrashRewind.active = true;
                    pendingCrashRewind.targetFiles = new Map(targetEntry.snapshot);
                  } else {
                    applyPreparedRewindFs(prep.plan);
                    deleteRewindJournal(db, journalId);
                    expectedWorkspaceFiles.clear();
                    for (const [k, v] of targetEntry.snapshot.entries()) {
                      expectedWorkspaceFiles.set(k, v);
                    }
                  }
                }
                break;
              }

              case "watchdog_tick": {
                virtualNowMs += step.clockDeltaMs;
                const bgWorkerFibers = inFlightFibers.filter(
                  (f) =>
                    f.sessionKind === "coworker" && f.ownerKind !== "human" && f.execDepth === 0,
                );
                const victim = bgWorkerFibers[0];
                if (step.alt && victim) {
                  liveHandles.release(victim.threadId, victim.runId);
                  virtualNowMs += 35_000;
                }
                watchdog.tick(virtualNowMs);
                for (let i = inFlightFibers.length - 1; i >= 0; i -= 1) {
                  const cur = inFlightFibers[i];
                  if (cur && !store.mailbox.isFenceCurrent(cur.fence)) {
                    inFlightFibers.splice(i, 1);
                    liveHandles.release(cur.threadId, cur.runId);
                    zombieFibers.push(cur);
                  }
                }
                break;
              }

              case "crash_recover": {
                while (inFlightFibers.length > 0) {
                  const f = inFlightFibers.pop();
                  if (f) {
                    liveHandles.release(f.threadId, f.runId);
                    zombieFibers.push(f);
                  }
                }
                reconcileOrphansOnStartupOp(ctx);
                if (pendingCrashRewind.active && pendingCrashRewind.targetFiles) {
                  expectedWorkspaceFiles.clear();
                  for (const [k, v] of pendingCrashRewind.targetFiles.entries()) {
                    expectedWorkspaceFiles.set(k, v);
                  }
                  pendingCrashRewind.active = false;
                  pendingCrashRewind.targetFiles = null;
                }
                break;
              }
            }

            assertStepSafetyInvariants({
              db,
              store,
              wsDir,
              trackedThreads,
              maxEpochSeen,
              zombieFibers,
              pendingCrashRewind,
              expectedWorkspaceFiles,
              stepLabel,
            });
          }

          if (pendingCrashRewind.active && pendingCrashRewind.targetFiles) {
            reconcileOrphansOnStartupOp(ctx);
            expectedWorkspaceFiles.clear();
            for (const [k, v] of pendingCrashRewind.targetFiles.entries()) {
              expectedWorkspaceFiles.set(k, v);
            }
            pendingCrashRewind.active = false;
            pendingCrashRewind.targetFiles = null;
          }
          while (inFlightFibers.length > 0) {
            const fiber = inFlightFibers.shift();
            if (fiber) settleFiber(fiber, "done", `drain-${fiber.runId}`);
          }
          for (const tid of [...trackedThreads]) {
            while (true) {
              drainQueuedHumanTurnIfIdle(tid, true);
              if (inFlightFibers.length === 0) break;
              while (inFlightFibers.length > 0) {
                const f = inFlightFibers.shift();
                if (f) settleFiber(f, "done", `queued-drain-${f.runId}`);
              }
            }
          }
          virtualNowMs += 60_000;
          watchdog.tick(virtualNowMs);

          assert.equal(
            store.listActiveRunThreadIds().size,
            0,
            "[L1] all runs must converge to terminal states at quiescence",
          );
          for (const topic of store.listTopics()) {
            for (const w of store.listWorkerSessions(topic.id)) {
              assert.notEqual(
                w.workerState,
                "running",
                `[L1] worker ${w.id} remained stuck in running state at quiescence`,
              );
              assert.equal(
                store.tasks.get(w.id)?.activeExecCount ?? 0,
                0,
                `[L1] worker ${w.id} activeExecCount must converge to 0 at quiescence`,
              );
            }
          }
          assert.equal(
            rollForwardRewindJournals(db),
            0,
            "[L1] zero uncommitted rewind journals may remain at quiescence",
          );
          assert.equal(
            store.tasks.listUndeliveredCompleted().length,
            0,
            "[L1] zero undelivered completed tasks may remain at quiescence",
          );

          assertStepSafetyInvariants({
            db,
            store,
            wsDir,
            trackedThreads,
            maxEpochSeen,
            zombieFibers,
            pendingCrashRewind,
            expectedWorkspaceFiles,
            stepLabel: "quiescence",
          });

          watchdog.stop();
          db.close();
        } finally {
          try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          } catch {}
        }
      },
      shrinkCommandSequence,
    );
  }, 60_000);
});

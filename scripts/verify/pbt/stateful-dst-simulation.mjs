import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attentionItemSchema,
  estimateMessageListTokens,
  estimateTextTokens,
  mintEpochFenceToken,
  workerReceiptSchema,
} from "../../../dist/contracts/index.js";
import { DispatchPolicy, SchedulePolicy } from "../../../dist/governance/execution-policies.js";
import {
  createToolGate,
  extractToolGateDenialCode,
  wrapToolsWithGate,
} from "../../../dist/governance/tool-gate.js";
import { TurnKernel } from "../../../dist/governance/turn-kernel.js";
import {
  dispatchWorker,
  recordWorkerReceipt,
  stopWorkerOp,
} from "../../../dist/orchestration/desk-actions.js";
import { DeskEventBus } from "../../../dist/orchestration/desk-events.js";
import { LiveHandleRegistry } from "../../../dist/orchestration/live-handles.js";
import { resolveRoleSpec } from "../../../dist/orchestration/role-specs.js";
import {
  buildScheduleDigestInput,
  computeNextRunAt,
  evaluateSchedule,
  parseRecurringCadence,
} from "../../../dist/orchestration/schedule-runner.js";
import { deliverSignal, steerWorkerOp } from "../../../dist/orchestration/session-mailbox.js";
import { reconcileOrphansOnStartupOp } from "../../../dist/orchestration/startup-recovery.js";
import { TaskWatchdog } from "../../../dist/orchestration/task-watchdog.js";
import { parseShellFreeArgv } from "../../../dist/runtime/project-exec.js";
import {
  applyPreparedRewindFs,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import { scanWorkspaceManifest } from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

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
];

function* shrinkCommandSequence(sample) {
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

function createDstContext(store, dir, liveHandles, events, noticesLog) {
  let focusLeaseUntilMs = 0;
  const ctx = {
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
    createTopic: (input) => ({ ...store.createTopic(input), workers: [] }),
    isClosed: () => false,
    readWatchdogLimits: () => ({
      idleWindowMs: { idle_model: 45_000, idle_text: 30_000, idle_tool: 25_000 },
      runTimeoutMs: 240_000,
      chainTimeoutMs: 360_000,
      stallThresholdMs: 30_000,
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
  return ctx;
}

function assertStepSafetyInvariants({
  db,
  store,
  wsDir,
  trackedThreads,
  maxEpochSeen,
  zombieFibers,
  pendingCrashRewind,
  expectedWorkspaceFiles,
  stepLabel,
}) {
  // S1: At most 1 running run per thread in SQLite WAL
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

  // S2: Monotonic non-decreasing run_epoch across all tracked threads
  for (const tid of trackedThreads) {
    const curEpoch = store.mailbox.getThreadEpoch(tid);
    const prevMax = maxEpochSeen.get(tid) ?? 0;
    assert(
      curEpoch >= prevMax,
      `[S2] run_epoch regressed on ${tid} after ${stepLabel}: ${curEpoch} < ${prevMax}`,
    );
    maxEpochSeen.set(tid, curEpoch);
  }

  // S3: Every zombie fiber is permanently fenced out and zero ZOMBIE_ sentinel strings leaked
  for (const z of zombieFibers) {
    assert.equal(
      store.mailbox.isFenceCurrent(z.fence),
      false,
      `[S3] zombie fiber fence must never remain current (${z.threadId}@epoch=${z.epoch}) after ${stepLabel}`,
    );
  }
  const leakedTopics = store.listTopics().filter((t) => t.title.includes("ZOMBIE_"));
  assert.equal(leakedTopics.length, 0, `[S3] zombie topic mutation leaked after ${stepLabel}`);
  const leakedMem = store.memory
    .list({ scope: "all" })
    .filter((m) => m.summary.includes("ZOMBIE_"));
  assert.equal(leakedMem.length, 0, `[S3] zombie memory mutation leaked after ${stepLabel}`);

  // S4: Single-source-of-truth parity for activeExecCount & workerState consistency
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

  // S5: Every attention item conforms to strict z.strictObject discriminated union & no duplicate restart_interrupted
  const allAttention = store.listAttentionItems();
  const openRestartByWorker = new Set();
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

  // S6: Workspace manifest never leaks .desk/ and matches expected files when no crash-rewind is pending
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

function verifySeededStatefulDstLifecycle() {
  runProperty(
    "stateful-dst-interleaved-concurrency-fencing-rewind-watchdog-and-crash-recovery",
    24,
    (rng, idx) => {
      const stepCount = 26 + Math.floor(rng() * 13);
      const steps = [];
      for (let s = 0; s < stepCount; s += 1) {
        const kind = COMMAND_KINDS[Math.floor(rng() * COMMAND_KINDS.length)];
        steps.push({
          kind,
          slot: Math.floor(rng() * 5),
          alt: rng() > 0.5,
          steerable: rng() > 0.3,
          crashMidRewind: rng() > 0.45,
          outcome: ["done", "waiting_user", "error"][Math.floor(rng() * 3)],
          clockDeltaMs: 5_000 + Math.floor(rng() * 45_000),
          nonce: `${idx}-${s}-${Math.floor(rng() * 10_000)}`,
        });
      }
      return { trial: idx, steps };
    },
    (sample) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-dst-${sample.trial}-`));
      try {
        const wsDir = join(dir, "ws");
        mkdirSync(wsDir, { recursive: true });
        const db = openDatabase(join(dir, "dst.sqlite"));
        const store = new DeskStore(db);
        store.ensureSecretarySession();

        const liveHandles = new LiveHandleRegistry();
        const events = new DeskEventBus();
        const noticesLog = [];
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

        let virtualNowMs = Date.parse("2026-12-10T00:00:00.000Z");
        const trackedThreads = new Set(["secretary"]);
        const maxEpochSeen = new Map([["secretary", store.mailbox.getThreadEpoch("secretary")]]);
        const inFlightFibers = [];
        const zombieFibers = [];
        const recordedSubmissions = [];
        const checkpoints = [];
        const expectedWorkspaceFiles = new Map();
        const pendingCrashRewind = { active: false, targetFiles: null };

        writeFileSync(join(wsDir, "seed.txt"), "baseline-v0", "utf8");
        expectedWorkspaceFiles.set("seed.txt", "baseline-v0");
        const initCp = store.checkpoints.commitPrepared(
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

        const registerFiber = (turn, steerable) => {
          trackedThreads.add(turn.threadId);
          const spec = turn.sessionKind === "coworker" ? wrkSpec : secSpec;
          const prepared = spec.prepareTurnInput(ctx, turn);
          const controller = new AbortController();
          const steeredTexts = [];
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
          const fiber = {
            ...turn,
            fence: mintEpochFenceToken(turn.threadId, turn.epoch),
            handlers: prepared.toolSpec.handlers,
            controller,
            steeredTexts,
            execDepth: 0,
          };
          inFlightFibers.push(fiber);
          return fiber;
        };

        const retireExistingFibersToZombie = (threadId) => {
          for (let i = inFlightFibers.length - 1; i >= 0; i -= 1) {
            if (inFlightFibers[i].threadId === threadId) {
              const [preempted] = inFlightFibers.splice(i, 1);
              liveHandles.release(preempted.threadId, preempted.runId);
              zombieFibers.push(preempted);
            }
          }
        };

        const settleFiber = (fiber, outcomeKind, nonce) => {
          if (fiber.execDepth > 0) {
            while (fiber.execDepth > 0) {
              fiber.handlers.onExecEnd?.();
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
              emitAttention: reduced.attentionPlan.create !== null,
              ...(outcomeKind === "waiting_user"
                ? { extraPayload: { options: ["方案 A", "方案 B"] } }
                : {}),
            });
            if (reduced.markUndelivered) {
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

        const drainQueuedHumanTurnIfIdle = (threadId, steerable) => {
          const claimed = store.transaction(() => {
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
                assert.equal(dispatched.code, "approval_required");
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
              // Periodically test idempotent replay & 409 conflict on previously used submissionId
              if (recordedSubmissions.length > 0 && step.slot === 0) {
                const prev = recordedSubmissions[recordedSubmissions.length - 1];
                const replayRes = deliverSignal(ctx, prev.threadId, prev.text, "human", {
                  submissionId: prev.submissionId,
                });
                assert.equal(replayRes.ok, true, `replay failed: ${JSON.stringify(replayRes)}`);
                assert.equal(replayRes.delivered, "replay");

                const conflictRes = deliverSignal(
                  ctx,
                  prev.threadId,
                  `mutated-${prev.text}`,
                  "human",
                  { submissionId: prev.submissionId },
                );
                assert.equal(conflictRes.ok, false);
                assert.equal(conflictRes.status, 409);
                assert.equal(conflictRes.code, "submission_conflict");
                break;
              }

              const workers = store.listWorkerSessions(topicAuto.id);
              const targetThread =
                step.alt && workers.length > 0
                  ? workers[step.slot % workers.length].id
                  : "secretary";
              const submissionId = `human-sub-${step.nonce}`;
              const text = `human-msg-${step.nonce}`;
              const res = deliverSignal(ctx, targetThread, text, "human", {
                submissionId,
                onAdmittedHumanTurn: (admitted) => {
                  retireExistingFibersToZombie(admitted.threadId);
                  registerFiber(
                    {
                      threadId: admitted.threadId,
                      sessionKind: admitted.sessionKind,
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
              if (workers.length === 0) break;
              const target = workers[step.slot % workers.length];
              const activeRun = store.getActiveRunInfo(target.id);
              const steerRes = steerWorkerOp(ctx, target.id, `steer-${step.nonce}`);
              if (activeRun?.ownerKind === "human") {
                assert.equal(steerRes.ok, false);
                assert.equal(steerRes.code, "worker_human_busy");
              } else if (!activeRun || target.workerState !== "running") {
                assert.equal(steerRes.ok, false);
                assert.equal(steerRes.code, "worker_not_running");
              }
              break;
            }

            case "mid_turn_tool": {
              if (inFlightFibers.length === 0) break;
              const fiber = inFlightFibers[step.slot % inFlightFibers.length];
              if (fiber.sessionKind === "coworker") {
                if (step.alt) {
                  fiber.handlers.onExecStart?.();
                  fiber.execDepth += 1;
                  const runExec = store.getActiveRunInfo(fiber.threadId)?.activeExecCount ?? 0;
                  const metaExec = store.tasks.get(fiber.threadId)?.activeExecCount ?? 0;
                  assert.equal(runExec, fiber.execDepth);
                  assert.equal(metaExec, fiber.execDepth);
                } else {
                  const searched = fiber.handlers.memorySearch?.({
                    query: `progress-${step.nonce}`,
                  });
                  assert.equal(
                    searched?.ok,
                    true,
                    `memorySearch failed: ${JSON.stringify(searched)}`,
                  );
                }
              } else {
                const listed = fiber.handlers.listTopics?.();
                assert(Array.isArray(listed));
              }
              break;
            }

            case "stale_zombie_attack": {
              if (zombieFibers.length === 0) break;
              const z = zombieFibers[step.slot % zombieFibers.length];
              if (z.sessionKind === "coworker") {
                assert.deepEqual(
                  z.handlers.spawnSubagent?.({
                    brief: "zombie",
                    prompt: "must block stale epoch",
                  }),
                  {
                    accepted: false,
                    code: "unavailable",
                    reason: "stale_epoch",
                  },
                );
                assert.equal("memoryUpsert" in z.handlers, false);
                assert.deepEqual(
                  z.handlers.ask?.({ question: `ZOMBIE_ASK_${step.nonce}`, mustAskHuman: true }),
                  { accepted: false, route: "human_attention", code: "stale_epoch" },
                );
                const execBefore = store.getActiveRunInfo(z.threadId)?.activeExecCount ?? 0;
                z.handlers.onExecStart?.();
                assert.equal(store.getActiveRunInfo(z.threadId)?.activeExecCount ?? 0, execBefore);
              } else {
                assert.deepEqual(
                  z.handlers.createTopic?.({ title: `ZOMBIE_TOPIC_${step.nonce}` }),
                  {
                    ok: false,
                    code: "stale_epoch",
                  },
                );
                assert.deepEqual(
                  z.handlers.dispatchWorker?.({
                    topicId: topicAuto.id,
                    task: `ZOMBIE_TASK_${step.nonce}`,
                  }),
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
              if (workerFibers.length === 0) break;
              const targetFiber = workerFibers[step.slot % workerFibers.length];
              const stopped = stopWorkerOp(ctx, targetFiber.threadId);
              if (targetFiber.ownerKind === "human") {
                assert.equal(stopped.status, 409);
                assert.equal(stopped.code, "worker_human_busy");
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
              settleFiber(fiber, step.outcome, step.nonce);
              drainQueuedHumanTurnIfIdle(fiber.threadId, step.steerable);
              break;
            }

            case "checkpoint_and_rewind": {
              if (pendingCrashRewind.active) {
                const rolled = store.checkpoints.rollForwardRewindJournals();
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
              const cp = store.checkpoints.commitPrepared(preparedCp);
              checkpoints.push({ cp, snapshot: new Map(expectedWorkspaceFiles) });

              if (checkpoints.length >= 2 && step.alt) {
                const targetEntry = checkpoints[checkpoints.length - 2];
                const beforeRewindManifest = scanWorkspaceManifest(wsDir);
                const prep = prepareCheckpointRewind(targetEntry.cp, wsDir, beforeRewindManifest);
                assert.equal(
                  prep.ok,
                  true,
                  `prepareCheckpointRewind failed: ${JSON.stringify(prep)}`,
                );
                const journalId = `rj-${step.nonce}`;
                store.checkpoints.recordRewindJournal({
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
                  // Simulate crash right after journal commit before filesystem apply finishes
                  pendingCrashRewind.active = true;
                  pendingCrashRewind.targetFiles = new Map(targetEntry.snapshot);
                } else {
                  applyPreparedRewindFs(prep.plan);
                  store.checkpoints.deleteRewindJournal(journalId);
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
              // Optionally drop a background worker's live handle (with execDepth === 0) to simulate silent stall
              const bgWorkerFibers = inFlightFibers.filter(
                (f) => f.sessionKind === "coworker" && f.ownerKind !== "human" && f.execDepth === 0,
              );
              if (step.alt && bgWorkerFibers.length > 0) {
                const victim = bgWorkerFibers[0];
                liveHandles.release(victim.threadId, victim.runId);
                virtualNowMs += 35_000;
              }
              watchdog.tick(virtualNowMs);
              // Any fiber whose thread epoch bumped due to watchdog stall recovery becomes a zombie
              for (let i = inFlightFibers.length - 1; i >= 0; i -= 1) {
                if (!store.mailbox.isFenceCurrent(inFlightFibers[i].fence)) {
                  const [stalled] = inFlightFibers.splice(i, 1);
                  liveHandles.release(stalled.threadId, stalled.runId);
                  zombieFibers.push(stalled);
                }
              }
              break;
            }

            case "crash_recover": {
              // Simulate sudden process crash: release all volatile memory handles, retain zombie fibers
              while (inFlightFibers.length > 0) {
                const f = inFlightFibers.pop();
                liveHandles.release(f.threadId, f.runId);
                zombieFibers.push(f);
              }
              reconcileOrphansOnStartupOp(ctx);
              if (pendingCrashRewind.active) {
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

        // Quiescent Liveness Convergence (L1): settle all remaining work & recover any pending journal
        if (pendingCrashRewind.active) {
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
          settleFiber(fiber, "done", `drain-${fiber.runId}`);
        }
        for (const tid of [...trackedThreads]) {
          while (true) {
            drainQueuedHumanTurnIfIdle(tid, true);
            if (inFlightFibers.length === 0) break;
            while (inFlightFibers.length > 0) {
              const f = inFlightFibers.shift();
              settleFiber(f, "done", `queued-drain-${f.runId}`);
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
          store.checkpoints.rollForwardRewindJournals(),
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
}

async function verifyFailSafeToolGateAndStrictSchemas() {
  runProperty(
    "fail-safe-tool-gate-delegated-trust-dedup-and-mutation-budget",
    24,
    (rng, idx) => ({
      runId: `run-${idx}-${Math.floor(rng() * 10_000)}`,
      budget: 2 + (idx % 4),
      topicId: `topic-${idx}`,
      valA: Math.floor(rng() * 1_000),
      valB: `note-${idx}-${Math.floor(rng() * 1_000)}`,
    }),
    (s) => {
      const delegatedGate = createToolGate({
        runId: s.runId,
        threadId: "secretary",
        sessionKind: "secretary",
        trustLevel: "delegated",
        maxDelegatedMutations: s.budget,
      });

      // 1. Human-only high-privilege tools blocked under delegated trust
      for (const [toolName, args] of [
        ["create_topic", { title: "New" }],
        ["stop_worker", { workerSessionId: "w-1" }],
        ["dismiss_coworker", { workerSessionId: "w-1" }],
        ["cancel_workflow", { workflowRunId: "wf-1" }],
        ["manage_schedule", { action: "create", topicId: s.topicId }],
        ["manage_schedule", { action: "delete", scheduleId: "sc-1" }],
      ]) {
        const dec = delegatedGate.evaluate(toolName, "control", args);
        assert.equal(dec.allowed, false, `${toolName} must be blocked under delegated trust`);
        assert.equal(dec.code, "delegated_trust_forbidden");
      }

      // Read-only schedule listing and topic-scoped memory remain allowed
      assert.equal(
        delegatedGate.evaluate("manage_schedule", "read", { action: "list", topicId: s.topicId })
          .allowed,
        true,
      );

      // 2. Canonical JSON deduplication on control mutations + budget enforcement
      const firstDispatch = delegatedGate.evaluate("dispatch_worker", "control", {
        topicId: s.topicId,
        task: s.valB,
        meta: { a: s.valA, b: "x" },
      });
      assert.equal(firstDispatch.allowed, true);
      delegatedGate.recordSuccess("dispatch_worker", "control", firstDispatch.idempotencyKey);
      assert.equal(delegatedGate.getRecordedMutationCount(), 1);

      // Reversed key order produces identical canonical idempotencyKey -> blocked
      const dupDispatch = delegatedGate.evaluate("dispatch_worker", "control", {
        meta: { b: "x", a: s.valA },
        task: s.valB,
        topicId: s.topicId,
      });
      assert.equal(dupDispatch.allowed, false);
      assert.equal(dupDispatch.code, "duplicate_mutation_blocked");

      // Exhaust remaining delegated mutation budget
      assert.equal(
        delegatedGate.evaluate("memory_search", "read", { query: "readonly", topicId: s.topicId })
          .allowed,
        true,
      );
      while (delegatedGate.getRecordedMutationCount() < s.budget) {
        const n = delegatedGate.getRecordedMutationCount();
        const stepDec = delegatedGate.evaluate("steer_worker", "control", {
          workerSessionId: `w-${n}`,
          instruction: s.valB,
        });
        assert.equal(stepDec.allowed, true);
        delegatedGate.recordSuccess("steer_worker", "control", stepDec.idempotencyKey);
      }
      const overBudget = delegatedGate.evaluate("steer_worker", "control", {
        workerSessionId: "w-overflow",
        instruction: s.valB,
      });
      assert.equal(overBudget.allowed, false);
      assert.equal(overBudget.code, "mutation_budget_exceeded");
    },
  );

  // Verify wrapToolsWithGate skips recordSuccess when tool returns accepted: false or isError: true
  const gate = createToolGate({
    runId: "wrap-run-1",
    threadId: "secretary",
    sessionKind: "secretary",
    trustLevel: "delegated",
    maxDelegatedMutations: 2,
  });
  let shouldReject = true;
  const [wrappedDispatch] = wrapToolsWithGate(
    [
      {
        name: "dispatch_worker",
        async execute(_id, args) {
          if (shouldReject) {
            return {
              content: [],
              details: { accepted: false, code: "worker_running" },
            };
          }
          return {
            content: [],
            details: { accepted: true, args },
          };
        },
      },
    ],
    gate,
    () => "control",
  );
  const rejectedAttempt = await wrappedDispatch.execute("c1", { topicId: "t1", task: "run" });
  assert.equal(rejectedAttempt.details.accepted, false);
  assert.equal(gate.getRecordedMutationCount(), 0, "rejected tool result must not consume budget");
  shouldReject = false;
  const acceptedAttempt = await wrappedDispatch.execute("c2", { topicId: "t1", task: "run" });
  assert.equal(acceptedAttempt.isError ?? false, false);
  assert.equal(gate.getRecordedMutationCount(), 1);
  const duplicateAttempt = await wrappedDispatch.execute("c3", { task: "run", topicId: "t1" });
  assert.equal(duplicateAttempt.isError, true);
  assert.equal(extractToolGateDenialCode(duplicateAttempt), "duplicate_mutation_blocked");

  // Verify shell-free argv parser, single-truth cadence & token estimators, and strict attention payloads
  runProperty(
    "shell-free-argv-parser-and-single-source-of-truth-contracts",
    24,
    (rng, idx) => ({
      argText: `hello world ${idx} #${Math.floor(rng() * 999)}`,
      badOp: ["|", "&&", ";", "<", ">", "`", "$(", "\n"][idx % 8],
      cadence: [
        `every:${1 + (idx % 30)}m`,
        `every:${1 + (idx % 12)}h`,
        `daily:${idx % 24}:${String(idx % 60).padStart(2, "0")}`,
        `${idx % 60} ${idx % 24} * * *`,
      ][idx % 4],
      nowMs: 1_760_000_000_000 + Math.floor(rng() * 50_000_000),
    }),
    (s) => {
      const parsedOk = parseShellFreeArgv(`node script.mjs "${s.argText}" --flag='literal'`);
      assert.equal(parsedOk.ok, true);
      assert.deepEqual(parsedOk.argv, ["node", "script.mjs", s.argText, "--flag=literal"]);

      const parsedBad = parseShellFreeArgv(`node script.mjs ${s.badOp} echo pwn`);
      assert.equal(parsedBad.ok, false);
      assert.equal(parsedBad.code, "invalid_command");

      // SchedulePolicy is the single source of truth for schedule-runner
      assert.deepEqual(parseRecurringCadence(s.cadence), SchedulePolicy.parseCadence(s.cadence));
      assert.equal(
        computeNextRunAt({ kind: "recurring", cronExpr: s.cadence }, s.nowMs),
        SchedulePolicy.computeNextRunAt({ kind: "recurring", cronExpr: s.cadence }, s.nowMs),
      );

      // Token estimation single source of truth
      const singleTokens = estimateTextTokens(s.argText);
      const listTokens = estimateMessageListTokens([{ text: s.argText }]);
      assert.equal(listTokens, singleTokens + 6);

      // Strict z.strictObject attentionItemSchema rejects polluted unknown keys
      const baseItem = {
        id: `attn-${s.nowMs}`,
        topicId: "t-1",
        workerSessionId: "w-1",
        status: "open",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        resolvedAt: null,
      };
      for (const type of [
        "APPROVAL_DISPATCH",
        "NEED_DECISION",
        "READY_FOR_REVIEW",
        "STALLED_OR_ERROR",
      ]) {
        assert.equal(
          attentionItemSchema.safeParse({
            ...baseItem,
            type,
            payload: { summary: s.argText },
          }).success,
          true,
        );
        assert.equal(
          attentionItemSchema.safeParse({
            ...baseItem,
            type,
            payload: { summary: s.argText, unexpectedPollutedKey: true },
          }).success,
          false,
          `strict attentionItemSchema must reject unknown payload key on ${type}`,
        );
      }
    },
  );
}

function verifyScheduleDigestIsolationAndWorkerBinding() {
  runProperty(
    "schedule-digest-isolation-and-worker-binding",
    16,
    (rng, idx) => ({
      suffix: `${idx}-${Math.floor(rng() * 10_000)}`,
      fileBody: `metric=${Math.floor(rng() * 100_000)}\n`,
    }),
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-sched-a2-"));
      try {
        const wsDir = join(dir, "ws");
        mkdirSync(join(wsDir, ".desk", "memory"), { recursive: true });
        writeFileSync(join(wsDir, ".gitignore"), "ignored.log\n", "utf8");
        writeFileSync(join(wsDir, "ignored.log"), "init\n", "utf8");
        writeFileSync(join(wsDir, "app.txt"), "baseline\n", "utf8");

        const db = openDatabase(join(dir, "sched.sqlite"));
        const store = new DeskStore(db);
        store.ensureSecretarySession();
        const topic = store.createTopic({
          title: `Patrol-${s.suffix}`,
          workspacePath: wsDir,
          autoDispatch: true,
        });
        const otherWorker = store.createWorkerSession({
          topicId: topic.id,
          name: "OtherWorker",
        });
        const sched = store.createSchedule({
          topicId: topic.id,
          workerSessionId: null,
          kind: "recurring",
          cronExpr: "every:1h",
          taskPrompt: `巡检-${s.suffix}`,
        });

        // 1st evaluation binds a patrol worker
        const d1 = buildScheduleDigestInput(store, sched);
        const eval1 = evaluateSchedule(store, { scheduleId: sched.id, digestInput: d1 });
        assert.equal(eval1.executed, true);
        assert.equal(eval1.changed, true);
        assert(eval1.workerSessionId);
        const boundId = eval1.workerSessionId;
        const boundSched = store.getSchedule(sched.id);
        assert.equal(boundSched?.workerSessionId, boundId);

        // Bound patrol worker's own receipt + agent_inferred memory + ignored/mirror files must NOT change digest
        store.saveWorkerReceipt(
          boundId,
          { status: "done", summary: `patrol done ${s.suffix}` },
          "done",
        );
        store.memory.recordExperience({
          topicId: topic.id,
          summary: `Auto exp ${s.suffix}`,
          detail: "compacted from patrol",
          keywords: "patrol",
        });
        writeFileSync(join(wsDir, "ignored.log"), `changed-${s.suffix}\n`, "utf8");
        writeFileSync(join(wsDir, "RULES.md"), `mirror-${s.suffix}\n`, "utf8");
        writeFileSync(join(wsDir, "MEMORY.md"), `mirror-${s.suffix}\n`, "utf8");
        writeFileSync(join(wsDir, ".desk", "memory", "RULES.md"), `desk-${s.suffix}\n`, "utf8");

        const dAfterSelf = buildScheduleDigestInput(store, boundSched);
        assert.equal(
          dAfterSelf,
          d1,
          "own patrol receipt, agent_inferred memory, ignored and mirror files must not pollute digest",
        );

        // Owner memory, other worker receipt, and real business file MUST change digest
        store.memory.createOwner({
          scope: "topic",
          topicId: topic.id,
          kind: "rule",
          summary: `Owner rule ${s.suffix}`,
          detail: "must trigger",
        });
        const dAfterOwner = buildScheduleDigestInput(store, boundSched);
        assert.notEqual(dAfterOwner, d1);

        store.saveWorkerReceipt(
          otherWorker.id,
          { status: "done", summary: `other done ${s.suffix}` },
          "done",
        );
        const dAfterOther = buildScheduleDigestInput(store, boundSched);
        assert.notEqual(dAfterOther, dAfterOwner);

        writeFileSync(join(wsDir, "app.txt"), s.fileBody, "utf8");
        const dAfterFile = buildScheduleDigestInput(store, boundSched);
        assert.notEqual(dAfterFile, dAfterOther);

        // Dismissing the bound worker triggers clean rebind on next fire instead of worker_not_found
        store.dismissCoworker(boundId);
        const evalRebind = evaluateSchedule(store, {
          scheduleId: sched.id,
          digestInput: dAfterFile,
        });
        assert.equal(evalRebind.executed, true);
        assert.equal(evalRebind.changed, true);
        assert(evalRebind.workerSessionId && evalRebind.workerSessionId !== boundId);
        assert.equal(store.getSchedule(sched.id)?.workerSessionId, evalRebind.workerSessionId);

        db.close();
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  );
}

export default async function verifyStatefulDstSimulation() {
  verifySeededStatefulDstLifecycle();
  await verifyFailSafeToolGateAndStrictSchemas();
  verifyScheduleDigestIsolationAndWorkerBinding();
}

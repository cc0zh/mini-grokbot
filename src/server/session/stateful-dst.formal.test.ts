import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { attentionItemSchema, normalizeWorkerAsk } from "../../shared/attention-protocol.js";
import type { RunOwnerKind } from "../../shared/session-protocol.js";
import type { Checkpoint } from "../../shared/workspace-protocol.js";
import { modelTransport, sseText, sseToolCall } from "../http/openai-stream-fixture.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { runProperty } from "../infra/pbt-test-fixture.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "../tools/registry.js";
import { createTopicCapabilityRegistry, type TypedToolHandlerMap } from "../tools/tool-core.js";
import {
  deleteRewindJournal,
  insertCheckpoint,
  prepareCheckpointDiffAssets,
  readCheckpointTreeManifest,
  reconcileWorkspaceJournalsAndStages,
  recordRewindJournal,
} from "../workspace/checkpoints.js";
import {
  applyStagedTreeFs,
  getSnapshotStore,
  prepareManifestTreeStage,
} from "../workspace/snapshots.js";
import { scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { dispatchWorker } from "./desk-operations.js";
import { createAgentTurnDriver } from "./session-driver.js";
import { createSessionRuntime } from "./session-runtime.js";
import { SkillSessionManager } from "./session-skills.js";
import { createSessionStore, type SessionStore } from "./session-store.js";
import type { AgentTurnExecutionRequest } from "./session-types.js";
import { steerWorkerOp } from "./worker-lifecycle.js";

const IS_FORMAL_FULL = process.env.FORMAL_FULL === "1";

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

interface PendingTurn {
  readonly threadId: string;
  readonly sessionKind: "secretary" | "coworker";
  readonly runId: string;
  readonly epoch: number;
  readonly ownerKind: RunOwnerKind;
  readonly started: Promise<void>;
  finish(outcome: DstOutcomeKind): Promise<void>;
  readonly fence: EpochFenceToken;
  readonly toolHandlers: TypedToolHandlerMap;
  readonly onExecStart?: (() => void) | undefined;
  readonly onExecEnd?: (() => void) | undefined;
  readonly signal: AbortSignal;
  execDepth: number;
}

function holdModelTurn(
  request: AgentTurnExecutionRequest,
  store: SessionStore,
  clock: ReturnType<typeof createDeterministicVirtualClock>,
  steerable: boolean,
) {
  const { runId, threadId, toolSpec, signal, setSteerHandler, ...rest } = request;
  const active = store.getActiveRunInfo(threadId);
  assert(active && active.id === runId);
  const epoch = store.mailbox.getThreadEpoch(threadId);
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let release!: (kind: DstOutcomeKind) => void;
  const held = new Promise<DstOutcomeKind>((resolve) => {
    release = resolve;
  });
  const driver = createAgentTurnDriver({
    clock,
    env: {
      OPENAI_MODEL: "dst",
      OPENAI_BASE_URL: "https://model.invalid/v1",
      OPENAI_API_KEY: "offline",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
    },
    tools: ALL_DEFINED_TOOLS,
    capabilityRegistry: createTopicCapabilityRegistry(
      store.getTopicCapabilityPackIds.bind(store),
      ALL_TOOL_POLICY_VIEW,
    ),
    llmFetch: modelTransport(async ({ secretary, results }) => {
      ready();
      const outcome = await held;
      if (!secretary && outcome === "error") {
        return Response.json({ error: { message: "invalid input" } }, { status: 400 });
      }
      if (!secretary && outcome === "waiting_user" && !results.length) {
        return sseToolCall("ask", {
          question: "请选择方案 A 或 B",
          options: ["A", "B"],
          must_ask_human: true,
        });
      }
      return sseText(`reply-${runId}`);
    }),
  });
  const result = driver.executeTurn({
    ...rest,
    runId,
    threadId,
    toolSpec,
    signal,
    ...(steerable && setSteerHandler ? { setSteerHandler } : {}),
  });
  const turn: PendingTurn = {
    threadId,
    runId,
    epoch,
    signal,
    ownerKind: active.ownerKind,
    sessionKind: toolSpec.plane === "control" ? "secretary" : "coworker",
    fence: mintEpochFenceToken(threadId, epoch),
    toolHandlers: toolSpec.toolHandlers,
    onExecStart: toolSpec.plane === "data" ? toolSpec.onExecStart : undefined,
    onExecEnd: toolSpec.plane === "data" ? toolSpec.onExecEnd : undefined,
    execDepth: 0,
    started: Promise.race([
      started,
      result.then(() => {
        throw new Error("Driver never requested a model response");
      }),
    ]),
    async finish(kind) {
      release(kind);
      await result;
    },
  };
  return { turn, result };
}

function assertStepSafetyInvariants(params: {
  db: SqliteDatabase;
  store: SessionStore;
  wsDir: string;
  trackedThreads: Set<string>;
  maxEpochSeen: Map<string, number>;
  zombieFibers: PendingTurn[];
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
        const db = openDatabase(IS_FORMAL_FULL ? join(dir, "dst.sqlite") : ":memory:");
        try {
          const wsDir = join(dir, "ws");
          mkdirSync(wsDir, { recursive: true });
          const store = createSessionStore(db);
          store.ensureSecretarySession();

          const liveHandles = new LiveHandleRegistry();
          const events = new DeskEventBus();
          const ctx = { store, liveHandles, emitUpdate: events.emitUpdate };

          const topicAuto = store.createTopic({
            title: "DST-Auto",
            workspacePath: wsDir,
            autoDispatch: true,
          });
          const topicGated = store.createTopic({
            title: "DST-Gated",
            autoDispatch: false,
          });

          const clock = createDeterministicVirtualClock(0, Date.now() + 60_000);
          let virtualNowMs = clock.nowMs();
          const trackedThreads = new Set<string>(["secretary"]);
          const maxEpochSeen = new Map<string, number>([
            ["secretary", store.mailbox.getThreadEpoch("secretary")],
          ]);
          const inFlightFibers: PendingTurn[] = [];
          const zombieFibers: PendingTurn[] = [];
          const tasks: Array<() => void> = [];
          const delegated: Promise<void>[] = [];
          let steerable = true;
          const boot = () =>
            createSessionRuntime({
              store,
              events,
              liveHandles,
              clock,
              snapshots: getSnapshotStore(db),
              skillSessions: new SkillSessionManager({
                globalSkillsDir: null,
                builtinSkillsDir: null,
              }),
              defaultWorkspacesDir: dir,
              defer: (task) => tasks.push(task),
              driver: {
                executeTurn(request) {
                  const { turn, result } = holdModelTurn(request, store, clock, steerable);
                  trackedThreads.add(turn.threadId);
                  inFlightFibers.push(turn);
                  return result;
                },
              },
              env: {
                DESK_TASK_STALL_MS: "30000",
                DESK_WATCHDOG_POLL_MS: "5000",
                DESK_WORKER_IDLE_MS: "3600000",
                DESK_WORKER_HARD_TIMEOUT_MS: "3600000",
              },
            });
          let runtime = boot();
          try {
            const recordedSubmissions: Array<{
              threadId: string;
              submissionId: string;
              messageId: string;
              text: string;
            }> = [];
            const checkpoints: Array<{ cp: Checkpoint; snapshot: Map<string, string> }> = [];
            const expectedWorkspaceFiles = new Map<string, string>();
            const pendingCrashRewind: { active: boolean; targetFiles: Map<string, string> | null } =
              {
                active: false,
                targetFiles: null,
              };

            writeFileSync(join(wsDir, "seed.txt"), "baseline-v0", "utf8");
            expectedWorkspaceFiles.set("seed.txt", "baseline-v0");
            const initCp = insertCheckpoint(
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

            // Drive only the engine's deferred tasks and the model transport. Admission,
            // settlement, epoch changes and mailbox claims all belong to the runtime.
            async function flush() {
              for (let pass = 0; pass < 50; pass++) {
                for (const task of tasks.splice(0)) task();
                await Promise.all(inFlightFibers.map((turn) => turn.started));
                for (const turn of [...inFlightFibers]) {
                  if (store.mailbox.isFenceCurrent(turn.fence)) continue;
                  inFlightFibers.splice(inFlightFibers.indexOf(turn), 1);
                  zombieFibers.push(turn);
                  await turn.finish("done");
                  assert(
                    !store
                      .listMessages(turn.threadId)
                      .some((m) => m.text === `reply-${turn.runId}`),
                    "late model reply escaped the epoch fence",
                  );
                }
                if (tasks.length === 0) return;
              }
              throw new Error("Deferred turns did not converge");
            }

            async function finish(turn: PendingTurn, outcome: DstOutcomeKind) {
              while (turn.execDepth > 0) {
                turn.onExecEnd?.();
                turn.execDepth--;
              }
              inFlightFibers.splice(inFlightFibers.indexOf(turn), 1);
              await turn.finish(outcome);
              const row = store.listRuns(turn.threadId, 100).find((r) => r.id === turn.runId);
              assert.equal(
                row?.status,
                turn.sessionKind === "coworker" && outcome === "error" ? "failed" : "completed",
              );
              assert.notEqual(liveHandles.get(turn.threadId)?.runId, turn.runId);
            }

            function restart() {
              runtime.shutdown();
              runtime = boot();
              if (pendingCrashRewind.targetFiles) {
                expectedWorkspaceFiles.clear();
                for (const [k, v] of pendingCrashRewind.targetFiles)
                  expectedWorkspaceFiles.set(k, v);
                pendingCrashRewind.active = false;
                pendingCrashRewind.targetFiles = null;
              }
            }

            for (let stepIdx = 0; stepIdx < sample.steps.length; stepIdx += 1) {
              const step = sample.steps[stepIdx];
              if (!step) continue;
              steerable = step.steerable;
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
                    delegated.push(
                      runtime.spawnDelegatedTurn(wid, `task-${step.nonce}`, "secretary"),
                    );
                  }
                  break;
                }

                case "human_signal": {
                  if (recordedSubmissions.length > 0 && step.slot === 0) {
                    const prev = recordedSubmissions[recordedSubmissions.length - 1];
                    if (!prev) break;
                    const replay = await runtime.sendMessage(prev.threadId, {
                      text: prev.text,
                      submissionId: prev.submissionId,
                    });
                    assert.equal(replay.status, 200);
                    assert.equal(replay.data.userMessage.id, prev.messageId);
                    const conflict = await runtime.sendMessage(prev.threadId, {
                      text: `mutated-${prev.text}`,
                      submissionId: prev.submissionId,
                    });
                    assert.deepEqual(conflict, { status: 409, code: "submission_conflict" });
                    break;
                  }

                  const workers = store.listWorkerSessions(topicAuto.id);
                  const chosenWorker = workers[step.slot % Math.max(1, workers.length)];
                  const targetThread = step.alt && chosenWorker ? chosenWorker.id : "secretary";
                  const submissionId = `human-sub-${step.nonce}`;
                  const text = `human-msg-${step.nonce}`;
                  const res = await runtime.sendMessage(targetThread, { text, submissionId });
                  assert.equal(res.status, 200, `human_signal failed: ${JSON.stringify(res)}`);
                  recordedSubmissions.push({
                    threadId: targetThread,
                    submissionId,
                    text,
                    messageId: res.data.userMessage.id,
                  });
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
                        z.toolHandlers.ask?.(
                          normalizeWorkerAsk({
                            question: `ZOMBIE_ASK_${step.nonce}`,
                            must_ask_human: true,
                          }),
                        ),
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
                    const workers = store.listWorkerSessions(topicAuto.id);
                    const dispatch = await z.toolHandlers.dispatch_worker?.({
                      topicId: topicAuto.id,
                      brief: "zombie",
                      prompt: `ZOMBIE_TASK_${step.nonce}`,
                      task: `ZOMBIE_TASK_${step.nonce}`,
                    });
                    // A system callback without a dispatch allowance is rejected before the fence.
                    assert(dispatch && typeof dispatch === "object" && "code" in dispatch);
                    if (z.ownerKind === "system" && dispatch.code === "worker_running") {
                      assert.deepEqual(dispatch, { accepted: false, code: "worker_running" });
                    } else {
                      assert.deepEqual(dispatch, { accepted: false, code: "stale_epoch" });
                    }
                    assert.deepEqual(
                      await z.toolHandlers.stop_worker?.({
                        workerSessionId: workers[0]?.id ?? "absent",
                      }),
                      { accepted: false, code: "stale_epoch" },
                    );
                    assert.deepEqual(store.listWorkerSessions(topicAuto.id), workers);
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
                  const stopped = runtime.stopWorker({ workerId: targetFiber.threadId });
                  if (targetFiber.ownerKind === "human") {
                    assert.equal(stopped.status, 409);
                    if ("code" in stopped) {
                      assert.equal(stopped.code, "worker_human_busy");
                    }
                    assert.equal(targetFiber.signal.aborted, false);
                  } else {
                    assert.equal(stopped.status, 200);
                    assert.equal(targetFiber.signal.aborted, true);
                  }
                  break;
                }

                case "complete_fiber": {
                  if (inFlightFibers.length === 0) break;
                  const idx = step.slot % inFlightFibers.length;
                  const fiber = inFlightFibers[idx];
                  if (fiber) await finish(fiber, step.outcome);
                  break;
                }

                case "checkpoint_and_rewind": {
                  if (pendingCrashRewind.active && pendingCrashRewind.targetFiles) {
                    const rolled = reconcileWorkspaceJournalsAndStages(db, [wsDir]);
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
                  const cp = insertCheckpoint(db, preparedCp);
                  checkpoints.push({ cp, snapshot: new Map(expectedWorkspaceFiles) });

                  if (checkpoints.length >= 2 && step.alt) {
                    const targetEntry = checkpoints[checkpoints.length - 2];
                    if (!targetEntry) break;
                    const beforeRewindManifest = scanWorkspaceManifest(wsDir);
                    const treeRes = readCheckpointTreeManifest(targetEntry.cp, wsDir);
                    const prep = treeRes.ok
                      ? prepareManifestTreeStage({
                          workspacePath: wsDir,
                          targetTree: treeRes.treeManifest,
                          currentManifest: beforeRewindManifest,
                        })
                      : treeRes;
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
                      applyStagedTreeFs(prep.plan);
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
                  clock.advanceByMs(virtualNowMs - clock.nowMs());
                  break;
                }

                case "crash_recover": {
                  restart();
                  break;
                }
              }
              await flush();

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

            if (pendingCrashRewind.active) restart();
            await flush();
            for (let i = 0; i < 100 && inFlightFibers.length; i++) {
              const next = inFlightFibers[0];
              if (next) await finish(next, "done");
              await flush();
            }
            assert.equal(inFlightFibers.length, 0, "mailbox did not drain");
            virtualNowMs += 60_000;
            clock.advanceByMs(virtualNowMs - clock.nowMs());
            await flush();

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
              reconcileWorkspaceJournalsAndStages(db, [wsDir]),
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
          } finally {
            runtime.shutdown();
            await Promise.all(inFlightFibers.map((turn) => turn.finish("done")));
            await Promise.all(delegated);
          }
        } finally {
          db.close();
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      },
      shrinkCommandSequence,
    );
  }, 60_000);
});

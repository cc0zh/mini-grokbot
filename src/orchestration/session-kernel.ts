import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  type DeskQueuedUpdate,
  type DeskSendMessageBody,
  type DeskSendMessageResponse,
  workerReceiptSchema,
} from "../contracts/index.js";
import { DispatchPolicy, LivenessPolicy } from "../governance/execution-policies.js";
import { rollForwardRewindJournals } from "../state/checkpoints.js";
import { bumpThreadEpoch, pendingUserQueue } from "../state/runtime-state.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
  parsePositiveIntEnv,
} from "./desk-types.js";
import { RunWatchdog } from "./run-watchdog.js";
import {
  type AdmittedHumanTurn,
  type DeliverSignalOptions,
  type DeliverSignalResult,
  deliverSignal as mailboxDeliverSignal,
} from "./session-mailbox.js";
import {
  buildSituationSnapshotWithContext,
  drainCallbackQueueWithSlots,
  runSecretaryTurnWithSlots,
  type SecretaryRunRequest,
} from "./session-secretary-ops.js";
import {
  executeWorkerTurnWithSlots,
  runWorkerInBackgroundWithSlots,
  runWorkerLifecycleTurn,
  type WorkerTurnOutcome,
  type WorkerTurnRequest,
} from "./session-worker-runner.js";

export type { SecretaryRunRequest, WorkerTurnOutcome, WorkerTurnRequest };

function createForegroundWorkerWatchdog(params: {
  ctx: DeskRuntimeContext;
  threadId: string;
  runId: string;
  epoch: number;
  topicId: string;
  controller: AbortController;
  startedAtMs: number;
  chainStartedAtMs: number;
}): RunWatchdog {
  const { ctx, threadId, runId, epoch, topicId, controller } = params;
  const watchdog = new RunWatchdog(
    params.startedAtMs,
    params.chainStartedAtMs,
    (cause) => {
      if (ctx.isClosed() || controller.signal.aborted) return;
      const activeInfo = ctx.store.transaction(() => ctx.store.getActiveRunInfo(threadId), "BEGIN");
      if ((activeInfo?.activeExecCount ?? 0) > 0 && cause === "idle_tool") {
        watchdog.setIdle("idle_tool");
        return;
      }
      controller.abort(new Error(`watchdog_timeout:${cause}`));
      const fenced = ctx.store.fencedTransaction(threadId, epoch, () => {
        bumpThreadEpoch(ctx.db, threadId);
        ctx.store.failDeskRun(threadId, runId, "timeout");
        recordWorkerReceipt(
          ctx.store,
          threadId,
          { status: "stalled", summary: "前台交互任务超时中止。", blocker: `watchdog_${cause}` },
          { emitAttention: false },
        );
      });
      if (!fenced.committed) return;
      ctx.emitStreamEvent("desk.run_finished", {
        threadId,
        runId,
        role: "worker",
        topicId,
        status: "stalled",
        blockedToolAttempts: [],
      });
    },
    ctx.readWatchdogLimits(),
  );
  return watchdog;
}

function handleForegroundTurnError(
  ctx: DeskRuntimeContext,
  admitted: AdmittedHumanTurn,
  aborted: boolean,
  preferredTopicId?: string,
): void {
  const { threadId, runId, epoch, sessionKind } = admitted;
  if (!ctx.isClosed()) {
    ctx.store.fencedTransaction(threadId, epoch, () => {
      bumpThreadEpoch(ctx.db, threadId);
      ctx.store.failDeskRun(threadId, runId, aborted ? "interrupted" : "internal_error");
    });
  }
  ctx.emitStreamEvent("desk.run_finished", {
    threadId,
    runId,
    role: sessionKind,
    topicId: admitted.topic?.id ?? preferredTopicId ?? null,
    status: aborted ? "interrupted" : "error",
    blockedToolAttempts: [],
  });
  ctx.emitUpdate("message_committed", {
    threadId,
    ...(admitted.topic ? { topicId: admitted.topic.id, workerSessionId: threadId } : {}),
  });
}

export function createSessionKernel(ctx: DeskRuntimeContext) {
  const maxLlmTurns = parsePositiveIntEnv(ctx.env.DESK_MAX_LLM_TURNS) ?? 32;
  const maxToolCalls = parsePositiveIntEnv(ctx.env.DESK_MAX_TOOL_CALLS) ?? 64;

  async function runForegroundTurn(
    admitted: AdmittedHumanTurn,
    inputText: string,
    preferredTopicId?: string,
  ): Promise<void> {
    const { threadId, sessionKind, runId, epoch } = admitted;
    const controller = new AbortController();
    ctx.liveHandles.register({ threadId, runId, epoch, controller });
    try {
      if (sessionKind === "secretary" || sessionKind === "standalone") {
        const out = await runSecretaryTurnWithSlots(ctx, {
          threadId,
          sessionKind,
          runId,
          epoch,
          inputMessage: admitted.inputMessage,
          inputText,
          ...(preferredTopicId ? { preferredTopicId } : {}),
          signal: controller.signal,
          onTextDelta: (delta) =>
            ctx.emitStreamEvent("desk.text_delta", { threadId, runId, role: sessionKind, delta }),
          onToolActivity: (evt) =>
            ctx.emitStreamEvent("desk.tool_activity", {
              threadId,
              runId,
              role: sessionKind,
              topicId: preferredTopicId ?? null,
              ...evt,
            }),
          setSteerHandler: (handler) => ctx.liveHandles.setSteerHandler(threadId, runId, handler),
        });
        ctx.emitStreamEvent("desk.run_finished", {
          threadId,
          runId,
          role: sessionKind,
          topicId: out.workerSession?.topicId ?? out.attentionItem?.topicId ?? null,
          status: controller.signal.aborted ? "interrupted" : "completed",
          blockedToolAttempts: out.blockedToolAttempts,
        });
      } else if (admitted.worker && admitted.topic) {
        const livenessState = LivenessPolicy.createState({
          threadId,
          sessionKind: "worker",
          nowMs: performance.now(),
          limits: { ...ctx.readWatchdogLimits(), maxLlmTurns, maxToolCalls },
        });
        const watchdog = createForegroundWorkerWatchdog({
          ctx,
          threadId,
          runId,
          epoch,
          topicId: admitted.topic.id,
          controller,
          startedAtMs: livenessState.startedAtMs,
          chainStartedAtMs: livenessState.chainStartedAtMs,
        });
        ctx.liveHandles.register({
          threadId,
          runId,
          epoch,
          controller,
          disposeTimer: () => watchdog.dispose(),
        });
        await runWorkerLifecycleTurn(ctx, {
          worker: admitted.worker,
          topic: admitted.topic,
          runId,
          epoch,
          task: inputText,
          isHumanTurn: true,
          controller,
          watchdog,
          livenessState,
          setSteerHandler: (handler) => ctx.liveHandles.setSteerHandler(threadId, runId, handler),
        });
      }
    } catch {
      handleForegroundTurnError(ctx, admitted, controller.signal.aborted, preferredTopicId);
    } finally {
      ctx.liveHandles.release(threadId, runId);
      let chained = false;
      const nextQueued = !ctx.isClosed()
        ? ctx.store.transaction(() => pendingUserQueue.shift(ctx.db, threadId))
        : null;
      if (nextQueued) {
        const nextAdmission = ctx.store.transaction(() => {
          const kind = ctx.store.getThreadKind(threadId);
          if (!kind) return null;
          const nextEpoch = bumpThreadEpoch(ctx.db, threadId);
          if (kind === "worker") {
            const worker = ctx.store.updateWorkerState(threadId, "running");
            const topic = worker ? ctx.store.getTopic(worker.topicId) : null;
            if (!worker || !topic) return null;
            const started = ctx.store.startDeskRun({
              threadId,
              botId: DESK_WORKER_BOT_ID,
              submissionId: nextQueued.submissionId,
              userText: nextQueued.text,
              ownerKind: "human",
            });
            return {
              threadId,
              sessionKind: "worker" as const,
              runId: started.runId,
              epoch: nextEpoch,
              inputMessage: started.inputMessage,
              worker,
              topic,
            } satisfies AdmittedHumanTurn;
          }
          const started = ctx.store.startDeskRun({
            threadId,
            botId: DESK_SECRETARY_BOT_ID,
            submissionId: nextQueued.submissionId,
            userText: nextQueued.text,
            ownerKind: "human",
          });
          return {
            threadId,
            sessionKind: kind,
            runId: started.runId,
            epoch: nextEpoch,
            inputMessage: started.inputMessage,
          } satisfies AdmittedHumanTurn;
        });
        if (nextAdmission) {
          chained = true;
          ctx.emitUpdate("message_committed", {
            threadId,
            ...(nextAdmission.topic
              ? { topicId: nextAdmission.topic.id, workerSessionId: threadId }
              : {}),
          });
          ctx.emitStreamEvent("desk.run_started", {
            threadId,
            runId: nextAdmission.runId,
            role: nextAdmission.sessionKind,
            topicId: nextAdmission.topic?.id ?? nextQueued.topicId ?? null,
          });
          setImmediate(() =>
            ctx.runGuarded("queued_foreground_submission", () =>
              runForegroundTurn(nextAdmission, nextQueued.text, nextQueued.topicId),
            ),
          );
        }
      }
      if (!chained) {
        const profile = DispatchPolicy.resolveRoleProfile(sessionKind);
        if (profile.triggersCallbackDrainAfterTurn) {
          ctx.scheduleCallbackDrain();
        }
      }
    }
  }

  async function sendMessage(
    threadId: string,
    body: DeskSendMessageBody,
  ): Promise<
    | { status: 200; data: DeskSendMessageResponse }
    | { status: 404; code: "thread_not_found" }
    | { status: 409; code: "thread_busy" | "submission_conflict" }
  > {
    const res = mailboxDeliverSignal(ctx, threadId, body.text, "human", {
      submissionId: body.submissionId,
      ...(body.topicId ? { topicId: body.topicId } : {}),
      ...(body.mode ? { mode: body.mode } : {}),
      onAdmittedHumanTurn: (admitted) => {
        ctx.emitUpdate("message_committed", {
          threadId,
          ...(admitted.worker
            ? { topicId: admitted.worker.topicId, workerSessionId: admitted.worker.id }
            : {}),
        });
        if (admitted.sessionKind === "worker" && admitted.topic) {
          ctx.emitUpdate("worker_updated", {
            topicId: admitted.topic.id,
            threadId,
            workerSessionId: threadId,
          });
        }
        ctx.emitStreamEvent("desk.run_started", {
          threadId,
          runId: admitted.runId,
          role: admitted.sessionKind,
          topicId: admitted.topic?.id ?? body.topicId ?? null,
        });
        setImmediate(() =>
          ctx.runGuarded("foreground_submission", () =>
            runForegroundTurn(admitted, body.text, body.topicId),
          ),
        );
      },
    });
    if (!res.ok) {
      if (res.status === 404) return { status: 404, code: "thread_not_found" };
      if (res.code === "submission_conflict") {
        return { status: 409, code: res.code };
      }
      return { status: 409, code: "thread_busy" };
    }
    return { status: 200, data: res.response };
  }

  return {
    deliverSignal: (
      threadId: string,
      text: string,
      source: "human" | "secretary",
      signalOpts?: DeliverSignalOptions,
    ): DeliverSignalResult => mailboxDeliverSignal(ctx, threadId, text, source, signalOpts),
    buildSituationSnapshot: () => buildSituationSnapshotWithContext(ctx),
    drainCallbackQueue: () => drainCallbackQueueWithSlots(ctx),
    runSecretaryTurn: (req: SecretaryRunRequest) => runSecretaryTurnWithSlots(ctx, req),
    executeWorkerTurn: (req: WorkerTurnRequest) => executeWorkerTurnWithSlots(ctx, req),
    runWorkerInBackground: (workerSessionId: string, task: string) =>
      runWorkerInBackgroundWithSlots(ctx, workerSessionId, task),
    sendMessage,
    runForegroundTurn,
  };
}

export type SessionKernel = ReturnType<typeof createSessionKernel>;

function cleanupOrphanRewindStages(workspaces: readonly (string | null)[]): void {
  for (const ws of workspaces) {
    if (!ws) continue;
    const deskDir = path.join(ws, ".desk");
    if (!existsSync(deskDir)) continue;
    try {
      for (const entry of readdirSync(deskDir)) {
        if (entry.startsWith(".rewind_stage_")) {
          rmSync(path.join(deskDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort cleanup of orphaned staging directories
    }
  }
}

export function reconcileOrphansOnStartupOp(ctx: DeskRuntimeContext): void {
  const orphanUpdates: DeskQueuedUpdate[] = [];
  let workspacePaths: Array<string | null> = [];
  ctx.store.transaction(() => {
    ctx.store.failOrphanSecretaryRuns();
    pendingUserQueue.clear(ctx.db);
    workspacePaths = ctx.store.listTopics().map((t) => t.workspacePath);
    const orphans = ctx.store.listOrphanRunningWorkers();
    if (orphans.length === 0) return;
    ctx.ensureSystemBots();
    for (const orphan of orphans) {
      bumpThreadEpoch(ctx.db, orphan.worker.id);
      ctx.store.failAllRunningRuns(orphan.worker.id, "interrupted");
      const summary = `服务重启导致「${orphan.topicTitle}」后台任务中断，已安全收口，请确认是否重派。`;
      const receipt = workerReceiptSchema.parse({
        status: "interrupted",
        summary,
        blocker: "restart_interrupted",
      });
      ctx.store.saveWorkerReceipt(orphan.worker.id, receipt, "stalled");
      const existingOpen = ctx.store.findOpenAttentionForWorker(
        orphan.worker.id,
        "STALLED_OR_ERROR",
        "restart_interrupted",
      );
      if (!existingOpen) {
        ctx.store.createAttentionItem({
          type: "STALLED_OR_ERROR",
          topicId: orphan.worker.topicId,
          workerSessionId: orphan.worker.id,
          payload: {
            status: "interrupted",
            summary,
            blocker: "restart_interrupted",
            ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
          },
        });
      }
      orphanUpdates.push({
        kind: "worker_interrupted",
        wakeSecretary: true,
        topicId: orphan.worker.topicId,
        topicTitle: orphan.topicTitle,
        workerSessionId: orphan.worker.id,
        workerName: orphan.worker.name,
        summary,
        blocker: "restart_interrupted",
        retryBudget: 0,
        ...(orphan.lastUserTask ? { originalTask: orphan.lastUserTask } : {}),
        timestamp: new Date().toISOString(),
      });
    }
  });
  rollForwardRewindJournals(ctx.db);
  cleanupOrphanRewindStages(workspacePaths);
  for (const update of orphanUpdates) {
    if (update.workerSessionId) {
      ctx.enqueueDeskUpdate(`worker:${update.workerSessionId}`, update);
    }
  }
}

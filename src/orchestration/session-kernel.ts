import {
  type DeskSendMessageBody,
  type DeskSendMessageResponse,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { RunSessionLoopPort } from "../runtime/session-loop.js";
import { bumpThreadEpoch, shiftPendingUserMessage } from "../state/runtime-state.js";
import { recordWorkerReceipt } from "./desk-actions.js";
import {
  DESK_SECRETARY_BOT_ID,
  DESK_WORKER_BOT_ID,
  type DeskQueuedUpdate,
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
import { createDefaultSessionSlots, type SessionSlots } from "./session-slots.js";
import {
  executeWorkerTurnWithSlots,
  runWorkerInBackgroundWithSlots,
  runWorkerLifecycleTurn,
  type WorkerTurnOutcome,
  type WorkerTurnRequest,
} from "./session-worker-runner.js";

export type { SecretaryRunRequest, WorkerTurnOutcome, WorkerTurnRequest };

export function createSessionKernel(
  ctx: DeskRuntimeContext,
  options?: { slots?: Partial<SessionSlots>; sessionLoop?: RunSessionLoopPort },
) {
  const slots = createDefaultSessionSlots(options?.slots);
  const maxLlmTurns = parsePositiveIntEnv(ctx.env.DESK_MAX_LLM_TURNS) ?? 32;
  const maxToolCalls = parsePositiveIntEnv(ctx.env.DESK_MAX_TOOL_CALLS) ?? 64;
  const sessionLoopPort = options?.sessionLoop ?? ctx.sessionLoop;

  async function runForegroundTurn(
    admitted: AdmittedHumanTurn,
    inputText: string,
    preferredTopicId?: string,
  ): Promise<void> {
    const { threadId, sessionKind, runId, epoch } = admitted;
    const controller = new AbortController();
    try {
      if (sessionKind === "secretary" || sessionKind === "standalone") {
        const out = await runSecretaryTurnWithSlots(ctx, slots, {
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
          setSteerHandler: (handler) => {
            if (handler) ctx.activeSteerHandlers.set(threadId, handler);
            else ctx.activeSteerHandlers.delete(threadId);
          },
        });
        ctx.emitStreamEvent("desk.run_finished", {
          threadId,
          runId,
          role: sessionKind,
          topicId: out.workerSession?.topicId ?? out.attentionItem?.topicId ?? null,
          status: "completed",
          blockedToolAttempts: out.blockedToolAttempts,
        });
      } else if (admitted.worker && admitted.topic) {
        const livenessState = slots.liveness.createState({
          threadId,
          sessionKind: "worker",
          limits: { ...ctx.readWatchdogLimits(), maxLlmTurns, maxToolCalls },
        });
        const watchdog = new RunWatchdog(
          livenessState.startedAtMs,
          livenessState.chainStartedAtMs,
          (cause) => {
            if (ctx.isClosed() || controller.signal.aborted) return;
            controller.abort(new Error(`watchdog_timeout:${cause}`));
            const fenced = ctx.store.fencedTransaction(threadId, epoch, () => {
              bumpThreadEpoch(ctx.db, threadId);
              ctx.store.failDeskRun(threadId, runId, "timeout");
              recordWorkerReceipt(
                ctx.store,
                threadId,
                {
                  status: "stalled",
                  summary: "前台交互任务超时中止。",
                  blocker: `watchdog_${cause}`,
                },
                { emitAttention: false },
              );
            });
            if (!fenced.committed) return;
            ctx.emitStreamEvent("desk.run_finished", {
              threadId,
              runId,
              role: "worker",
              topicId: admitted.topic?.id ?? null,
              status: "stalled",
              blockedToolAttempts: [],
            });
          },
          ctx.readWatchdogLimits(),
        );
        await runWorkerLifecycleTurn(ctx, slots, {
          worker: admitted.worker,
          topic: admitted.topic,
          runId,
          epoch,
          task: inputText,
          isHumanTurn: true,
          controller,
          watchdog,
          livenessState,
          setSteerHandler: (handler) => {
            if (handler) ctx.activeSteerHandlers.set(threadId, handler);
            else ctx.activeSteerHandlers.delete(threadId);
          },
        });
      }
    } catch {
      if (!ctx.isClosed()) {
        ctx.store.fencedTransaction(threadId, epoch, () => {
          bumpThreadEpoch(ctx.db, threadId);
          ctx.store.failDeskRun(threadId, runId, "internal_error");
        });
      }
      ctx.emitStreamEvent("desk.run_finished", {
        threadId,
        runId,
        role: sessionKind,
        topicId: admitted.topic?.id ?? preferredTopicId ?? null,
        status: "error",
        blockedToolAttempts: [],
      });
      ctx.emitUpdate("message_committed", {
        threadId,
        ...(admitted.topic ? { topicId: admitted.topic.id, workerSessionId: threadId } : {}),
      });
    } finally {
      ctx.activeSteerHandlers.delete(threadId);
      ctx.activeHumanTurns?.delete(threadId);
      let chained = false;
      const nextQueued = !ctx.isClosed()
        ? ctx.store.transaction(() => shiftPendingUserMessage(ctx.db, threadId))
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
              reuseLatestUserMessage: true,
            });
            return {
              threadId,
              sessionKind: "worker" as const,
              runId: started.runId,
              epoch: nextEpoch,
              inputMessage: nextQueued.message,
              worker,
              topic,
            } satisfies AdmittedHumanTurn;
          }
          const started = ctx.store.startDeskRun({
            threadId,
            botId: DESK_SECRETARY_BOT_ID,
            submissionId: nextQueued.submissionId,
            userText: nextQueued.text,
            reuseLatestUserMessage: true,
          });
          return {
            threadId,
            sessionKind: kind,
            runId: started.runId,
            epoch: nextEpoch,
            inputMessage: nextQueued.message,
          } satisfies AdmittedHumanTurn;
        });
        if (nextAdmission) {
          chained = true;
          if (nextAdmission.sessionKind === "worker") {
            ctx.activeHumanTurns?.add(threadId);
          }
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
        ctx.activeForeground.delete(threadId);
        const profile = slots.roleProfile.resolveProfile(sessionKind);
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
    | { status: 409; code: "thread_busy" | "worker_human_taken_over" | "submission_conflict" }
  > {
    const res = mailboxDeliverSignal(ctx, threadId, body.text, "human", {
      submissionId: body.submissionId,
      ...(body.topicId ? { topicId: body.topicId } : {}),
      ...(body.mode ? { mode: body.mode } : {}),
      onAdmittedHumanTurn: (admitted) => {
        ctx.activeForeground.add(threadId);
        if (admitted.sessionKind === "worker") {
          ctx.activeHumanTurns?.add(threadId);
        }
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
      if (res.code === "worker_human_taken_over" || res.code === "submission_conflict") {
        return { status: 409, code: res.code };
      }
      return { status: 409, code: "thread_busy" };
    }
    return { status: 200, data: res.response };
  }

  return {
    slots,
    hasSessionLoopPort: Boolean(sessionLoopPort),
    deliverSignal: (
      threadId: string,
      text: string,
      source: "human" | "secretary",
      signalOpts?: DeliverSignalOptions,
    ): DeliverSignalResult => mailboxDeliverSignal(ctx, threadId, text, source, signalOpts),
    buildSituationSnapshot: () => buildSituationSnapshotWithContext(ctx),
    drainCallbackQueue: () => drainCallbackQueueWithSlots(ctx, slots),
    runSecretaryTurn: (req: SecretaryRunRequest) => runSecretaryTurnWithSlots(ctx, slots, req),
    executeWorkerTurn: (req: WorkerTurnRequest) => executeWorkerTurnWithSlots(ctx, slots, req),
    runWorkerInBackground: (workerSessionId: string, task: string) =>
      runWorkerInBackgroundWithSlots(ctx, slots, workerSessionId, task),
    sendMessage,
    runForegroundTurn,
  };
}

export type SessionKernel = ReturnType<typeof createSessionKernel>;

export function reconcileOrphansOnStartupOp(ctx: DeskRuntimeContext): void {
  const orphanUpdates: DeskQueuedUpdate[] = [];
  ctx.store.transaction(() => {
    ctx.store.failOrphanSecretaryRuns();
    const orphans = ctx.store.listOrphanRunningWorkers();
    if (orphans.length === 0) return;
    ctx.ensureSystemBots();
    for (const orphan of orphans) {
      bumpThreadEpoch(ctx.db, orphan.worker.id);
      ctx.store.failAllRunningRuns(orphan.worker.id, "interrupted");
      if (orphan.worker.workerState === "human_taken_over") continue;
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
  for (const update of orphanUpdates) {
    if (update.workerSessionId) {
      ctx.enqueueDeskUpdate(`worker:${update.workerSessionId}`, update);
    }
  }
}

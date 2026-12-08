import {
  type BotMessage,
  type Checkpoint,
  type CheckpointKind,
  type DeskBlockedToolAttempt,
  type Topic,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/index.js";
import {
  createCheckpointFromDiff,
  listRecentCheckpointSummariesForRelay,
} from "../state/checkpoints.js";
import { adjustTaskActiveExecCount, getTaskMeta, updateTaskMeta } from "../state/task-meta.js";
import type { WorkspaceManifestEntry } from "../state/workspace-fs.js";
import {
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
  type DeskToolActivityEvent,
} from "./desk-types.js";

export interface WorkerTurnOutcome {
  assistantMessage: BotMessage | null;
  updatedWorker: WorkerSession;
  receipt: WorkerReceipt;
  replyText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  decisionOptions?: string[];
}

export function recordTaskCompletionCheckpoint(
  ctx: DeskRuntimeContext,
  input: {
    worker: WorkerSession;
    topic: Topic;
    baselineManifest: Record<string, WorkspaceManifestEntry>;
    receipt: WorkerReceipt;
    task: string;
    replyText: string;
    kind?: CheckpointKind;
  },
): { guardedRunning: boolean; checkpoint: Checkpoint | null } {
  const meta = ctx.store.transaction(() => getTaskMeta(ctx.db, input.worker.id), "BEGIN");
  if ((meta?.activeExecCount ?? 0) > 0) {
    return { guardedRunning: true, checkpoint: null };
  }
  const messages = ctx.store.transaction(() => ctx.store.listMessages(input.worker.id), "BEGIN");
  const checkpoint = ctx.store.transaction(() => {
    const cp = createCheckpointFromDiff(ctx.db, {
      topicId: input.topic.id,
      workspacePath: input.topic.workspacePath,
      baselineManifest: input.baselineManifest,
      taskId: input.worker.id,
      parentSessionId: meta?.originSessionId ?? input.worker.parentThreadId,
      originMessageId: meta?.originMessageId ?? null,
      stage: meta?.stage ?? input.topic.stages[0] ?? null,
      kind: input.kind ?? "task_complete",
      intentSummary: input.receipt.summary,
      decisionNotes: input.replyText.slice(0, 600),
      transcript: {
        task: input.task,
        replyText: input.replyText,
        messages,
      },
    });
    updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
      checkpointId: cp.id,
      markDone: true,
    });
    return cp;
  });
  ctx.emitUpdate("checkpoint_updated", {
    topicId: input.topic.id,
    threadId: input.worker.id,
    workerSessionId: input.worker.id,
  });
  return { guardedRunning: false, checkpoint };
}

export async function executeWorkerTurnOp(
  ctx: DeskRuntimeContext,
  worker: WorkerSession,
  topic: Topic,
  runId: string,
  task: string,
  signal: AbortSignal,
  isHumanTakeover: boolean,
  onProgress?: (cause: "model" | "text" | "tool") => void,
  onTextDelta?: (delta: string) => void,
  onToolActivity?: (evt: DeskToolActivityEvent) => void,
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void,
): Promise<WorkerTurnOutcome> {
  const workerHistory = ctx.store.transaction(() => {
    const msgs = ctx.store.listMessages(worker.id);
    const last = msgs.at(-1);
    if (last && last.author === "user" && last.text === task) {
      return msgs.slice(0, -1);
    }
    return msgs;
  }, "BEGIN");
  const recentCheckpoints = ctx.store.transaction(
    () => listRecentCheckpointSummariesForRelay(ctx.db, topic.id, 5),
    "BEGIN",
  );

  const turnOut = await ctx.runner.runWorkerTurn({
    runId,
    threadId: worker.id,
    topic,
    worker,
    inputText: task,
    history: workerHistory,
    ...(recentCheckpoints.length > 0 ? { recentCheckpoints } : {}),
    signal,
    isHumanTakeover,
    ...(onProgress ? { onProgress } : {}),
    ...(onTextDelta ? { onTextDelta } : {}),
    ...(onToolActivity ? { onToolActivity } : {}),
    ...(setSteerHandler ? { setSteerHandler } : {}),
    updateTaskProgress: (patch) => {
      const updated = ctx.store.transaction(() =>
        updateTaskMeta(ctx.db, topic.stages, worker.id, patch),
      );
      if (updated) {
        ctx.emitUpdate("worker_updated", {
          topicId: topic.id,
          threadId: worker.id,
          workerSessionId: worker.id,
        });
      }
      return updated ? { ok: true, taskMeta: updated } : { ok: false, code: "task_not_found" };
    },
    onExecStart: () => {
      ctx.store.transaction(() => adjustTaskActiveExecCount(ctx.db, worker.id, 1));
    },
    onExecEnd: () => {
      ctx.store.transaction(() => adjustTaskActiveExecCount(ctx.db, worker.id, -1));
    },
    readTopicMemory: (targetTopicId) =>
      ctx.store.transaction(
        () => ctx.store.readTopicMemory(worker.topicId, targetTopicId),
        "BEGIN",
      ),
    writeMemory: (content) => {
      const res = ctx.store.transaction(() =>
        ctx.store.writeTopicMemory(worker.topicId, topic.id, content),
      );
      return res.ok ? { accepted: true } : { accepted: false, code: "inactive_run" };
    },
    escalateToSecretary: (args) => {
      const created = ctx.store.transaction(() =>
        ctx.store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: worker.topicId,
          workerSessionId: worker.id,
          payload: {
            kind: "cross_topic_escalation",
            reason: args.reason,
            ...(args.targetTopicHint ? { targetTopicHint: args.targetTopicHint } : {}),
            ...(args.suggestedAction ? { suggestedAction: args.suggestedAction } : {}),
            summary: args.reason,
            needs_user_input: args.suggestedAction ?? args.reason,
          },
        }),
      );
      ctx.emitUpdate("attention_updated", {
        topicId: worker.topicId,
        workerSessionId: worker.id,
        attentionItemId: created.id,
      });
      return { accepted: true, attentionItemId: created.id };
    },
    resolveTargetTopicId: (_toolName, args) => {
      if (!args || typeof args !== "object") return undefined;
      const record = args as Record<string, unknown>;
      if (typeof record.topicId === "string" && record.topicId.length > 0) return record.topicId;
      if (typeof record.topic_id === "string" && record.topic_id.length > 0) {
        return record.topic_id;
      }
      return undefined;
    },
  });

  return ctx.store.transaction(() => {
    const latestWorker = ctx.store.getWorkerSession(worker.id) ?? worker;
    if (!isHumanTakeover && latestWorker.workerState === "human_taken_over") {
      ctx.store.failDeskRun(worker.id, runId, "interrupted");
      return {
        assistantMessage: null,
        updatedWorker: latestWorker,
        receipt: turnOut.receipt,
        replyText: turnOut.replyText,
        blockedToolAttempts: turnOut.blockedToolAttempts,
      };
    }

    const assistantMessage = ctx.store.completeDeskRun({
      threadId: worker.id,
      runId,
      botId: DESK_WORKER_BOT_ID,
      replyText: turnOut.replyText,
    });
    const finalReceipt = workerReceiptSchema.parse(turnOut.receipt);
    const nextState = isHumanTakeover ? "human_taken_over" : latestWorker.workerState;
    const savedWorker =
      ctx.store.saveWorkerReceipt(worker.id, finalReceipt, nextState) ?? latestWorker;
    return {
      assistantMessage,
      updatedWorker: savedWorker,
      receipt: finalReceipt,
      replyText: turnOut.replyText,
      blockedToolAttempts: turnOut.blockedToolAttempts,
      ...(turnOut.decisionOptions ? { decisionOptions: turnOut.decisionOptions } : {}),
    };
  });
}

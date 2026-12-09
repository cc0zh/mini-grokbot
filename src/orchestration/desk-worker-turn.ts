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
  diffManifests,
  listRecentCheckpointSummariesForRelay,
} from "../state/checkpoints.js";
import {
  bindMemoriesToCheckpoint,
  listActiveExperienceIndexForPrompt,
  listActiveRulesForPrompt,
} from "../state/memory.js";
import {
  adjustTaskActiveExecCount,
  getTaskMeta,
  isMessageExcludedByRewind,
  updateTaskMeta,
  validateTaskStage,
} from "../state/task-meta.js";
import {
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../state/workspace-fs.js";
import {
  DESK_WORKER_BOT_ID,
  type DeskRuntimeContext,
  type DeskToolActivityEvent,
} from "./desk-types.js";
import {
  readAgentMemoryOp,
  resolveMemoryTargetTopicId,
  searchAgentMemoryOp,
  syncMirrorsForScope,
  upsertAgentMemoryOp,
} from "./memory-operations.js";

const MAX_WORKER_UPSERTS_PER_RUN = 2;

export interface WorkerTurnOutcome {
  assistantMessage: BotMessage | null;
  updatedWorker: WorkerSession;
  receipt: WorkerReceipt;
  replyText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  decisionOptions?: string[];
  escalated?: boolean;
  createdMemoryIds: string[];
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
    memoryIds?: readonly string[];
  },
): { guardedRunning: boolean; checkpoint: Checkpoint | null } {
  const meta = ctx.store.transaction(() => getTaskMeta(ctx.db, input.worker.id), "BEGIN");
  if ((meta?.activeExecCount ?? 0) > 0) {
    return { guardedRunning: true, checkpoint: null };
  }
  const effectiveKind = input.kind ?? "task_complete";
  if (effectiveKind === "task_complete") {
    const currentManifest = isBoundWorkspaceDir(input.topic.workspacePath)
      ? scanWorkspaceManifest(input.topic.workspacePath)
      : {};
    const changedFiles = diffManifests(input.baselineManifest, currentManifest);
    if (changedFiles.length === 0 && (input.memoryIds?.length ?? 0) === 0) {
      ctx.store.transaction(() =>
        updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
          markDone: true,
          note: input.receipt.summary,
        }),
      );
      return { guardedRunning: false, checkpoint: null };
    }
  }
  const messages = ctx.store.transaction(
    () =>
      ctx.store
        .listMessages(input.worker.id)
        .filter((m) => !isMessageExcludedByRewind(m.id, meta?.rewoundMessageGroups)),
    "BEGIN",
  );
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
    if (input.memoryIds && input.memoryIds.length > 0) {
      bindMemoriesToCheckpoint(ctx.db, input.memoryIds, cp.id);
    }
    updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
      checkpointId: cp.id,
      markDone: true,
      note: input.receipt.summary,
    });
    return cp;
  });
  if (input.memoryIds && input.memoryIds.length > 0) {
    syncMirrorsForScope(ctx, "topic", input.topic.id);
    ctx.emitUpdate("memory_updated", {
      topicId: input.topic.id,
      threadId: input.worker.id,
      workerSessionId: input.worker.id,
    });
  }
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
    const taskMeta = getTaskMeta(ctx.db, worker.id);
    const msgs = ctx.store
      .listMessages(worker.id)
      .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
    const last = msgs.at(-1);
    if (last && last.author === "user" && last.text === task) {
      return msgs.slice(0, -1);
    }
    return msgs;
  }, "BEGIN");
  const { recentCheckpoints, hardRules, memoryIndex } = ctx.store.transaction(() => {
    const rules = listActiveRulesForPrompt(ctx.db, topic.id);
    return {
      recentCheckpoints: listRecentCheckpointSummariesForRelay(ctx.db, topic.id, 5),
      hardRules: {
        global: rules.globalRules,
        topic: rules.topicRules,
      },
      memoryIndex: listActiveExperienceIndexForPrompt(ctx.db, topic.id, 12),
    };
  }, "BEGIN");
  const createdMemoryIds: string[] = [];

  const turnOut = await ctx.runner.runWorkerTurn({
    runId,
    threadId: worker.id,
    topic,
    worker,
    inputText: task,
    history: workerHistory,
    hardRules,
    ...(memoryIndex.length > 0 ? { memoryIndex } : {}),
    ...(recentCheckpoints.length > 0 ? { recentCheckpoints } : {}),
    signal,
    isHumanTakeover,
    ...(onProgress ? { onProgress } : {}),
    ...(onTextDelta ? { onTextDelta } : {}),
    ...(onToolActivity ? { onToolActivity } : {}),
    ...(setSteerHandler ? { setSteerHandler } : {}),
    updateTaskProgress: (patch) => {
      if (patch.stage !== undefined) {
        const stageCheck = validateTaskStage(topic.stages, patch.stage);
        if (!stageCheck.ok) {
          return stageCheck;
        }
      }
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
    memorySearch: (args) =>
      searchAgentMemoryOp(ctx, {
        ...args,
        actorRole: "worker",
        actorTopicId: worker.topicId,
      }),
    memoryRead: (args) =>
      readAgentMemoryOp(ctx, {
        id: args.id,
        actorTopicId: worker.topicId,
      }),
    memoryUpsert: (args) => {
      if (createdMemoryIds.length >= MAX_WORKER_UPSERTS_PER_RUN) {
        return { ok: false, code: "memory_upsert_limit_reached" };
      }
      const res = upsertAgentMemoryOp(ctx, {
        ...args,
        actorRole: "worker",
        actorTopicId: worker.topicId,
      });
      if (res.ok) {
        createdMemoryIds.push(res.item.id);
      }
      return res;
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
    resolveTargetTopicId: (toolName, args) => {
      if (!args || typeof args !== "object") return undefined;
      const record = args as Record<string, unknown>;
      if (toolName === "memory_read" && typeof record.id === "string" && record.id.length > 0) {
        return resolveMemoryTargetTopicId(ctx, record.id);
      }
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
        ...(turnOut.escalated ? { escalated: true } : {}),
        createdMemoryIds,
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
      ...(turnOut.escalated ? { escalated: true } : {}),
      createdMemoryIds,
    };
  });
}

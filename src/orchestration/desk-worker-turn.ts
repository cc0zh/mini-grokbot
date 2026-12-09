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

function sanitizeReceiptField(text: string): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replaceAll("\0", "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length <= 300) return cleaned;
  return `${chars.slice(0, 299).join("")}…`;
}

function mergeEnrichedReceipt(receipt: WorkerReceipt, diffPaths: readonly string[]): WorkerReceipt {
  const mergedFiles = [...new Set([...(receipt.changedFiles ?? []), ...diffPaths])]
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p.length <= 260 && !p.includes("\0"))
    .slice(0, 32);
  const unverified =
    receipt.verification || receipt.unverified
      ? receipt.unverified
      : mergedFiles.length > 0
        ? "未运行项目脚本验证"
        : undefined;
  return workerReceiptSchema.parse({
    status: receipt.status,
    summary: receipt.summary,
    ...(receipt.needs_user_input ? { needs_user_input: receipt.needs_user_input } : {}),
    ...(receipt.blocker ? { blocker: receipt.blocker } : {}),
    ...(mergedFiles.length > 0 ? { changedFiles: mergedFiles } : {}),
    ...(receipt.verification ? { verification: receipt.verification } : {}),
    ...(unverified ? { unverified } : {}),
  });
}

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
): { guardedRunning: boolean; checkpoint: Checkpoint | null; enrichedReceipt: WorkerReceipt } {
  const meta = ctx.store.transaction(() => getTaskMeta(ctx.db, input.worker.id), "BEGIN");
  if ((meta?.activeExecCount ?? 0) > 0) {
    return { guardedRunning: true, checkpoint: null, enrichedReceipt: input.receipt };
  }
  const effectiveKind = input.kind ?? "task_complete";
  const currentManifest = isBoundWorkspaceDir(input.topic.workspacePath)
    ? scanWorkspaceManifest(input.topic.workspacePath)
    : {};
  const siblingActiveCount = ctx.store.transaction(
    () =>
      ctx.store
        .listWorkerSessions(input.topic.id)
        .filter(
          (w) =>
            w.id !== input.worker.id &&
            (w.workerState === "running" ||
              ctx.activeWorkers.has(w.id) ||
              ctx.activeForeground.has(w.id)),
        ).length,
    "BEGIN",
  );
  const trackedPaths = new Set(input.receipt.changedFiles ?? []);
  let effectiveCurrentManifest = currentManifest;
  let concurrencyNote = "";
  if (siblingActiveCount > 0) {
    if (trackedPaths.size > 0) {
      const scoped: Record<string, WorkspaceManifestEntry> = { ...input.baselineManifest };
      for (const relPath of trackedPaths) {
        const nextEntry = currentManifest[relPath];
        if (nextEntry) scoped[relPath] = nextEntry;
        else delete scoped[relPath];
      }
      effectiveCurrentManifest = scoped;
    } else if (diffManifests(input.baselineManifest, currentManifest).length > 0) {
      concurrencyNote = `\n[并发写入提示：同主题有 ${siblingActiveCount} 个并行 Worker 正在运行，工作区差异可能包含并发修改]`;
    }
  }
  const changedFiles = diffManifests(input.baselineManifest, effectiveCurrentManifest);
  const enrichedReceipt = mergeEnrichedReceipt(
    input.receipt,
    changedFiles.map((f) => f.path),
  );
  if (effectiveKind === "task_complete") {
    if (changedFiles.length === 0 && (input.memoryIds?.length ?? 0) === 0) {
      ctx.store.transaction(() =>
        updateTaskMeta(ctx.db, input.topic.stages, input.worker.id, {
          markDone: true,
          note: enrichedReceipt.summary,
        }),
      );
      return { guardedRunning: false, checkpoint: null, enrichedReceipt };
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
      currentManifest: effectiveCurrentManifest,
      taskId: input.worker.id,
      parentSessionId: meta?.originSessionId ?? input.worker.parentThreadId,
      originMessageId: meta?.originMessageId ?? null,
      stage: meta?.stage ?? input.topic.stages[0] ?? null,
      kind: input.kind ?? "task_complete",
      intentSummary: enrichedReceipt.summary,
      decisionNotes: `${input.replyText.slice(0, 600)}${concurrencyNote}`,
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
      note: enrichedReceipt.summary,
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
  return { guardedRunning: false, checkpoint, enrichedReceipt };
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
  const observedScripts: string[] = [];
  const wrappedOnToolActivity = (evt: DeskToolActivityEvent) => {
    if (evt.phase === "finished" && evt.toolName === "run_project_script") {
      const label = evt.detail || "script";
      observedScripts.push(`${label}: ${evt.isError ? "failed" : "ok"}`);
    }
    onToolActivity?.(evt);
  };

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
    onToolActivity: wrappedOnToolActivity,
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
    const fallbackVerification =
      !turnOut.receipt.verification && observedScripts.length > 0
        ? sanitizeReceiptField(observedScripts.slice(-4).join("; "))
        : undefined;
    const finalReceipt = workerReceiptSchema.parse({
      ...turnOut.receipt,
      ...(fallbackVerification ? { verification: fallbackVerification } : {}),
    });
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

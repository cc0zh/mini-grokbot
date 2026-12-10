import {
  type AgentTurnExecutionResult,
  type ContextPolicy,
  type ControlPlaneToolHandlers,
  type DataPlaneToolHandlers,
  type DeskQueuedUpdate,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  type EpochFenceToken,
  type MemoryItem,
  type Message,
  mintEpochFenceToken,
  type RunOwnerKind,
  type SessionKind,
  type ToolExecutionCapture,
  type ToolReceiptReplayRow,
  type Topic,
  type TurnPromptContextSpec,
  type TurnToolBindingSpec,
  type WorkerReceipt,
  type WorkerSession,
} from "../contracts/index.js";
import { ReceiptSynthesisPolicy } from "../governance/content-policies.js";
import { DispatchPolicy, type RoleCapabilities } from "../governance/execution-policies.js";
import { snapshotBaselineBlobs } from "../state/checkpoints.js";
import type { StoredParentNoticeItem } from "../state/mailbox-store.js";
import { isMessageExcludedByRewind, validateTaskStage } from "../state/task-meta.js";
import type { WorkspaceManifestEntry } from "../state/workspace-fs.js";
import {
  dispatchWorker,
  getWorkerReceipt,
  isTurnLive,
  listTopicsSummary,
  stopWorkerOp,
  withFencedTurn,
} from "./desk-actions.js";
import { type DeskRuntimeContext, MAX_CALLBACK_AUTO_RETRIES } from "./desk-types.js";
import {
  readAgentMemoryOp,
  recallMemoryForPrompt,
  resolveMemoryTargetTopicId,
  searchAgentMemoryOp,
  upsertAgentMemoryOp,
} from "./memory-operations.js";
import {
  extractAskRelayFromEvidence,
  handleReplyWorkerAskOp,
  handleWorkerAskOp,
  inspectReceiptForActor,
  resolveEffectiveContextPolicy,
  sessionActivityOp,
  sessionReadOp,
  sessionStatsOp,
} from "./receipt-and-ask-ops.js";
import { manageSchedule } from "./schedule-runner.js";
import {
  commitPreparedTaskCompletionInTx,
  type PreparedTaskCompletion,
  prepareTaskCompletionCheckpoint,
} from "./session-checkpoint.js";
import { deliverSignal as mailboxDeliverSignal } from "./session-mailbox.js";

function formatReceiptOneLiner(receipt: WorkerReceipt | null): string | null {
  if (!receipt) return null;
  const parts = [receipt.summary.replace(/\s+/g, " ").trim()];
  if (receipt.changedFiles && receipt.changedFiles.length > 0) {
    const shown = receipt.changedFiles.slice(0, 8).join(", ");
    const suffix = receipt.changedFiles.length > 8 ? ` 等${receipt.changedFiles.length}个` : "";
    parts.push(`变更文件：${shown}${suffix}`);
  }
  if (receipt.verification) parts.push(`验证结果：${receipt.verification}`);
  if (receipt.unverified) parts.push(`未验证项：${receipt.unverified}`);
  return parts.join(" | ");
}

export function buildSituationSnapshotWithContext(ctx: DeskRuntimeContext): DeskSituationSnapshot {
  return ctx.store.transaction(() => {
    const topics = ctx.store.listTopics().filter((t) => !t.archivedAt);
    const openItems = ctx.store.listAttentionItems({ status: "open" });
    return {
      openAttentionCount: openItems.length,
      topics: topics.map((topic) => {
        const workers = ctx.store.listWorkerSessions(topic.id);
        return {
          topicId: topic.id,
          title: topic.title,
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            state: w.workerState,
            latestReceiptOneLiner: formatReceiptOneLiner(w.lastReceipt),
          })),
        };
      }),
    };
  }, "BEGIN");
}

export interface EngineTurnDescriptor {
  readonly threadId: string;
  readonly sessionKind: SessionKind;
  readonly runId: string;
  readonly epoch: number;
  readonly fence?: EpochFenceToken | undefined;
  readonly ownerKind: RunOwnerKind;
  readonly inputText: string;
  readonly inputMessageId: string | null;
  readonly preferredTopicId?: string | undefined;
  readonly isUpdatesTurn?: boolean | undefined;
  readonly allowNoticeRetryDispatch?: boolean | undefined;
  readonly claimedNotices?: readonly StoredParentNoticeItem[] | undefined;
}

export function resolveTurnFence(
  turn: Pick<EngineTurnDescriptor, "threadId" | "epoch" | "fence">,
): EpochFenceToken {
  return turn.fence ?? mintEpochFenceToken(turn.threadId, turn.epoch);
}

export interface PreparedRoleTurn {
  readonly topicId: string | null;
  readonly topicTitle: string | null;
  readonly workerName: string | null;
  readonly parentThreadId: string | null;
  readonly contextPolicy: ContextPolicy;
  readonly history: readonly Message[];
  readonly replayReceipts: readonly ToolReceiptReplayRow[];
  readonly handoffSummary: string | null;
  readonly hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  readonly promptSpec: TurnPromptContextSpec;
  readonly toolSpec: TurnToolBindingSpec;
  onToolActivityHook?(evt: DeskToolActivityEvent): void;
  recordToolReceiptsInTx?(executions: readonly ToolExecutionCapture[]): void;
  commitArtifactsInTx(translated: TranslatedRoleTurn): {
    checkpointId: string | null;
    needsMirrorSync: boolean;
    clearedSupersededCards: boolean;
  };
  readonly internalState: {
    readonly topic: Topic | null;
    readonly worker: WorkerSession | null;
    readonly baselineManifest: Record<string, WorkspaceManifestEntry> | null;
    readonly createdMemoryIds: string[];
    readonly observedScripts: string[];
  };
}

export interface TranslatedRoleTurn {
  readonly replyText: string;
  readonly receipt: WorkerReceipt | null;
  readonly preparedCompletion: PreparedTaskCompletion | null;
  readonly decisionOptions?: readonly string[] | undefined;
  readonly askRelay?: {
    readonly askId: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly receiptIds: readonly string[];
  } | null;
  readonly escalated: boolean;
  readonly childDispatches: ReadonlyArray<{
    readonly workerSessionId: string;
    readonly prompt: string;
  }>;
  readonly createdAttentionId: string | null;
  readonly retryBudget: number;
  readonly effectiveTopicId: string | null;
  readonly staleOrGuardedAbort?: "stale_epoch" | "guarded_running" | undefined;
}

export interface RoleSpec {
  readonly capabilities: RoleCapabilities;
  prepareTurnInput(ctx: DeskRuntimeContext, turn: EngineTurnDescriptor): PreparedRoleTurn;
  translateTurnResult(
    ctx: DeskRuntimeContext,
    turn: EngineTurnDescriptor,
    prepared: PreparedRoleTurn,
    execResult: AgentTurnExecutionResult,
  ): TranslatedRoleTurn;
}

function buildControlPlaneToolHandlers(
  ctx: DeskRuntimeContext,
  turn: EngineTurnDescriptor,
  sessionKind: "secretary" | "standalone",
  actorTopicId: string | null,
): ControlPlaneToolHandlers {
  const turnFence = resolveTurnFence(turn);
  const fence = <T, R>(onCommit: () => T, onStale: R) =>
    withFencedTurn(ctx, turnFence, onCommit, onStale);
  return {
    createTopic: (args) => {
      if (!isTurnLive(ctx, turnFence)) {
        return { ok: false, code: "stale_epoch" };
      }
      return fence(
        () => ({
          ok: true,
          topic: ctx.createTopic({
            title: args.title,
            ...(args.stages ? { stages: args.stages } : {}),
            ...(args.workspacePath ? { workspacePath: args.workspacePath } : {}),
            autoDispatch: args.autoDispatch ?? true,
          }),
        }),
        { ok: false, code: "stale_epoch" },
      );
    },
    dispatchWorker: (args) =>
      fence(
        () => {
          const leaseExp = ctx.store.getTopicFocusLease(args.topicId);
          return dispatchWorker(
            ctx.store,
            {
              topicId: args.topicId,
              ...(args.brief ? { brief: args.brief } : {}),
              ...(args.prompt ? { prompt: args.prompt } : {}),
              task: args.task,
              ...(args.requiresApproval !== undefined
                ? { requiresApproval: args.requiresApproval }
                : {}),
              ...(args.workerSessionId ? { workerSessionId: args.workerSessionId } : {}),
              ...(args.lifecycleMode ? { lifecycleMode: args.lifecycleMode } : {}),
              ...(args.stage ? { stage: args.stage } : {}),
              originSessionId: args.originSessionId ?? turn.threadId,
              ...(args.originMessageId
                ? { originMessageId: args.originMessageId }
                : turn.inputMessageId
                  ? { originMessageId: turn.inputMessageId }
                  : {}),
              originText: args.originText ?? turn.inputText,
              ...(args.extraPayload ? { extraPayload: args.extraPayload } : {}),
              requestedBy: "secretary",
            },
            {
              activeRunThreadIds: ctx.store.listActiveRunThreadIds(),
              activeHumanTurnWorkerIds: ctx.store.listActiveHumanWorkerIds(),
              focusLeaseActive: leaseExp !== null && Date.now() < leaseExp,
            },
          );
        },
        { accepted: false as const, code: "stale_epoch" as const },
      ),
    steerWorker: (args) => {
      const res = fence(
        () => mailboxDeliverSignal(ctx, args.workerSessionId, args.instruction, "control_plane"),
        null,
      );
      if (!res) return { ok: false, accepted: false, code: "stale_epoch" };
      return res.ok
        ? {
            ok: true,
            accepted: true,
            delivered: res.delivered,
            workerSessionId: res.workerSessionId ?? args.workerSessionId,
            workerState: res.workerState ?? "running",
          }
        : { ok: false, accepted: false, code: res.code };
    },
    stopWorker: (args) => {
      const stopped = fence(() => stopWorkerOp(ctx, args.workerSessionId), null);
      if (!stopped) return { accepted: false, code: "stale_epoch" };
      return stopped.status === 200
        ? {
            accepted: true,
            workerSessionId: stopped.workerSession.id,
            workerState: "paused" as const,
          }
        : { accepted: false, code: stopped.code };
    },
    getWorkerReceipt: (args) => getWorkerReceipt(ctx.store, args.workerSessionId),
    sessionStats: (args) => sessionStatsOp(ctx, args.threadId),
    sessionActivity: (args) => sessionActivityOp(ctx, args.threadId, args.limit),
    sessionRead: (args) => sessionReadOp(ctx, args),
    inspectReceipt: (args) =>
      inspectReceiptForActor(ctx, {
        actorRole: sessionKind,
        actorThreadId: turn.threadId,
        actorTopicId,
        input: args,
      }),
    replyWorkerAsk: (args) => handleReplyWorkerAskOp(ctx, { fence: turnFence, input: args }),
    manageSchedule: (args) => {
      if (args.action === "list") {
        return manageSchedule(ctx.store, {
          action: "list",
          ...(args.topicId ? { topicId: args.topicId } : {}),
        });
      }
      if (args.action === "create") {
        if (!args.topicId || !args.kind || !args.taskPrompt) {
          return { ok: false, code: "invalid_request" };
        }
        const topicId = args.topicId;
        const kind = args.kind;
        const taskPrompt = args.taskPrompt;
        return fence(
          () =>
            manageSchedule(ctx.store, {
              action: "create",
              topicId,
              kind,
              taskPrompt,
              ...(args.cronExpr ? { cronExpr: args.cronExpr } : {}),
              ...(args.runAt ? { runAt: args.runAt } : {}),
            }),
          { ok: false, code: "stale_epoch" },
        );
      }
      if (!args.scheduleId) return { ok: false, code: "invalid_request" };
      const action = args.action;
      const scheduleId = args.scheduleId;
      return fence(() => manageSchedule(ctx.store, { action, scheduleId }), {
        ok: false,
        code: "stale_epoch",
      });
    },
    listTopics: () => listTopicsSummary(ctx.store),
    memorySearch: (args) =>
      searchAgentMemoryOp(ctx, {
        ...args,
        actorRole: sessionKind,
        ...(actorTopicId ? { actorTopicId } : {}),
      }),
    memoryUpsert: (args) =>
      upsertAgentMemoryOp(ctx, {
        ...args,
        actorRole: sessionKind,
        ...(actorTopicId ? { actorTopicId } : {}),
        originMessageId: turn.inputMessageId,
        fence: turnFence,
      }),
  };
}

function buildDataPlaneToolHandlers(
  ctx: DeskRuntimeContext,
  turn: EngineTurnDescriptor,
  worker: WorkerSession,
  topic: Topic,
  parentThreadId: string | null,
  maxMemoryUpsertsPerTurn: number,
  createdMemoryIds: string[],
): DataPlaneToolHandlers {
  const workerFence = mintEpochFenceToken(worker.id, turn.epoch);
  let activeFencedExecs = 0;
  return {
    updateTaskProgress: (patch) => {
      if (patch.stage !== undefined) {
        const stageCheck = validateTaskStage(topic.stages, patch.stage);
        if (!stageCheck.ok) return stageCheck;
      }
      return withFencedTurn(
        ctx,
        workerFence,
        () => {
          const updated = ctx.store.tasks.update(topic.stages, worker.id, patch);
          return updated
            ? ({ ok: true, taskMeta: updated } as const)
            : ({ ok: false, code: "task_not_found" } as const);
        },
        { ok: false, code: "stale_epoch" } as const,
        (res) => {
          if (res.ok) {
            ctx.emitUpdate("worker_updated", {
              topicId: topic.id,
              threadId: worker.id,
              workerSessionId: worker.id,
            });
          }
        },
      );
    },
    onExecStart: () => {
      const fenced = ctx.store.fencedTransaction(workerFence, () => {
        ctx.store.adjustRunActiveExecCount(worker.id, turn.runId, 1);
      });
      if (fenced.committed) activeFencedExecs += 1;
    },
    onExecEnd: () => {
      if (activeFencedExecs <= 0) return;
      activeFencedExecs -= 1;
      ctx.store.transaction(() => {
        ctx.store.adjustRunActiveExecCount(worker.id, turn.runId, -1);
      });
    },
    memorySearch: (args) =>
      searchAgentMemoryOp(ctx, { ...args, actorRole: "worker", actorTopicId: worker.topicId }),
    memoryRead: (args) => readAgentMemoryOp(ctx, { id: args.id, actorTopicId: worker.topicId }),
    memoryUpsert: (args) => {
      if (createdMemoryIds.length >= maxMemoryUpsertsPerTurn) {
        return { ok: false, code: "memory_upsert_limit_reached" };
      }
      const res = upsertAgentMemoryOp(ctx, {
        ...args,
        actorRole: "worker",
        actorTopicId: worker.topicId,
        originMessageId: turn.inputMessageId,
        fence: workerFence,
      });
      if (res.ok) createdMemoryIds.push(res.item.id);
      return res;
    },
    inspectReceipt: (args) =>
      inspectReceiptForActor(ctx, {
        actorRole: "worker",
        actorThreadId: worker.id,
        actorTopicId: topic.id,
        input: args,
      }),
    ask: (args) =>
      handleWorkerAskOp(ctx, {
        worker,
        topic,
        parentThreadId,
        fence: workerFence,
        input: args,
      }),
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
  };
}

function createControlPlaneRoleSpec(sessionKind: "secretary" | "standalone"): RoleSpec {
  const capabilities = DispatchPolicy.resolveCapabilities(sessionKind);
  return {
    capabilities,
    prepareTurnInput(ctx, turn) {
      const isUpdatesTurn = Boolean(turn.isUpdatesTurn);
      const loaded = ctx.store.transaction(() => {
        const msgs = ctx.store.sessions
          .listMessagesSinceHandoffBoundary(turn.threadId)
          .filter((msg) => msg.id !== turn.inputMessageId);
        const handoff = ctx.store.sessions.getHandoffContext(turn.threadId);
        const standalone =
          sessionKind === "standalone" ? ctx.store.sessions.getStandalone(turn.threadId) : null;
        const boundTopicId = standalone?.topicId ?? null;
        const focusTopicId = turn.preferredTopicId ?? boundTopicId;
        const recalled = recallMemoryForPrompt(ctx, focusTopicId);
        const boundTopic = boundTopicId ? ctx.store.getTopic(boundTopicId) : null;
        return {
          history: msgs,
          handoffSummary: handoff.handoffSummary,
          hardRules: recalled.hardRules,
          actorTopicId: boundTopicId,
          topicTitle: boundTopic?.title ?? null,
        };
      }, "BEGIN");

      const silentUpdates: DeskQueuedUpdate[] =
        !isUpdatesTurn && sessionKind === "secretary"
          ? ctx.store.transaction(() => ctx.store.mailbox.claimSilentParentNotices(turn.threadId))
          : [];
      const situation = buildSituationSnapshotWithContext(ctx);
      const allowDispatch = !isUpdatesTurn || Boolean(turn.allowNoticeRetryDispatch);

      return {
        topicId: loaded.actorTopicId ?? turn.preferredTopicId ?? null,
        topicTitle: loaded.topicTitle,
        workerName: null,
        parentThreadId: null,
        contextPolicy: capabilities.defaultContextPolicy,
        history: loaded.history,
        replayReceipts: [],
        handoffSummary: loaded.handoffSummary,
        hardRules: loaded.hardRules,
        promptSpec: {
          plane: "control",
          sessionKind,
          actorTopicId: loaded.actorTopicId,
          situation,
          silentUpdates,
          isUpdatesTurn,
          inputText: turn.inputText,
        },
        toolSpec: {
          plane: "control",
          sessionKind,
          actorTopicId: loaded.actorTopicId,
          allowDispatch,
          handlers: buildControlPlaneToolHandlers(ctx, turn, sessionKind, loaded.actorTopicId),
        },
        commitArtifactsInTx: (translated) => {
          let clearedSupersededCards = false;
          if (turn.claimedNotices && turn.claimedNotices.length > 0) {
            for (const item of turn.claimedNotices) {
              ctx.store.mailbox.deleteParentNoticeIfFingerprint(item.id, item.fingerprint);
              if (item.update.workerSessionId) {
                ctx.store.tasks.setUndeliveredCompletion(item.update.workerSessionId, false);
              }
            }
          }
          if (
            isUpdatesTurn &&
            turn.allowNoticeRetryDispatch &&
            translated.childDispatches.length > 0
          ) {
            for (const child of translated.childDispatches) {
              ctx.store.mailbox.setAutoRetryCount(
                child.workerSessionId,
                ctx.store.mailbox.getAutoRetryCount(child.workerSessionId) + 1,
              );
              const cleared = ctx.store.resolveOpenAttentionForWorker(
                child.workerSessionId,
                "STALLED_OR_ERROR",
                "resolved",
              );
              if (cleared > 0) clearedSupersededCards = true;
            }
          }
          return { checkpointId: null, needsMirrorSync: false, clearedSupersededCards };
        },
        internalState: {
          topic: null,
          worker: null,
          baselineManifest: null,
          createdMemoryIds: [],
          observedScripts: [],
        },
      };
    },

    translateTurnResult(ctx, turn, prepared, execResult) {
      const dispatched = execResult.evidence.dispatchedWorkers;
      const baseReply = ReceiptSynthesisPolicy.finalizeControlReply({
        status: execResult.status,
        finalTurnText: execResult.finalTurnText,
        lastAnyTurnText: execResult.lastAnyTurnText,
        errorMessage: execResult.errorMessage,
        dispatchedWorkers: dispatched,
      });

      const dispatchBlocks: string[] = [];
      const childDispatches: Array<{ workerSessionId: string; prompt: string }> = [];
      const seenWorkers = new Set<string>();
      let createdAttentionId: string | null = null;
      let effectiveTopicId: string | null = prepared.topicId;

      for (const d of dispatched) {
        if (d.attentionItemId) {
          createdAttentionId = d.attentionItemId;
          effectiveTopicId = d.topicId;
        }
        if (!d.workerSessionId || d.attentionItemId) continue;
        const targetId = d.workerSessionId;
        const ws = ctx.store.transaction(() => ctx.store.getWorkerSession(targetId), "BEGIN");
        if (ws?.workerState !== "running") continue;
        effectiveTopicId = ws.topicId;
        const topicTitle =
          ctx.store.transaction(() => ctx.store.getTopic(ws.topicId)?.title, "BEGIN") ?? ws.topicId;
        dispatchBlocks.push(
          ctx.driver.formatDeskDispatch({
            topicId: ws.topicId,
            topicTitle,
            workerSessionId: ws.id,
            brief: d.brief ?? d.prompt.slice(0, 30),
            prompt: d.prompt,
          }),
        );
        if (!seenWorkers.has(ws.id)) {
          seenWorkers.add(ws.id);
          childDispatches.push({
            workerSessionId: ws.id,
            prompt: d.prompt || turn.inputText,
          });
        }
      }

      return {
        replyText: dispatchBlocks.length > 0 ? dispatchBlocks.join("\n\n") : baseReply,
        receipt: null,
        preparedCompletion: null,
        escalated: false,
        childDispatches,
        createdAttentionId,
        retryBudget: 0,
        effectiveTopicId,
      };
    },
  };
}

function createDataPlaneRoleSpec(): RoleSpec {
  const capabilities = DispatchPolicy.resolveCapabilities("worker");
  return {
    capabilities,
    prepareTurnInput(ctx, turn) {
      const loaded = ctx.store.transaction(() => {
        const worker = ctx.store.getWorkerSession(turn.threadId);
        if (!worker) throw new Error("worker_not_found");
        const topic = ctx.store.getTopic(worker.topicId);
        if (!topic) throw new Error("topic_not_found");
        const taskMeta = ctx.store.tasks.get(worker.id);
        const rawMsgs = ctx.store.sessions
          .listMessagesSinceHandoffBoundary(worker.id)
          .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
        const last = rawMsgs.at(-1);
        const history =
          last && last.author === "user" && last.text === turn.inputText
            ? rawMsgs.slice(0, -1)
            : rawMsgs;
        const handoff = ctx.store.sessions.getHandoffContext(worker.id);
        const recentCheckpoints = ctx.store.checkpoints.listRecentSummariesForRelay(topic.id, 5);
        const recalled = recallMemoryForPrompt(ctx, topic.id);
        const contextPolicy = resolveEffectiveContextPolicy(
          ctx,
          worker.id,
          capabilities.defaultContextPolicy,
        );
        const replayReceipts =
          contextPolicy === "receipt" || contextPolicy === "fold"
            ? ctx.store.receipts.listReplayReceipts(worker.id)
            : [];
        const staleReads =
          contextPolicy === "receipt"
            ? ctx.store.receipts.detectStaleReads(worker.id, topic.workspacePath)
            : [];
        ctx.store.tasks.touchHeartbeat(worker.id);
        ctx.store.touchRunHeartbeat(worker.id, turn.runId);
        return {
          worker,
          topic,
          parentThreadId: taskMeta?.originSessionId ?? worker.parentThreadId ?? "secretary",
          contextPolicy,
          history,
          replayReceipts,
          staleReads,
          handoffSummary: handoff.handoffSummary,
          hardRules: recalled.hardRules,
          memoryIndex: recalled.memoryIndex,
          recentCheckpoints,
        };
      });

      const baselineManifest = capabilities.captureWorkspaceCheckpoint
        ? snapshotBaselineBlobs(loaded.topic.workspacePath)
        : null;
      const createdMemoryIds: string[] = [];
      const observedScripts: string[] = [];

      return {
        topicId: loaded.topic.id,
        topicTitle: loaded.topic.title,
        workerName: loaded.worker.name,
        parentThreadId: loaded.parentThreadId,
        contextPolicy: loaded.contextPolicy,
        history: loaded.history,
        replayReceipts: loaded.replayReceipts,
        handoffSummary: loaded.handoffSummary,
        hardRules: loaded.hardRules,
        promptSpec: {
          plane: "data",
          topic: loaded.topic,
          workerName: loaded.worker.name,
          isHumanTurn: turn.ownerKind === "human",
          memoryIndex: loaded.memoryIndex,
          recentCheckpoints: loaded.recentCheckpoints,
          staleReads: loaded.staleReads,
          contextPolicy: loaded.contextPolicy,
          inputText: turn.inputText,
        },
        toolSpec: {
          plane: "data",
          topic: loaded.topic,
          contextPolicy: loaded.contextPolicy,
          handlers: buildDataPlaneToolHandlers(
            ctx,
            turn,
            loaded.worker,
            loaded.topic,
            loaded.parentThreadId,
            capabilities.maxMemoryUpsertsPerTurn,
            createdMemoryIds,
          ),
        },
        recordToolReceiptsInTx: (executions) => {
          if (executions.length === 0) return;
          ctx.store.receipts.recordTurnExecutions({
            threadId: loaded.worker.id,
            runId: turn.runId,
            policy: loaded.contextPolicy,
            workspacePath: loaded.topic.workspacePath,
            executions,
          });
        },
        onToolActivityHook: (evt) => {
          if (evt.phase === "finished" && evt.toolName === "run_project_script") {
            observedScripts.push(`${evt.detail || "script"}: ${evt.isError ? "failed" : "ok"}`);
          }
        },
        commitArtifactsInTx: (translated) => {
          if (!translated.preparedCompletion) {
            return { checkpointId: null, needsMirrorSync: false, clearedSupersededCards: false };
          }
          const committed = commitPreparedTaskCompletionInTx(ctx, {
            workerId: loaded.worker.id,
            topic: loaded.topic,
            prepared: translated.preparedCompletion,
            memoryIds: createdMemoryIds,
            expectedEpoch: turn.epoch,
          });
          return {
            checkpointId: committed.checkpoint?.id ?? null,
            needsMirrorSync: committed.needsMirrorSync,
            clearedSupersededCards: false,
          };
        },
        internalState: {
          topic: loaded.topic,
          worker: loaded.worker,
          baselineManifest,
          createdMemoryIds,
          observedScripts,
        },
      };
    },

    translateTurnResult(ctx, turn, prepared, execResult) {
      const topic = prepared.internalState.topic;
      const worker = prepared.internalState.worker;
      if (!topic || !worker) throw new Error("worker_context_missing");

      const synthesized = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
        topicTitle: topic.title,
        status: execResult.status,
        finalTurnText: execResult.finalTurnText,
        lastAnyTurnText: execResult.lastAnyTurnText,
        errorMessage: execResult.errorMessage,
        evidence: execResult.evidence,
        extraVerificationNotes: prepared.internalState.observedScripts,
      });

      let preparedCompletion: PreparedTaskCompletion | null = null;
      let finalReceipt = synthesized.receipt;
      if (capabilities.captureWorkspaceCheckpoint && prepared.internalState.baselineManifest) {
        preparedCompletion = prepareTaskCompletionCheckpoint(ctx, {
          worker,
          topic,
          baselineManifest: prepared.internalState.baselineManifest,
          receipt: synthesized.receipt,
          task: turn.inputText,
          replyText: synthesized.replyText,
          memoryIds: prepared.internalState.createdMemoryIds,
          expectedEpoch: turn.epoch,
          markDone: synthesized.receipt.status === "done",
          ...(execResult.evidence.verificationNotes.length > 0 ||
          prepared.internalState.observedScripts.length > 0
            ? { ranProjectScript: true }
            : {}),
        });
        if (preparedCompletion.staleEpoch) {
          return {
            replyText: synthesized.replyText,
            receipt: finalReceipt,
            preparedCompletion: null,
            escalated: synthesized.escalated,
            childDispatches: [],
            createdAttentionId: null,
            retryBudget: 0,
            effectiveTopicId: topic.id,
            staleOrGuardedAbort: "stale_epoch",
          };
        }
        if (preparedCompletion.guardedRunning) {
          return {
            replyText: synthesized.replyText,
            receipt: finalReceipt,
            preparedCompletion: null,
            escalated: synthesized.escalated,
            childDispatches: [],
            createdAttentionId: null,
            retryBudget: 0,
            effectiveTopicId: topic.id,
            staleOrGuardedAbort: "guarded_running",
          };
        }
        finalReceipt = preparedCompletion.enrichedReceipt;
      }

      const usedRetries = ctx.store.transaction(
        () => ctx.store.mailbox.getAutoRetryCount(worker.id),
        "BEGIN",
      );
      const retryBudget =
        finalReceipt.status === "error" &&
        finalReceipt.blocker === "model_output_truncated" &&
        usedRetries < MAX_CALLBACK_AUTO_RETRIES
          ? 1
          : 0;

      const askRelay = extractAskRelayFromEvidence(execResult.evidence.askRequest);
      return {
        replyText: synthesized.replyText,
        receipt: finalReceipt,
        preparedCompletion,
        ...(synthesized.decisionOptions ? { decisionOptions: synthesized.decisionOptions } : {}),
        ...(askRelay ? { askRelay } : {}),
        escalated: synthesized.escalated,
        childDispatches: [],
        createdAttentionId: null,
        retryBudget,
        effectiveTopicId: topic.id,
      };
    },
  };
}

const ROLE_SPECS: Readonly<Record<SessionKind, RoleSpec>> = Object.freeze({
  secretary: createControlPlaneRoleSpec("secretary"),
  standalone: createControlPlaneRoleSpec("standalone"),
  worker: createDataPlaneRoleSpec(),
});

export function resolveRoleSpec(kind: SessionKind): RoleSpec {
  return ROLE_SPECS[kind];
}

import {
  type AgentTurnExecutionResult,
  type DeskQueuedUpdate,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  type DispatchedWorkerRecord,
  type EmpiricalTurnEvidence,
  type EpochFenceToken,
  type MemoryItem,
  type Message,
  mintEpochFenceToken,
  type RunOwnerKind,
  type SessionKind,
  type SnapshotSandboxMode,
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
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import type { WorkspaceManifestEntry } from "../state/workspace-fs.js";
import { type DeskRuntimeContext, MAX_CALLBACK_AUTO_RETRIES } from "./desk-types.js";
import { recallMemoryForPrompt } from "./memory-operations.js";
import { extractAskRelayFromEvidence, resolveTurnParentNotice } from "./receipt-and-ask-ops.js";
import { buildControlPlaneToolBindings, buildDataPlaneToolBindings } from "./role-tool-bindings.js";
import {
  commitPreparedTaskCompletionInTx,
  type PreparedTaskCompletion,
  prepareTaskCompletionCheckpoint,
} from "./session-checkpoint.js";
import { resolveSnapshotExecutionDir } from "./snapshot-operations.js";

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

export interface TurnParentNoticeSpec {
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly update: DeskQueuedUpdate;
}

export interface PreparedRoleTurn {
  readonly topicId: string | null;
  readonly topicTitle: string | null;
  readonly workerName: string | null;
  readonly parentThreadId: string | null;
  readonly history: readonly Message[];
  readonly replayReceipts: readonly ToolReceiptReplayRow[];
  readonly handoffSummary: string | null;
  readonly hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  readonly promptSpec: TurnPromptContextSpec;
  readonly toolSpec: TurnToolBindingSpec;
  onToolActivityHook?(evt: DeskToolActivityEvent): void;
  onBeforeSettleInTx(input: {
    readonly outcome: "completed" | "failed";
    readonly toolExecutions: readonly ToolExecutionCapture[] | undefined;
  }): void;
  resolveParentNoticeInTx(input: {
    readonly settledEpoch: number;
    readonly translated: TranslatedRoleTurn;
    readonly defaultNotice: TurnParentNoticeSpec | null;
    readonly nowIso: string;
  }): TurnParentNoticeSpec | null;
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
    readonly dispatchedWorkers: DispatchedWorkerRecord[];
    readonly workflowRunId: string | null;
    askRequest: EmpiricalTurnEvidence["askRequest"];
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
      const dispatchedWorkers: DispatchedWorkerRecord[] = [];
      const controlTools = buildControlPlaneToolBindings(
        ctx,
        { ...turn, turnFence: resolveTurnFence(turn) },
        sessionKind,
        loaded.actorTopicId,
        allowDispatch,
        dispatchedWorkers,
      );

      return {
        topicId: loaded.actorTopicId ?? turn.preferredTopicId ?? null,
        topicTitle: loaded.topicTitle,
        workerName: null,
        parentThreadId: null,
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
          toolHandlers: controlTools.toolHandlers,
          handlers: controlTools.handlers,
        },
        onBeforeSettleInTx: () => {},
        resolveParentNoticeInTx: ({ defaultNotice }) => defaultNotice,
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
          dispatchedWorkers,
          workflowRunId: null,
          askRequest: null,
        },
      };
    },

    translateTurnResult(ctx, turn, prepared, execResult) {
      const dispatched =
        prepared.internalState.dispatchedWorkers.length > 0
          ? prepared.internalState.dispatchedWorkers
          : execResult.evidence.dispatchedWorkers;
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

function buildDataTurnToolSpec(
  topic: Topic,
  worker: WorkerSession,
  executionRootDir: string | null,
  sandboxMode: SnapshotSandboxMode | undefined,
  dataTools: ReturnType<typeof buildDataPlaneToolBindings>,
): TurnToolBindingSpec {
  return {
    plane: "data",
    topic,
    toolHandlers: dataTools.toolHandlers,
    executionRootDir,
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    callerDepth: worker.depth,
    ...(worker.allowedPacks !== null ? { allowedPacks: worker.allowedPacks } : {}),
    ...(dataTools.handlers.onExecStart ? { onExecStart: dataTools.handlers.onExecStart } : {}),
    ...(dataTools.handlers.onExecEnd ? { onExecEnd: dataTools.handlers.onExecEnd } : {}),
    resolveTargetTopicId: dataTools.handlers.resolveTargetTopicId,
    handlers: dataTools.handlers,
  };
}

function resolveWorkflowNodeSandboxMode(
  ctx: DeskRuntimeContext,
  workerId: string,
  workflowRunId: string | null,
  fallbackMode: SnapshotSandboxMode | undefined,
): { workflowRunId: string | null; sandboxMode: SnapshotSandboxMode | undefined } {
  const run = workflowRunId
    ? ctx.store.workflows.getById(workflowRunId)
    : ctx.store.workflows.findByWorkerThreadId(workerId);
  if (!run) return { workflowRunId, sandboxMode: fallbackMode };
  const runningNs = Object.values(run.nodeStates).find(
    (ns) => ns.workerSessionId === workerId && ns.status === "running",
  );
  const wfNode = runningNs
    ? run.blueprint.nodes.find((n) => n.nodeId === runningNs.nodeId)
    : undefined;
  const sandboxMode =
    wfNode?.kind === "task" && wfNode.sandboxMode === "readonly_shared"
      ? "readonly_shared"
      : fallbackMode;
  return { workflowRunId: run.id, sandboxMode };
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
        const activeSnapshot = worker.activeSnapshotId
          ? ctx.store.snapshots.getById(worker.activeSnapshotId)
          : null;
        const snapshotExec = resolveSnapshotExecutionDir(
          ctx.store,
          activeSnapshot,
          topic.workspacePath,
        );
        const workflowContext = resolveWorkflowNodeSandboxMode(
          ctx,
          worker.id,
          activeSnapshot?.workflowRunId ?? null,
          snapshotExec.sandboxMode,
        );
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
        const recalled = recallMemoryForPrompt(ctx, topic.id, activeSnapshot?.id ?? null);
        const replayReceipts = ctx.store.receipts.listReplayReceipts(worker.id);
        const staleReads = ctx.store.receipts.detectStaleReads(
          worker.id,
          topic.workspacePath,
          snapshotExec.executionRootDir,
        );
        ctx.store.tasks.touchHeartbeat(worker.id);
        ctx.store.touchRunHeartbeat(worker.id, turn.runId);
        return {
          worker,
          topic,
          activeSnapshot,
          workflowRunId: workflowContext.workflowRunId,
          executionRootDir: snapshotExec.executionRootDir,
          sandboxMode: workflowContext.sandboxMode,
          parentThreadId: taskMeta?.originSessionId ?? worker.parentThreadId ?? "secretary",
          history,
          replayReceipts,
          staleReads,
          handoffSummary: handoff.handoffSummary,
          hardRules: recalled.hardRules,
          memoryIndex: recalled.memoryIndex,
          recentCheckpoints,
        };
      });

      const baselineManifest =
        capabilities.captureWorkspaceCheckpoint && !loaded.activeSnapshot && loaded.worker.depth < 2
          ? snapshotBaselineBlobs(loaded.topic.workspacePath)
          : null;
      const createdMemoryIds: string[] = [];
      const observedScripts: string[] = [];
      const internalState: PreparedRoleTurn["internalState"] = {
        topic: loaded.topic,
        worker: loaded.worker,
        baselineManifest,
        createdMemoryIds,
        observedScripts,
        dispatchedWorkers: [],
        workflowRunId: loaded.workflowRunId,
        askRequest: null,
      };
      const dataTools = buildDataPlaneToolBindings(
        ctx,
        turn,
        loaded.worker,
        loaded.topic,
        loaded.parentThreadId,
        capabilities.maxMemoryUpsertsPerTurn,
        createdMemoryIds,
        (ask) => {
          internalState.askRequest = ask;
        },
      );

      return {
        topicId: loaded.topic.id,
        topicTitle: loaded.topic.title,
        workerName: loaded.worker.name,
        parentThreadId: loaded.parentThreadId,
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
          inputText: turn.inputText,
        },
        toolSpec: buildDataTurnToolSpec(
          loaded.topic,
          loaded.worker,
          loaded.executionRootDir,
          loaded.sandboxMode,
          dataTools,
        ),
        onBeforeSettleInTx: ({ toolExecutions }) => {
          if (!toolExecutions || toolExecutions.length === 0) return;
          ctx.store.receipts.recordTurnExecutions({
            threadId: loaded.worker.id,
            runId: turn.runId,
            workspacePath: loaded.topic.workspacePath,
            executionRootDir: loaded.executionRootDir,
            executions: toolExecutions,
          });
        },
        resolveParentNoticeInTx: ({ settledEpoch, translated, defaultNotice, nowIso }) => {
          if (loaded.worker.depth >= 2 || loaded.workflowRunId) return null;
          return resolveTurnParentNotice({
            ctx,
            threadId: loaded.worker.id,
            settledEpoch,
            prepared: {
              topicId: loaded.topic.id,
              topicTitle: loaded.topic.title,
              workerName: loaded.worker.name,
              parentThreadId: loaded.parentThreadId,
            } as PreparedRoleTurn,
            translated,
            fallback: defaultNotice,
            nowIso,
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
        internalState,
      };
    },

    translateTurnResult(ctx, turn, prepared, execResult) {
      const topic = prepared.internalState.topic;
      const worker = prepared.internalState.worker;
      if (!topic || !worker) throw new Error("worker_context_missing");
      const effectiveAsk = prepared.internalState.askRequest ?? execResult.evidence.askRequest;
      const mergedEvidence: EmpiricalTurnEvidence = {
        ...execResult.evidence,
        askRequest: effectiveAsk,
      };

      const synthesized = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
        topicTitle: topic.title,
        status: execResult.status,
        finalTurnText: execResult.finalTurnText,
        lastAnyTurnText: execResult.lastAnyTurnText,
        errorMessage: execResult.errorMessage,
        evidence: mergedEvidence,
        extraVerificationNotes: prepared.internalState.observedScripts,
      });

      let preparedCompletion: PreparedTaskCompletion | null = null;
      let finalReceipt = synthesized.receipt;
      if (
        capabilities.captureWorkspaceCheckpoint &&
        prepared.internalState.baselineManifest &&
        worker.depth < 2
      ) {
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

      const askRelay = extractAskRelayFromEvidence(effectiveAsk);
      return {
        replyText: synthesized.replyText,
        receipt: finalReceipt,
        preparedCompletion,
        ...(synthesized.decisionOptions ? { decisionOptions: synthesized.decisionOptions } : {}),
        ...(askRelay ? { askRelay } : {}),
        escalated:
          worker.depth >= 2 ||
          Boolean(prepared.internalState.workflowRunId) ||
          synthesized.escalated,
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

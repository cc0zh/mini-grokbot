import {
  type AgentTurnExecutionResult,
  type CowReadonlyMount,
  type DeskQueuedUpdate,
  type DeskSituationSnapshot,
  type DeskToolActivityEvent,
  type DispatchedWorkerRecord,
  type EmpiricalTurnEvidence,
  type EpochFenceToken,
  MAX_ACTIVE_COWORKERS,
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
import {
  AttentionPolicy,
  DispatchPolicy,
  FailurePolicy,
  type RoleCapabilities,
} from "../governance/execution-policies.js";
import { SkillPolicy } from "../governance/skill-policy.js";
import { TodoPolicy } from "../governance/todo-policy.js";
import { snapshotBaselineBlobs } from "../state/checkpoints.js";
import type { StoredParentNoticeItem } from "../state/mailbox-store.js";
import { isMessageExcludedByRewind } from "../state/task-meta.js";
import type { WorkspaceManifestEntry } from "../state/workspace-fs.js";
import { selectTopicWorkflowSummaries } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import {
  clearUntouchedStaleTodosOnSettleInTx,
  prepareFailureEmpiricalEvidence,
  prepareTurnEmpiricalEvidence,
  resolveCallbackDispatchAllowancesInTx,
  resolveEmpiricalSettlementOutcome,
  resolveInitialUnfinishedTodosSig,
} from "./empirical-settlement-ops.js";
import { recallControlRulesForPromptInTx, resolveWorkerL1MemoryInTx } from "./memory-operations.js";
import {
  extractAskRelayFromEvidence,
  extractHumanAskEscalationFromEvidence,
  resolveTurnParentNotice,
} from "./receipt-and-ask-ops.js";
import { buildControlPlaneToolBindings, buildDataPlaneToolBindings } from "./role-tool-bindings.js";
import {
  clampResearchReport,
  DESK_UPDATE_REPORT_MAX_CHARS,
  isReadOnlyAgentType,
  resolveWorkflowNodeSandboxMode,
} from "./scout-handoff.js";
import {
  commitPreparedTaskCompletionInTx,
  type PreparedTaskCompletion,
  prepareTaskCompletionCheckpoint,
} from "./session-checkpoint.js";
import {
  collectControlWorkspaceRoots,
  prepareControlTurnSkills,
  prepareDataTurnSkills,
} from "./skill-sessions.js";
import { resolveSnapshotExecutionDir } from "./snapshot-operations.js";
import { cancelFailedTurnAsksInTx, dismissWorkerAttentionTypesInTx } from "./worker-lifecycle.js";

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

function excludeCurrentTurnInputMessage(
  rawMsgs: readonly Message[],
  turn: Pick<EngineTurnDescriptor, "inputMessageId" | "inputText">,
): readonly Message[] {
  if (turn.inputMessageId) {
    return rawMsgs.filter((m) => m.id !== turn.inputMessageId);
  }
  const last = rawMsgs.at(-1);
  return last && last.author === "user" && last.text === turn.inputText
    ? rawMsgs.slice(0, -1)
    : rawMsgs;
}

function countOkToolExecutions(
  toolExecutions: readonly ToolExecutionCapture[] | undefined,
): number {
  let count = 0;
  for (const item of toolExecutions ?? []) {
    if (item.ok) count += 1;
  }
  return count;
}

export function buildSituationSnapshotWithContext(ctx: DeskRuntimeContext): DeskSituationSnapshot {
  return ctx.store.transaction(() => {
    const topics = ctx.store.listTopics().filter((t) => !t.archivedAt);
    const openItems = ctx.store
      .listAttentionItems({ status: "open" })
      .filter((item) => AttentionPolicy.isBlocking(item));
    return {
      openAttentionCount: openItems.length,
      topics: topics.map((topic) => {
        const workers = ctx.store.listWorkerSessions(topic.id);
        const workflows = selectTopicWorkflowSummaries(
          ctx.store.workflows.listByTopic(topic.id, 30),
        );
        return {
          topicId: topic.id,
          title: topic.title,
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          activeCoworkerCount: workers.length,
          maxActiveCoworkers: MAX_ACTIVE_COWORKERS,
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            agentType: w.agentType,
            state: w.workerState,
            ...(w.lastReceipt?.verificationStatus
              ? { verificationStatus: w.lastReceipt.verificationStatus }
              : {}),
            ...(w.lastReceipt?.treeVerified !== undefined
              ? { treeVerified: w.lastReceipt.treeVerified }
              : {}),
            latestReceiptOneLiner: formatReceiptOneLiner(w.lastReceipt),
          })),
          workflows,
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
  readonly empiricalFollowUpAttempt?: number | undefined;
  readonly carriedChangedFiles?: readonly string[] | undefined;
  readonly carriedCheckpointId?: string | null | undefined;
}

export function noticeSenderKind(updates: readonly DeskQueuedUpdate[]) {
  return updates.some(({ kind }) => kind.startsWith("workflow_")) ? "workflow" : "coworker";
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
  readonly hardRules: {
    global: readonly MemoryItem[];
    topic: readonly MemoryItem[];
  };
  readonly promptSpec: TurnPromptContextSpec;
  readonly toolSpec: TurnToolBindingSpec;
  onToolActivityHook?(evt: DeskToolActivityEvent): void;
  onToolExecutionHook?(capture: ToolExecutionCapture): void;
  prepareFailureEvidence(input: {
    readonly toolExecutions?: readonly ToolExecutionCapture[] | undefined;
    readonly evidence?: EmpiricalTurnEvidence | undefined;
  }): EmpiricalTurnEvidence | undefined;
  onBeforeSettleInTx(input: {
    readonly outcome: "completed" | "failed";
    readonly toolExecutions: readonly ToolExecutionCapture[] | undefined;
    readonly evidence?: EmpiricalTurnEvidence | undefined;
  }): boolean;
  resolveParentNoticeInTx(input: {
    readonly settledEpoch: number;
    readonly attentionItemId: string | null;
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
    readonly recommendedIndex?: number | null;
  } | null;
  readonly humanAskEscalation?: {
    readonly askId: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly recommendedIndex?: number | null;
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
  readonly inSessionFollowUp?:
    | {
        readonly prompt: string;
        readonly nextAttempt: number;
        readonly carriedChangedFiles: readonly string[];
      }
    | null
    | undefined;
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

function createControlPlaneRoleSpec(): RoleSpec {
  const sessionKind = "secretary" as const;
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
        const focusTopicId = turn.preferredTopicId ?? null;
        const recalled = recallControlRulesForPromptInTx(ctx.store, focusTopicId);
        const callbackAllowances = resolveCallbackDispatchAllowancesInTx(
          ctx.store,
          isUpdatesTurn,
          turn.claimedNotices,
        );
        const workspaceRoots = collectControlWorkspaceRoots(ctx.store.listTopics(), focusTopicId);
        return {
          history: msgs,
          handoffSummary: handoff.handoffSummary,
          hardRules: recalled.hardRules,
          actorTopicId: null as string | null,
          topicTitle: null as string | null,
          callbackAllowances,
          workspaceRoots,
        };
      }, "BEGIN");

      const silentUpdates: DeskQueuedUpdate[] = !isUpdatesTurn
        ? ctx.store.transaction(() => ctx.store.mailbox.claimSilentParentNotices(turn.threadId))
        : [];
      const situation = buildSituationSnapshotWithContext(ctx);
      const controlSkillFields = prepareControlTurnSkills(ctx.skillSessions, {
        threadId: turn.threadId,
        workspaceRoots: loaded.workspaceRoots,
        skillRuntime: ctx.skillRuntime,
      });
      const allowDispatch =
        !isUpdatesTurn ||
        Boolean(turn.allowNoticeRetryDispatch) ||
        loaded.callbackAllowances.canDispatch;
      const dispatchedWorkers: DispatchedWorkerRecord[] = [];
      let handoffCardCleared = false;
      const controlTools = buildControlPlaneToolBindings(
        ctx,
        { ...turn, turnFence: resolveTurnFence(turn) },
        sessionKind,
        loaded.actorTopicId,
        allowDispatch,
        dispatchedWorkers,
        loaded.callbackAllowances.allowedWorkerIds,
        loaded.callbackAllowances.allowedHandoffTopics,
        () => {
          handoffCardCleared = true;
        },
      );

      return {
        topicId: turn.preferredTopicId ?? null,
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
          ...controlSkillFields,
        },
        toolSpec: {
          plane: "control",
          sessionKind,
          actorTopicId: loaded.actorTopicId,
          toolHandlers: controlTools.toolHandlers,
          handlers: controlTools.handlers,
        },
        prepareFailureEvidence: ({ evidence }) => evidence,
        onBeforeSettleInTx: () => false,
        resolveParentNoticeInTx: ({ defaultNotice }) => defaultNotice,
        commitArtifactsInTx: (translated) => {
          let clearedSupersededCards = handoffCardCleared;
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
              if (
                loaded.callbackAllowances.allowedWorkerIds &&
                !loaded.callbackAllowances.allowedWorkerIds.has(child.workerSessionId)
              ) {
                continue;
              }
              if (ctx.store.getLatestRun(child.workerSessionId)?.status !== "failed") {
                ctx.store.mailbox.setAutoRetryCount(
                  child.workerSessionId,
                  ctx.store.mailbox.getAutoRetryCount(child.workerSessionId) + 1,
                );
              }
              const cleared = dismissWorkerAttentionTypesInTx(
                ctx.store,
                child.workerSessionId,
                ["STALLED_OR_ERROR"],
                "resolved",
              );
              const clearedReview = dismissWorkerAttentionTypesInTx(
                ctx.store,
                child.workerSessionId,
                ["READY_FOR_REVIEW"],
                "dismissed",
              );
              if (cleared > 0 || clearedReview > 0) clearedSupersededCards = true;
            }
          }
          return {
            checkpointId: null,
            needsMirrorSync: false,
            clearedSupersededCards,
          };
        },
        internalState: {
          topic: null,
          worker: null,
          baselineManifest: null,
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
      const childDispatches: Array<{
        workerSessionId: string;
        prompt: string;
      }> = [];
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
            prompt: d.dispatchedPrompt ?? (d.prompt || turn.inputText),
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
  readonlyMounts: readonly CowReadonlyMount[] | undefined,
  sandboxMode: SnapshotSandboxMode | undefined,
  workflowRunId: string | null,
  workflowNodeId: string | null,
  writeScope: readonly string[] | null,
  dataTools: ReturnType<typeof buildDataPlaneToolBindings>,
  activatedGlobalSkillDirs?: Set<string>,
): TurnToolBindingSpec {
  return {
    plane: "data",
    sessionKind: worker.sessionKind,
    agentType: worker.agentType,
    workflowRunId,
    workflowNodeId,
    ...(writeScope ? { writeScope } : {}),
    topic,
    toolHandlers: dataTools.toolHandlers,
    executionRootDir,
    ...(readonlyMounts ? { readonlyMounts } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    callerDepth: worker.depth,
    ...(worker.allowedPacks !== null ? { allowedPacks: worker.allowedPacks } : {}),
    ...(activatedGlobalSkillDirs ? { activatedGlobalSkillDirs } : {}),
    ...(dataTools.handlers.onExecStart ? { onExecStart: dataTools.handlers.onExecStart } : {}),
    ...(dataTools.handlers.onExecEnd ? { onExecEnd: dataTools.handlers.onExecEnd } : {}),
    ...(dataTools.handlers.checkFileWriteFreshness
      ? { checkFileWriteFreshness: dataTools.handlers.checkFileWriteFreshness }
      : {}),
    ...(dataTools.handlers.capturePreScriptReadState
      ? { capturePreScriptReadState: dataTools.handlers.capturePreScriptReadState }
      : {}),
    ...(dataTools.handlers.reconcilePostScriptReadState
      ? { reconcilePostScriptReadState: dataTools.handlers.reconcilePostScriptReadState }
      : {}),
    resolveTargetTopicId: dataTools.handlers.resolveTargetTopicId,
    handlers: dataTools.handlers,
  };
}

function resolveTopLevelHumanAskFields(
  worker: WorkerSession,
  workflowRunId: string | null,
  effectiveAsk: EmpiricalTurnEvidence["askRequest"],
): Pick<TranslatedRoleTurn, "humanAskEscalation"> {
  if (worker.depth >= 2 || workflowRunId) return {};
  const humanAskEscalation = extractHumanAskEscalationFromEvidence(effectiveAsk);
  return humanAskEscalation ? { humanAskEscalation } : {};
}

function createDataPlaneRoleSpec(sessionKind: "coworker" | "subagent"): RoleSpec {
  const capabilities = DispatchPolicy.resolveCapabilities(sessionKind);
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
          worker.workflowRunId ?? activeSnapshot?.workflowRunId ?? null,
          snapshotExec.sandboxMode,
        );
        const execCfg = ctx.store.sessions.getExecutionConfig(worker.id);
        const taskMeta = ctx.store.tasks.get(worker.id);
        let clearedCompletedTodos = false;
        if (sessionKind === "coworker" && TodoPolicy.isTodoListAllDone(taskMeta?.todos)) {
          ctx.store.tasks.update([], worker.id, { todos: [] });
          clearedCompletedTodos = true;
        }
        const initialUnfinishedTodosSig = resolveInitialUnfinishedTodosSig(
          sessionKind,
          clearedCompletedTodos,
          taskMeta?.todos,
        );
        const rawMsgs = ctx.store.sessions
          .listMessagesSinceHandoffBoundary(worker.id)
          .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
        const history = excludeCurrentTurnInputMessage(rawMsgs, turn);
        const handoff = ctx.store.sessions.getHandoffContext(worker.id);
        const recentCheckpoints = ctx.store.checkpoints.listRecentSummariesForRelay(topic.id, 5);
        const recalled = resolveWorkerL1MemoryInTx(ctx.store, {
          threadId: worker.id,
          topicId: topic.id,
          workspacePath: snapshotExec.executionRootDir ?? topic.workspacePath,
          taskText: turn.inputText,
          freeze: true,
        });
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
          workflowNodeId: worker.workflowNodeId ?? workflowContext.workflowNodeId,
          writeScope: workflowContext.writeScope ?? execCfg.writeScope ?? null,
          workflowSkills: workflowContext.skills,
          executionRootDir: snapshotExec.executionRootDir,
          readonlyMounts: snapshotExec.readonlyMounts,
          sandboxMode: workflowContext.sandboxMode,
          parentThreadId: taskMeta?.originSessionId ?? worker.parentThreadId ?? "secretary",
          history,
          replayReceipts,
          staleReads,
          handoffSummary: handoff.handoffSummary,
          hardRules: recalled.hardRules,
          memoryIndex: recalled.memoryIndex,
          l2RemainingCount: recalled.l2RemainingCount,
          recentCheckpoints,
          clearedCompletedTodos,
          initialUnfinishedTodosSig,
        };
      });

      if (loaded.clearedCompletedTodos) {
        ctx.emitUpdate("worker_updated", {
          topicId: loaded.topic.id,
          threadId: loaded.worker.id,
          workerSessionId: loaded.worker.id,
        });
      }

      const baselineManifest =
        capabilities.captureWorkspaceCheckpoint && !loaded.activeSnapshot && loaded.worker.depth < 2
          ? snapshotBaselineBlobs(loaded.topic.workspacePath)
          : null;
      const observedScripts: string[] = [];
      const internalState: PreparedRoleTurn["internalState"] = {
        topic: loaded.topic,
        worker: loaded.worker,
        baselineManifest,
        observedScripts,
        dispatchedWorkers: [],
        workflowRunId: loaded.workflowRunId,
        askRequest: null,
      };
      if (turn.ownerKind === "human") {
        const turnLeadingSkills = SkillPolicy.parseLeadingSkillInvocations(
          turn.inputText,
        ).skillNames;
        if (turnLeadingSkills.length > 0) {
          ctx.skillSessions?.assignSkills(loaded.worker.id, turnLeadingSkills);
        }
      }
      const dataSkills = prepareDataTurnSkills(ctx.skillSessions, {
        threadId: loaded.worker.id,
        executionRootDir: loaded.executionRootDir,
        topicWorkspacePath: loaded.topic.workspacePath,
        explicitSkills: loaded.workflowSkills,
        skillRuntime: ctx.skillRuntime,
      });
      const dataTools = buildDataPlaneToolBindings(
        ctx,
        turn,
        loaded.worker,
        loaded.topic,
        loaded.parentThreadId,
        loaded.executionRootDir,
        (ask) => {
          internalState.askRequest = ask;
        },
        dataSkills.skillCatalog,
        dataSkills.activatedGlobalSkillDirs,
        loaded.sandboxMode,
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
          sessionKind: loaded.worker.sessionKind,
          agentType: loaded.worker.agentType,
          topic: loaded.topic,
          workerName: loaded.worker.name,
          isHumanTurn: turn.ownerKind === "human",
          memoryIndex: loaded.memoryIndex,
          l2RemainingCount: loaded.l2RemainingCount,
          recentCheckpoints: loaded.recentCheckpoints,
          staleReads: loaded.staleReads,
          inputText: turn.inputText,
          ...dataSkills.promptFields,
        },
        toolSpec: buildDataTurnToolSpec(
          loaded.topic,
          loaded.worker,
          loaded.executionRootDir,
          loaded.readonlyMounts,
          loaded.sandboxMode,
          loaded.workflowRunId,
          loaded.workflowNodeId,
          loaded.writeScope,
          dataTools,
          dataSkills.activatedGlobalSkillDirs,
        ),
        prepareFailureEvidence: ({ toolExecutions, evidence }) =>
          prepareFailureEmpiricalEvidence({
            ctx,
            turn,
            topic: loaded.topic,
            worker: loaded.worker,
            executionRootDir: loaded.executionRootDir,
            baselineManifest,
            observedScripts,
            askRequest: internalState.askRequest,
            toolExecutions,
            evidence,
          }),
        onBeforeSettleInTx: ({ outcome, toolExecutions, evidence }) => {
          if (toolExecutions && toolExecutions.length > 0) {
            ctx.store.receipts.recordTurnExecutions({
              threadId: loaded.worker.id,
              runId: turn.runId,
              workspacePath: loaded.topic.workspacePath,
              executionRootDir: loaded.executionRootDir,
              executions: toolExecutions,
            });
          }
          if (outcome !== "failed") return true;
          cancelFailedTurnAsksInTx(ctx.store, loaded.worker.id, turn.epoch);
          const stats = ctx.store.receipts.computeSessionStats(loaded.worker.id);
          const persistedOk = Math.max(
            0,
            (stats?.totalToolCalls ?? 0) - (stats?.failureCount ?? 0),
          );
          return FailurePolicy.hasProgressForBudgetRetry({
            changedFilesCount: evidence?.changedFiles.length ?? 0,
            okToolCount: Math.max(countOkToolExecutions(toolExecutions), persistedOk),
            anomalies: stats?.anomalies ?? [],
          });
        },
        resolveParentNoticeInTx: ({
          settledEpoch,
          attentionItemId,
          translated,
          defaultNotice,
          nowIso,
        }) => {
          if (translated.inSessionFollowUp || loaded.worker.depth >= 2 || loaded.workflowRunId) {
            return null;
          }
          const resolved = resolveTurnParentNotice({
            ctx,
            threadId: loaded.worker.id,
            settledEpoch,
            attentionItemId,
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
          if (
            resolved &&
            resolved.update.kind === "worker_done" &&
            isReadOnlyAgentType(loaded.worker.agentType)
          ) {
            const report = clampResearchReport(translated.replyText, DESK_UPDATE_REPORT_MAX_CHARS);
            if (report.length > 0) {
              return { ...resolved, update: { ...resolved.update, report } };
            }
          }
          return resolved;
        },
        onToolActivityHook: (evt) => {
          if (evt.phase === "finished" && evt.toolName === "run_project_script") {
            observedScripts.push(`${evt.detail || "script"}: ${evt.isError ? "failed" : "ok"}`);
          }
        },
        onToolExecutionHook: (capture) => {
          const turnFence = resolveTurnFence(turn);
          ctx.store.fencedTransaction(turnFence, () => {
            ctx.store.receipts.recordTurnExecutions({
              threadId: loaded.worker.id,
              runId: turn.runId,
              workspacePath: loaded.topic.workspacePath,
              executionRootDir: loaded.executionRootDir,
              executions: [capture],
            });
          });
        },
        commitArtifactsInTx: (translated) => {
          if (turn.claimedNotices && turn.claimedNotices.length > 0) {
            for (const item of turn.claimedNotices) {
              ctx.store.mailbox.deleteParentNoticeIfFingerprint(item.id, item.fingerprint);
              if (item.update.workerSessionId) {
                ctx.store.tasks.setUndeliveredCompletion(item.update.workerSessionId, false);
              }
            }
          }
          clearUntouchedStaleTodosOnSettleInTx({
            ctx,
            workerId: loaded.worker.id,
            sessionKind,
            initialUnfinishedSignature: loaded.initialUnfinishedTodosSig,
            askRequest: internalState.askRequest,
            receiptStatus: translated.receipt?.status,
            inSessionFollowUp: translated.inSessionFollowUp,
          });
          const carriedCpId = turn.carriedCheckpointId ?? null;
          if (!translated.preparedCompletion) {
            return {
              checkpointId: carriedCpId,
              needsMirrorSync: false,
              clearedSupersededCards: false,
            };
          }
          const committed = commitPreparedTaskCompletionInTx(ctx, {
            workerId: loaded.worker.id,
            topic: loaded.topic,
            prepared: translated.preparedCompletion,
          });
          return {
            checkpointId: committed.checkpoint?.id ?? carriedCpId,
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
      const { mergedEvidence, workspaceCurrentManifest } = prepareTurnEmpiricalEvidence({
        turn,
        prepared,
        topic,
        worker,
        execResult,
        effectiveAsk,
      });

      const extraVerificationNotes =
        mergedEvidence.verificationNotes.length === 0 ? prepared.internalState.observedScripts : [];
      const synthesized = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
        topicTitle: topic.title,
        status: execResult.status,
        finalTurnText: execResult.finalTurnText,
        lastAnyTurnText: execResult.lastAnyTurnText,
        errorMessage: execResult.errorMessage,
        evidence: mergedEvidence,
        extraVerificationNotes,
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
          currentManifest: workspaceCurrentManifest,
          receipt: synthesized.receipt,
          task: turn.inputText,
          replyText: synthesized.replyText,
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

      const settled = resolveEmpiricalSettlementOutcome({
        ctx,
        turn,
        prepared,
        capabilities,
        topic,
        worker,
        preparedCompletion,
        finalReceipt,
        hasAskRequest: Boolean(effectiveAsk),
        toolExecutions: execResult.toolExecutions,
      });
      finalReceipt = settled.finalReceipt;
      preparedCompletion = settled.preparedCompletion;
      const { followUp, retryBudget } = settled;

      const askRelay = extractAskRelayFromEvidence(effectiveAsk);
      return {
        replyText: synthesized.replyText,
        receipt: finalReceipt,
        preparedCompletion,
        ...(synthesized.decisionOptions ? { decisionOptions: synthesized.decisionOptions } : {}),
        ...(askRelay ? { askRelay } : {}),
        ...resolveTopLevelHumanAskFields(
          worker,
          prepared.internalState.workflowRunId,
          effectiveAsk,
        ),
        escalated:
          worker.depth >= 2 ||
          Boolean(prepared.internalState.workflowRunId) ||
          synthesized.escalated,
        childDispatches: [],
        createdAttentionId: null,
        retryBudget,
        effectiveTopicId: topic.id,
        ...(followUp.shouldFollowUp
          ? {
              inSessionFollowUp: {
                prompt: followUp.followUpPrompt,
                nextAttempt: followUp.nextAttempt,
                carriedChangedFiles: followUp.carryChangedFiles,
              },
            }
          : {}),
      };
    },
  };
}

const ROLE_SPECS: Readonly<Record<SessionKind, RoleSpec>> = Object.freeze({
  secretary: createControlPlaneRoleSpec(),
  coworker: createDataPlaneRoleSpec("coworker"),
  subagent: createDataPlaneRoleSpec("subagent"),
});

export function resolveRoleSpec(kind: SessionKind): RoleSpec {
  return ROLE_SPECS[kind];
}

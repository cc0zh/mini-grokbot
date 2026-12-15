import {
  type DeskQueuedUpdate,
  type DeskSituationSnapshot,
  type DispatchedWorkerRecord,
  type EpochFenceToken,
  MAX_ACTIVE_COWORKERS,
  mintEpochFenceToken,
  type WorkerReceipt,
} from "../contracts/index.js";
import { ReceiptSynthesisPolicy } from "../governance/content-policies.js";
import { AttentionPolicy, DispatchPolicy } from "../governance/execution-policies.js";
import { selectTopicWorkflowSummaries } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { resolveCallbackDispatchAllowancesInTx } from "./empirical-settlement-ops.js";
import { recallControlRulesForPromptInTx } from "./memory-operations.js";
import type { EngineTurnDescriptor, RoleSpec } from "./role-specs.js";
import { buildControlPlaneToolBindings } from "./role-tool-bindings.js";
import { collectControlWorkspaceRoots, prepareControlTurnSkills } from "./skill-sessions.js";
import { dismissWorkerAttentionTypesInTx } from "./worker-lifecycle.js";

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

export function noticeSenderKind(updates: readonly DeskQueuedUpdate[]) {
  return updates.some(({ kind }) => kind.startsWith("workflow_")) ? "workflow" : "coworker";
}

export function resolveTurnFence(
  turn: Pick<EngineTurnDescriptor, "threadId" | "epoch" | "fence">,
): EpochFenceToken {
  return turn.fence ?? mintEpochFenceToken(turn.threadId, turn.epoch);
}

export function createControlPlaneRoleSpec(): RoleSpec {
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

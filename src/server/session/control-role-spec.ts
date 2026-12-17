import type { Topic, WorkerReceipt } from "../../shared/session-protocol.js";
import { MAX_ACTIVE_COWORKERS } from "../infra/agent-catalog.js";
import { type EpochFenceToken, mintEpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { ReceiptSynthesisPolicy } from "./content-policies.js";
import { selectTopicWorkflowSummaries } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { DeskSituationSnapshot } from "./driver-port.js";
import { AttentionPolicy, DispatchPolicy } from "./execution-policies.js";
import type { DispatchedWorkerRecord } from "./receipt-schemas.js";
import type { EngineTurnDescriptor, RoleSpecCore } from "./role-specs.js";
import { buildControlPlaneToolBindings } from "./role-tool-bindings.js";
import { resolveCallbackDispatchAllowancesInTx } from "./scout-handoff.js";
import type { SessionStore } from "./session-store.js";
import { dismissWorkerAttentionTypesInTx } from "./worker-lifecycle.js";

function collectActiveControlWorkspaceRoots(
  topics: readonly Topic[],
  preferredTopicId: string | null,
): string[] {
  const active = topics.filter((t) => !t.archivedAt && Boolean(t.workspacePath));
  const preferred = preferredTopicId ? active.find((t) => t.id === preferredTopicId) : undefined;
  const rest = active
    .filter((t) => t.id !== preferred?.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ordered = preferred ? [preferred, ...rest] : rest;
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const topic of ordered) {
    if (topic.workspacePath && !seen.has(topic.workspacePath)) {
      seen.add(topic.workspacePath);
      roots.push(topic.workspacePath);
    }
  }
  return roots;
}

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

export function buildSituationSnapshotWithContext(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows">,
): DeskSituationSnapshot {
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
          ctx.workflows?.listSummariesByTopic(topic.id, 30) ?? [],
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

export function isNoticeTargetClaimable(store: SessionStore, threadId: string): boolean {
  if (store.getActiveRunId(threadId)) return false;
  if (threadId === "secretary") {
    store.ensureSecretarySession();
    return true;
  }
  const kind = store.getThreadKind(threadId);
  if (!kind) return false;
  if (kind === "secretary") return true;
  const worker = store.getWorkerSession(threadId);
  if (!worker || worker.workerState === "paused" || worker.dismissedAt !== null) return false;
  return store.mailbox.listWorkerAskRelays(threadId, true).length === 0;
}

export function noticeSenderKind(updates: readonly DeskQueuedUpdate[]) {
  return updates.some(({ kind }) => kind.startsWith("workflow_")) ? "workflow" : "coworker";
}

export function resolveTurnFence(
  turn: Pick<EngineTurnDescriptor, "threadId" | "epoch" | "fence">,
): EpochFenceToken {
  return turn.fence ?? mintEpochFenceToken(turn.threadId, turn.epoch);
}

export function createControlPlaneRoleSpec(): RoleSpecCore {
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
        const rules = ctx.memory?.listActiveRulesForPrompt(focusTopicId);
        const recalled = {
          hardRules: { global: rules?.globalRules ?? [], topic: rules?.topicRules ?? [] },
        };
        const callbackAllowances = resolveCallbackDispatchAllowancesInTx(
          ctx.store,
          isUpdatesTurn,
          turn.claimedNotices,
        );
        const workspaceRoots = collectActiveControlWorkspaceRoots(
          ctx.store.listTopics(),
          focusTopicId,
        );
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
      const controlSkillFields =
        ctx.skillSessions?.prepareControlTurn?.({
          threadId: turn.threadId,
          workspaceRoots: loaded.workspaceRoots,
        }) ?? {};
      const allowDispatch =
        !isUpdatesTurn ||
        Boolean(turn.allowNoticeRetryDispatch) ||
        loaded.callbackAllowances.canDispatch;
      const dispatchedWorkers: DispatchedWorkerRecord[] = [];
      let clearedSupersededCards = false;
      // Read the previous run and dismiss its cards before a fast retry can settle.
      const recordRetryInTx = (workerSessionId: string) => {
        if (!isUpdatesTurn || !turn.allowNoticeRetryDispatch) return;
        const allowed = loaded.callbackAllowances.allowedWorkerIds;
        if (allowed && !allowed.has(workerSessionId)) return;
        if (ctx.store.getLatestRun(workerSessionId)?.status !== "failed") {
          ctx.store.mailbox.setAutoRetryCount(
            workerSessionId,
            ctx.store.mailbox.getAutoRetryCount(workerSessionId) + 1,
          );
        }
        const cleared = dismissWorkerAttentionTypesInTx(
          ctx.store,
          workerSessionId,
          ["STALLED_OR_ERROR"],
          "resolved",
        );
        const clearedReview = dismissWorkerAttentionTypesInTx(
          ctx.store,
          workerSessionId,
          ["READY_FOR_REVIEW"],
          "dismissed",
        );
        if (cleared > 0 || clearedReview > 0) clearedSupersededCards = true;
      };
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
          clearedSupersededCards = true;
        },
        recordRetryInTx,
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
          toolHandlers: controlTools,
        },
        prepareFailureEvidence: ({ evidence }) => evidence,
        onBeforeSettleInTx: () => false,
        resolveParentNoticeInTx: ({ defaultNotice }) => defaultNotice,
        commitArtifactsInTx: (translated) => {
          if (turn.claimedNotices && turn.claimedNotices.length > 0) {
            for (const item of turn.claimedNotices) {
              ctx.store.mailbox.deleteParentNoticeIfFingerprint(item.id, item.fingerprint);
              if (item.update.workerSessionId) {
                ctx.store.tasks.setUndeliveredCompletion(item.update.workerSessionId, false);
              }
            }
          }

          for (const child of translated.childDispatches) recordRetryInTx(child.workerSessionId);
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
      // Tool dispatches already scheduled their turns after commit. Only evidence-only
      // drivers still need the settlement kernel to spawn children.
      const bound = prepared.internalState.dispatchedWorkers;
      const dispatched = bound.length > 0 ? bound : execResult.evidence.dispatchedWorkers;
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
        if (!ws || (bound.length === 0 && ws.workerState !== "running")) continue;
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
        if (bound.length === 0 && !seenWorkers.has(ws.id)) {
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

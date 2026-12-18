import { randomUUID } from "node:crypto";
import type { SessionKind, Topic, WorkerSession } from "../../shared/session-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import {
  type AskRelayState,
  decideAskRoute,
  projectLiveAskRelayState,
  transitionAskRelay,
} from "./ask-relay-kernel.js";
import { AttentionPolicy } from "./execution-policies.js";
import type {
  InspectReceiptInput,
  ReplyWorkerAskInput,
  SessionReadMessageItem,
  SessionReadResult,
  WorkerAskInput,
} from "./receipt-schemas.js";
import type { SessionStore } from "./session-store.js";
import type { TurnKernel } from "./turn-kernel.js";

type ParentNoticePayload = ReturnType<typeof TurnKernel.reduceTurnCompletion>["parentNotice"];

import { withFencedTurn } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { PreparedRoleTurn, TranslatedRoleTurn } from "./role-specs.js";

const SESSION_READ_LIST_CHAR_LIMIT = 600;
const SESSION_READ_PAGE_CHAR_LIMIT = 2400;
const MAX_RECEIPT_LINEAGE_HOPS = 4;

function isSameWorkflowUpstreamAllowed(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows">,
  ownerWorker: WorkerSession,
  actorThreadId: string,
  actorTopicId: string,
): boolean {
  if (ownerWorker.topicId !== actorTopicId) return false;
  const actorWorker = ctx.store.getWorkerSession(actorThreadId);
  if (!actorWorker || actorWorker.topicId !== actorTopicId) return false;
  const runId = actorWorker.workflowRunId;
  if (!runId || ownerWorker.workflowRunId !== runId) return false;
  return (
    ctx.workflows?.isUpstreamThread({
      runId,
      topicId: actorTopicId,
      actorThreadId,
      ownerThreadId: ownerWorker.id,
      actorNodeId: actorWorker.workflowNodeId,
    }) ?? false
  );
}

function isWorkerReceiptLineageAllowed(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows">,
  ownerWorker: WorkerSession | null,
  actorThreadId: string,
  actorTopicId: string | null,
): boolean {
  if (!ownerWorker || !actorTopicId || ownerWorker.topicId !== actorTopicId) return false;
  let cur: WorkerSession | null = ownerWorker;
  const visited = new Set<string>();
  for (let hop = 0; hop <= MAX_RECEIPT_LINEAGE_HOPS && cur; hop += 1) {
    if (visited.has(cur.id)) break;
    visited.add(cur.id);
    if (cur.topicId !== actorTopicId) return false;
    if (cur.id === actorThreadId) return true;
    if (cur.parentThreadId === actorThreadId) {
      const parent = ctx.store.getWorkerSession(actorThreadId);
      return Boolean(parent && parent.topicId === actorTopicId);
    }
    if (!cur.parentThreadId) break;
    cur = ctx.store.getWorkerSession(cur.parentThreadId);
  }
  return isSameWorkflowUpstreamAllowed(ctx, ownerWorker, actorThreadId, actorTopicId);
}

export function inspectReceiptForActor(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows">,
  params: {
    actorRole: SessionKind;
    actorThreadId: string;
    actorTopicId: string | null;
    input: InspectReceiptInput;
  },
): unknown {
  const normalizedReceiptId = params.input.receiptId.trim().replace(/^#+/, "");
  const normalizedInput: InspectReceiptInput = {
    ...params.input,
    receiptId: normalizedReceiptId,
  };
  return ctx.store.transaction(() => {
    const rec = ctx.store.receipts.getById(normalizedReceiptId);
    if (!rec) return { ok: false, code: "receipt_not_found" };
    const ownerWorker = ctx.store.getWorkerSession(rec.threadId);
    if (params.actorRole !== "secretary") {
      const effectiveActorTopicId =
        params.actorTopicId ?? ctx.store.getWorkerSession(params.actorThreadId)?.topicId ?? null;
      if (
        !isWorkerReceiptLineageAllowed(
          ctx,
          ownerWorker,
          params.actorThreadId,
          effectiveActorTopicId,
        )
      ) {
        return { ok: false, code: "forbidden" };
      }
    }
    const topic = ownerWorker ? ctx.store.getTopic(ownerWorker.topicId) : null;
    return ctx.store.receipts.inspect(normalizedInput, topic?.workspacePath ?? null);
  }, "BEGIN");
}

export function sessionStatsOp(store: SessionStore, threadId: string): unknown {
  return store.transaction(() => {
    const stats = store.receipts.computeSessionStats(threadId);
    return stats ?? { ok: false, code: "thread_not_found" };
  }, "BEGIN");
}

export function sessionActivityOp(store: SessionStore, threadId: string, limit = 20): unknown {
  return store.transaction(() => {
    if (!store.getThreadKind(threadId)) {
      return { ok: false, code: "thread_not_found" };
    }
    return store.receipts.listActivity(threadId, limit);
  }, "BEGIN");
}

export function sessionReadOp(
  store: SessionStore,
  input: {
    threadId: string;
    limit?: number | undefined;
    messageId?: string | undefined;
    offset?: number | undefined;
  },
): SessionReadResult | { ok: false; code: "thread_not_found" | "message_not_found" } {
  return store.transaction(() => {
    const kind = store.getThreadKind(input.threadId);
    if (!kind) return { ok: false, code: "thread_not_found" as const };
    const worker = kind !== "secretary" ? store.getWorkerSession(input.threadId) : null;
    // Direct human asks are bound to their own worker for epoch fencing only.
    const pendingRelays = store.mailbox
      .listWorkerAskRelays(input.threadId, true)
      .filter((relay) => relay.targetThreadId !== input.threadId);
    const openAttentionCount = store
      .listAttentionItems({ status: "open" })
      .filter(
        (item) => item.workerSessionId === input.threadId && AttentionPolicy.isBlocking(item),
      ).length;
    const allMsgs = store.listMessages(input.threadId);

    let items: SessionReadMessageItem[];
    if (input.messageId) {
      const target = allMsgs.find((m) => m.id === input.messageId);
      if (!target) return { ok: false, code: "message_not_found" as const };
      const start = Math.max(0, Math.trunc(input.offset ?? 0));
      const slice = target.text.slice(start, start + SESSION_READ_PAGE_CHAR_LIMIT);
      const nextOffset = start + slice.length < target.text.length ? start + slice.length : null;
      items = [
        {
          id: target.id,
          author: target.author,
          text: slice,
          truncated: nextOffset !== null,
          totalLength: target.text.length,
          nextOffset,
          createdAt: target.createdAt,
        },
      ];
    } else {
      const capped = Math.min(30, Math.max(1, Math.trunc(input.limit ?? 10)));
      items = allMsgs.slice(-capped).map((m) => {
        const truncated = m.text.length > SESSION_READ_LIST_CHAR_LIMIT;
        return {
          id: m.id,
          author: m.author,
          text: truncated ? `${m.text.slice(0, SESSION_READ_LIST_CHAR_LIMIT)}…` : m.text,
          truncated,
          totalLength: m.text.length,
          nextOffset: truncated ? SESSION_READ_LIST_CHAR_LIMIT : null,
          createdAt: m.createdAt,
        };
      });
    }

    return {
      ok: true as const,
      threadId: input.threadId,
      state: worker?.workerState ?? "active",
      pendingAsks: pendingRelays.map((r) => ({
        askId: r.askId,
        question: r.question,
        options: r.options,
        receiptIds: r.receiptIds,
        recommendedIndex: r.recommendedIndex,
        status: r.status,
      })),
      openAttentionCount,
      messages: items,
    };
  }, "BEGIN");
}

export function handleWorkerAskOp(
  ctx: Pick<DeskRuntimeContext, "store">,
  params: {
    worker: WorkerSession;
    topic: Topic;
    parentThreadId: string | null;
    fence: EpochFenceToken;
    input: WorkerAskInput;
  },
): {
  accepted: boolean;
  route: "secretary_relay" | "human_attention";
  askId?: string;
  attentionItemId?: string;
  code?: string;
} {
  const hasSecretaryOwner = Boolean(params.parentThreadId || params.worker.parentThreadId);
  const route = decideAskRoute({
    mustAskHuman: Boolean(params.input.mustAskHuman),
    hasSecretaryOwner,
  });
  const options = params.input.options ?? [];
  const recIdx = params.input.recommendedIndex;
  if (
    recIdx !== undefined &&
    (!Number.isInteger(recIdx) || recIdx < 0 || recIdx >= options.length)
  ) {
    return { accepted: false, route, code: "invalid_recommended_index" };
  }
  const askId = `ask_${randomUUID().slice(0, 8)}`;

  if (route === "human_attention") {
    return withFencedTurn(
      ctx,
      params.fence,
      () => ({
        accepted: true,
        route: "human_attention" as const,
        askId,
      }),
      {
        accepted: false,
        route: "human_attention" as const,
        code: "stale_epoch",
      },
    );
  }

  const targetThreadId = params.parentThreadId ?? params.worker.parentThreadId ?? "secretary";
  return withFencedTurn(
    ctx,
    params.fence,
    () => {
      const workerEpoch = ctx.store.mailbox.getThreadEpoch(params.worker.id);
      ctx.store.mailbox.upsertWorkerAskRelay({
        targetThreadId,
        askId,
        workerSessionId: params.worker.id,
        topicId: params.topic.id,
        question: params.input.question,
        options,
        receiptIds: params.input.receiptIds ?? [],
        recommendedIndex: recIdx ?? null,
        workerEpoch,
        status: "pending_secretary",
      });
      return { accepted: true, route: "secretary_relay" as const, askId };
    },
    { accepted: false, route: "secretary_relay" as const, code: "stale_epoch" },
  );
}

function buildLiveAskRelayState(
  ctx: Pick<DeskRuntimeContext, "store">,
  worker: WorkerSession,
  target: {
    readonly id: number;
    readonly workerEpoch: number;
    readonly status: "pending_secretary" | "escalated_human" | "answered" | "canceled";
  },
): AskRelayState {
  const currentEpoch = ctx.store.mailbox.getThreadEpoch(worker.id);
  const openAttentionItems = ctx.store.listAttentionItems({
    status: "open",
    topicId: worker.topicId,
  });
  return projectLiveAskRelayState({
    workerId: worker.id,
    workerState: worker.workerState,
    currentEpoch,
    openAttentionItems,
    targetRelay: target,
  });
}

export function canResumeHumanDecisionInTx(
  ctx: Pick<DeskRuntimeContext, "store">,
  workerId: string,
  attentionId: string,
): boolean {
  const worker = ctx.store.getWorkerSession(workerId);
  if (!worker || worker.dismissedAt) return false;
  const relays = ctx.store.mailbox.listWorkerAskRelays(workerId, false);
  const target = relays.find((relay) => relay.attentionItemId === attentionId);
  // A receipt decision or a legacy direct card has no relay. It cannot answer
  // an unrelated open ask, including one issued in a newer worker epoch.
  if (!target)
    return !relays.some((r) => r.status === "pending_secretary" || r.status === "escalated_human");
  if (target.topicId !== worker.topicId) return false;
  return transitionAskRelay(buildLiveAskRelayState(ctx, worker, target), {
    type: "human_resolve",
    askId: target.id,
    decision: "approve",
  }).accepted;
}

function resolveEscalatedRecommendedIndex(
  options: readonly string[],
  inherited: number | null,
  override: number | undefined,
): { ok: true; index: number | null; suggestedAction?: string } | { ok: false } {
  if (override === -1) return { ok: true, index: null };
  const candidate = override === undefined ? inherited : override;
  if (candidate === null) return { ok: true, index: null };
  if (!Number.isInteger(candidate) || candidate < 0 || candidate >= options.length) {
    return override === undefined ? { ok: true, index: null } : { ok: false };
  }
  const suggestedAction = options[candidate];
  return suggestedAction
    ? { ok: true, index: candidate, suggestedAction }
    : { ok: true, index: null };
}

export function handleReplyWorkerAskOp(
  ctx: Pick<DeskRuntimeContext, "store" | "emitUpdate" | "runGuarded" | "spawnDelegatedTurn">,
  params: {
    fence: EpochFenceToken;
    input: ReplyWorkerAskInput;
  },
): unknown {
  const res = withFencedTurn(
    ctx,
    params.fence,
    () => {
      const worker = ctx.store.getWorkerSession(params.input.workerSessionId);
      if (!worker)
        return {
          ok: false,
          accepted: false,
          code: "worker_not_found" as const,
        };
      const openRelays = ctx.store.mailbox.listWorkerAskRelays(worker.id, true);
      const target = params.input.askId
        ? openRelays.find((r) => r.askId === params.input.askId)
        : openRelays.at(-1);
      if (target?.status !== "pending_secretary") {
        return { ok: false, accepted: false, code: "ask_not_found" as const };
      }

      const kernelState = buildLiveAskRelayState(ctx, worker, target);

      if (params.input.action === "answer") {
        const answer = params.input.answer?.trim();
        if (!answer)
          return {
            ok: false,
            accepted: false,
            code: "missing_answer" as const,
          };
        const step = transitionAskRelay(kernelState, {
          type: "secretary_answer",
          askId: target.id,
          expectedEpoch: target.workerEpoch,
        });
        if (!step.accepted) {
          return { ok: false, accepted: false, code: step.reason };
        }
        ctx.store.mailbox.upsertWorkerAskRelay({
          targetThreadId: target.targetThreadId,
          askId: target.askId,
          workerSessionId: target.workerSessionId,
          topicId: target.topicId,
          question: target.question,
          options: target.options,
          receiptIds: target.receiptIds,
          recommendedIndex: target.recommendedIndex,
          workerEpoch: target.workerEpoch,
          status: "answered",
          answer,
        });
        ctx.store.updateWorkerState(worker.id, "running");
        return {
          ok: true,
          accepted: true,
          action: "answered" as const,
          askId: target.askId,
          workerSessionId: worker.id,
          topicId: worker.topicId,
          resumePrompt: `[秘书回复 #${target.askId}] ${answer}`,
        };
      }

      const step = transitionAskRelay(kernelState, {
        type: "secretary_escalate_human",
        askId: target.id,
        expectedEpoch: target.workerEpoch,
      });
      if (!step.accepted) {
        return { ok: false, accepted: false, code: step.reason };
      }
      const resolvedRec = resolveEscalatedRecommendedIndex(
        target.options,
        target.recommendedIndex,
        params.input.recommendedIndex,
      );
      if (!resolvedRec.ok) {
        return { ok: false, accepted: false, code: "invalid_recommended_index" as const };
      }
      const created = ctx.store.createAttentionItem({
        type: "NEED_DECISION",
        topicId: worker.topicId,
        workerSessionId: worker.id,
        payload: {
          kind: "user_decision",
          summary: `[${target.askId}] ${params.input.escalationNote ?? target.question}`,
          needs_user_input: target.question,
          ...(target.options.length > 0 ? { options: [...target.options] } : {}),
          ...(resolvedRec.suggestedAction ? { suggestedAction: resolvedRec.suggestedAction } : {}),
        },
      });
      ctx.store.mailbox.upsertWorkerAskRelay({
        targetThreadId: target.targetThreadId,
        askId: target.askId,
        workerSessionId: target.workerSessionId,
        topicId: target.topicId,
        question: target.question,
        options: target.options,
        receiptIds: target.receiptIds,
        recommendedIndex: resolvedRec.index,
        workerEpoch: target.workerEpoch,
        status: "escalated_human",
        attentionItemId: created.id,
      });
      return {
        ok: true,
        accepted: true,
        action: "escalated_to_human" as const,
        askId: target.askId,
        workerSessionId: worker.id,
        topicId: worker.topicId,
        attentionItemId: created.id,
      };
    },
    { ok: false, accepted: false, code: "stale_epoch" as const },
  );

  if (!res.ok) return res;
  ctx.store.afterCommit(() => {
    if ("action" in res && res.action === "answered") {
      ctx.emitUpdate("worker_updated", {
        topicId: res.topicId,
        threadId: res.workerSessionId,
        workerSessionId: res.workerSessionId,
      });
      ctx.runGuarded(`resume-worker-ask-${res.workerSessionId}`, () =>
        ctx.spawnDelegatedTurn(res.workerSessionId, res.resumePrompt, "secretary"),
      );
    } else if ("action" in res && res.action === "escalated_to_human") {
      ctx.emitUpdate("attention_updated", {
        topicId: res.topicId,
        workerSessionId: res.workerSessionId,
        attentionItemId: res.attentionItemId,
      });
    }
  });
  return res;
}

export function resolveTurnParentNotice(params: {
  ctx: Pick<DeskRuntimeContext, "store">;
  threadId: string;
  settledEpoch: number;
  attentionItemId: string | null;
  prepared: PreparedRoleTurn;
  translated: TranslatedRoleTurn;
  fallback: ParentNoticePayload;
  nowIso: string;
}): ParentNoticePayload {
  const { translated, prepared } = params;
  const direct = translated.humanAskEscalation;
  if (direct && params.attentionItemId && prepared.topicId) {
    params.ctx.store.mailbox.upsertWorkerAskRelay({
      ...direct,
      targetThreadId: params.threadId,
      workerSessionId: params.threadId,
      topicId: prepared.topicId,
      workerEpoch: params.settledEpoch,
      receiptIds: [],
      status: "escalated_human",
      attentionItemId: params.attentionItemId,
    });
  }
  if (!translated.askRelay || !prepared.parentThreadId || !prepared.topicId) {
    return params.fallback;
  }
  params.ctx.store.mailbox.stampWorkerAskRelayEpoch(
    params.threadId,
    translated.askRelay.askId,
    params.settledEpoch,
  );
  return {
    targetThreadId: prepared.parentThreadId,
    dedupKey: `ask:${params.threadId}:${translated.askRelay.askId}`,
    update: {
      kind: "worker_ask",
      wakeSecretary: true,
      targetSessionId: prepared.parentThreadId,
      topicId: prepared.topicId,
      topicTitle: prepared.topicTitle ?? prepared.topicId,
      workerSessionId: params.threadId,
      workerName: prepared.workerName,
      summary: translated.askRelay.question,
      blocker: null,
      needsUserInput: translated.askRelay.question,
      decisionOptions: translated.askRelay.options,
      ...(translated.askRelay.recommendedIndex !== undefined &&
      translated.askRelay.recommendedIndex !== null
        ? { recommendedIndex: translated.askRelay.recommendedIndex }
        : {}),
      askId: translated.askRelay.askId,
      receiptIds: translated.askRelay.receiptIds,
      timestamp: params.nowIso,
    },
  };
}

export function extractAskRelayFromEvidence(
  askReq:
    | {
        route?: string;
        askId?: string;
        question: string;
        options: readonly string[];
        receiptIds: readonly string[];
        recommendedIndex?: number | null;
      }
    | null
    | undefined,
): TranslatedRoleTurn["askRelay"] {
  if (askReq?.route !== "secretary_relay" || !askReq.askId) return undefined;
  return {
    askId: askReq.askId,
    question: askReq.question,
    options: askReq.options,
    receiptIds: askReq.receiptIds,
    ...(askReq.recommendedIndex !== undefined ? { recommendedIndex: askReq.recommendedIndex } : {}),
  };
}

export function extractHumanAskEscalationFromEvidence(
  askReq:
    | {
        route?: string;
        askId?: string;
        question: string;
        options: readonly string[];
        recommendedIndex?: number | null;
      }
    | null
    | undefined,
): TranslatedRoleTurn["humanAskEscalation"] {
  if (askReq?.route !== "human_attention" || !askReq.askId) return undefined;
  return {
    askId: askReq.askId,
    question: askReq.question,
    options: askReq.options,
    ...(askReq.recommendedIndex !== undefined ? { recommendedIndex: askReq.recommendedIndex } : {}),
  };
}

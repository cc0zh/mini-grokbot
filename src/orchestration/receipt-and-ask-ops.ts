import { randomUUID } from "node:crypto";
import type {
  EpochFenceToken,
  InspectReceiptInput,
  ReplyWorkerAskInput,
  SessionKind,
  SessionReadMessageItem,
  SessionReadResult,
  Topic,
  WorkerAskInput,
  WorkerSession,
} from "../contracts/index.js";
import {
  type AskRelayState,
  decideAskRoute,
  transitionAskRelay,
} from "../governance/ask-relay-kernel.js";
import { AttentionPolicy } from "../governance/execution-policies.js";
import type { TurnKernel } from "../governance/turn-kernel.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";

type ParentNoticePayload = ReturnType<typeof TurnKernel.reduceTurnCompletion>["parentNotice"];

import { withFencedTurn } from "./desk-actions.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import type { PreparedRoleTurn, TranslatedRoleTurn } from "./role-specs.js";

const SESSION_READ_LIST_CHAR_LIMIT = 600;
const SESSION_READ_PAGE_CHAR_LIMIT = 2400;
const MAX_RECEIPT_LINEAGE_HOPS = 4;

function isSameWorkflowUpstreamAllowed(
  ctx: DeskRuntimeContext,
  ownerWorker: WorkerSession,
  actorThreadId: string,
  actorTopicId: string,
): boolean {
  if (ownerWorker.topicId !== actorTopicId) return false;
  const actorWorker = ctx.store.getWorkerSession(actorThreadId);
  if (!actorWorker || actorWorker.topicId !== actorTopicId) return false;
  const runId = actorWorker.workflowRunId;
  if (!runId || ownerWorker.workflowRunId !== runId) return false;
  const wfRun = ctx.store.workflows.getById(runId);
  if (!wfRun || wfRun.topicId !== actorTopicId) return false;
  return WorkflowKernel.isUpstreamWorkflowThread({
    blueprint: wfRun.blueprint,
    nodeStates: wfRun.nodeStates,
    actorThreadId,
    ownerThreadId: ownerWorker.id,
    actorNodeId: actorWorker.workflowNodeId,
  });
}

function isWorkerReceiptLineageAllowed(
  ctx: DeskRuntimeContext,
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
  ctx: DeskRuntimeContext,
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

export function sessionStatsOp(ctx: DeskRuntimeContext, threadId: string): unknown {
  return ctx.store.transaction(() => {
    const stats = ctx.store.receipts.computeSessionStats(threadId);
    return stats ?? { ok: false, code: "thread_not_found" };
  }, "BEGIN");
}

export function sessionActivityOp(ctx: DeskRuntimeContext, threadId: string, limit = 20): unknown {
  return ctx.store.transaction(() => {
    if (!ctx.store.getThreadKind(threadId)) {
      return { ok: false, code: "thread_not_found" };
    }
    return ctx.store.receipts.listActivity(threadId, limit);
  }, "BEGIN");
}

export function sessionReadOp(
  ctx: DeskRuntimeContext,
  input: {
    threadId: string;
    limit?: number;
    messageId?: string;
    offset?: number;
  },
): SessionReadResult | { ok: false; code: "thread_not_found" | "message_not_found" } {
  return ctx.store.transaction(() => {
    const kind = ctx.store.getThreadKind(input.threadId);
    if (!kind) return { ok: false, code: "thread_not_found" as const };
    const worker = kind !== "secretary" ? ctx.store.getWorkerSession(input.threadId) : null;
    const pendingRelays = ctx.store.mailbox.listWorkerAskRelays(input.threadId, true);
    const openAttentionCount = ctx.store
      .listAttentionItems({ status: "open" })
      .filter(
        (item) => item.workerSessionId === input.threadId && AttentionPolicy.isBlocking(item),
      ).length;
    const allMsgs = ctx.store.listMessages(input.threadId);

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
        status: r.status,
      })),
      openAttentionCount,
      messages: items,
    };
  }, "BEGIN");
}

export function handleWorkerAskOp(
  ctx: DeskRuntimeContext,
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
  const askId = `ask_${randomUUID().slice(0, 8)}`;

  if (route === "human_attention") {
    return withFencedTurn(
      ctx,
      params.fence,
      () => {
        const created = ctx.store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: params.topic.id,
          workerSessionId: params.worker.id,
          payload: {
            kind: "user_decision",
            summary: `[${askId}] ${params.input.question}`,
            needs_user_input: params.input.question,
            ...(params.input.options && params.input.options.length > 0
              ? { options: [...params.input.options] }
              : {}),
          },
        });
        return {
          accepted: true,
          route: "human_attention" as const,
          askId,
          attentionItemId: created.id,
        };
      },
      {
        accepted: false,
        route: "human_attention" as const,
        code: "stale_epoch",
      },
      (res) => {
        if (res.attentionItemId) {
          ctx.emitUpdate("attention_updated", {
            topicId: params.topic.id,
            workerSessionId: params.worker.id,
            attentionItemId: res.attentionItemId,
          });
        }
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
        options: params.input.options ?? [],
        receiptIds: params.input.receiptIds ?? [],
        workerEpoch,
        status: "pending_secretary",
      });
      return { accepted: true, route: "secretary_relay" as const, askId };
    },
    { accepted: false, route: "secretary_relay" as const, code: "stale_epoch" },
  );
}

function buildLiveAskRelayState(
  ctx: DeskRuntimeContext,
  worker: WorkerSession,
  target: {
    readonly workerEpoch: number;
    readonly status: "pending_secretary" | "escalated_human" | "answered" | "canceled";
  },
): AskRelayState {
  const currentEpoch = ctx.store.mailbox.getThreadEpoch(worker.id);
  const hasOpenAttention = ctx.store
    .listAttentionItems({ status: "open", topicId: worker.topicId })
    .some((item) => item.workerSessionId === worker.id);

  let workerPhase: AskRelayState["workerPhase"] = "canceled";
  if (worker.workerState === "paused") {
    workerPhase = "canceled";
  } else if (worker.workerState === "done") {
    workerPhase = "done";
  } else if (hasOpenAttention) {
    workerPhase = "waiting_human";
  } else if (
    (worker.workerState === "waiting_user" || worker.workerState === "idle") &&
    target.status === "pending_secretary"
  ) {
    workerPhase = "waiting_secretary";
  } else if (worker.workerState === "running") {
    workerPhase = "running";
  }

  const activeAsk =
    target.status === "pending_secretary" || target.status === "escalated_human"
      ? {
          askId: 1,
          epoch: target.workerEpoch,
          mustAskHuman: false,
          status: target.status,
        }
      : null;

  return {
    workerPhase,
    activeAsk,
    epoch: currentEpoch,
    mailboxPending: target.status === "pending_secretary",
    openAttention: hasOpenAttention,
    resumeCount: 0,
    lastResolution: "none",
  };
}

export function handleReplyWorkerAskOp(
  ctx: DeskRuntimeContext,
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
          askId: 1,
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
        askId: 1,
        expectedEpoch: target.workerEpoch,
      });
      if (!step.accepted) {
        return { ok: false, accepted: false, code: step.reason };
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
  return res;
}

export function resolveTurnParentNotice(params: {
  ctx: DeskRuntimeContext;
  threadId: string;
  settledEpoch: number;
  prepared: PreparedRoleTurn;
  translated: TranslatedRoleTurn;
  fallback: ParentNoticePayload;
  nowIso: string;
}): ParentNoticePayload {
  const { translated, prepared } = params;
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
  };
}

import { randomUUID } from "node:crypto";
import {
  type AttentionItem,
  type DeskResolveAttentionDecision,
  isValidRecommendation,
  type ReplyWorkerAskInput,
  type WorkerAskInput,
} from "../../shared/attention-protocol.js";
import type { Topic, WorkerSession, WorkerState } from "../../shared/session-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import type { DispatchWorkerInput } from "./desk-operations.js";
import { type AttentionMutationPlan, AttentionPolicy } from "./session-policies.js";
import type { SessionStore, StoredWorkerAskRelay } from "./session-store.js";
import type {
  PreparedRoleTurn,
  SessionTurnEngineHooks,
  TranslatedRoleTurn,
} from "./session-turn-engine.js";
import type {
  ApprovalDispatchPayload,
  AskRequest,
  DispatchWorkerResult,
  WorkerAsk,
} from "./session-types.js";

export type DecisionHooks = Pick<
  SessionTurnEngineHooks,
  "runGuarded" | "emitUpdate" | "spawnDelegatedTurn"
>;

export function handleWorkerAskOp(
  store: SessionStore,
  {
    worker,
    topic,
    parentThreadId,
  }: { worker: WorkerSession; topic: Topic; parentThreadId: string | null },
  fence: EpochFenceToken,
  input: WorkerAskInput,
  state: Pick<PreparedRoleTurn["internalState"], "askRequest">,
) {
  const parent = parentThreadId ?? worker.parentThreadId;
  const route = decideAskRoute({
    mustAskHuman: Boolean(input.mustAskHuman),
    hasSecretaryOwner: Boolean(parentThreadId || worker.parentThreadId),
  });
  const options = input.options ?? [];
  if (
    input.recommendedIndex !== undefined &&
    !isValidRecommendation(input.recommendedIndex, options)
  ) {
    return { accepted: false, route, code: "invalid_recommended_index" };
  }
  const askId = `ask_${randomUUID().slice(0, 8)}`;
  const ask: AskRequest = {
    question: input.question,
    options: [...options],
    receiptIds: [...(input.receiptIds ?? [])],
    recommendedIndex: input.recommendedIndex ?? null,
    askId,
    route,
  };
  const fenced = store.fencedTransaction(fence, () => {
    // Direct asks stay private until the worker's settlement transaction commits.
    if (route === "secretary_relay")
      store.mailbox.upsertWorkerAskRelay({
        ...ask,
        targetThreadId: parent ?? "secretary",
        workerSessionId: worker.id,
        topicId: topic.id,
        workerEpoch: store.mailbox.getThreadEpoch(worker.id),
        status: "pending_secretary",
      });
  });
  if (!fenced.committed) return { accepted: false, route, code: "stale_epoch" };
  state.askRequest = ask;
  return { accepted: true, route, askId };
}

export function humanDecision(ask: WorkerAsk, note = ask.question) {
  const { options, recommendedIndex } = ask;
  const suggestedAction =
    recommendedIndex != null && isValidRecommendation(recommendedIndex, options)
      ? options[recommendedIndex]
      : undefined;
  return {
    type: "NEED_DECISION" as const,
    payload: {
      kind: "user_decision" as const,
      summary: `[${ask.askId}] ${note}`,
      needs_user_input: ask.question,
      ...(options.length ? { options: [...options] } : {}),
      ...(suggestedAction !== undefined ? { suggestedAction } : {}),
    },
  };
}

export function pendingAskSummary({
  askId,
  question,
  options,
  receiptIds,
  recommendedIndex,
  status,
}: StoredWorkerAskRelay) {
  return { askId, question, options, receiptIds, recommendedIndex, status };
}

export function resolveTurnParentNotice(params: {
  store: SessionStore;
  settledEpoch: number;
  attentionItemId: string | null;
  prepared: PreparedRoleTurn;
  translated: TranslatedRoleTurn;
  fallback: ParentNoticePayload;
  nowIso: string;
}): ParentNoticePayload {
  const { store, prepared, translated, settledEpoch, attentionItemId, fallback } = params;
  const { worker, workflowRunId } = prepared.internalState;
  if (!worker) return fallback;
  if (translated.inSessionFollowUp || worker.depth >= 2 || workflowRunId) return null;
  const { ask } = translated;
  const threadId = worker.id;
  if (!ask || !prepared.topicId) return fallback;
  if (ask.route === "human_attention" && attentionItemId) {
    store.mailbox.upsertWorkerAskRelay({
      ...ask,
      targetThreadId: threadId,
      workerSessionId: threadId,
      topicId: prepared.topicId,
      workerEpoch: settledEpoch,
      receiptIds: [],
      status: "escalated_human",
      attentionItemId,
    });
  }
  if (ask.route !== "secretary_relay" || !prepared.parentThreadId) return fallback;
  store.mailbox.stampWorkerAskRelayEpoch(threadId, ask.askId, settledEpoch);
  return {
    targetThreadId: prepared.parentThreadId,
    dedupKey: `ask:${threadId}:${ask.askId}`,
    update: {
      kind: "worker_ask",
      wakeSecretary: true,
      targetSessionId: prepared.parentThreadId,
      topicId: prepared.topicId,
      topicTitle: prepared.topicTitle ?? prepared.topicId,
      workerSessionId: threadId,
      workerName: prepared.workerName,
      summary: ask.question,
      blocker: null,
      needsUserInput: ask.question,
      decisionOptions: ask.options,
      ...(ask.recommendedIndex != null ? { recommendedIndex: ask.recommendedIndex } : {}),
      askId: ask.askId,
      receiptIds: ask.receiptIds,
      timestamp: params.nowIso,
    },
  };
}

export function decideAskRoute(input: {
  mustAskHuman: boolean;
  hasSecretaryOwner: boolean;
}): "secretary_relay" | "human_attention" {
  return input.mustAskHuman || !input.hasSecretaryOwner ? "human_attention" : "secretary_relay";
}

// The selected relay must still belong to this turn. Plain review cards do not block replies.
export function canReplyToAsk(
  workerState: WorkerState,
  currentEpoch: number,
  relay: Pick<StoredWorkerAskRelay, "workerEpoch" | "status">,
  blocked: boolean,
): boolean {
  if (currentEpoch !== relay.workerEpoch || workerState === "paused" || workerState === "done")
    return false;
  if (relay.status === "escalated_human") return blocked;
  return (
    relay.status === "pending_secretary" &&
    !blocked &&
    (workerState === "waiting_user" || workerState === "idle")
  );
}

function canReplyInTx(store: SessionStore, worker: WorkerSession, relay: StoredWorkerAskRelay) {
  const blocked = store
    .listAttentionItems({ status: "open", topicId: worker.topicId })
    .some((item) => item.workerSessionId === worker.id && AttentionPolicy.isBlocking(item));
  return canReplyToAsk(worker.workerState, store.mailbox.getThreadEpoch(worker.id), relay, blocked);
}

export type ParentNoticePayload = {
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly update: DeskQueuedUpdate;
} | null;

export function resumeDecisionWorker(
  hooks: DecisionHooks,
  workerId: string,
  prompt: string,
  source: "human" | "secretary",
) {
  const resume = () =>
    hooks.runGuarded(
      source === "human" ? "worker_background_resume" : `resume-worker-ask-${workerId}`,
      () => hooks.spawnDelegatedTurn(workerId, prompt, "secretary"),
    );
  if (source === "human") setImmediate(resume);
  else resume();
}

export function handleReplyWorkerAskOp(
  store: SessionStore,
  hooks: DecisionHooks,
  fence: EpochFenceToken,
  input: ReplyWorkerAskInput,
): unknown {
  const reject = (code: string) => ({ ok: false as const, accepted: false, code });
  const fenced = store.fencedTransaction(fence, () => {
    const worker = store.getWorkerSession(input.workerSessionId);
    if (!worker) return reject("worker_not_found");
    const openRelays = store.mailbox.listWorkerAskRelays(worker.id);
    const target = input.askId
      ? openRelays.find((r) => r.askId === input.askId)
      : openRelays.at(-1);
    if (target?.status !== "pending_secretary") return reject("ask_not_found");
    const answer = input.action === "answer" ? input.answer?.trim() : undefined;
    if (input.action === "answer" && !answer) return reject("missing_answer");
    if (!canReplyInTx(store, worker, target)) return reject("stale_or_invalid_secretary_action");
    const result = {
      ok: true,
      accepted: true,
      askId: target.askId,
      workerSessionId: worker.id,
      topicId: worker.topicId,
    } as const;
    const { attentionItemId: _, answer: _answer, ...relay } = target;
    if (answer) {
      store.mailbox.upsertWorkerAskRelay({ ...relay, status: "answered", answer });
      store.updateWorkerState(worker.id, "running");
      return {
        ...result,
        action: "answered" as const,
        resumePrompt: `[秘书回复 #${target.askId}] ${answer}`,
      };
    }
    const override = input.recommendedIndex;
    const candidate = override ?? relay.recommendedIndex;
    if (
      override !== undefined &&
      override !== -1 &&
      !isValidRecommendation(override, relay.options)
    ) {
      return reject("invalid_recommended_index");
    }
    const recommendedIndex =
      candidate !== null &&
      isValidRecommendation(candidate, relay.options) &&
      relay.options[candidate]
        ? candidate
        : null;
    const ask = { ...relay, recommendedIndex };
    const created = store.createAttentionItem({
      ...humanDecision(ask, input.escalationNote),
      topicId: worker.topicId,
      workerSessionId: worker.id,
    });
    store.mailbox.upsertWorkerAskRelay({
      ...ask,
      status: "escalated_human",
      attentionItemId: created.id,
    });
    return { ...result, action: "escalated_to_human" as const, attentionItemId: created.id };
  });
  if (!fenced.committed) return reject("stale_epoch");
  const res = fenced.value;
  if (!res.ok) return res;
  store.afterCommit(() => {
    const { topicId, workerSessionId } = res;
    if (res.action === "answered") {
      hooks.emitUpdate("worker_updated", { topicId, threadId: workerSessionId, workerSessionId });
      resumeDecisionWorker(hooks, workerSessionId, res.resumePrompt, "secretary");
    } else {
      hooks.emitUpdate("attention_updated", {
        topicId,
        workerSessionId,
        attentionItemId: res.attentionItemId,
      });
    }
  });
  return res;
}

function canResumeHumanDecisionInTx(
  store: SessionStore,
  workerId: string,
  attentionId: string,
): boolean {
  const worker = store.getWorkerSession(workerId);
  if (!worker || worker.dismissedAt) return false;
  const relays = store.mailbox.listWorkerAskRelays(workerId, false);
  const target = relays.find((relay) => relay.attentionItemId === attentionId);
  if (!target) {
    return !relays.some((r) => r.status === "pending_secretary" || r.status === "escalated_human");
  }
  return (
    target.topicId === worker.topicId &&
    target.status === "escalated_human" &&
    canReplyInTx(store, worker, target)
  );
}

export function settleHumanAttentionAskRelayInTx(
  store: SessionStore,
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  resolvedAnswer?: string,
): number {
  if (item.type !== "NEED_DECISION") return 0;
  const answered = decision === "resolve";
  return store.mailbox.settleWorkerAskRelayByAttentionItem({
    attentionItemId: item.id,
    workerSessionId: item.workerSessionId,
    status: answered ? "answered" : "canceled",
    ...(answered && resolvedAnswer ? { answer: resolvedAnswer } : {}),
  });
}

function extractApprovalTaskText(payload: ApprovalDispatchPayload, note?: string): string {
  const candidates = [payload.prompt, payload.taskPrompt, payload.task];
  const baseTask =
    candidates.find((v): v is string => typeof v === "string" && v.trim().length > 0) ??
    "执行已确认的主题任务";
  const trimmedNote = note?.trim();
  return trimmedNote ? `${baseTask}\n\n【审批补充要求】${trimmedNote}` : baseTask;
}

// Only these fields survive approval. Do not spread an entire stored card into dispatch.
function approvalContext(input: ApprovalDispatchPayload | DispatchWorkerInput) {
  const { stage, originMessageId, originText, skills } = input;
  return {
    ...(stage ? { stage } : {}),
    ...(originMessageId ? { originMessageId } : {}),
    ...(originText ? { originText } : {}),
    ...(skills?.length ? { skills: [...skills] } : {}),
  };
}

export function requestDispatchApproval(
  store: SessionStore,
  input: DispatchWorkerInput,
  workerSessionId: string | null,
  originSessionId: string,
  prompt: string,
  brief: string | undefined,
): DispatchWorkerResult {
  const item = store.createAttentionItem({
    type: "APPROVAL_DISPATCH",
    topicId: input.topicId,
    workerSessionId,
    payload: {
      requestedBy: input.requestedBy,
      task: prompt,
      prompt,
      ...(brief ? { brief } : {}),
      ...(input.lifecycleMode ? { lifecycleMode: input.lifecycleMode } : {}),
      originSessionId,
      ...approvalContext(input),
      ...input.extraPayload,
    },
  });
  return { accepted: false, code: "approval_required", attentionItemId: item.id };
}

export function resolveResumePlan(
  store: SessionStore,
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  note?: string,
):
  | {
      kind: "resume";
      task: string;
      answer?: string;
      bounceNote?: string;
      dispatchExtra?: Partial<DispatchWorkerInput>;
    }
  | {
      kind: "error";
      result:
        | { status: 409; code: "attention_not_open" }
        | { status: 404; code: "topic_not_found" };
    }
  | { kind: "close" } {
  if (item.type === "NEED_DECISION" && decision === "resolve" && item.workerSessionId) {
    if (!canResumeHumanDecisionInTx(store, item.workerSessionId, item.id)) {
      return { kind: "error", result: { status: 409, code: "attention_not_open" } };
    }
    const answer = note || (item.payload.options?.[0] ?? "请按推荐方案继续推进并完成主题任务。");
    return { kind: "resume", task: `【用户拍板决定】${answer}`, answer };
  }
  if (item.type === "STALLED_OR_ERROR" && decision === "approve") {
    return {
      kind: "resume",
      task: item.payload.originalTask?.trim() || "请继续完成此前中断的主题任务。",
    };
  }
  if (item.type === "APPROVAL_DISPATCH" && decision === "approve") {
    return {
      kind: "resume",
      task: extractApprovalTaskText(item.payload, note),
      dispatchExtra: {
        ...approvalContext(item.payload),
        brief: item.payload.brief || undefined,
        lifecycleMode: item.payload.lifecycleMode ?? "ephemeral",
        originSessionId: item.payload.originSessionId || undefined,
      },
    };
  }
  if (item.type === "READY_FOR_REVIEW" && decision === "reject" && item.workerSessionId) {
    if (!store.getTopic(item.topicId))
      return { kind: "error", result: { status: 404, code: "topic_not_found" } };
    const rejectNote = note || "验收未通过，请结合反馈修正并重新验证。";
    return {
      kind: "resume",
      task: `【用户打回重做】${rejectNote}`,
      bounceNote: `打回重做：${rejectNote}`,
    };
  }
  return { kind: "close" };
}

export function persistAttentionPlanInTx(
  store: SessionStore,
  threadId: string,
  topicId: string | null,
  plan: AttentionMutationPlan | null,
): string | null {
  if (!plan) return null;
  for (const dismissType of plan.dismissTypes) {
    store.resolveOpenAttentionForWorker(threadId, dismissType, "dismissed");
  }
  if (!plan.create || !topicId) return null;
  const created = store.createAttentionItem({
    ...plan.create,
    topicId,
    workerSessionId: threadId,
  });
  return created.id;
}

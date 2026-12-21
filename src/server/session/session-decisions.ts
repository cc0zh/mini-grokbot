import { randomUUID } from "node:crypto";
import {
  type AttentionItem,
  type AttentionItemType,
  type DeskResolveAttentionDecision,
  isValidRecommendation,
  type ReplyWorkerAskInput,
  type WorkerAskInput,
} from "../../shared/attention-protocol.js";
import type { Topic, WorkerSession, WorkerState } from "../../shared/session-protocol.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import { type DeskQueuedUpdate, escapeXmlAttr } from "../infra/prompt-xml.js";
import type { dispatchWorker } from "./desk-operations.js";
import { type AttentionMutationPlan, AttentionPolicy } from "./session-policies.js";
import type { SessionStore } from "./session-store.js";
import type { SessionTurnEngineHooks } from "./session-turn-engine.js";
import type { ApprovalDispatchPayload, DispatchWorkerResult } from "./session-types.js";

type Relay = ReturnType<SessionStore["mailbox"]["listWorkerAskRelays"]>[number];
export type AskRequest = Omit<WorkerAskInput, "options" | "receiptIds" | "recommendedIndex"> & {
  readonly options: readonly string[];
  readonly receiptIds: readonly string[];
  readonly mustAskHuman: boolean;
  readonly recommendedIndex?: number | null;
  readonly askId?: string;
  readonly route?: "secretary_relay" | "human_attention";
};
export type SettledAsk = AskRequest & { readonly askId: string };
export type DecisionHooks = Pick<
  SessionTurnEngineHooks,
  "runGuarded" | "emitUpdate" | "spawnDelegatedTurn"
>;

export function translateAsk(
  ask: AskRequest | null,
  worker: WorkerSession,
  workflowRunId: string | null,
): { ask?: SettledAsk } {
  if (!ask?.askId || worker.depth >= 2 || workflowRunId) return {};
  return { ask: { ...ask, askId: ask.askId } };
}

export function handleWorkerAskOp(
  store: SessionStore,
  params: {
    worker: WorkerSession;
    topic: Topic;
    parentThreadId: string | null;
    fence: EpochFenceToken;
    input: WorkerAskInput;
    onAskAccepted(ask: AskRequest): void;
  },
) {
  const { input, worker, topic } = params;
  const parent = params.parentThreadId ?? worker.parentThreadId;
  const mustAskHuman = Boolean(input.mustAskHuman);
  const route = decideAskRoute({
    mustAskHuman,
    hasSecretaryOwner: Boolean(params.parentThreadId || worker.parentThreadId),
  });
  const options = [...(input.options ?? [])];
  if (
    input.recommendedIndex !== undefined &&
    !isValidRecommendation(input.recommendedIndex, options)
  ) {
    return { accepted: false, route, code: "invalid_recommended_index" };
  }
  const askId = `ask_${randomUUID().slice(0, 8)}`;
  const ask = {
    ...input,
    options,
    receiptIds: [...(input.receiptIds ?? [])],
    mustAskHuman,
    askId,
    route,
  };
  const fenced = store.fencedTransaction(params.fence, () => {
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
  params.onAskAccepted(ask);
  return { accepted: true, route, askId };
}

export function humanDecision(
  ask: Pick<SettledAsk, "askId" | "question" | "options" | "recommendedIndex">,
  note = ask.question,
) {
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

function attachDecisionRelay(
  store: SessionStore,
  ask: Omit<Parameters<SessionStore["mailbox"]["upsertWorkerAskRelay"]>[0], "status">,
  attentionItemId: string,
) {
  store.mailbox.upsertWorkerAskRelay({ ...ask, status: "escalated_human", attentionItemId });
}

export function pendingAskSummary({
  askId,
  question,
  options,
  receiptIds,
  recommendedIndex,
  status,
}: Relay) {
  return { askId, question, options, receiptIds, recommendedIndex, status };
}

export function formatAskAttrs(u: DeskQueuedUpdate): string[] {
  const attrs: string[] = [];
  if (u.askId) attrs.push(`askId="${escapeXmlAttr(u.askId)}"`);
  if (u.recommendedIndex != null) attrs.push(`recommendedIndex="${String(u.recommendedIndex)}"`);
  if (u.receiptIds?.length) attrs.push(`receiptIds="${escapeXmlAttr(u.receiptIds.join(","))}"`);
  return attrs;
}

export function formatAskOptions(u: DeskQueuedUpdate): string | undefined {
  if (u.kind !== "worker_ask" || !u.decisionOptions?.length) return;
  const formatted = u.decisionOptions
    .map((opt, idx) => `[${idx}] ${opt}${u.recommendedIndex === idx ? "（推荐）" : ""}`)
    .join(" | ");
  return `可选项：${formatted}`;
}

export function resolveTurnParentNotice(params: {
  store: SessionStore;
  threadId: string;
  settledEpoch: number;
  attentionItemId: string | null;
  prepared: {
    readonly topicId: string | null;
    readonly topicTitle: string | null;
    readonly workerName: string | null;
    readonly parentThreadId: string | null;
  };
  translated: { readonly ask?: SettledAsk };
  fallback: ParentNoticePayload;
  nowIso: string;
}): ParentNoticePayload {
  const {
    store,
    translated: { ask },
    prepared,
    settledEpoch,
    threadId,
    attentionItemId,
  } = params;
  if (!ask || !prepared.topicId) return params.fallback;
  if (ask.route === "human_attention" && attentionItemId) {
    attachDecisionRelay(
      store,
      {
        ...ask,
        targetThreadId: threadId,
        workerSessionId: threadId,
        topicId: prepared.topicId,
        workerEpoch: settledEpoch,
        receiptIds: [],
      },
      attentionItemId,
    );
  }
  if (ask.route !== "secretary_relay" || !prepared.parentThreadId) return params.fallback;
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

type AskRelayWorkerPhase = "running" | "waiting_secretary" | "waiting_human" | "done" | "canceled";

type ActiveAskState = {
  readonly askId: number;
  readonly epoch: number;
  readonly mustAskHuman: boolean;
  readonly status: "pending_secretary" | "pending_human_settle" | "escalated_human";
};

interface AskRelayState {
  readonly workerPhase: AskRelayWorkerPhase;
  readonly activeAsk: ActiveAskState | null;
  readonly epoch: number;
  readonly mailboxPending: boolean;
  readonly openAttention: boolean;
  readonly resumeCount: number;
  readonly lastResolution: "none" | "secretary_answer" | "human_answer" | "canceled";
}

type AskRelayEvent =
  | {
      readonly type: "worker_ask";
      readonly askId: number;
      readonly mustAskHuman: boolean;
      readonly hasSecretaryOwner: boolean;
    }
  | {
      readonly type: "secretary_answer";
      readonly askId: number;
      readonly expectedEpoch: number;
    }
  | {
      readonly type: "secretary_escalate_human";
      readonly askId: number;
      readonly expectedEpoch: number;
    }
  | {
      readonly type: "human_resolve";
      readonly askId: number;
      readonly decision: "approve" | "cancel";
    }
  | { readonly type: "worker_settle_ask" }
  | { readonly type: "worker_cancel" }
  | { readonly type: "worker_finish" };

type AskRelayTransitionResult =
  | { readonly accepted: true; readonly next: AskRelayState }
  | { readonly accepted: false; readonly reason: string; readonly next: AskRelayState };

function decideAskRoute(input: {
  mustAskHuman: boolean;
  hasSecretaryOwner: boolean;
}): "secretary_relay" | "human_attention" {
  return input.mustAskHuman || !input.hasSecretaryOwner ? "human_attention" : "secretary_relay";
}

export function projectLiveAskRelayState(input: {
  readonly workerId: string;
  readonly workerState: WorkerState | null;
  readonly currentEpoch: number;
  readonly openAttentionItems: readonly {
    readonly status: string;
    readonly type: AttentionItemType;
    readonly workerSessionId: string | null;
    readonly payload: unknown;
  }[];
  readonly targetRelay: Pick<Relay, "id" | "workerEpoch" | "status">;
}): AskRelayState {
  const hasBlockingAttention = input.openAttentionItems.some(
    (item) => item.workerSessionId === input.workerId && AttentionPolicy.isBlocking(item),
  );
  let workerPhase: AskRelayWorkerPhase = "canceled";
  if (input.workerState === "paused") {
    workerPhase = "canceled";
  } else if (input.workerState === "done") {
    workerPhase = "done";
  } else if (hasBlockingAttention) {
    workerPhase = "waiting_human";
  } else if (
    (input.workerState === "waiting_user" || input.workerState === "idle") &&
    input.targetRelay.status === "pending_secretary"
  ) {
    workerPhase = "waiting_secretary";
  } else if (input.workerState === "running") {
    workerPhase = "running";
  }

  const activeAsk =
    input.targetRelay.status === "pending_secretary" ||
    input.targetRelay.status === "escalated_human"
      ? {
          askId: input.targetRelay.id,
          epoch: input.targetRelay.workerEpoch,
          mustAskHuman: false,
          status: input.targetRelay.status,
        }
      : null;

  return {
    workerPhase,
    activeAsk,
    epoch: input.currentEpoch,
    mailboxPending: input.targetRelay.status === "pending_secretary",
    openAttention: hasBlockingAttention,
    resumeCount: 0,
    lastResolution: "none",
  };
}

export function transitionAskRelay(
  state: AskRelayState,
  event: AskRelayEvent,
): AskRelayTransitionResult {
  const { activeAsk, workerPhase } = state;
  const reject = (reason: string) => ({ accepted: false as const, reason, next: state });
  const accept = (change: Partial<AskRelayState>) => ({
    accepted: true as const,
    next: { ...state, ...change },
  });
  const settle = (lastResolution: "secretary_answer" | "human_answer" | "canceled") => {
    const canceled = lastResolution === "canceled";
    return accept({
      workerPhase: canceled ? "canceled" : "running",
      activeAsk: null,
      mailboxPending: false,
      openAttention: false,
      epoch: canceled ? state.epoch + 1 : state.epoch,
      resumeCount: canceled ? state.resumeCount : state.resumeCount + 1,
      lastResolution,
    });
  };
  const escalate = (ask: ActiveAskState) =>
    accept({
      workerPhase: "waiting_human",
      activeAsk: { ...ask, status: "escalated_human" },
      mailboxPending: false,
      openAttention: true,
    });
  switch (event.type) {
    case "worker_ask": {
      if (workerPhase !== "running" || activeAsk) return reject("worker_not_running_for_ask");
      const direct = decideAskRoute(event) === "human_attention";
      return accept({
        workerPhase: direct ? "running" : "waiting_secretary",
        activeAsk: {
          askId: event.askId,
          epoch: state.epoch,
          mustAskHuman: event.mustAskHuman,
          status: direct ? "pending_human_settle" : "pending_secretary",
        },
        mailboxPending: !direct,
        openAttention: false,
      });
    }
    case "secretary_answer":
    case "secretary_escalate_human":
      if (
        workerPhase !== "waiting_secretary" ||
        activeAsk?.status !== "pending_secretary" ||
        activeAsk.askId !== event.askId ||
        state.epoch !== event.expectedEpoch
      ) {
        return reject("stale_or_invalid_secretary_action");
      }
      return event.type === "secretary_answer" ? settle("secretary_answer") : escalate(activeAsk);
    case "human_resolve":
      if (
        workerPhase !== "waiting_human" ||
        activeAsk?.status !== "escalated_human" ||
        activeAsk.askId !== event.askId ||
        activeAsk.epoch !== state.epoch ||
        !state.openAttention
      ) {
        return reject("invalid_human_resolve");
      }
      return settle(event.decision === "approve" ? "human_answer" : "canceled");
    case "worker_settle_ask":
      if (workerPhase !== "running" || activeAsk?.status !== "pending_human_settle")
        return reject("invalid_worker_settle_ask");
      return escalate(activeAsk);
    case "worker_cancel":
      if (workerPhase === "done" || workerPhase === "canceled") return reject("already_terminal");
      return settle("canceled");
    case "worker_finish":
      if (workerPhase !== "running" || activeAsk) return reject("cannot_finish_while_blocked");
      return accept({ workerPhase: "done", mailboxPending: false, openAttention: false });
  }
}

type ParentNoticePayload = {
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly update: DeskQueuedUpdate;
} | null;

function buildLiveAskRelayState(
  store: SessionStore,
  worker: WorkerSession,
  targetRelay: Relay,
): AskRelayState {
  return projectLiveAskRelayState({
    workerId: worker.id,
    workerState: worker.workerState,
    currentEpoch: store.mailbox.getThreadEpoch(worker.id),
    openAttentionItems: store.listAttentionItems({ status: "open", topicId: worker.topicId }),
    targetRelay,
  });
}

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
  { fence, input }: { fence: EpochFenceToken; input: ReplyWorkerAskInput },
): unknown {
  const reject = (code: string) => ({ ok: false as const, accepted: false, code });
  const fenced = store.fencedTransaction(fence, () => {
    const worker = store.getWorkerSession(input.workerSessionId);
    if (!worker) return reject("worker_not_found");
    const openRelays = store.mailbox.listWorkerAskRelays(worker.id, true);
    const target = input.askId
      ? openRelays.find((r) => r.askId === input.askId)
      : openRelays.at(-1);
    if (target?.status !== "pending_secretary") return reject("ask_not_found");
    const answer = input.action === "answer" ? input.answer?.trim() : undefined;
    if (input.action === "answer" && !answer) return reject("missing_answer");
    const step = transitionAskRelay(buildLiveAskRelayState(store, worker, target), {
      type: answer ? "secretary_answer" : "secretary_escalate_human",
      askId: target.id,
      expectedEpoch: target.workerEpoch,
    });
    if (!step.accepted) return reject(step.reason);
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
    attachDecisionRelay(store, ask, created.id);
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
  if (target.topicId !== worker.topicId) return false;
  const kernelState = buildLiveAskRelayState(store, worker, target);
  return transitionAskRelay(kernelState, {
    type: "human_resolve",
    askId: target.id,
    decision: "approve",
  }).accepted;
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

function buildApprovalDispatchExtra(
  payload: ApprovalDispatchPayload,
): Partial<Parameters<typeof dispatchWorker>[1]> {
  return {
    ...(payload.brief ? { brief: payload.brief } : {}),
    lifecycleMode: payload.lifecycleMode === "long_running" ? "long_running" : "ephemeral",
    ...(payload.stage ? { stage: payload.stage } : {}),
    ...(payload.originSessionId ? { originSessionId: payload.originSessionId } : {}),
    ...(payload.originMessageId ? { originMessageId: payload.originMessageId } : {}),
    ...(payload.originText ? { originText: payload.originText } : {}),
    ...(payload.skills && payload.skills.length > 0 ? { skills: payload.skills } : {}),
  };
}

export function requestDispatchApproval(
  store: SessionStore,
  input: Parameters<typeof dispatchWorker>[1],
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
      ...(input.stage ? { stage: input.stage } : {}),
      originSessionId,
      ...(input.originMessageId ? { originMessageId: input.originMessageId } : {}),
      ...(input.originText ? { originText: input.originText } : {}),
      ...(input.skills?.length ? { skills: [...input.skills] } : {}),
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
      dispatchExtra?: Partial<Parameters<typeof dispatchWorker>[1]>;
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
      dispatchExtra: buildApprovalDispatchExtra(item.payload),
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

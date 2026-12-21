import { z } from "zod";
import { agentTypeSchema } from "./agent-primitives.js";
import {
  taskLifecycleModeSchema,
  verificationStatusSchema,
  workerReceiptStatusSchema,
} from "./session-protocol.js";
import { skillNameListSchema } from "./skill-protocol.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();

const deskResolveAttentionDecisionSchema = z.enum([
  "approve",
  "cancel",
  "resolve",
  "dismiss",
  "reject",
]);
export const decisionAnswerSchema = z.strictObject({
  decision: deskResolveAttentionDecisionSchema,
  note: z.string().trim().max(500).optional(),
});
export type DecisionAnswer = z.infer<typeof decisionAnswerSchema>;
export type ResolveAttention = (item: AttentionItem, answer: DecisionAnswer) => void;

export function attentionSummary({ payload }: AttentionItem, fallback = "需要人工确认") {
  return (
    ("needs_user_input" in payload && payload.needs_user_input?.trim()) ||
    ("question" in payload && payload.question?.trim()) ||
    payload.summary?.trim() ||
    ("task" in payload && payload.task?.trim()) ||
    fallback
  );
}

function isValidRecommendation(index: number, options: readonly string[]) {
  return Number.isInteger(index) && index >= 0 && index < options.length;
}

export function answerDecision(note: string): DecisionAnswer {
  return { decision: "resolve", note: note.trim() };
}

export function decisionEcho(item: AttentionItem, { decision, note }: DecisionAnswer) {
  if (item.type === "NEED_DECISION") return `已答复分歧：${note?.trim() || "采用默认方案"}`;
  if (item.type === "STALLED_OR_ERROR")
    return decision === "approve" ? "已触发异常重试" : "已忽略本次异常";
  return decision === "approve" ? "已确认执行本次派发" : "已跳过本次派发";
}

export function decisionText(
  item: Extract<AttentionItem, { type: "NEED_DECISION" }>,
  answer: DecisionAnswer,
) {
  return (
    answer.note?.trim() || (item.payload.options?.[0] ?? "请按推荐方案继续推进并完成主题任务。")
  );
}

export const workerAskSchema = z.strictObject({
  question: z.string().trim().min(1).max(1200),
  options: z.array(z.string().trim().min(1).max(160)).max(6).optional(),
  recommended_index: z.number().int().min(0).optional(),
  receipt_ids: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
  must_ask_human: z.boolean().optional(),
});

export const replyWorkerAskSchema = z.strictObject({
  workerSessionId: z.string().trim().min(1).max(128),
  askId: z.string().trim().min(1).max(128).optional(),
  action: z.enum(["answer", "escalate_to_human"]),
  answer: z.string().trim().min(1).max(2000).optional(),
  escalationNote: z.string().trim().min(1).max(1200).optional(),
  recommended_index: z.number().int().min(-1).optional(),
});

export function normalizeWorkerAsk(input: z.infer<typeof workerAskSchema>) {
  const { recommended_index, receipt_ids, must_ask_human, ...ask } = input;
  return {
    spec: {
      ...ask,
      options: ask.options ?? [],
      receiptIds: receipt_ids ?? [],
      recommendedIndex: recommended_index ?? null,
    },
    mustAskHuman: must_ask_human ?? false,
  };
}

export function normalizeAskReply(input: z.infer<typeof replyWorkerAskSchema>) {
  const { recommended_index, ...reply } = input;
  return {
    ...reply,
    ...(recommended_index !== undefined ? { recommendedIndex: recommended_index } : {}),
  };
}

export type WorkerAskInput = ReturnType<typeof normalizeWorkerAsk>;
export type ReplyWorkerAskInput = ReturnType<typeof normalizeAskReply>;
export type AskSpec = WorkerAskInput["spec"];
export type WorkerAsk = { readonly askId: string; readonly spec: AskSpec };
export type AskRequest = WorkerAsk & { readonly route: "secretary_relay" | "human_attention" };

export function askError({ recommendedIndex: index, options }: AskSpec) {
  if (index == null || isValidRecommendation(index, options)) return null;
  return {
    accepted: false,
    code: "invalid_recommended_index",
    reason: `recommended_index (${index}) is out of bounds for options (${options.length})`,
  };
}

export function escalatedSpec(spec: AskSpec, reply: ReplyWorkerAskInput) {
  const index = reply.recommendedIndex ?? spec.recommendedIndex;
  return { ...spec, recommendedIndex: index === -1 ? null : index };
}

export function humanDecision({ askId, spec }: WorkerAsk, note = spec.question) {
  const { options, recommendedIndex } = spec;
  const suggestedAction = recommendedIndex == null ? undefined : options[recommendedIndex];
  return {
    type: "NEED_DECISION" as const,
    payload: {
      kind: "user_decision" as const,
      summary: `[${askId}] ${note}`,
      needs_user_input: spec.question,
      ...(options.length ? { options } : {}),
      ...(suggestedAction !== undefined ? { suggestedAction } : {}),
    },
  };
}

export function askSummary({ spec: { question, options } }: WorkerAsk) {
  return {
    question,
    detail: options.length ? `${question}（可选：${options.join(" / ")}）` : question,
  };
}

export function askNotice({ askId, spec }: WorkerAsk) {
  return { askId, spec, summary: spec.question, needsUserInput: spec.question };
}

// Pre-upgrade mailbox notices carry the presentation fields at the top level.
export function formatAskNotice(notice: {
  askId?: string;
  spec?: AskSpec;
  decisionOptions?: readonly string[];
  receiptIds?: readonly string[];
  recommendedIndex?: number | null;
}) {
  const { askId, spec } = notice;
  const options = spec?.options ?? notice.decisionOptions;
  const { recommendedIndex, receiptIds } = spec ?? notice;
  const attrs = {
    ...(askId ? { askId } : {}),
    ...(recommendedIndex != null ? { recommendedIndex: String(recommendedIndex) } : {}),
    ...(receiptIds?.length ? { receiptIds: receiptIds.join(",") } : {}),
  };
  const line = options?.length
    ? `可选项：${options.map((opt, idx) => `[${idx}] ${opt}${recommendedIndex === idx ? "（推荐）" : ""}`).join(" | ")}`
    : "";
  return { attrs, line };
}

export function resolveDecision(item: AttentionItem | null, stored?: string) {
  const payload = item?.payload;
  const options =
    payload && "options" in payload && Array.isArray(payload.options)
      ? payload.options.filter((opt) => typeof opt === "string" && opt.trim())
      : [];
  const recommendedIdx = resolveRecommendedDecisionIndex(
    options,
    item?.type === "NEED_DECISION" ? item.payload.suggestedAction : undefined,
  );
  const selectedOpt =
    stored && options.includes(stored) ? stored : (options[Math.max(recommendedIdx, 0)] ?? "");
  return { options, recommendedIdx, selectedOpt };
}

export function resolveRecommendedDecisionIndex(
  options: readonly string[],
  suggestedAction?: unknown,
): number {
  if (options.length === 0) return -1;
  if (typeof suggestedAction === "string" && suggestedAction.trim()) {
    const hint = suggestedAction.trim().toLowerCase();
    const exactMatched = options.findIndex((opt) => opt.trim().toLowerCase() === hint);
    if (exactMatched >= 0) return exactMatched;
    const fuzzyMatched = options.findIndex((opt) => {
      const low = opt.trim().toLowerCase();
      return low.includes(hint) || hint.includes(low);
    });
    if (fuzzyMatched >= 0) return fuzzyMatched;
  }
  return options.findIndex((opt) =>
    /(?:^推荐[:：]|[（([]\s*(?:推荐|Recommended)\s*[）)\]])/i.test(opt.trim()),
  );
}

export const attentionItemTypeSchema = z.enum([
  "APPROVAL_DISPATCH",
  "NEED_DECISION",
  "READY_FOR_REVIEW",
  "STALLED_OR_ERROR",
]);
export const attentionItemStatusSchema = z.enum(["open", "resolved", "dismissed"]);

const attentionBaseFields = {
  id,
  status: attentionItemStatusSchema,
  topicId: id,
  workerSessionId: id.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  resolvedAt: timestamp.nullable(),
};

const attentionScheduleKindSchema = z.enum(["once", "recurring"]);

export const approvalDispatchPayloadSchema = z.strictObject({
  requestedBy: z.enum(["secretary", "schedule"]).optional(),
  task: z.string().optional(),
  taskPrompt: z.string().optional(),
  brief: z.string().optional(),
  prompt: z.string().optional(),
  stage: z.string().optional(),
  agentType: agentTypeSchema.optional(),
  scheduleId: z.string().optional(),
  kind: attentionScheduleKindSchema.optional(),
  digestHash: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
  lifecycleMode: taskLifecycleModeSchema.optional(),
  originSessionId: z.string().optional(),
  originMessageId: z.string().optional(),
  originText: z.string().optional(),
  summary: z.string().optional(),
  skills: skillNameListSchema.optional(),
});

const receiptFields = {
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  needs_user_input: z.string().optional(),
  blocker: z.string().optional(),
  options: z.array(z.string()).optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  verificationStatus: verificationStatusSchema.optional(),
  treeVerified: z.boolean().optional(),
  verifiedTreeSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  unverified: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  originalTask: z.string().optional(),
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
};
const scheduledFields = {
  scheduleId: z.string().optional(),
  digestHash: z.string().optional(),
  taskPrompt: z.string().optional(),
  prompt: z.string().optional(),
  task: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
};
const joinFields = {
  joinNodeId: z.string().optional(),
  candidateBranchCount: z.int().nonnegative().optional(),
};

export const needDecisionPayloadSchema = z.strictObject({
  ...receiptFields,
  ...scheduledFields,
  ...joinFields,
  kind: z.enum(["user_decision", "cross_topic_escalation", "once", "recurring"]).optional(),
  question: z.string().optional(),
  reason: z.string().optional(),
  targetTopicHint: z.string().optional(),
  suggestedAction: z.string().optional(),
});

export const readyForReviewPayloadSchema = z.strictObject({
  ...receiptFields,
  ...joinFields,
  stage: z.string().optional(),
  rewindNotice: z.string().optional(),
});

export const stalledOrErrorPayloadSchema = z.strictObject({
  ...receiptFields,
  ...scheduledFields,
  kind: attentionScheduleKindSchema.optional(),
});

export const attentionItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("APPROVAL_DISPATCH"),
    payload: approvalDispatchPayloadSchema,
  }),
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("NEED_DECISION"),
    payload: needDecisionPayloadSchema,
  }),
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("READY_FOR_REVIEW"),
    payload: readyForReviewPayloadSchema,
  }),
  z.strictObject({
    ...attentionBaseFields,
    type: z.literal("STALLED_OR_ERROR"),
    payload: stalledOrErrorPayloadSchema,
  }),
]);

export type AttentionItemType = z.infer<typeof attentionItemTypeSchema>;
export type AttentionItemStatus = z.infer<typeof attentionItemStatusSchema>;
export type AttentionItem = z.infer<typeof attentionItemSchema>;

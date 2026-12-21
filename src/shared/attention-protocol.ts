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

export const deskResolveAttentionDecisionSchema = z.enum([
  "approve",
  "cancel",
  "resolve",
  "dismiss",
  "reject",
]);
export type DeskResolveAttentionDecision = z.infer<typeof deskResolveAttentionDecisionSchema>;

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
    ...ask,
    ...(recommended_index !== undefined ? { recommendedIndex: recommended_index } : {}),
    ...(receipt_ids ? { receiptIds: receipt_ids } : {}),
    ...(must_ask_human !== undefined ? { mustAskHuman: must_ask_human } : {}),
  };
}

export function normalizeAskReply(input: z.infer<typeof replyWorkerAskSchema>) {
  const { recommended_index, ...reply } = input;
  return {
    ...reply,
    ...(recommended_index !== undefined ? { recommendedIndex: recommended_index } : {}),
  };
}

export function isValidRecommendation(index: number, options: readonly string[]): boolean {
  return Number.isInteger(index) && index >= 0 && index < options.length;
}

export type WorkerAskInput = ReturnType<typeof normalizeWorkerAsk>;
export type ReplyWorkerAskInput = ReturnType<typeof normalizeAskReply>;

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

export const needDecisionPayloadSchema = z.strictObject({
  kind: z.enum(["user_decision", "cross_topic_escalation", "once", "recurring"]).optional(),
  status: workerReceiptStatusSchema.optional(),
  summary: z.string().optional(),
  question: z.string().optional(),
  needs_user_input: z.string().optional(),
  options: z.array(z.string()).optional(),
  blocker: z.string().optional(),
  changedFiles: z.array(z.string()).optional(),
  verification: z.string().optional(),
  verificationStatus: verificationStatusSchema.optional(),
  treeVerified: z.boolean().optional(),
  verifiedTreeSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  unverified: z.string().optional(),
  reason: z.string().optional(),
  targetTopicHint: z.string().optional(),
  suggestedAction: z.string().optional(),
  originalTask: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  scheduleId: z.string().optional(),
  digestHash: z.string().optional(),
  taskPrompt: z.string().optional(),
  prompt: z.string().optional(),
  task: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
  joinNodeId: z.string().optional(),
  candidateBranchCount: z.int().nonnegative().optional(),
});

export const readyForReviewPayloadSchema = z.strictObject({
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
  stage: z.string().optional(),
  rewindNotice: z.string().optional(),
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
  joinNodeId: z.string().optional(),
  candidateBranchCount: z.int().nonnegative().optional(),
});

export const stalledOrErrorPayloadSchema = z.strictObject({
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
  originalTask: z.string().optional(),
  checkpointId: z.string().nullable().optional(),
  scheduleId: z.string().optional(),
  kind: attentionScheduleKindSchema.optional(),
  digestHash: z.string().optional(),
  taskPrompt: z.string().optional(),
  prompt: z.string().optional(),
  task: z.string().optional(),
  pendingCompletion: z.boolean().optional(),
  workflowRunId: z.string().optional(),
  workflowTitle: z.string().optional(),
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

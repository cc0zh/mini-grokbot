import { z } from "zod";

export const SESSION_KINDS = ["secretary", "coworker", "subagent"] as const;
export const sessionKindSchema = z.enum(SESSION_KINDS);
export type SessionKind = z.infer<typeof sessionKindSchema>;

export const MESSAGE_SENDER_KINDS = [
  "user",
  "secretary",
  "coworker",
  "workflow",
  "subagent",
] as const;
export const messageSenderKindSchema = z.enum(MESSAGE_SENDER_KINDS);
export type MessageSenderKind = z.infer<typeof messageSenderKindSchema>;

export const WORKER_STATES = [
  "idle",
  "running",
  "waiting_user",
  "paused",
  "done",
  "stalled",
] as const;
export const workerStateSchema = z.enum(WORKER_STATES);
export type WorkerState = z.infer<typeof workerStateSchema>;

export const WORKER_RECEIPT_STATUSES = [
  "done",
  "waiting_user",
  "stalled",
  "error",
  "interrupted",
] as const;
export const workerReceiptStatusSchema = z.enum(WORKER_RECEIPT_STATUSES);
export type WorkerReceiptStatus = z.infer<typeof workerReceiptStatusSchema>;

export const DESK_RUN_FINISHED_STATUSES = [
  "completed",
  "waiting_user",
  "stalled",
  "error",
  "interrupted",
] as const;
export const deskRunFinishedStatusSchema = z.enum(DESK_RUN_FINISHED_STATUSES);
export type DeskRunFinishedStatus = z.infer<typeof deskRunFinishedStatusSchema>;

export const VERIFICATION_STATUSES = ["passed", "failed", "unverified"] as const;
export const verificationStatusSchema = z.enum(VERIFICATION_STATUSES);
export type VerificationStatus = z.infer<typeof verificationStatusSchema>;

export const RUN_STATUSES = ["running", "completed", "failed"] as const;
export const runStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const RUN_FAILURES = [
  "timeout",
  "model_error",
  "model_config",
  "model_output_truncated",
  "interrupted",
  "internal_error",
  "context_overflow",
] as const;
export const runFailureSchema = z.enum(RUN_FAILURES);
export type RunFailure = z.infer<typeof runFailureSchema>;

export const RUN_OWNER_KINDS = ["human", "secretary", "schedule", "system"] as const;
export const runOwnerKindSchema = z.enum(RUN_OWNER_KINDS);
export type RunOwnerKind = z.infer<typeof runOwnerKindSchema>;

export const MAILBOX_SIGNAL_KINDS = [
  "human_turn",
  "steered_receipt",
  "parent_notice",
  "worker_dispatch",
] as const;
export const mailboxSignalKindSchema = z.enum(MAILBOX_SIGNAL_KINDS);
export type MailboxSignalKind = z.infer<typeof mailboxSignalKindSchema>;

export const WORKER_ASK_RELAY_STATUSES = [
  "pending_secretary",
  "escalated_human",
  "answered",
  "canceled",
] as const;
export const workerAskRelayStatusSchema = z.enum(WORKER_ASK_RELAY_STATUSES);
export type WorkerAskRelayStatus = z.infer<typeof workerAskRelayStatusSchema>;

export const SESSION_LOOP_TERMINAL_STATUSES = [
  "completed",
  "truncated",
  "aborted",
  "error",
] as const;
export const sessionLoopTerminalStatusSchema = z.enum(SESSION_LOOP_TERMINAL_STATUSES);
export type SessionLoopTerminalStatus = z.infer<typeof sessionLoopTerminalStatusSchema>;

export const DESK_QUEUED_UPDATE_KINDS = [
  "worker_done",
  "worker_waiting_user",
  "worker_ask",
  "worker_stalled",
  "worker_error",
  "worker_interrupted",
  "dispatch_canceled",
  "workflow_waiting_human",
  "workflow_completed",
  "workflow_failed",
] as const;
export const deskQueuedUpdateKindSchema = z.enum(DESK_QUEUED_UPDATE_KINDS);
export type DeskQueuedUpdateKind = z.infer<typeof deskQueuedUpdateKindSchema>;

export const DESK_UPDATE_REASONS = [
  "topic_created",
  "topic_updated",
  "message_committed",
  "attention_updated",
  "worker_updated",
  "schedule_updated",
  "checkpoint_updated",
  "session_handoff",
  "memory_updated",
  "workflow_updated",
] as const;
export const deskUpdateReasonSchema = z.enum(DESK_UPDATE_REASONS);
export type DeskUpdateReason = z.infer<typeof deskUpdateReasonSchema>;

export const DESK_RESOLVE_ATTENTION_DECISIONS = [
  "approve",
  "cancel",
  "resolve",
  "dismiss",
  "reject",
] as const;
export const deskResolveAttentionDecisionSchema = z.enum(DESK_RESOLVE_ATTENTION_DECISIONS);
export type DeskResolveAttentionDecision = z.infer<typeof deskResolveAttentionDecisionSchema>;

export const FORK_PROMOTE_STRATEGIES = ["adopt_branch_tree", "strict_patch"] as const;
export const forkPromoteStrategySchema = z.enum(FORK_PROMOTE_STRATEGIES);
export type ForkPromoteStrategy = z.infer<typeof forkPromoteStrategySchema>;

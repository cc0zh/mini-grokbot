import type { z } from "zod";
import type {
  AttentionItemType,
  approvalDispatchPayloadSchema,
  needDecisionPayloadSchema,
  readyForReviewPayloadSchema,
  stalledOrErrorPayloadSchema,
} from "../../shared/attention-protocol.js";
import type { TaskLifecycleMode, TaskTodo } from "../../shared/session-protocol.js";

export const MAILBOX_SIGNAL_KINDS = [
  "human_turn",
  "steered_receipt",
  "parent_notice",
  "worker_dispatch",
] as const;

export const WORKER_ASK_RELAY_STATUSES = [
  "pending_secretary",
  "escalated_human",
  "answered",
  "canceled",
] as const;
export type WorkerAskRelayStatus = (typeof WORKER_ASK_RELAY_STATUSES)[number];

export type SessionLoopTerminalStatus = "completed" | "truncated" | "aborted" | "error";

export type SessionActivityKind =
  | "turn_start"
  | "turn_end"
  | "tool_execution_start"
  | "tool_execution_update"
  | "tool_execution_end"
  | "text_start"
  | "text_delta"
  | "thinking_start"
  | "thinking_delta"
  | "toolcall_start"
  | "toolcall_delta"
  | "stream_keepalive";
export type SessionProgressCause = "model" | "text" | "tool";
export type SessionActivityType = SessionActivityKind;

export interface SessionActivityEvent {
  kind: SessionActivityKind;
  cause: SessionProgressCause;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  targetKey?: string;
  observationHash?: string;
  at: number;
}

export interface DeskToolActivityEvent {
  phase: "started" | "finished";
  toolName: string;
  phrase: string;
  detail: string | null;
  isError?: boolean;
  durationMs?: number;
}

export interface TopicWorkflowSummaryItem {
  workflowRunId: string;
  title: string;
  presetId: string | null;
  status: string;
  stoppedByUser?: boolean | undefined;
  derivedFromSnapshotId?: string | null | undefined;
  derivedFromBranchKey?: string | null | undefined;
  branches?:
    | readonly {
        readonly branchKey: string;
        readonly label: string;
        readonly snapshotId: string;
        readonly status: string;
        readonly changedFiles: readonly string[];
      }[]
    | undefined;
}

export interface RawCheckpointRelay {
  id: string;
  stage: string | null;
  kind: string;
  intentSummary: string;
  decisionNotes: string;
  files: string[];
  createdAt: string;
}

export type ApprovalDispatchPayload = z.infer<typeof approvalDispatchPayloadSchema>;
export type NeedDecisionPayload = z.infer<typeof needDecisionPayloadSchema>;
export type ReadyForReviewPayload = z.infer<typeof readyForReviewPayloadSchema>;
export type StalledOrErrorPayload = z.infer<typeof stalledOrErrorPayloadSchema>;

export interface AttentionPayloadMap {
  APPROVAL_DISPATCH: ApprovalDispatchPayload;
  NEED_DECISION: NeedDecisionPayload;
  READY_FOR_REVIEW: ReadyForReviewPayload;
  STALLED_OR_ERROR: StalledOrErrorPayload;
}

export type AttentionCreateInput = {
  [K in AttentionItemType]: {
    readonly type: K;
    readonly topicId: string;
    readonly workerSessionId?: string | null;
    readonly payload?: AttentionPayloadMap[K];
  };
}[AttentionItemType];

export interface DeskUpdateTaskMetaBody {
  stage?: string | null | undefined;
  bounce?: boolean | undefined;
  note?: string | undefined;
  todos?: TaskTodo[] | undefined;
  lifecycleMode?: TaskLifecycleMode | undefined;
}

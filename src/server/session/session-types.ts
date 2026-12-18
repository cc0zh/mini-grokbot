import type { z } from "zod";
import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";
import type {
  approvalDispatchPayloadSchema,
  needDecisionPayloadSchema,
  readyForReviewPayloadSchema,
  stalledOrErrorPayloadSchema,
} from "../../shared/attention-protocol.js";
import type { TaskLifecycleMode, TaskTodo } from "../../shared/session-protocol.js";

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

export interface DeskUpdateTaskMetaBody {
  stage?: string | null | undefined;
  bounce?: boolean | undefined;
  note?: string | undefined;
  todos?: TaskTodo[] | undefined;
  lifecycleMode?: TaskLifecycleMode | undefined;
}

export interface ToolReceiptReplayRow {
  readonly receiptId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly seq: number;
  readonly toolName: string;
  readonly argsSummary: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly byteLen: number;
  readonly lineCount: number;
  readonly outputBlobId: string;
  readonly targetPath: string;
  readonly fileSha256: string;
  readonly isReadTool: boolean;
  readonly createdAt: string;
  readonly inputMessageId?: string | null | undefined;
  readonly llmTurnIndex?: number | undefined;
  readonly toolCallId: string;
  readonly argsJson: string;
  readonly replayText: string;
  readonly folded: boolean;
}

export interface ToolExecutionCapture {
  readonly seq: number;
  readonly llmTurnIndex?: number | undefined;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly rawOutput: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly postExecTreeSha256?: string;
}

export interface StaleReadNotice {
  readonly receiptId: string;
  readonly path: string;
  readonly reason: "modified" | "deleted";
}

export interface InheritedFileReadBaseline {
  readonly path: string;
  readonly sha256: string;
  readonly receiptId: string;
  readonly sourceThreadId: string;
  readonly updatedAt: string;
}

export interface InheritedReadSlice {
  readonly receiptId: string;
  readonly path: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export type FileWriteFreshnessCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "stale_file_write_blocked";
      readonly path: string;
      readonly reason: "modified" | "deleted";
      readonly receiptId: string;
      readonly message: string;
    };

export interface DispatchedWorkerRecord {
  topicId: string;
  workerSessionId?: string;
  attentionItemId?: string;
  brief?: string;
  prompt: string;
  dispatchedPrompt?: string;
}

export interface ObservedFileMutation {
  readonly path: string;
  readonly seq: number;
}

export interface ObservedScriptRun {
  readonly command: string;
  readonly args?: readonly string[];
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly blockedCode?: string;
  readonly seq?: number;
  readonly postExecTreeSha256?: string;
}

export interface EmpiricalTurnEvidence {
  readonly dispatchedWorkers: readonly DispatchedWorkerRecord[];
  readonly changedFiles: readonly string[];
  readonly fileMutations?: readonly ObservedFileMutation[];
  readonly verificationNotes: readonly string[];
  readonly scriptRuns?: readonly ObservedScriptRun[];
  readonly currentTreeSha256?: string | null;
  readonly askRequest: {
    readonly question: string;
    readonly options: readonly string[];
    readonly receiptIds: readonly string[];
    readonly mustAskHuman: boolean;
    readonly recommendedIndex?: number | null;
    readonly askId?: string;
    readonly route?: "secretary_relay" | "human_attention";
  } | null;
}

export interface InspectReceiptInput {
  readonly receiptId: string;
  readonly offsetLine?: number;
  readonly limitLines?: number;
  readonly tailLines?: number;
  readonly grep?: string;
}

export interface WorkerAskInput {
  readonly question: string;
  readonly options?: readonly string[];
  readonly recommendedIndex?: number;
  readonly receiptIds?: readonly string[];
  readonly mustAskHuman?: boolean;
}

export interface ReplyWorkerAskInput {
  readonly workerSessionId: string;
  readonly askId?: string;
  readonly action: "answer" | "escalate_to_human";
  readonly answer?: string;
  readonly escalationNote?: string;
  readonly recommendedIndex?: number;
}

type SubagentMode = "scout" | "subworker";
export type AwaitedSubagentStatus = "completed" | "failed" | "cancelled";

export interface SpawnSubagentInput {
  readonly mode?: SubagentMode;
  readonly agentType?: AgentType;
  readonly brief: string;
  readonly prompt: string;
  readonly packs?: readonly CapabilityPackId[];
  readonly verifyCommand?: string;
  readonly writeScope?: readonly string[];
  readonly wait?: boolean;
}

export type SpawnSubagentResult =
  | {
      readonly accepted: true;
      readonly mode: SubagentMode;
      readonly agentType: Exclude<AgentType, "general">;
      readonly subagentSessionId: string;
      readonly snapshotId: string | null;
      readonly allowedPacks: readonly CapabilityPackId[];
      readonly waited?: boolean;
      readonly status?: AwaitedSubagentStatus;
      readonly report?: string;
      readonly verifiedFiles?: readonly string[];
    }
  | {
      readonly accepted: false;
      readonly code:
        | "unavailable"
        | "depth_limit_exceeded"
        | "capability_pack_escalation"
        | "invalid_command"
        | "desk_meta_forbidden"
        | "invalid_path"
        | "fanout_limit_reached"
        | "parent_not_found"
        | "snapshot_fork_failed"
        | "workflow_subagent_forbidden"
        | "agent_type_forbidden"
        | "readonly_sandbox_violation";
      readonly reason?: string;
    };

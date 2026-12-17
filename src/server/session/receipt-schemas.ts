import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";

export interface ToolReceiptRecord {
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
}

export interface ToolReceiptReplayRow extends ToolReceiptRecord {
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

export interface InspectReceiptResult {
  readonly ok: true;
  readonly receiptId: string;
  readonly toolName: string;
  readonly argsSummary: string;
  readonly totalLines: number;
  readonly byteLen: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly truncated: boolean;
  readonly content: string;
}

export type SessionStatsAnomaly =
  | "repeated_failure_streak"
  | "same_target_loop"
  | "high_reread_churn";

export interface SessionStatsResult {
  readonly ok: true;
  readonly threadId: string;
  readonly sessionKind: string;
  readonly state: string;
  readonly durationMs: number;
  readonly totalTurns: number;
  readonly totalToolCalls: number;
  readonly failureCount: number;
  readonly topTools: readonly { readonly toolName: string; readonly count: number }[];
  readonly lastActiveAt: string | null;
  readonly idleMs: number;
  readonly anomalies: readonly SessionStatsAnomaly[];
}

export interface SessionActivityItem {
  readonly receipt_id: string;
  readonly tool_name: string;
  readonly args_summary: string;
  readonly ok: boolean;
  readonly duration_ms: number;
  readonly byte_len: number;
  readonly at: string;
}

export interface SessionActivityResult {
  readonly ok: true;
  readonly threadId: string;
  readonly items: readonly SessionActivityItem[];
  readonly total: number;
}

export interface SessionReadMessageItem {
  readonly id: string;
  readonly author: "user" | "assistant";
  readonly senderKind?: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLength: number;
  readonly nextOffset: number | null;
  readonly createdAt: string;
}

export interface SessionReadResult {
  readonly ok: true;
  readonly threadId: string;
  readonly state: string;
  readonly pendingAsks: readonly {
    readonly askId: string;
    readonly question: string;
    readonly options: readonly string[];
    readonly receiptIds: readonly string[];
    readonly recommendedIndex: number | null;
    readonly status: string;
  }[];
  readonly openAttentionCount: number;
  readonly messages: readonly SessionReadMessageItem[];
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

export type SubagentMode = "scout" | "subworker";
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

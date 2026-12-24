/**
 * Core execution kernel domain types (Topic, Thread, Run, RunPolicy, Message).
 * Zero Node/runtime imports.
 */

import type { DecisionCard, DecisionRecord } from "./decisions.js";

export interface RunPolicy {
  readOnly?: boolean;
  network?: boolean;
  allowDelegation?: boolean;
  timeoutMs?: number;
  allowedTools?: string[];
  deniedTools?: string[];
  writableGlobs?: string[];
  maxTurns?: number;
  orchestrator?: boolean;
  requireApprovalFor?: string[];
}

export interface ModelOverride {
  model?: string;
  maxTokens?: number;
  contextWindow?: number;
  reasoningEffort?: string;
}

export interface Topic {
  id: string;
  title: string;
  workspacePath: string;
  defaultPolicy?: RunPolicy;
  createdAt: number;
  updatedAt: number;
}

export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
  id: string;
  text: string;
  status: TodoStatus;
}

export interface Thread {
  id: string;
  topicId: string | null;
  parentThreadId: string | null;
  title: string;
  defaultPolicy: RunPolicy;
  model?: string | null;
  worktreePath: string | null;
  baseRef: string | null;
  headRef: string | null;
  compactedSummary: string | null;
  compactedBeforeId: number | null;
  todos: TodoItem[];
  createdAt: number;
  updatedAt: number;
}

export type RunStatus = "running" | "waiting_decision" | "completed" | "failed" | "canceled";

export type ExecutionFailureCode =
  | "timeout"
  | "context_overflow"
  | "max_turns"
  | "aborted"
  | "error";

export interface ExecutionEvidence {
  runId: string;
  threadId: string;
  changedFiles: string[];
  blockedToolAttempts: Array<{ toolName: string; code: string }>;
  llmTurnCount: number;
  toolCallCount: number;
  snapshotRef?: string | null;
}

export type ExecutionOutcome =
  | {
      kind: "completed";
      replyText: string | null;
      evidence: ExecutionEvidence;
    }
  | {
      kind: "waiting_decision";
      decisionId: string;
      decision: DecisionCard;
      replyText: string | null;
      evidence: ExecutionEvidence;
    }
  | {
      kind: "failed";
      failureCode: ExecutionFailureCode;
      error: string;
      retryable: boolean;
      replyText: string | null;
      evidence: ExecutionEvidence;
    }
  | {
      kind: "canceled";
      reason: string;
      replyText: string | null;
      evidence: ExecutionEvidence;
    };

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface Run {
  id: string;
  threadId: string;
  status: RunStatus;
  policy: RunPolicy;
  decisionId?: string | null;
  decision: DecisionCard | null;
  usage: RunUsage | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export type MessageRole = "user" | "assistant" | "tool" | "system";

export interface MessageAttachmentRef {
  sha256: string;
  mimeType: string;
  name: string;
  width: number;
  height: number;
  bytes: number;
  relPath: string;
  url?: string;
}

export interface ToolCallContent {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; call: ToolCallContent }
  | { type: "tool_result"; toolCallId: string; name: string; content: string; isError?: boolean }
  | { type: "image"; attachment: MessageAttachmentRef }
  | { type: "decision_ref"; decisionId: string; title: string; status: string }
  | { type: "artifact_ref"; label: string; ref: string; kind: string };

export interface MessageContent {
  text?: string;
  parts?: MessagePart[];
  attachments?: MessageAttachmentRef[];
  meta?: Record<string, unknown>;
}

export interface Message {
  id: number;
  threadId: string;
  runId: string | null;
  role: MessageRole;
  content: MessageContent;
  checkpointRef: string | null;
  rewoundAt: number | null;
  createdAt: number;
}

export type RewindMode = "files_and_context" | "files_only";

export type CoreSseEvent =
  | { type: "topic.upsert"; topic: Topic }
  | { type: "topic.deleted"; topicId: string }
  | { type: "thread.upsert"; thread: Thread }
  | { type: "thread.deleted"; threadId: string }
  | { type: "run.upsert"; run: Run }
  | { type: "run.delta"; runId: string; threadId: string; text: string }
  | { type: "run.delta.reset"; runId: string; threadId: string }
  | {
      type: "run.tool";
      runId: string;
      threadId: string;
      phase: "started" | "finished";
      toolCallId: string;
      toolName: string;
      isError?: boolean;
      summary?: string;
    }
  | { type: "message.upsert"; message: Message }
  | { type: "messages.rewound"; threadId: string; fromMessageId: number; rewoundAt: number }
  | { type: "decision.upsert"; decision: DecisionRecord };

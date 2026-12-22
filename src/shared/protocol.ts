/**
 * Cross-tier single contract for the first-principles kernel (M1+).
 * Browser and server share these exact types with zero runtime dependencies.
 */

export interface Topic {
  id: string;
  title: string;
  workspacePath: string;
  createdAt: number;
  updatedAt: number;
}

export type TodoStatus = "pending" | "in_progress" | "done";

export interface TodoItem {
  id: string;
  text: string;
  status: TodoStatus;
}

export interface RunPolicy {
  readOnly?: boolean;
  timeoutMs?: number;
  allowedTools?: string[];
  deniedTools?: string[];
  writableGlobs?: string[];
  maxTurns?: number;
  orchestrator?: boolean;
}

export interface Thread {
  id: string;
  topicId: string | null;
  parentThreadId: string | null;
  title: string;
  defaultPolicy: RunPolicy;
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

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type DecisionBlock =
  | { kind: "markdown"; text: string }
  | {
      kind: "diff";
      label?: string;
      diff: string;
      stats?: { files: number; insertions: number; deletions: number };
    };

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  tone?: "default" | "primary" | "danger";
}

export interface DecisionResolution {
  optionId?: string;
  text?: string;
  resolvedAt: number;
}

/**
 * Universal decision card protocol.
 * Used identically for ask_user, dangerous-action approval, and multi-worktree comparison.
 */
export interface DecisionCard {
  id: string;
  title: string;
  blocks: DecisionBlock[];
  options: DecisionOption[];
  allowFreeText?: boolean;
  status: "pending" | "resolved" | "canceled";
  resolution?: DecisionResolution;
  meta?: Record<string, unknown>;
}

export interface Run {
  id: string;
  threadId: string;
  status: RunStatus;
  policy: RunPolicy;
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
  | { type: "image"; attachment: MessageAttachmentRef };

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

export type ScheduleKind = "once" | "interval" | "cron";

export interface Schedule {
  id: string;
  topicId: string;
  threadId: string | null;
  title: string;
  prompt: string;
  policy: RunPolicy;
  kind: ScheduleKind;
  intervalMs: number | null;
  cronExpr?: string | null;
  nextRunAt: number;
  enabled: boolean;
  onlyOnWorkspaceChange?: boolean;
  lastWorkspaceDigest: string | null;
  lastRunAt: number | null;
  createdAt: number;
}

export type RewindMode = "files_and_context" | "files_only";

export type SseEvent =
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
  | { type: "schedule.upsert"; schedule: Schedule }
  | { type: "schedule.deleted"; scheduleId: string };

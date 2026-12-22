/**
 * Cross-tier single contract barrel for the first-principles kernel (M1+).
 * Browser and server share these exact types with zero runtime dependencies.
 *
 * Domain types live in ./core.ts, ./decisions.ts, ./schedule.ts, and ./workflow.ts;
 * this barrel re-exports all of them for 100% backwards compatibility.
 */

import type { Message, Run, Thread, Topic } from "./core.js";
import type { DecisionRecord } from "./decisions.js";
import type { Schedule } from "./schedule.js";

export type {
  ExecutionEvidence,
  ExecutionFailureCode,
  ExecutionOutcome,
  Message,
  MessageAttachmentRef,
  MessageContent,
  MessagePart,
  MessageRole,
  ModelOverride,
  RewindMode,
  Run,
  RunPolicy,
  RunStatus,
  RunUsage,
  Thread,
  TodoItem,
  TodoStatus,
  ToolCallContent,
  Topic,
} from "./core.js";
export type {
  DecisionBlock,
  DecisionCard,
  DecisionOption,
  DecisionOwner,
  DecisionRecord,
  DecisionRecordStatus,
  DecisionResolution,
} from "./decisions.js";
export type {
  ExecutionJob,
  ExecutionJobEvent,
  ExecutionJobEventType,
  ExecutionJobStatus,
  TerminalExecutionJobStatus,
} from "./jobs.js";
export { isTerminalExecutionJobStatus } from "./jobs.js";
export type { Schedule, ScheduleKind } from "./schedule.js";
export type {
  ExecutionEvent,
  ExecutionEventType,
  ExecutionTraceSummary,
} from "./trace.js";
export type {
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStep,
  WorkflowStepKind,
  WorkflowStepOnFail,
  WorkflowStepState,
  WorkflowStepStatus,
  WorkflowTemplate,
} from "./workflow.js";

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
  | { type: "decision.upsert"; decision: DecisionRecord }
  | { type: "schedule.upsert"; schedule: Schedule }
  | { type: "schedule.deleted"; scheduleId: string };

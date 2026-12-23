/**
 * Cross-tier single contract barrel for the first-principles kernel (M1+).
 * Browser and server share these exact types with zero runtime dependencies.
 *
 * Domain types live in ./core.ts, ./decisions.ts, ./schedule.ts, and ./workflow.ts;
 * this barrel re-exports all of them for 100% backwards compatibility.
 */

import type { CoreSseEvent } from "./core.js";
import type { ScheduleSseEvent } from "./schedule.js";

export type {
  CoreSseEvent,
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
export type { Schedule, ScheduleKind, ScheduleSseEvent } from "./schedule.js";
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

export type SseEvent = CoreSseEvent | ScheduleSseEvent;

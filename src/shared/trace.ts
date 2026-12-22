/**
 * Business-agnostic execution trace and event contracts shared across server and browser.
 * Zero Node/runtime imports.
 */

export type ExecutionEventType =
  | "run.started"
  | "run.completed"
  | "run.waiting_decision"
  | "run.failed"
  | "run.canceled"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "tool.blocked"
  | "decision.created"
  | "decision.resolved"
  | "decision.canceled"
  | "decision.expired"
  | "delegation.created"
  | "delegation.completed"
  | "step.started"
  | "step.completed"
  | "step.failed"
  | "step.waiting_decision"
  | "job.submitted"
  | "job.started"
  | "job.completed"
  | "job.failed"
  | "job.canceled"
  | "job.recovered"
  | (string & {});

export interface ExecutionEvent {
  readonly id: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly decisionId: string | null;
  readonly jobId: string | null;
  readonly eventType: string;
  readonly status: string | null;
  readonly summary: Record<string, unknown>;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
  readonly seq: number;
  readonly createdAt: number;
}

export interface ExecutionTraceSummary {
  readonly traceId: string;
  readonly eventCount: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly totalDurationMs: number;
  readonly terminalStatus: string | null;
  readonly events: ExecutionEvent[];
}

/**
 * Business-agnostic execution job contracts shared across server and browser.
 * Zero Node/runtime imports.
 */

export type ExecutionJobStatus =
  | "queued"
  | "running"
  | "waiting_decision"
  | "completed"
  | "failed"
  | "canceled";

export type TerminalExecutionJobStatus = "completed" | "failed" | "canceled";

export function isTerminalExecutionJobStatus(
  status: ExecutionJobStatus,
): status is TerminalExecutionJobStatus {
  return status === "completed" || status === "failed" || status === "canceled";
}

export interface ExecutionJob {
  readonly executionId: string;
  readonly continuationOf: string | null;
  readonly id: string;
  readonly traceId: string;
  readonly parentJobId: string | null;
  readonly idempotencyKey: string | null;
  readonly kind: string;
  readonly targetThreadId: string | null;
  readonly payload: Record<string, unknown>;
  readonly status: ExecutionJobStatus;
  readonly runId: string | null;
  readonly decisionId: string | null;
  readonly outcome: Record<string, unknown> | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt: number | null;
}

export type ExecutionJobEventType =
  | "job.submitted"
  | "job.started"
  | "job.completed"
  | "job.failed"
  | "job.canceled"
  | "job.recovered";

export interface ExecutionJobEvent {
  readonly type: ExecutionJobEventType;
  readonly job: ExecutionJob;
}

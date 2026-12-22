/**
 * Declarative workflow domain contract shared across server and browser.
 * Zero Node/runtime imports.
 */

import type { RunPolicy } from "./core.js";
import type { DecisionOption } from "./decisions.js";

export type WorkflowStepKind = "agent" | "verify" | "decision";

export interface WorkflowStepOnFail {
  goto: string;
  maxRetries?: number;
}

export interface WorkflowStep {
  id: string;
  title: string;
  kind: WorkflowStepKind;
  prompt?: string;
  policy?: RunPolicy;
  verifier?: string;
  verifierConfig?: Record<string, unknown>;
  command?: string[];
  onFail?: WorkflowStepOnFail;
  options?: DecisionOption[];
}

export interface WorkflowTemplate {
  name: string;
  description?: string;
  sourcePath?: string | null;
  steps: WorkflowStep[];
}

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "waiting_decision"
  | "passed"
  | "failed"
  | "retrying"
  | "canceled";

export interface WorkflowStepState {
  stepId: string;
  title?: string;
  kind?: WorkflowStepKind;
  status: WorkflowStepStatus;
  attempts: number;
  threadId?: string | null;
  runId?: string | null;
  decisionId?: string | null;
  lastError?: string | null;
  outputSummary?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

export type WorkflowRunStatus =
  | "pending"
  | "running"
  | "waiting_decision"
  | "completed"
  | "failed"
  | "canceled";

export interface WorkflowRun {
  id: string;
  topicId: string;
  threadId: string | null;
  traceId?: string | null;
  templateName: string;
  template: WorkflowTemplate;
  status: WorkflowRunStatus;
  currentStepId: string | null;
  decisionId: string | null;
  steps: WorkflowStepState[];
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

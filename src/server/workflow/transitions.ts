import type { WorkflowRun, WorkflowStep, WorkflowStepState } from "../../shared/workflow.js";
export type Advance = { startIndex: number; feedbackContext: string | null; transitions?: number };
export type WorkflowEvent =
  | { kind: "stop"; status: "failed" | "canceled"; reason?: string }
  | {
      kind: "answer";
      decisionId: string;
      action: "approve" | "retry" | "cancel" | "continue";
      answer: string;
      feedback: string | null;
    };

export function retryTarget(run: WorkflowRun, step: WorkflowStep, st: WorkflowStepState) {
  if (!step.onFail || st.attempts > (step.onFail.maxRetries ?? 2)) return -1;
  return run.template.steps.findIndex((candidate) => candidate.id === step.onFail?.goto);
}

/** Pure domain transitions. The caller owns persistence, tracing and dispatch. */
export function reduceWorkflow(
  run: WorkflowRun,
  event: WorkflowEvent,
  now: number,
): { run: WorkflowRun; advance: Advance | null } {
  if (run.status === "completed" || run.status === "failed" || run.status === "canceled")
    return { run, advance: null };
  if (event.kind === "stop") {
    const steps = run.steps.map((step): WorkflowStepState => {
      if (
        step.status !== "running" &&
        step.status !== "waiting_decision" &&
        step.status !== "retrying"
      )
        return step;
      return {
        ...step,
        status: event.status,
        decisionId: null,
        finishedAt: now,
        lastError: event.reason ?? step.lastError ?? null,
      };
    });
    return {
      run: {
        ...run,
        steps,
        status: event.status,
        decisionId: null,
        finishedAt: now,
        updatedAt: now,
        error: event.reason ?? run.error,
      },
      advance: null,
    };
  }
  const index = run.steps.findIndex((s) => s.stepId === run.currentStepId);
  const step = run.template.steps[index],
    state = run.steps[index];
  if (
    run.status !== "waiting_decision" ||
    run.decisionId !== event.decisionId ||
    !step ||
    !state ||
    state.status !== "waiting_decision" ||
    state.decisionId !== event.decisionId
  )
    throw Error("Stale workflow decision");
  const steps = run.steps.slice();
  const current: WorkflowStepState = { ...state, decisionId: null, finishedAt: now };
  steps[index] = current;
  if (step.kind === "decision") current.outputSummary = event.answer;
  if (event.action === "cancel") {
    current.status = "canceled";
    const error =
      step.kind === "decision"
        ? `Rejected at decision gate "${step.title}": ${event.answer}`
        : `Agent step "${step.id}" decision canceled.`;
    return {
      run: {
        ...run,
        steps,
        status: "canceled",
        decisionId: null,
        error,
        updatedAt: now,
        finishedAt: now,
      },
      advance: null,
    };
  }
  let startIndex = index + 1;
  if (event.action === "retry") {
    startIndex = retryTarget(run, step, state);
    if (startIndex < 0) throw Error("Invalid retry target");
    current.status = "retrying";
    current.lastError = event.answer;
  } else if (event.action === "continue") {
    startIndex = index;
    steps[index] = { ...state, status: "running", decisionId: null };
  } else current.status = "passed";
  return {
    run: {
      ...run,
      steps,
      status: "running",
      currentStepId: run.template.steps[startIndex]?.id ?? null,
      decisionId: null,
      updatedAt: now,
    },
    advance: { startIndex, feedbackContext: event.feedback },
  };
}

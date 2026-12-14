import type { StageSubagentSummary, TaskMeta, WorkflowRunSummary } from "../../contracts/index.js";

export interface DockedTodoStepView {
  readonly id: string;
  readonly label: string;
  readonly status: "pending" | "active" | "done" | "failed";
  readonly meta?: string | undefined;
  readonly targetBlockKey?: string | undefined;
}

export interface DockedTodoProjection {
  readonly visible: boolean;
  readonly title: string;
  readonly steps: readonly DockedTodoStepView[];
}

const SUBAGENT_TO_TODO_STATUS: Readonly<Record<string, DockedTodoStepView["status"]>> = {
  done: "done",
  running: "active",
  stalled: "failed",
};

export function projectDockedTodoTracker(params: {
  readonly workflows: readonly WorkflowRunSummary[];
  readonly taskMeta?: TaskMeta | null | undefined;
  readonly workerState?: string | null | undefined;
  readonly subagents: readonly StageSubagentSummary[];
}): DockedTodoProjection {
  // Active InlineWorkflowBlock already renders node progress inline; avoid duplicate docked tracker.
  const hasActiveWorkflow = params.workflows.some(
    (wf) => wf.status === "running" || wf.status === "waiting_human",
  );
  if (hasActiveWorkflow) {
    return { visible: false, title: "", steps: [] };
  }

  const todos = params.taskMeta?.todos ?? [];
  const workerBusy = params.workerState === "running" || params.workerState === "waiting_user";
  if (workerBusy && todos.length >= 2 && todos.some((t) => t.status !== "done")) {
    let markedActive = false;
    const steps: DockedTodoStepView[] = todos.map((t) => {
      if (t.status === "done") return { id: t.id, label: t.text, status: "done" };
      if (t.status === "in_progress" || !markedActive) {
        markedActive = true;
        return { id: t.id, label: t.text, status: "active" };
      }
      return { id: t.id, label: t.text, status: "pending" };
    });
    return { visible: true, title: "执行步骤", steps };
  }

  if (params.subagents.length >= 2 && params.subagents.some((s) => s.status === "running")) {
    const steps: DockedTodoStepView[] = params.subagents.map((sub) => ({
      id: sub.threadId,
      label: sub.name,
      status: SUBAGENT_TO_TODO_STATUS[sub.status] ?? "pending",
      meta: sub.mode === "scout" ? "探子" : "短工",
    }));
    return { visible: true, title: "子代理协同步骤", steps };
  }

  return { visible: false, title: "", steps: [] };
}

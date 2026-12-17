import type { StageSubagentSummary } from "../../shared/http.js";
import type { TaskMeta } from "../../shared/session-protocol.js";
import type { WorkflowRunSummary } from "../../shared/workflow-protocol.js";
export type DockedTodoStepStatus = "pending" | "active" | "done" | "failed" | "unfinished";
export type DockedTodoMode = "none" | "running" | "completed" | "unfinished";

export interface DockedTodoStepView {
  readonly id: string;
  readonly label: string;
  readonly status: DockedTodoStepStatus;
  readonly meta?: string | undefined;
  readonly targetBlockKey?: string | undefined;
}

export interface DockedTodoProjection {
  readonly visible: boolean;
  readonly title: string;
  readonly mode: DockedTodoMode;
  readonly workerRunning: boolean;
  readonly statusSummary: string;
  readonly steps: readonly DockedTodoStepView[];
}

const SUBAGENT_TO_TODO_STATUS: Readonly<Record<string, DockedTodoStepStatus>> = {
  done: "done",
  running: "active",
  stalled: "failed",
};

const EMPTY_PROJECTION: DockedTodoProjection = Object.freeze({
  visible: false,
  title: "",
  mode: "none",
  workerRunning: false,
  statusSummary: "",
  steps: Object.freeze([]),
});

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
    return EMPTY_PROJECTION;
  }

  const todos = params.taskMeta?.todos ?? [];
  const isRunning = params.workerState === "running";
  if (todos.length > 0) {
    const steps: DockedTodoStepView[] = todos.map((t) => {
      if (t.status === "done") {
        return { id: t.id, label: t.text, status: "done" };
      }
      if (t.status === "in_progress") {
        return {
          id: t.id,
          label: t.text,
          status: isRunning ? "active" : "unfinished",
        };
      }
      return { id: t.id, label: t.text, status: "pending" };
    });
    const doneCount = steps.filter((s) => s.status === "done").length;
    const totalCount = steps.length;
    const allDone = doneCount === totalCount;
    const mode: DockedTodoMode = allDone ? "completed" : isRunning ? "running" : "unfinished";
    const statusSummary = allDone
      ? `✓ 已完成 ${doneCount}/${totalCount}`
      : isRunning
        ? `${doneCount}/${totalCount}`
        : `已完成 ${doneCount}/${totalCount} · 未完结`;
    return {
      visible: true,
      title: allDone ? "已完成" : "执行步骤",
      mode,
      workerRunning: isRunning,
      statusSummary,
      steps,
    };
  }

  if (params.subagents.length >= 2 && params.subagents.some((s) => s.status === "running")) {
    const steps: DockedTodoStepView[] = params.subagents.map((sub) => ({
      id: sub.threadId,
      label: sub.name,
      status: SUBAGENT_TO_TODO_STATUS[sub.status] ?? "pending",
      meta: sub.mode === "scout" ? "调研" : "执行",
    }));
    const doneCount = steps.filter((s) => s.status === "done").length;
    return {
      visible: true,
      title: "子代理协同步骤",
      mode: "running",
      workerRunning: true,
      statusSummary: `${doneCount}/${steps.length}`,
      steps,
    };
  }

  return EMPTY_PROJECTION;
}

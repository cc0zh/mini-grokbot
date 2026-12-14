import type {
  AttentionItem,
  Checkpoint,
  DeskResolveAttentionDecision,
  DeskSnapshot,
  DeskTopicView,
  DeskWorkerSummary,
  WorkflowRunSummary,
} from "../../contracts/index.js";
import type { DeskSseUpdatedData } from "./desk-api.js";
import type { SettledChoiceRecord } from "./desk-view-model.js";

export interface DeskUpdatePlan {
  readonly refreshMemory: boolean;
  readonly refreshDesk: boolean;
  readonly refreshSession: boolean;
  readonly loadCheckpointsTopicId: string | null;
  readonly loadWorkflowsTopicId: string | null;
  readonly bumpWorkspaceTree: boolean;
}

const EMPTY_PLAN: DeskUpdatePlan = {
  refreshMemory: false,
  refreshDesk: false,
  refreshSession: false,
  loadCheckpointsTopicId: null,
  loadWorkflowsTopicId: null,
  bumpWorkspaceTree: false,
};

export function planDeskUpdatedRefresh(
  evt: DeskSseUpdatedData,
  curThread: string,
  curTopic: string,
): DeskUpdatePlan {
  const sameTopic = Boolean(evt.topicId && evt.topicId === curTopic);
  const inScopeTopicId =
    evt.topicId && (curThread === "secretary" || sameTopic) ? evt.topicId : null;
  const sameThread = evt.threadId === curThread || evt.workerSessionId === curThread;

  if (evt.reason === "memory_updated") {
    return { ...EMPTY_PLAN, refreshMemory: true };
  }
  if (evt.reason === "schedule_updated") {
    return { ...EMPTY_PLAN, refreshDesk: true };
  }
  if (evt.reason === "checkpoint_updated") {
    return {
      ...EMPTY_PLAN,
      refreshSession: sameThread || curThread === "secretary",
      loadCheckpointsTopicId: inScopeTopicId,
      bumpWorkspaceTree: sameTopic,
    };
  }
  if (evt.reason === "workflow_updated") {
    return {
      ...EMPTY_PLAN,
      refreshDesk: true,
      loadWorkflowsTopicId: inScopeTopicId,
      bumpWorkspaceTree: sameTopic,
    };
  }
  if (evt.reason === "topic_created" || evt.reason === "topic_updated") {
    return {
      ...EMPTY_PLAN,
      refreshDesk: true,
      loadCheckpointsTopicId: sameTopic ? evt.topicId : null,
      loadWorkflowsTopicId: sameTopic ? evt.topicId : null,
      bumpWorkspaceTree: sameTopic,
    };
  }
  if (evt.reason === "worker_updated") {
    return {
      ...EMPTY_PLAN,
      refreshDesk: true,
      refreshSession: curThread === "secretary" || sameThread,
      loadCheckpointsTopicId: inScopeTopicId,
      loadWorkflowsTopicId: inScopeTopicId,
      bumpWorkspaceTree: sameTopic,
    };
  }
  return {
    ...EMPTY_PLAN,
    refreshDesk: true,
    refreshSession: sameThread || evt.threadId === null,
  };
}

export function findWorkerById(
  desk: DeskSnapshot | null,
  activeThreadId: string,
): DeskWorkerSummary | null {
  if (!desk || activeThreadId === "secretary") return null;
  for (const t of desk.topics) {
    const found = t.workers.find((w) => w.id === activeThreadId);
    if (found) return found;
  }
  return null;
}

export function collectVisibleWorkflows(
  activeThreadId: string,
  topics: readonly DeskTopicView[],
  effectiveTopic: DeskTopicView | null,
  workflowsByTopic: Readonly<Record<string, WorkflowRunSummary[]>>,
): readonly WorkflowRunSummary[] {
  const byId = new Map<string, WorkflowRunSummary>();
  const addRuns = (runs: readonly WorkflowRunSummary[]) => {
    for (const r of runs) byId.set(r.id, r);
  };
  if (activeThreadId === "secretary") {
    for (const t of topics) {
      if (t.archivedAt) continue;
      addRuns(t.workflowRuns);
      addRuns(workflowsByTopic[t.id] ?? []);
    }
  } else if (effectiveTopic) {
    addRuns(effectiveTopic.workflowRuns);
    addRuns(workflowsByTopic[effectiveTopic.id] ?? []);
  }
  return [...byId.values()];
}

export function collectVisibleCheckpoints(
  activeThreadId: string,
  topics: readonly DeskTopicView[],
  effectiveTopicId: string,
  checkpointsByTopic: Readonly<Record<string, Checkpoint[]>>,
): readonly Checkpoint[] {
  if (activeThreadId === "secretary") {
    const all: Checkpoint[] = [];
    for (const t of topics) {
      if (t.archivedAt) continue;
      const list = checkpointsByTopic[t.id];
      if (list) all.push(...list);
    }
    return all;
  }
  return effectiveTopicId ? (checkpointsByTopic[effectiveTopicId] ?? []) : [];
}

export function buildSettledChoiceRecord(
  item: AttentionItem,
  decision: DeskResolveAttentionDecision,
  note?: string,
): SettledChoiceRecord {
  const label =
    item.type === "NEED_DECISION"
      ? `已答复分歧：${note?.trim() || "采用默认方案"}`
      : item.type === "STALLED_OR_ERROR"
        ? decision === "approve"
          ? "已触发异常重试"
          : "已忽略本次异常"
        : decision === "approve"
          ? "已确认执行本次派发"
          : "已跳过本次派发";
  return {
    id: `${item.id}-${Date.now()}`,
    threadId: item.workerSessionId ?? "secretary",
    topicId: item.topicId,
    label,
    detail: typeof item.payload.summary === "string" ? item.payload.summary : "",
    createdAt: new Date().toISOString(),
  };
}

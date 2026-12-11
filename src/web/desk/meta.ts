import type {
  AgentType,
  AttentionItem,
  CapabilityPackId,
  DeskSseEvent,
  MessageSenderKind,
  SessionKind,
  WorkerState,
  WorkflowNodeStatus,
  WorkflowRunStatus,
} from "../../contracts/index.js";

const WORKER_STATE_META: Record<
  WorkerState,
  { label: string; dotClass: string; badgeClass: string }
> = {
  running: {
    label: "执行中",
    dotClass: "bg-status-working animate-pulse",
    badgeClass: "border-status-working/40 bg-status-working/10 text-status-working",
  },
  done: {
    label: "已完成",
    dotClass: "bg-success",
    badgeClass: "border-success/40 bg-success/10 text-success",
  },
  waiting_user: {
    label: "待拍板",
    dotClass: "bg-warning",
    badgeClass: "border-warning/40 bg-warning/10 text-warning",
  },
  stalled: {
    label: "异常",
    dotClass: "bg-destructive",
    badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  paused: {
    label: "已暂停",
    dotClass: "bg-muted-foreground",
    badgeClass: "border-border bg-muted text-muted-foreground",
  },
  idle: {
    label: "待命",
    dotClass: "bg-muted-foreground/60",
    badgeClass: "border-border bg-muted text-muted-foreground",
  },
};

export function getWorkerStateDisplay(worker: {
  workerState: WorkerState;
  lastReceipt: { status: string } | null;
}): {
  statusKey: string;
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  if (worker.workerState === "stalled" && worker.lastReceipt?.status === "interrupted") {
    return {
      statusKey: "interrupted",
      label: "重启中断",
      dotClass: "bg-destructive",
      badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
    };
  }
  return { statusKey: worker.workerState, ...WORKER_STATE_META[worker.workerState] };
}

export const SENDER_KIND_LABEL: Record<MessageSenderKind, string> = {
  user: "你",
  secretary: "秘书",
  coworker: "驻场同事",
  workflow: "工作流",
  subagent: "子代理",
};

export const AGENT_TYPE_LABEL: Record<AgentType, string> = {
  general: "通用",
  scout: "只读探子",
  worker: "读写执行",
  reviewer: "只读评审",
  tester: "测试门禁",
};

export const WORKFLOW_RUN_STATUS_LABEL: Record<WorkflowRunStatus, string> = {
  running: "运行中",
  waiting_human: "待人工裁决",
  completed: "已完成",
  dropped: "已静默丢弃",
  failed: "异常熔断",
  cancelled: "已终止",
};

export const WORKFLOW_NODE_STATUS_LABEL: Record<WorkflowNodeStatus, string> = {
  pending: "待执行",
  running: "执行中",
  passed: "已通过",
  failed: "失败",
  waiting_human: "待人工裁决",
  dropped: "已丢弃",
  skipped: "已跳过",
  cancelled: "已终止",
};

export const ALL_CAPABILITY_PACKS: readonly CapabilityPackId[] = [
  "topic_memory",
  "web_search_fetch",
  "project_fs",
  "project_exec",
];

export const CAPABILITY_LABELS: Record<CapabilityPackId, string> = {
  topic_memory: "主题资料 / 记忆",
  web_search_fetch: "联网搜索 / 读网页",
  project_fs: "项目文件夹读写",
  project_exec: "项目内运行脚本",
};

export const ATTENTION_TITLE: Record<AttentionItem["type"], string> = {
  APPROVAL_DISPATCH: "待确认派活",
  NEED_DECISION: "待拍板审批",
  READY_FOR_REVIEW: "待验收成品",
  STALLED_OR_ERROR: "异常停滞",
};

export const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function formatTimeHMS(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "--:--:--";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "--:--:--";
  return timeFormatter.format(parsed);
}

/** Format an ISO timestamp into local calendar `YYYY-MM-DD`, with safe fallback for invalid dates. */
export function toLocalDateKey(iso: string): string {
  const trimmed = iso.trim();
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : "";
  }
  const year = String(parsed.getFullYear());
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface LiveToolStep {
  id: string;
  toolName: string;
  phrase: string;
  detail: string | null;
  phase: "started" | "finished";
  isError?: boolean;
  durationMs?: number;
}

export interface LiveThreadStream {
  runId: string;
  role: SessionKind;
  topicId: string | null;
  isStreaming: boolean;
  text: string;
  thinkingText?: string;
  thinkingStartedAtMs?: number | null;
  thinkingDurationMs?: number | null;
  activities: LiveToolStep[];
}

function makeInitialStream(
  runId: string,
  role: SessionKind,
  topicId: string | null,
): LiveThreadStream {
  return {
    runId,
    role,
    topicId,
    isStreaming: true,
    text: "",
    thinkingText: "",
    thinkingStartedAtMs: null,
    thinkingDurationMs: null,
    activities: [],
  };
}

function mergeToolActivityStep(
  steps: readonly LiveToolStep[],
  data: Extract<DeskSseEvent, { event: "desk.tool_activity" }>["data"],
): LiveToolStep[] {
  const next = [...steps];
  if (data.phase === "started") {
    next.push({
      id: crypto.randomUUID(),
      toolName: data.toolName,
      phrase: data.phrase,
      detail: data.detail,
      phase: "started",
    });
    return next.slice(-16);
  }
  const finishedPatch = {
    phase: "finished" as const,
    ...(data.isError !== undefined ? { isError: data.isError } : {}),
    ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
  };
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const step = next[i];
    if (step && step.toolName === data.toolName && step.phase === "started") {
      next[i] = { ...step, ...finishedPatch };
      return next.slice(-16);
    }
  }
  next.push({
    id: crypto.randomUUID(),
    toolName: data.toolName,
    phrase: data.phrase,
    detail: data.detail,
    ...finishedPatch,
  });
  return next.slice(-16);
}

export function reduceLiveStreamEvent(
  prev: Record<string, LiveThreadStream>,
  evt: Exclude<DeskSseEvent, { event: "desk.updated" }>,
): Record<string, LiveThreadStream> {
  if (evt.event === "desk.run_started") {
    const { threadId, runId, role, topicId } = evt.data;
    return { ...prev, [threadId]: makeInitialStream(runId, role, topicId) };
  }
  if (evt.event === "desk.thinking_delta") {
    const { threadId, runId, role, delta } = evt.data;
    const now = Date.now();
    const cur = prev[threadId] ?? makeInitialStream(runId, role, null);
    const startedAt = cur.thinkingStartedAtMs ?? now;
    return {
      ...prev,
      [threadId]: {
        ...cur,
        runId,
        isStreaming: true,
        thinkingStartedAtMs: startedAt,
        thinkingDurationMs: Math.max(0, now - startedAt),
        thinkingText: `${cur.thinkingText ?? ""}${delta}`,
      },
    };
  }
  if (evt.event === "desk.text_delta") {
    const { threadId, runId, role, delta } = evt.data;
    const cur = prev[threadId] ?? makeInitialStream(runId, role, null);
    const settledMs =
      cur.thinkingStartedAtMs && cur.text.length === 0
        ? Math.max(0, Date.now() - cur.thinkingStartedAtMs)
        : (cur.thinkingDurationMs ?? null);
    return {
      ...prev,
      [threadId]: {
        ...cur,
        runId,
        isStreaming: true,
        thinkingDurationMs: settledMs,
        text: `${cur.text}${delta}`,
      },
    };
  }
  if (evt.event === "desk.tool_activity") {
    const { threadId, runId, role, topicId } = evt.data;
    const cur = prev[threadId] ?? makeInitialStream(runId, role, topicId);
    return {
      ...prev,
      [threadId]: {
        ...cur,
        runId,
        isStreaming: true,
        activities: mergeToolActivityStep(cur.activities, evt.data),
      },
    };
  }
  const { threadId, runId } = evt.data;
  const cur = prev[threadId];
  if (!cur || cur.runId !== runId) return prev;
  const next = { ...prev };
  delete next[threadId];
  return next;
}

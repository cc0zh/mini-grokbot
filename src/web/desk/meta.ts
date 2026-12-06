import type {
  AttentionItem,
  CapabilityPackId,
  PageAnnotation,
  WorkerState,
} from "../../contracts/index.js";

export const WORKER_STATE_META: Record<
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
  human_taken_over: {
    label: "旁路接管中",
    dotClass: "bg-warning",
    badgeClass: "border-warning/40 bg-warning/15 text-warning",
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

export const CAPABILITY_LABELS: Record<CapabilityPackId, string> = {
  topic_memory: "主题资料 / 记忆",
  web_search_fetch: "联网搜索 / 读网页",
  topic_page_rw: "主题活 Page 读写",
};

export const ATTENTION_TITLE: Record<AttentionItem["type"], string> = {
  APPROVAL_DISPATCH: "待确认派活",
  NEED_DECISION: "待拍板审批",
  READY_FOR_REVIEW: "待验收成品",
  STALLED_OR_ERROR: "异常停滞",
};

export const ANNOTATION_STATUS_META: Record<
  PageAnnotation["status"],
  { label: string; badgeClass: string }
> = {
  open: {
    label: "待修订",
    badgeClass: "border-warning/40 bg-warning/10 text-warning",
  },
  submitted: {
    label: "已交秘书",
    badgeClass: "border-status-working/40 bg-status-working/10 text-status-working",
  },
  resolved: {
    label: "已修订",
    badgeClass: "border-success/40 bg-success/10 text-success",
  },
};

export const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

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
  role: "secretary" | "worker";
  topicId: string | null;
  text: string;
  activities: LiveToolStep[];
}

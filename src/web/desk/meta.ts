import {
  type AgentType,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
} from "../../contracts/agent-primitives.js";
import type { MessageSenderKind, WorkerState } from "../../contracts/session-state.js";
import type { WorkflowNodeStatus, WorkflowRunStatus } from "../../contracts/workflow-schemas.js";
import type { BadgeTone } from "../ui/badge.js";

export { CAPABILITY_PACK_IDS };

export const CAPABILITY_LABELS: Readonly<Record<CapabilityPackId, string>> = {
  topic_memory: "项目记忆读写",
  web_search_fetch: "联网搜索与抓取",
  project_fs: "工作区文件读写",
  project_exec: "工作区脚本执行",
};

export const SENDER_KIND_LABEL: Readonly<Record<MessageSenderKind, string>> = {
  user: "我",
  secretary: "常驻秘书",
  coworker: "执行代理",
  subagent: "子代理",
  workflow: "工作流引擎",
};

export const AGENT_TYPE_LABEL: Readonly<Record<AgentType, string>> = {
  general: "通用代理",
  worker: "研发代理",
  scout: "只读调研",
  reviewer: "代码审阅",
  tester: "测试验证",
};

export const WORKER_STATE_META: Readonly<
  Record<WorkerState, { readonly label: string; readonly tone: BadgeTone }>
> = {
  idle: { label: "待命", tone: "neutral" },
  running: { label: "执行中", tone: "blue" },
  waiting_user: { label: "待确认", tone: "amber" },
  paused: { label: "已暂停", tone: "outline" },
  done: { label: "已完成", tone: "green" },
  stalled: { label: "异常停滞", tone: "red" },
};

export const WORKFLOW_STATUS_META: Readonly<
  Record<WorkflowRunStatus, { readonly label: string; readonly tone: BadgeTone }>
> = {
  running: { label: "运行中", tone: "blue" },
  waiting_human: { label: "待选分支", tone: "amber" },
  completed: { label: "已合入", tone: "green" },
  failed: { label: "执行失败", tone: "red" },
  cancelled: { label: "已取消", tone: "neutral" },
  dropped: { label: "静默丢弃", tone: "outline" },
};

export const WORKFLOW_NODE_STATUS_LABEL: Readonly<Record<WorkflowNodeStatus, string>> = {
  pending: "待执行",
  running: "执行中",
  waiting_human: "待选分支",
  passed: "通过",
  failed: "未通过",
  skipped: "已跳过",
  cancelled: "已取消",
  dropped: "已丢弃",
};

export function formatBranchOptionLabel(
  branchKey: string,
  index: number,
  explicitLabel?: string,
): string {
  const letters = ["A", "B", "C", "D"];
  const suffix = letters[index] ?? String(index + 1);
  if (branchKey === "branch_1" || branchKey === "a" || branchKey === "plan_a") return "方案 A";
  if (branchKey === "branch_2" || branchKey === "b" || branchKey === "plan_b") return "方案 B";
  if (explicitLabel?.trim()) return explicitLabel.trim();
  return `方案 ${suffix} (${branchKey})`;
}

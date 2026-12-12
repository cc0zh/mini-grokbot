import {
  type AgentType,
  CAPABILITY_PACK_CATALOG,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
  type MessageSenderKind,
  type WorkerState,
  type WorkflowNodeStatus,
  type WorkflowPresetId,
  type WorkflowRunStatus,
} from "../../contracts/index.js";
import type { BadgeTone } from "../ui/badge.js";

export { CAPABILITY_PACK_CATALOG, CAPABILITY_PACK_IDS };

export const CAPABILITY_LABELS: Readonly<Record<CapabilityPackId, string>> = {
  topic_memory: "记忆与阶段经验读写",
  web_search_fetch: "外部联网检索抓取",
  project_fs: "工作区文件读写",
  project_exec: "工作区脚本执行",
};

export const SENDER_KIND_LABEL: Readonly<Record<MessageSenderKind, string>> = {
  user: "我",
  secretary: "常驻秘书",
  coworker: "驻场同事",
  subagent: "子代理",
  workflow: "工作流引擎",
};

export const AGENT_TYPE_LABEL: Readonly<Record<AgentType, string>> = {
  general: "通用同事",
  worker: "研发同事",
  scout: "只读探子",
  reviewer: "复核挑刺",
  tester: "测试门禁",
};

export const WORKER_STATE_META: Readonly<
  Record<WorkerState, { readonly label: string; readonly tone: BadgeTone }>
> = {
  idle: { label: "待命", tone: "neutral" },
  running: { label: "执行中", tone: "blue" },
  waiting_user: { label: "待拍板", tone: "amber" },
  paused: { label: "已接管暂停", tone: "outline" },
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
  waiting_human: "待挑分支",
  passed: "通过",
  failed: "未通过",
  skipped: "已跳过",
  cancelled: "已取消",
  dropped: "已丢弃",
};

export interface WorkflowPresetOption {
  readonly id: WorkflowPresetId | "normal";
  readonly shortLabel: string;
  readonly title: string;
  readonly description: string;
}

export const WORKFLOW_PRESET_OPTIONS: readonly WorkflowPresetOption[] = [
  {
    id: "normal",
    shortLabel: "常规执行",
    title: "常规对话 / 自动派活",
    description: "单轮答复或由秘书按需派给驻场同事执行",
  },
  {
    id: "arena-compare",
    shortLabel: "双方案赛马",
    title: "双沙箱并行赛马对比",
    description: "两套隔离 COW 分支同时实作并经门禁校验，产出实证对比卡供你二选一合入",
  },
  {
    id: "tdd-critic-loop",
    shortLabel: "TDD 挑刺闭环",
    title: "实作 → 门禁 → 挑刺打回闭环",
    description: "测试脚本与独立 Reviewer 双重把关，未过自动附实证打回重修",
  },
  {
    id: "parallel-research",
    shortLabel: "并行调研",
    title: "多路只读并行调研汇总",
    description: "多探子并行检索分析后自动归并结构化结论",
  },
];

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

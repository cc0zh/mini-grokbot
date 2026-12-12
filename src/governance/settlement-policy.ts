import type { WorkerReceiptStatus } from "../contracts/index.js";

const PROSE_ONLY_EXTS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc"]);
const PROSE_ONLY_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "notice",
  "changelog",
  "authors",
  "todo",
  "notes",
]);
const RETRYABLE_COMPLETION_BLOCKERS = new Set([
  "model_output_truncated",
  "llm_turn_budget_exceeded",
  "tool_call_budget_exceeded",
]);

function isProseOnlyPath(rawPath: string): boolean {
  const norm = rawPath.replaceAll("\\", "/").trim();
  if (!norm) return true;
  const slashIdx = norm.lastIndexOf("/");
  const base = (slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm).toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return PROSE_ONLY_BASENAMES.has(base);
  return PROSE_ONLY_EXTS.has(base.slice(dotIdx));
}

function hasExecutableOrConfigChanges(changedFiles: readonly string[] | undefined): boolean {
  if (!changedFiles || changedFiles.length === 0) return false;
  return changedFiles.some((filePath) => !isProseOnlyPath(filePath));
}

function canAdvanceEmpiricalTurn(input: {
  readonly enforceEmpiricalVerification: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly hasActiveChildSubagents: boolean;
  readonly canRunProjectExec: boolean;
  readonly hasAskRequest: boolean;
  readonly receiptStatus: WorkerReceiptStatus | null | undefined;
}): boolean {
  if (!input.enforceEmpiricalVerification || input.isHumanTurn || !input.isTopLevelSession) {
    return false;
  }
  if (input.isWorkflowNode || input.hasActiveChildSubagents || !input.canRunProjectExec) {
    return false;
  }
  return !input.hasAskRequest && input.receiptStatus === "done";
}

function evaluateEmpiricalFollowUp(input: {
  readonly enforceEmpiricalVerification: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly hasActiveChildSubagents: boolean;
  readonly canRunProjectExec: boolean;
  readonly hasAskRequest: boolean;
  readonly receiptStatus: WorkerReceiptStatus | null | undefined;
  readonly unverified: string | null | undefined;
  readonly changedFiles: readonly string[] | undefined;
  readonly empiricalFollowUpAttempt: number;
  readonly maxAttempts?: number;
}):
  | { readonly shouldFollowUp: false }
  | {
      readonly shouldFollowUp: true;
      readonly nextAttempt: number;
      readonly followUpPrompt: string;
      readonly carryChangedFiles: readonly string[];
    } {
  const maxAttempts = input.maxAttempts ?? 1;
  const hasUnverified = Boolean(input.unverified?.trim());
  if (
    !canAdvanceEmpiricalTurn(input) ||
    !hasUnverified ||
    input.empiricalFollowUpAttempt >= maxAttempts ||
    !hasExecutableOrConfigChanges(input.changedFiles)
  ) {
    return { shouldFollowUp: false };
  }
  const files = [...(input.changedFiles ?? [])];
  const shown = files.slice(0, 8).join(", ");
  return {
    shouldFollowUp: true,
    nextAttempt: input.empiricalFollowUpAttempt + 1,
    carryChangedFiles: files,
    followUpPrompt: `[系统实证收口提示] 你已修改可执行源码或配置文件（${shown}），但尚未运行项目验证脚本。请立即调用 run_project_script 运行对应的项目测试或检查脚本确认通过后再汇报收口（除非验证报错需修复，切勿创建额外报告文件）。`,
  };
}

function computeCompletionRetryBudget(input: {
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly receiptStatus: WorkerReceiptStatus;
  readonly blocker?: string | null | undefined;
  readonly unverified?: string | null | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly hasProgress: boolean;
  readonly usedRetries: number;
  readonly maxRetries: number;
}): number {
  if (!input.emitParentNoticeOnDelegatedEnd || input.usedRetries >= input.maxRetries) {
    return 0;
  }
  if (
    input.receiptStatus === "error" &&
    input.blocker &&
    RETRYABLE_COMPLETION_BLOCKERS.has(input.blocker)
  ) {
    return input.hasProgress ? 1 : 0;
  }
  const isDelegatedTopLevel =
    !input.isHumanTurn && input.isTopLevelSession && !input.isWorkflowNode;
  const hasResidualUnverified =
    input.receiptStatus === "done" &&
    Boolean(input.unverified?.trim()) &&
    hasExecutableOrConfigChanges(input.changedFiles);
  return isDelegatedTopLevel && hasResidualUnverified ? 1 : 0;
}

export const SettlementPolicy = Object.freeze({
  isProseOnlyPath,
  hasExecutableOrConfigChanges,
  evaluateEmpiricalFollowUp,
  computeCompletionRetryBudget,
});

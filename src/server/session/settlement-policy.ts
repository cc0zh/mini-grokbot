import type { AgentType } from "../../shared/agent-primitives.js";
import type { VerificationStatus, WorkerReceiptStatus } from "../../shared/session-protocol.js";
import {
  classifyVerificationCommand,
  type FailureVerificationEvidenceInput,
  hasExecutableOrConfigChanges,
  isProseOnlyPath,
  isSubstantiveVerificationCommand,
  resolveFailureVerificationFields,
  resolveVerificationOutcome,
  type VerificationCommandClassification,
  type VerificationOutcomeResult,
} from "./verification-outcome.js";

export type {
  FailureVerificationEvidenceInput,
  VerificationCommandClassification,
  VerificationOutcomeResult,
};

export const DEFAULT_VERIFICATION_RETRY_BUDGET = 2;
export const MAX_VERIFICATION_RETRY_BUDGET = 3;

const RETRYABLE_COMPLETION_BLOCKERS = new Set([
  "model_output_truncated",
  "llm_turn_budget_exceeded",
  "tool_call_budget_exceeded",
]);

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
  readonly verificationStatus?: VerificationStatus | undefined;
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
  if (!canAdvanceEmpiricalTurn(input) || input.empiricalFollowUpAttempt >= maxAttempts) {
    return { shouldFollowUp: false };
  }
  const files = [...(input.changedFiles ?? [])];
  if (input.verificationStatus === "failed") {
    return {
      shouldFollowUp: true,
      nextAttempt: input.empiricalFollowUpAttempt + 1,
      carryChangedFiles: files,
      followUpPrompt: `[系统实证收口提示] 最近一次项目验证脚本未通过（${input.unverified?.trim() || "测试/检查失败"}）。请定位并修复问题后立即再次调用 run_project_script 验证通过，切勿在未通过时直接声明完成。`,
    };
  }
  const unverifiedReason = input.unverified?.trim() ?? "";
  if (!unverifiedReason || !hasExecutableOrConfigChanges(input.changedFiles)) {
    return { shouldFollowUp: false };
  }
  const shown = files.slice(0, 8).join(", ");
  const isStalePostEdit = unverifiedReason.includes("末次写后复验");
  const followUpPrompt = isStalePostEdit
    ? `[系统实证收口提示] ${unverifiedReason}（涉及变更：${shown}）。请立即调用 run_project_script 对当前最新工作树重新运行项目测试或检查脚本，确认最终工作树验证通过后再汇报收口（除非验证报错需修复，切勿创建额外报告文件）。`
    : `[系统实证收口提示] 你已修改可执行源码或配置文件（${shown}），但尚未运行项目验证脚本。请立即调用 run_project_script 运行对应的项目测试或检查脚本确认通过后再汇报收口（除非验证报错需修复，切勿创建额外报告文件）。`;
  return {
    shouldFollowUp: true,
    nextAttempt: input.empiricalFollowUpAttempt + 1,
    carryChangedFiles: files,
    followUpPrompt,
  };
}

function resolveVerificationRetryLimit(input: {
  readonly maxRetries: number;
  readonly maxVerificationRetries?: number | undefined;
}): number {
  if (input.maxVerificationRetries === undefined) {
    return Math.max(0, input.maxRetries);
  }
  return Math.min(
    MAX_VERIFICATION_RETRY_BUDGET,
    Math.max(1, Math.trunc(input.maxVerificationRetries)),
  );
}

function computeCompletionRetryBudget(input: {
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly receiptStatus: WorkerReceiptStatus;
  readonly verificationStatus?: VerificationStatus | undefined;
  readonly blocker?: string | null | undefined;
  readonly unverified?: string | null | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly hasProgress: boolean;
  readonly usedRetries: number;
  readonly maxRetries: number;
  readonly maxVerificationRetries?: number | undefined;
}): number {
  if (!input.emitParentNoticeOnDelegatedEnd) return 0;
  const isDelegatedTopLevel =
    !input.isHumanTurn && input.isTopLevelSession && !input.isWorkflowNode;
  const isVerificationFailure =
    input.verificationStatus === "failed" ||
    (input.receiptStatus === "error" && input.blocker === "verification_failed");
  const hasResidualUnverified =
    input.receiptStatus === "done" &&
    Boolean(input.unverified?.trim()) &&
    hasExecutableOrConfigChanges(input.changedFiles);
  if (isDelegatedTopLevel && (isVerificationFailure || hasResidualUnverified)) {
    return input.usedRetries < resolveVerificationRetryLimit(input) ? 1 : 0;
  }
  if (
    input.usedRetries < input.maxRetries &&
    input.receiptStatus === "error" &&
    input.blocker &&
    RETRYABLE_COMPLETION_BLOCKERS.has(input.blocker)
  ) {
    return input.hasProgress ? 1 : 0;
  }
  return 0;
}

function shouldForceVerificationFailureError(input: {
  readonly hasAskRequest: boolean;
  readonly verificationStatus?: VerificationStatus | undefined;
  readonly isWorkflowNode: boolean;
  readonly agentType?: AgentType | undefined;
}): boolean {
  if (input.hasAskRequest || input.verificationStatus !== "failed") {
    return false;
  }
  if (input.isWorkflowNode || input.agentType === "tester") {
    return false;
  }
  return true;
}

export const SettlementPolicy = Object.freeze({
  DEFAULT_VERIFICATION_RETRY_BUDGET,
  MAX_VERIFICATION_RETRY_BUDGET,
  isProseOnlyPath,
  hasExecutableOrConfigChanges,
  isSubstantiveVerificationCommand,
  classifyVerificationCommand,
  resolveVerificationOutcome,
  resolveFailureVerificationFields,
  evaluateEmpiricalFollowUp,
  computeCompletionRetryBudget,
  shouldForceVerificationFailureError,
});

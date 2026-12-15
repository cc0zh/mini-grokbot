import {
  type AgentType,
  type EmpiricalTurnEvidence,
  MAX_WORKER_RECEIPT_SUMMARY,
  type SessionLoopTerminalStatus,
  type VerificationStatus,
  type WorkerReceipt,
  type WorkerReceiptStatus,
  workerReceiptSchema,
} from "../contracts/index.js";
import { FailurePolicy } from "./execution-policies.js";
import { sanitizePlainText } from "./receipt-text.js";
import {
  hasExecutableOrConfigChanges,
  isProseOnlyPath,
  isSubstantiveVerificationCommand,
  resolveVerificationOutcome,
} from "./verification-evidence.js";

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
  const hasUnverified = Boolean(input.unverified?.trim());
  if (!hasUnverified || !hasExecutableOrConfigChanges(input.changedFiles)) {
    return { shouldFollowUp: false };
  }
  const shown = files.slice(0, 8).join(", ");
  return {
    shouldFollowUp: true,
    nextAttempt: input.empiricalFollowUpAttempt + 1,
    carryChangedFiles: files,
    followUpPrompt: `[系统实证收口提示] 你已修改可执行源码或配置文件（${shown}），但尚未运行项目验证脚本。请立即调用 run_project_script 运行对应的项目测试或检查脚本确认通过后再汇报收口（除非验证报错需修复，切勿创建额外报告文件）。`,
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

function resolveTruncatedReceiptMeta(
  topicTitle: string,
  errorMessage: string | null,
  textReply: string,
): { blocker: string; summaryText: string } {
  const err = (errorMessage ?? "").trim();
  if (err === "llm_turn_budget_exceeded") {
    const tail = textReply ? `：${textReply}` : "。";
    return {
      blocker: "llm_turn_budget_exceeded",
      summaryText: `[${topicTitle}] 单次运行达到对话轮次上限，已保留当前改动与验证存根，可继续派发完成剩余步骤${tail}`,
    };
  }
  if (err === "tool_call_budget_exceeded") {
    const tail = textReply ? `：${textReply}` : "。";
    return {
      blocker: "tool_call_budget_exceeded",
      summaryText: `[${topicTitle}] 单次运行达到工具调用上限，已保留当前改动与验证存根，可继续派发完成剩余步骤${tail}`,
    };
  }
  return {
    blocker: "model_output_truncated",
    summaryText: textReply
      ? `[${topicTitle}] 模型输出达到长度上限被截断：${textReply}`
      : `[${topicTitle}] 模型输出达到长度上限被截断，任务未完成。`,
  };
}

export interface SettlementContext {
  enforceEmpiricalVerification: boolean;
  isHumanTurn: boolean;
  isTopLevelSession: boolean;
  isWorkflowNode: boolean;
  hasActiveChildSubagents: boolean;
  canRunProjectExec: boolean;
  empiricalFollowUpAttempt: number;
  agentType: AgentType;
  prior: WorkerReceipt | null;
  emitParentNoticeOnDelegatedEnd: boolean;
  usedRetries: number;
  maxRetries: number;
  maxVerificationRetries: number;
  okToolCount: number;
  anomalies: readonly string[];
}

export interface SettlementInput {
  readonly topicTitle: string;
  readonly status: SessionLoopTerminalStatus;
  readonly finalTurnText: string;
  readonly lastAnyTurnText: string;
  readonly errorMessage: string | null;
  readonly evidence: EmpiricalTurnEvidence;
  readonly diffPaths?: readonly string[];
  readonly extraVerificationNotes?: readonly string[];
}

function buildReceipt(
  input: SettlementInput,
  decision: {
    status: WorkerReceiptStatus;
    changedFiles: string[];
    outcome: ReturnType<typeof resolveVerificationOutcome>;
    truncated: ReturnType<typeof resolveTruncatedReceiptMeta> | null;
    failed: boolean;
    textReply: string;
  },
) {
  const { status, changedFiles, outcome, truncated, failed, textReply } = decision;
  const ask = input.evidence.askRequest;
  const evidenceSummary = [
    changedFiles.length ? `已修改文件：${changedFiles.join(", ")}` : "",
    outcome.verification ? `验证结果：${outcome.verification}` : "",
  ]
    .filter(Boolean)
    .join("；");
  const summaryText =
    ask?.question ||
    (outcome.verificationStatus === "failed" ? outcome.unverified : textReply) ||
    evidenceSummary;
  if (!summaryText && !truncated) throw new Error("model_error: empty_model_response");
  const summary = sanitizePlainText(
    truncated?.summaryText ?? `[${input.topicTitle}] ${summaryText}`,
    MAX_WORKER_RECEIPT_SUMMARY,
    ask ? "等待协调回复" : truncated ? "输出被截断" : "已完成主题任务。",
  );
  const receipt = workerReceiptSchema.parse({
    status,
    summary,
    ...outcome,
    ...(changedFiles.length ? { changedFiles } : {}),
    ...(ask
      ? {
          needs_user_input: sanitizePlainText(
            ask.question + (ask.options.length ? `（可选：${ask.options.join(" / ")}）` : ""),
            MAX_WORKER_RECEIPT_SUMMARY,
            ask.question,
          ),
        }
      : {}),
    ...(truncated
      ? { blocker: truncated.blocker }
      : failed
        ? { blocker: "verification_failed" }
        : {}),
  });
  const replyText = failed
    ? summary
    : textReply || (truncated ? summary : evidenceSummary || ask?.question || summary);
  return { receipt, replyText };
}

function settle(input: SettlementInput, context?: SettlementContext) {
  const changedFiles = [
    ...new Set(
      [...input.evidence.changedFiles, ...(input.diffPaths ?? [])]
        .map((p) => p.trim())
        .filter((p) => p.length && p.length <= 260 && !p.includes("\0")),
    ),
  ].slice(0, 32);
  const outcome = resolveVerificationOutcome({
    scriptRuns: input.evidence.scriptRuns,
    verificationNotes: [
      ...input.evidence.verificationNotes,
      ...(input.extraVerificationNotes ?? []),
    ],
    changedFiles,
    prior: context?.empiricalFollowUpAttempt ? context.prior : null,
  });
  const ask = input.evidence.askRequest;
  const textReply = input.finalTurnText || input.lastAnyTurnText;
  const truncated =
    !ask && input.status === "truncated"
      ? resolveTruncatedReceiptMeta(input.topicTitle, input.errorMessage, textReply)
      : null;
  const hasAskRequest = Boolean(ask);
  const followUp = context
    ? evaluateEmpiricalFollowUp({
        ...context,
        ...outcome,
        unverified: outcome.unverified,
        changedFiles,
        hasAskRequest,
        receiptStatus: ask ? "waiting_user" : truncated ? "error" : "done",
      })
    : { shouldFollowUp: false as const };
  const failed =
    !followUp.shouldFollowUp &&
    shouldForceVerificationFailureError({
      hasAskRequest,
      verificationStatus: outcome.verificationStatus,
      isWorkflowNode: context?.isWorkflowNode ?? false,
      agentType: context?.agentType,
    });
  const status = ask ? "waiting_user" : truncated || failed ? "error" : "done";
  const { receipt, replyText } = buildReceipt(input, {
    status,
    changedFiles,
    outcome,
    truncated,
    failed,
    textReply,
  });
  const callbackRetryBudget =
    context && !followUp.shouldFollowUp
      ? computeCompletionRetryBudget({
          ...context,
          ...outcome,
          receiptStatus: status,
          blocker: receipt.blocker,
          changedFiles,
          hasProgress: FailurePolicy.hasProgressForBudgetRetry({
            ...context,
            changedFilesCount: changedFiles.length,
          }),
        })
      : 0;
  return {
    receipt,
    markTaskDone: status === "done" && !followUp.shouldFollowUp,
    followUp,
    callbackRetryBudget,
    replyText,
    escalated: hasAskRequest,
    decisionOptions: ask?.options,
  };
}

export const SettlementPolicy = Object.freeze({
  settle,
  DEFAULT_VERIFICATION_RETRY_BUDGET,
  MAX_VERIFICATION_RETRY_BUDGET,
  isProseOnlyPath,
  hasExecutableOrConfigChanges,
  isSubstantiveVerificationCommand,
  resolveVerificationOutcome,
  evaluateEmpiricalFollowUp,
  computeCompletionRetryBudget,
  shouldForceVerificationFailureError,
});

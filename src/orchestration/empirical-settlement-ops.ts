import {
  TOOL_CATALOG,
  type ToolExecutionCapture,
  type Topic,
  type TurnToolBindingSpec,
  type WorkerReceipt,
  type WorkerSession,
} from "../contracts/index.js";
import { FailurePolicy, type RoleCapabilities } from "../governance/execution-policies.js";
import { SettlementPolicy } from "../governance/settlement-policy.js";
import { type DeskRuntimeContext, resolveMaxCallbackAutoRetries } from "./desk-types.js";
import type { EngineTurnDescriptor, PreparedRoleTurn } from "./role-specs.js";

function countOkToolExecutions(
  toolExecutions: readonly ToolExecutionCapture[] | undefined,
): number {
  let count = 0;
  for (const item of toolExecutions ?? []) {
    if (item.ok) count += 1;
  }
  return count;
}

export function isWorkerProjectExecAllowed(
  topic: Topic,
  worker: WorkerSession,
  toolSpec: TurnToolBindingSpec,
): boolean {
  if (!topic.workspacePath || !topic.capabilityPackIds.includes("project_exec")) {
    return false;
  }
  if (worker.allowedPacks !== null && !worker.allowedPacks.includes("project_exec")) {
    return false;
  }
  if (toolSpec.plane === "data" && toolSpec.sandboxMode === "readonly_shared") {
    return false;
  }
  const allowedTypes = TOOL_CATALOG.run_project_script.allowedAgentTypes as
    | readonly string[]
    | undefined;
  return !allowedTypes || allowedTypes.includes(worker.agentType);
}

export function evaluateDataTurnEmpiricalFollowUp(params: {
  ctx: DeskRuntimeContext;
  turn: EngineTurnDescriptor;
  prepared: PreparedRoleTurn;
  capabilities: RoleCapabilities;
  topic: Topic;
  worker: WorkerSession;
  receipt: WorkerReceipt;
  hasAskRequest: boolean;
}) {
  const { ctx, turn, prepared, capabilities, topic, worker, receipt, hasAskRequest } = params;
  const hasActiveChildSubagents =
    capabilities.enforceEmpiricalVerification && worker.depth < 2
      ? ctx.store.transaction(
          () =>
            ctx.store
              .listSubagentSessionsByParent(worker.id)
              .some((c) => c.workerState === "running" || Boolean(ctx.store.getActiveRunId(c.id))),
          "BEGIN",
        )
      : false;
  return SettlementPolicy.evaluateEmpiricalFollowUp({
    enforceEmpiricalVerification: capabilities.enforceEmpiricalVerification,
    isHumanTurn: turn.ownerKind === "human",
    isTopLevelSession: worker.depth < 2,
    isWorkflowNode: Boolean(prepared.internalState.workflowRunId),
    hasActiveChildSubagents,
    canRunProjectExec: isWorkerProjectExecAllowed(topic, worker, prepared.toolSpec),
    hasAskRequest,
    receiptStatus: receipt.status,
    unverified: receipt.unverified,
    changedFiles: receipt.changedFiles,
    empiricalFollowUpAttempt: turn.empiricalFollowUpAttempt ?? 0,
  });
}

export function computeCompletionRetryBudgetForTurn(params: {
  readonly ctx: DeskRuntimeContext;
  readonly worker: WorkerSession;
  readonly turn: EngineTurnDescriptor;
  readonly workflowRunId: string | null;
  readonly capabilities: RoleCapabilities;
  readonly receipt: WorkerReceipt;
  readonly toolExecutions: readonly ToolExecutionCapture[] | undefined;
}): number {
  const { ctx, worker, turn, workflowRunId, capabilities, receipt, toolExecutions } = params;
  if (!capabilities.emitParentNoticeOnDelegatedEnd) return 0;
  const { usedRetries, prevAnomalies } = ctx.store.transaction(
    () => ({
      usedRetries: ctx.store.mailbox.getAutoRetryCount(worker.id),
      prevAnomalies: ctx.store.receipts.computeSessionStats(worker.id)?.anomalies ?? [],
    }),
    "BEGIN",
  );
  const hasProgress = FailurePolicy.hasProgressForBudgetRetry({
    changedFilesCount: receipt.changedFiles?.length ?? 0,
    okToolCount: countOkToolExecutions(toolExecutions),
    anomalies: prevAnomalies,
  });
  return SettlementPolicy.computeCompletionRetryBudget({
    emitParentNoticeOnDelegatedEnd: capabilities.emitParentNoticeOnDelegatedEnd,
    isHumanTurn: turn.ownerKind === "human",
    isTopLevelSession: worker.depth < 2,
    isWorkflowNode: Boolean(workflowRunId),
    receiptStatus: receipt.status,
    blocker: receipt.blocker,
    unverified: receipt.unverified,
    changedFiles: receipt.changedFiles,
    hasProgress,
    usedRetries,
    maxRetries: resolveMaxCallbackAutoRetries(ctx.env),
  });
}

export interface CallbackDispatchAllowances {
  readonly allowedWorkerIds: ReadonlySet<string> | null;
}

export function resolveCallbackDispatchAllowancesInTx(
  isUpdatesTurn: boolean,
  claimedNotices: EngineTurnDescriptor["claimedNotices"],
): CallbackDispatchAllowances {
  if (!isUpdatesTurn) {
    return { allowedWorkerIds: null };
  }
  const allowedWorkerIds = new Set<string>();
  for (const item of claimedNotices ?? []) {
    if ((item.update.retryBudget ?? 0) <= 0 || !item.update.workerSessionId) continue;
    allowedWorkerIds.add(item.update.workerSessionId);
  }
  return { allowedWorkerIds };
}

import {
  TOOL_CATALOG,
  type ToolExecutionCapture,
  type Topic,
  type TurnToolBindingSpec,
  type WorkerSession,
} from "../contracts/index.js";
import type { RoleCapabilities } from "../governance/execution-policies.js";
import { SettlementPolicy } from "../governance/settlement-policy.js";
import { type DeskRuntimeContext, resolveMaxCallbackAutoRetries } from "./desk-types.js";
import type { EngineTurnDescriptor, PreparedRoleTurn } from "./role-specs.js";

function resolveVerificationRetryLimit(env: NodeJS.ProcessEnv): number {
  const raw = env.DESK_VERIFICATION_RETRY_BUDGET?.trim();
  if (!raw) return SettlementPolicy.DEFAULT_VERIFICATION_RETRY_BUDGET;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return SettlementPolicy.DEFAULT_VERIFICATION_RETRY_BUDGET;
  }
  return Math.min(SettlementPolicy.MAX_VERIFICATION_RETRY_BUDGET, parsed);
}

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

export function collectSettlementFacts(params: {
  ctx: DeskRuntimeContext;
  turn: EngineTurnDescriptor;
  prepared: PreparedRoleTurn;
  capabilities: RoleCapabilities;
  topic: Topic;
  worker: WorkerSession;
  toolExecutions: readonly ToolExecutionCapture[] | undefined;
}) {
  const { ctx, turn, prepared, capabilities, topic, worker, toolExecutions } = params;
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
  const facts = {
    enforceEmpiricalVerification: capabilities.enforceEmpiricalVerification,
    isHumanTurn: turn.ownerKind === "human",
    isTopLevelSession: worker.depth < 2,
    isWorkflowNode: Boolean(prepared.internalState.workflowRunId),
    hasActiveChildSubagents,
    canRunProjectExec: isWorkerProjectExecAllowed(topic, worker, prepared.toolSpec),
    empiricalFollowUpAttempt: turn.empiricalFollowUpAttempt ?? 0,
    prior: worker.lastReceipt,
    agentType: worker.agentType,
  };
  const { usedRetries, prevAnomalies } = ctx.store.transaction(
    () => ({
      usedRetries: ctx.store.mailbox.getAutoRetryCount(worker.id),
      prevAnomalies: ctx.store.receipts.computeSessionStats(worker.id)?.anomalies ?? [],
    }),
    "BEGIN",
  );
  return {
    ...facts,
    emitParentNoticeOnDelegatedEnd: capabilities.emitParentNoticeOnDelegatedEnd,
    okToolCount: countOkToolExecutions(toolExecutions),
    anomalies: prevAnomalies,
    usedRetries,
    maxRetries: resolveMaxCallbackAutoRetries(ctx.env),
    maxVerificationRetries: resolveVerificationRetryLimit(ctx.env),
  };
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

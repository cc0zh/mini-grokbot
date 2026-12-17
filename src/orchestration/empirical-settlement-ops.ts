import {
  type Topic,
  type WorkerReceipt,
  type WorkerSession,
  workerReceiptSchema,
} from "../contracts/domain.js";
import type { AgentTurnExecutionResult, TurnToolBindingSpec } from "../contracts/driver-port.js";
import type {
  EmpiricalTurnEvidence,
  ObservedScriptRun,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
} from "../contracts/receipt-schemas.js";
import {
  FILE_WRITE_TOOL_SET,
  TOOL_CATALOG,
  TREE_HASH_EXEC_TOOL_SET,
} from "../contracts/tool-catalog.js";
import { diffManifests } from "../contracts/workspace-schemas.js";
import { FailurePolicy, type RoleCapabilities } from "../governance/execution-policies.js";
import { SettlementPolicy } from "../governance/settlement-policy.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../state/workspace-fs.js";
import { type DeskRuntimeContext, resolveMaxCallbackAutoRetries } from "./desk-types.js";
import type { EngineTurnDescriptor, PreparedRoleTurn } from "./role-specs.js";
import type { PreparedTaskCompletion } from "./session-checkpoint.js";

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

function backfillScriptRunsTreeSha(
  scriptRuns: readonly ObservedScriptRun[] | undefined,
  toolExecutions: readonly ToolExecutionCapture[] | undefined,
): readonly ObservedScriptRun[] | undefined {
  if (!scriptRuns || scriptRuns.length === 0) return scriptRuns;
  const execCaptures = (toolExecutions ?? []).filter((e) =>
    TREE_HASH_EXEC_TOOL_SET.has(e.toolName),
  );
  if (execCaptures.length === 0) return scriptRuns;
  return scriptRuns.map((run, idx) => {
    if (run.postExecTreeSha256) return run;
    const capSha = execCaptures[idx]?.postExecTreeSha256;
    return capSha ? { ...run, postExecTreeSha256: capSha } : run;
  });
}

function resolveExecutionRootDir(prepared: PreparedRoleTurn, topic: Topic): string | null {
  return prepared.toolSpec.plane === "data"
    ? (prepared.toolSpec.executionRootDir ?? topic.workspacePath)
    : topic.workspacePath;
}

function collectPriorTreeMatchedRuns(
  turn: EngineTurnDescriptor,
  worker: WorkerSession,
  currentTreeSha256: string | null,
  replayReceipts: readonly ToolReceiptReplayRow[],
): ObservedScriptRun[] {
  if (!currentTreeSha256) return [];
  const last = worker.lastReceipt;
  const shouldCarry =
    Boolean(turn.empiricalFollowUpAttempt) ||
    Boolean(last && (last.status !== "done" || last.treeVerified === false));
  if (!shouldCarry) return [];
  return replayReceipts
    .map(parseScriptRunFromReceipt)
    .filter(
      (r): r is ObservedScriptRun => r !== null && r.postExecTreeSha256 === currentTreeSha256,
    );
}

export function prepareTurnEmpiricalEvidence(params: {
  readonly turn: EngineTurnDescriptor;
  readonly prepared: PreparedRoleTurn;
  readonly topic: Topic;
  readonly worker: WorkerSession;
  readonly execResult: AgentTurnExecutionResult;
  readonly effectiveAsk: EmpiricalTurnEvidence["askRequest"];
}): {
  readonly mergedEvidence: EmpiricalTurnEvidence;
  readonly workspaceCurrentManifest: Record<string, WorkspaceManifestEntry> | null;
} {
  const { turn, prepared, topic, worker, execResult, effectiveAsk } = params;
  const execRoot = resolveExecutionRootDir(prepared, topic);
  const execManifest = isBoundWorkspaceDir(execRoot) ? scanWorkspaceManifest(execRoot) : null;
  const currentTreeSha256 = execManifest ? computeManifestTreeSha256(execManifest) : null;
  const workspaceCurrentManifest = execRoot === topic.workspacePath ? execManifest : null;
  const baseManifest = prepared.internalState.baselineManifest;
  const diskDiffPaths =
    baseManifest && workspaceCurrentManifest
      ? diffManifests(baseManifest, workspaceCurrentManifest).map((f) => f.path)
      : [];
  const last = worker.lastReceipt;
  const priorUnverifiedFiles =
    turn.ownerKind === "secretary" && last?.verificationStatus === "unverified" && last.unverified
      ? (last.changedFiles ?? [])
      : [];
  const combinedEvidenceFiles = [
    ...new Set([
      ...(turn.carriedChangedFiles ?? []),
      ...priorUnverifiedFiles,
      ...execResult.evidence.changedFiles,
      ...diskDiffPaths,
    ]),
  ].slice(0, 32);

  const liveRuns = backfillScriptRunsTreeSha(
    execResult.evidence.scriptRuns,
    execResult.toolExecutions,
  );
  const priorRuns = collectPriorTreeMatchedRuns(
    turn,
    worker,
    currentTreeSha256,
    prepared.replayReceipts,
  );
  const scriptRuns = priorRuns.length > 0 ? [...priorRuns, ...(liveRuns ?? [])] : liveRuns;

  return {
    workspaceCurrentManifest,
    mergedEvidence: {
      ...execResult.evidence,
      changedFiles: combinedEvidenceFiles,
      ...(scriptRuns ? { scriptRuns } : {}),
      currentTreeSha256,
      askRequest: effectiveAsk,
    },
  };
}

function parseScriptArgsFromReceipt(
  row: ToolReceiptReplayRow,
): { command: string; args?: string[] } | null {
  try {
    const parsed = JSON.parse(row.argsJson) as {
      command?: unknown;
      args?: unknown;
    };
    const command = typeof parsed.command === "string" ? parsed.command.trim() : "";
    if (!command) return null;
    const args = Array.isArray(parsed.args)
      ? parsed.args.filter((item): item is string => typeof item === "string")
      : undefined;
    return args && args.length > 0 ? { command, args } : { command };
  } catch {
    const fallback = row.argsSummary.trim();
    return fallback ? { command: fallback } : null;
  }
}

function parseScriptRunFromReceipt(row: ToolReceiptReplayRow): ObservedScriptRun | null {
  if (!TREE_HASH_EXEC_TOOL_SET.has(row.toolName)) return null;
  const cmd = parseScriptArgsFromReceipt(row);
  if (!cmd) return null;
  let exitCode: number | null = row.ok ? 0 : null;
  let timedOut = false;
  let blockedCode: string | undefined;
  let ok = row.ok;
  let postExecTreeSha256 = /^[0-9a-f]{64}$/i.test(row.fileSha256) ? row.fileSha256 : undefined;
  const trimmed = row.replayText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const out = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof out.exitCode === "number") exitCode = out.exitCode;
      timedOut = out.timedOut === true;
      if (typeof out.code === "string") blockedCode = out.code;
      if (typeof out.ok === "boolean") ok = out.ok && !timedOut && !blockedCode;
      if (typeof out.postExecTreeSha256 === "string" && out.postExecTreeSha256.length > 0) {
        postExecTreeSha256 = out.postExecTreeSha256;
      }
    } catch {
      // Keep row metadata fallback when replayText is truncated.
    }
  }
  return {
    ...cmd,
    ok,
    exitCode,
    timedOut,
    ...(blockedCode ? { blockedCode } : {}),
    seq: row.seq,
    ...(postExecTreeSha256 ? { postExecTreeSha256 } : {}),
  };
}

function collectPersistedFailureReceipts(params: {
  readonly ctx: DeskRuntimeContext;
  readonly worker: WorkerSession;
  readonly turn: EngineTurnDescriptor;
}): {
  readonly priorScriptRuns: ObservedScriptRun[];
  readonly currentRunScriptRuns: ObservedScriptRun[];
  readonly persistedChangedPaths: string[];
} {
  const { ctx, worker, turn } = params;
  const rows = ctx.store.transaction(
    () => ctx.store.receipts.listReplayReceipts(worker.id),
    "BEGIN",
  );
  const carryUnfinished =
    Boolean(turn.empiricalFollowUpAttempt) ||
    (worker.lastReceipt !== null && worker.lastReceipt.status !== "done");
  const priorRows = carryUnfinished ? rows.filter((r) => r.runId !== turn.runId) : [];
  const currentRows = rows.filter((r) => r.runId === turn.runId);
  const extractRuns = (list: readonly ToolReceiptReplayRow[]) =>
    list.map(parseScriptRunFromReceipt).filter((r): r is ObservedScriptRun => r !== null);
  const persistedChangedPaths = [...priorRows, ...currentRows]
    .filter((r) => r.ok && FILE_WRITE_TOOL_SET.has(r.toolName) && r.targetPath.length > 0)
    .map((r) => r.targetPath);
  return {
    priorScriptRuns: extractRuns(priorRows),
    currentRunScriptRuns: extractRuns(currentRows),
    persistedChangedPaths,
  };
}

function mergeFailureChangedFiles(params: {
  readonly worker: WorkerSession;
  readonly turn: EngineTurnDescriptor;
  readonly persistedChangedPaths: readonly string[];
  readonly liveChangedFiles?: readonly string[] | undefined;
  readonly diskDiffPaths: readonly string[];
}): string[] {
  const priorFiles =
    params.worker.lastReceipt && params.worker.lastReceipt.status !== "done"
      ? (params.worker.lastReceipt.changedFiles ?? [])
      : [];
  return [
    ...new Set([
      ...(params.turn.carriedChangedFiles ?? []),
      ...priorFiles,
      ...params.persistedChangedPaths,
      ...(params.liveChangedFiles ?? []),
      ...params.diskDiffPaths,
    ]),
  ].slice(0, 32);
}

export function prepareFailureEmpiricalEvidence(params: {
  readonly ctx: DeskRuntimeContext;
  readonly turn: EngineTurnDescriptor;
  readonly topic: Topic | null;
  readonly worker: WorkerSession | null;
  readonly executionRootDir: string | null;
  readonly baselineManifest: Record<string, WorkspaceManifestEntry> | null;
  readonly observedScripts: readonly string[];
  readonly askRequest: EmpiricalTurnEvidence["askRequest"];
  readonly toolExecutions?: readonly ToolExecutionCapture[] | undefined;
  readonly evidence?: EmpiricalTurnEvidence | undefined;
}): EmpiricalTurnEvidence | undefined {
  const { ctx, turn, topic, worker } = params;
  if (!topic || !worker) return params.evidence;
  const execRoot = params.executionRootDir ?? topic.workspacePath;
  const execManifest = isBoundWorkspaceDir(execRoot) ? scanWorkspaceManifest(execRoot) : null;
  const currentTreeSha256 = execManifest ? computeManifestTreeSha256(execManifest) : null;
  const diskDiffPaths =
    params.baselineManifest && execManifest && execRoot === topic.workspacePath
      ? diffManifests(params.baselineManifest, execManifest).map((f) => f.path)
      : [];
  const persisted = collectPersistedFailureReceipts({ ctx, worker, turn });
  const liveRuns = backfillScriptRunsTreeSha(params.evidence?.scriptRuns, params.toolExecutions);
  const currentScriptRuns = liveRuns?.length ? liveRuns : persisted.currentRunScriptRuns;
  const changedFiles = mergeFailureChangedFiles({
    worker,
    turn,
    persistedChangedPaths: persisted.persistedChangedPaths,
    liveChangedFiles: params.evidence?.changedFiles,
    diskDiffPaths,
  });
  const liveNotes = params.evidence?.verificationNotes;
  return {
    dispatchedWorkers: params.evidence?.dispatchedWorkers ?? [],
    changedFiles,
    ...(params.evidence?.fileMutations ? { fileMutations: params.evidence.fileMutations } : {}),
    verificationNotes: liveNotes?.length ? [...liveNotes] : [...params.observedScripts],
    scriptRuns: [...persisted.priorScriptRuns, ...currentScriptRuns],
    currentTreeSha256,
    askRequest: params.askRequest ?? params.evidence?.askRequest ?? null,
  };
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
    verificationStatus: receipt.verificationStatus,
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
    verificationStatus: receipt.verificationStatus,
    blocker: receipt.blocker,
    unverified: receipt.unverified,
    changedFiles: receipt.changedFiles,
    hasProgress,
    usedRetries,
    maxRetries: resolveMaxCallbackAutoRetries(ctx.env),
    maxVerificationRetries: resolveVerificationRetryLimit(ctx.env),
  });
}

export {
  type CallbackDispatchAllowances,
  resolveCallbackDispatchAllowancesInTx,
  type ScoutHandoffTopicAllowance,
} from "./scout-handoff.js";

function reverifyReceiptAgainstHostTreeReadOnly(
  prepared: PreparedRoleTurn,
  topic: Topic,
  receipt: WorkerReceipt,
): WorkerReceipt {
  if (receipt.treeVerified !== true) return receipt;
  const execRoot =
    prepared.toolSpec.plane === "data" && prepared.toolSpec.executionRootDir
      ? prepared.toolSpec.executionRootDir
      : topic.workspacePath;
  const hostSha = isBoundWorkspaceDir(execRoot)
    ? computeManifestTreeSha256(scanWorkspaceManifest(execRoot))
    : null;
  if (hostSha && receipt.verifiedTreeSha256 === hostSha) {
    return receipt;
  }
  const { verifiedTreeSha256: _dropSha, ...rest } = receipt;
  return workerReceiptSchema.parse({
    ...rest,
    verificationStatus: "unverified",
    treeVerified: false,
    unverified: "宿主只读复核工作树哈希不一致，当前工作树未经末次写后复验",
  });
}

export function resolveEmpiricalSettlementOutcome(params: {
  readonly ctx: DeskRuntimeContext;
  readonly turn: EngineTurnDescriptor;
  readonly prepared: PreparedRoleTurn;
  readonly capabilities: RoleCapabilities;
  readonly topic: Topic;
  readonly worker: WorkerSession;
  readonly preparedCompletion: PreparedTaskCompletion | null;
  readonly finalReceipt: WorkerReceipt;
  readonly hasAskRequest: boolean;
  readonly toolExecutions: readonly ToolExecutionCapture[] | undefined;
}): {
  readonly finalReceipt: WorkerReceipt;
  readonly preparedCompletion: PreparedTaskCompletion | null;
  readonly followUp: ReturnType<typeof evaluateDataTurnEmpiricalFollowUp>;
  readonly retryBudget: number;
} {
  let { finalReceipt, preparedCompletion } = params;
  const reverifiedReceipt = reverifyReceiptAgainstHostTreeReadOnly(
    params.prepared,
    params.topic,
    finalReceipt,
  );
  if (reverifiedReceipt !== finalReceipt) {
    finalReceipt = reverifiedReceipt;
    if (preparedCompletion) {
      preparedCompletion = {
        ...preparedCompletion,
        enrichedReceipt: finalReceipt,
      };
    }
  }
  const followUp = evaluateDataTurnEmpiricalFollowUp({
    ctx: params.ctx,
    turn: params.turn,
    prepared: params.prepared,
    capabilities: params.capabilities,
    topic: params.topic,
    worker: params.worker,
    receipt: finalReceipt,
    hasAskRequest: params.hasAskRequest,
  });
  if (followUp.shouldFollowUp) {
    if (preparedCompletion) {
      preparedCompletion = { ...preparedCompletion, markDone: false };
    }
    return { finalReceipt, preparedCompletion, followUp, retryBudget: 0 };
  }
  if (
    SettlementPolicy.shouldForceVerificationFailureError({
      hasAskRequest: params.hasAskRequest,
      verificationStatus: finalReceipt.verificationStatus,
      isWorkflowNode: Boolean(params.prepared.internalState.workflowRunId),
      agentType: params.worker.agentType,
    })
  ) {
    const { verifiedTreeSha256: _dropSha, ...restReceipt } = finalReceipt;
    finalReceipt = workerReceiptSchema.parse({
      ...restReceipt,
      status: "error",
      treeVerified: false,
      blocker: finalReceipt.blocker ?? "verification_failed",
      unverified: finalReceipt.unverified ?? finalReceipt.verification ?? "最近验证未通过",
    });
    if (preparedCompletion) {
      preparedCompletion = {
        ...preparedCompletion,
        markDone: false,
        enrichedReceipt: finalReceipt,
      };
    }
  }
  const retryBudget = computeCompletionRetryBudgetForTurn({
    ctx: params.ctx,
    worker: params.worker,
    turn: params.turn,
    workflowRunId: params.prepared.internalState.workflowRunId,
    capabilities: params.capabilities,
    receipt: finalReceipt,
    toolExecutions: params.toolExecutions,
  });
  return { finalReceipt, preparedCompletion, followUp, retryBudget };
}

export function formatTodosSignature(
  todos:
    | ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly text: string;
      }>
    | undefined,
): string {
  if (!todos || todos.length === 0) return "";
  return todos.map((t) => `${t.id}:${t.status}:${t.text}`).join("\n");
}

export function resolveInitialUnfinishedTodosSig(
  sessionKind: string,
  clearedCompletedTodos: boolean,
  todos:
    | ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly text: string;
      }>
    | undefined,
): string {
  if (sessionKind !== "coworker" || clearedCompletedTodos) return "";
  return formatTodosSignature(todos);
}

export function clearUntouchedStaleTodosOnSettleInTx(params: {
  readonly ctx: DeskRuntimeContext;
  readonly workerId: string;
  readonly sessionKind: string;
  readonly initialUnfinishedSignature: string;
  readonly askRequest: unknown;
  readonly receiptStatus: string | undefined;
  readonly inSessionFollowUp: unknown;
}): void {
  if (params.sessionKind !== "coworker" || !params.initialUnfinishedSignature) return;
  if (params.askRequest || params.receiptStatus === "waiting_user" || params.inSessionFollowUp) {
    return;
  }
  const currentTodos = params.ctx.store.tasks.get(params.workerId)?.todos;
  if (
    currentTodos &&
    currentTodos.length > 0 &&
    formatTodosSignature(currentTodos) === params.initialUnfinishedSignature
  ) {
    params.ctx.store.tasks.update([], params.workerId, { todos: [] });
  }
}

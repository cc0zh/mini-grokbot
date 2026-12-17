import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  MemoryCompactionDistillRequest,
  MemoryCompactionDistillResult,
} from "../contracts/driver-port.js";

const NOOP_DISTILL_RESULT: MemoryCompactionDistillResult = Object.freeze({
  ok: true,
  rawText: '{"noop":true,"candidates":[]}',
  noop: true,
  candidates: [],
});

export function makeCompletedTurnResult(
  text = "ok",
  extraEvidence?: Partial<AgentTurnExecutionResult["evidence"]>,
): AgentTurnExecutionResult {
  return {
    status: "completed",
    finalTurnText: text,
    lastAnyTurnText: text,
    stopReason: "stop",
    errorMessage: null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: {
      dispatchedWorkers: [],
      changedFiles: [],
      verificationNotes: [],
      askRequest: null,
      ...extraEvidence,
    },
  };
}

export function createInertTurnDriver(options?: {
  readonly paidLlmCallCount?: number;
  readonly distillTopicMemory?: (
    request: MemoryCompactionDistillRequest,
  ) => Promise<MemoryCompactionDistillResult>;
}): AgentTurnDriver {
  return {
    getPaidLlmCallCount: () => options?.paidLlmCallCount ?? 0,
    formatDeskUpdates: () => "<desk-updates></desk-updates>",
    formatDeskDispatch: () => "",
    distillTopicMemory: options?.distillTopicMemory ?? (async () => NOOP_DISTILL_RESULT),
    executeTurn: async () => makeCompletedTurnResult("ok"),
  };
}

export interface ControlledPendingTurn {
  readonly request: AgentTurnExecutionRequest;
  readonly resolve: (result: AgentTurnExecutionResult) => void;
  readonly reject: (err: unknown) => void;
}

export function createControlledTurnDriver() {
  const byRunId = new Map<string, ControlledPendingTurn>();
  const ordered: ControlledPendingTurn[] = [];
  const driver: AgentTurnDriver = {
    getPaidLlmCallCount: () => ordered.length,
    formatDeskUpdates: (updates) => updates.map((u) => `[${u.kind}:${u.summary}]`).join("\n"),
    formatDeskDispatch: (info) => `[dispatch:${info.workerSessionId}:${info.brief}]`,
    distillTopicMemory: async () => NOOP_DISTILL_RESULT,
    executeTurn: (request) =>
      new Promise<AgentTurnExecutionResult>((resolve, reject) => {
        const entry: ControlledPendingTurn = { request, resolve, reject };
        byRunId.set(request.runId, entry);
        ordered.push(entry);
      }),
  };
  return { driver, byRunId, ordered };
}

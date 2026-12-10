import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type QueueMode,
  type StreamFn,
  type ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, StopReason } from "@earendil-works/pi-ai";
import {
  DESK_STEER_CLOSE_TAG,
  DESK_STEER_OPEN_TAG,
  type DeskBlockedToolAttempt,
  type DeskToolActivityEvent,
  escapePromptData,
  type SessionActivityEvent,
  type SessionActivityType,
  type SessionProgressCause,
  type ToolExecutionCapture,
  type TurnTraceCollector,
} from "../contracts/index.js";
import { extractToolGateDenialCode, type ToolGate } from "../governance/tool-gate.js";
import { formatToolDetail } from "./desk-formatters.js";
import { toolProgressPhrase, toolRisk } from "./tools.js";

export type { SessionActivityEvent, SessionActivityType, SessionProgressCause };

export type SessionLoopStatus = "completed" | "truncated" | "aborted" | "error";

export interface RunSessionLoopInput {
  model: Model<Api>;
  streamFn: StreamFn;
  systemPrompt: string;
  historyMessages: AgentMessage[];
  promptMessage: string;
  tools: AgentTool[];
  gate: ToolGate;
  allowedToolNames?: ReadonlySet<string>;
  sessionId: string;
  signal: AbortSignal;
  steeringMode?: QueueMode;
  toolExecution?: ToolExecutionMode;
  setSteerHandler?: (handler: ((text: string) => boolean) | undefined) => void;
  onActivity?: (evt: SessionActivityEvent) => void;
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (evt: DeskToolActivityEvent) => void;
  livenessCheck?: () => boolean;
  maxLlmTurns?: number;
  maxToolCalls?: number;
  traceCollector?: TurnTraceCollector;
}

export interface RunSessionLoopResult {
  status: SessionLoopStatus;
  finalTurnText: string;
  lastAnyTurnText: string;
  stopReason: StopReason | null;
  errorMessage: string | null;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  toolCallCount: number;
  llmTurnCount: number;
  toolExecutions: ToolExecutionCapture[];
}

function extractAssistantText(msg: AssistantMessage | null): string {
  if (!msg) return "";
  return msg.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

function getAbortReasonText(signal: AbortSignal): string {
  if (signal.reason instanceof Error && signal.reason.message) return signal.reason.message;
  if (typeof signal.reason === "string" && signal.reason.trim()) return signal.reason.trim();
  return "aborted";
}

function mapMessageUpdateActivity(
  evtType: string,
): { kind: SessionActivityType; cause: SessionProgressCause } | null {
  switch (evtType) {
    case "text_start":
      return { kind: "text_start", cause: "text" };
    case "text_delta":
      return { kind: "text_delta", cause: "text" };
    case "toolcall_start":
      return { kind: "toolcall_start", cause: "model" };
    case "toolcall_delta":
      return { kind: "toolcall_delta", cause: "model" };
    case "thinking_start":
      return { kind: "thinking_start", cause: "model" };
    case "thinking_delta":
      return { kind: "thinking_delta", cause: "model" };
    default:
      return null;
  }
}

function resolveSessionLoopResult(params: {
  signal: AbortSignal;
  livenessAborted: boolean;
  promptErrorMessage: string | null;
  agentErrorMessage: string | undefined;
  budgetExceededReason: string | null;
  finalAssistant: AssistantMessage | null;
  finalTurnText: string;
  lastAnyTurnText: string;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  toolCallCount: number;
  llmTurnCount: number;
  toolExecutions: ToolExecutionCapture[];
}): RunSessionLoopResult {
  const stopReason = params.finalAssistant?.stopReason ?? null;
  const rawError =
    params.finalAssistant?.errorMessage ??
    params.agentErrorMessage ??
    params.promptErrorMessage ??
    null;
  const base = {
    finalTurnText: params.finalTurnText,
    lastAnyTurnText: params.lastAnyTurnText,
    stopReason,
    blockedToolAttempts: params.blockedToolAttempts,
    toolCallCount: params.toolCallCount,
    llmTurnCount: params.llmTurnCount,
    toolExecutions: params.toolExecutions,
  };
  if (params.signal.aborted || params.livenessAborted || stopReason === "aborted") {
    const fallback = params.livenessAborted
      ? "liveness_aborted"
      : getAbortReasonText(params.signal);
    return { ...base, status: "aborted", errorMessage: rawError ?? fallback };
  }
  const hasError = Boolean(rawError) || stopReason === "error";
  if (hasError) {
    return { ...base, status: "error", errorMessage: rawError ?? "upstream_model_error" };
  }
  if (stopReason === "length" || params.budgetExceededReason !== null) {
    return {
      ...base,
      status: "truncated",
      errorMessage: params.budgetExceededReason ?? "model_output_truncated",
    };
  }
  const completed = stopReason === "stop" || stopReason === "toolUse" || stopReason === "deferred";
  return completed
    ? { ...base, status: "completed", errorMessage: null }
    : { ...base, status: "error", errorMessage: "empty_model_response" };
}

export async function runSessionLoop(input: RunSessionLoopInput): Promise<RunSessionLoopResult> {
  const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
  const boundToolNames = new Set(input.tools.map((tool) => tool.name));
  const knownAllowed = input.allowedToolNames ?? boundToolNames;
  const recordedBlockedCallIds = new Set<string>();
  const toolCallsMeta = new Map<
    string,
    { startedAt: number; detail: string | null; args: Record<string, unknown>; seq: number }
  >();
  const toolExecutions: ToolExecutionCapture[] = [];
  let execSeq = 0;

  let finalTurnText = "";
  let lastAnyTurnText = "";
  let currentTurnText = "";
  let lastAssistantMessage: AssistantMessage | null = null;
  let toolCallCount = 0;
  let llmTurnCount = 0;
  let livenessAborted = false;
  let budgetExceededReason: string | null = null;
  let promptErrorMessage: string | null = null;

  const agent = new Agent({
    initialState: {
      model: input.model,
      systemPrompt: input.systemPrompt,
      tools: input.tools,
      messages: input.historyMessages,
    },
    sessionId: input.sessionId,
    steeringMode: input.steeringMode ?? "all",
    toolExecution: input.toolExecution ?? "parallel",
    streamFn: input.streamFn,
    prepareRequest: () => {
      if (input.livenessCheck && !input.livenessCheck()) {
        livenessAborted = true;
        agent.abort();
      }
    },
    beforeToolCall: () => {
      if (input.livenessCheck && !input.livenessCheck()) {
        livenessAborted = true;
        agent.abort();
        return Promise.resolve({
          block: true,
          reason: "Session is no longer live",
          terminate: true,
        });
      }
      if (input.maxToolCalls !== undefined && toolCallCount > input.maxToolCalls) {
        budgetExceededReason = "tool_call_budget_exceeded";
        return Promise.resolve({
          block: true,
          reason: "Tool call budget exceeded",
          terminate: true,
        });
      }
      return Promise.resolve(undefined);
    },
    finishTurn: (turn) => {
      if (input.livenessCheck && !input.livenessCheck()) {
        livenessAborted = true;
        agent.abort();
        return { action: "end" };
      }
      if (
        input.maxLlmTurns !== undefined &&
        turn.toolResults.length > 0 &&
        llmTurnCount >= input.maxLlmTurns
      ) {
        budgetExceededReason = "llm_turn_budget_exceeded";
        return { action: "end" };
      }
      return undefined;
    },
  });

  const loopStartedAt = performance.now();
  let steerOpen = true;
  input.setSteerHandler?.((steerText) => {
    if (!steerOpen || input.signal.aborted) return false;
    input.traceCollector?.recordSignal({
      kind: "steer",
      text: steerText,
      afterToolCalls: toolCallCount,
      afterLlmTurns: llmTurnCount,
      atOffsetMs: Math.max(0, Math.round(performance.now() - loopStartedAt)),
    });
    agent.steer({
      role: "user",
      content: [
        {
          type: "text",
          text: `${DESK_STEER_OPEN_TAG}${escapePromptData(steerText)}${DESK_STEER_CLOSE_TAG}`,
        },
      ],
      timestamp: Date.now(),
    });
    return true;
  });

  const onToolStart = (event: { toolName: string; toolCallId: string; args: unknown }) => {
    if (!boundToolNames.has(event.toolName) && !knownAllowed.has(event.toolName)) {
      const decision = input.gate.evaluate(event.toolName, toolRisk(event.toolName), event.args);
      if (!decision.allowed) {
        blockedToolAttempts.push({ toolName: event.toolName, code: decision.code });
        recordedBlockedCallIds.add(event.toolCallId);
      }
    }
    input.onActivity?.({
      kind: "tool_execution_start",
      cause: "tool",
      toolName: event.toolName,
      at: Date.now(),
    });
    const detail = formatToolDetail(event.toolName, event.args);
    execSeq += 1;
    const argsObj =
      event.args && typeof event.args === "object" && !Array.isArray(event.args)
        ? (event.args as Record<string, unknown>)
        : {};
    toolCallsMeta.set(event.toolCallId, {
      startedAt: performance.now(),
      detail,
      args: argsObj,
      seq: execSeq,
    });
    input.onToolActivity?.({
      phase: "started",
      toolName: event.toolName,
      phrase: toolProgressPhrase(event.toolName),
      detail,
    });
  };

  const onToolEnd = (event: {
    toolName: string;
    toolCallId: string;
    isError: boolean;
    result: unknown;
  }) => {
    if (event.isError && !recordedBlockedCallIds.has(event.toolCallId)) {
      const denialCode = extractToolGateDenialCode(event.result);
      if (denialCode) {
        blockedToolAttempts.push({ toolName: event.toolName, code: denialCode });
        recordedBlockedCallIds.add(event.toolCallId);
      }
    }
    input.onActivity?.({
      kind: "tool_execution_end",
      cause: "model",
      toolName: event.toolName,
      at: Date.now(),
    });
    const meta = toolCallsMeta.get(event.toolCallId);
    toolCallsMeta.delete(event.toolCallId);
    const durationMs =
      meta === undefined ? 0 : Math.max(0, Math.round(performance.now() - meta.startedAt));
    const rawOutput = (() => {
      const res = event.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
      if (Array.isArray(res?.content)) {
        return res.content
          .filter((c) => c?.type === "text" && typeof c.text === "string")
          .map((c) => c.text ?? "")
          .join("\n");
      }
      return typeof event.result === "string" ? event.result : JSON.stringify(event.result ?? "");
    })();
    toolExecutions.push({
      seq: meta?.seq ?? toolExecutions.length + 1,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: meta?.args ?? {},
      rawOutput,
      ok: !event.isError,
      durationMs,
    });
    input.onToolActivity?.({
      phase: "finished",
      toolName: event.toolName,
      phrase: toolProgressPhrase(event.toolName),
      detail: meta?.detail ?? null,
      isError: Boolean(event.isError),
      durationMs,
    });
  };

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      llmTurnCount += 1;
      currentTurnText = "";
      input.onActivity?.({ kind: "turn_start", cause: "model", at: Date.now() });
    } else if (event.type === "turn_end") {
      const assistantMsg = event.message.role === "assistant" ? event.message : null;
      if (assistantMsg) {
        lastAssistantMessage = assistantMsg;
      }
      const turnText = currentTurnText.trim() || extractAssistantText(assistantMsg);
      if (turnText) {
        lastAnyTurnText = turnText;
        if (event.toolResults.length === 0 && assistantMsg?.stopReason === "stop") {
          finalTurnText = turnText;
        }
      }
      input.onActivity?.({ kind: "turn_end", cause: "model", at: Date.now() });
    } else if (event.type === "tool_execution_start") {
      toolCallCount += 1;
      onToolStart(event);
    } else if (event.type === "tool_execution_update") {
      input.onActivity?.({
        kind: "tool_execution_update",
        cause: "tool",
        toolName: event.toolName,
        at: Date.now(),
      });
    } else if (event.type === "tool_execution_end") {
      onToolEnd(event);
    } else if (event.type === "message_update") {
      const activity = mapMessageUpdateActivity(event.assistantMessageEvent.type);
      if (activity) {
        input.onActivity?.({ ...activity, at: Date.now() });
      }
      if (event.assistantMessageEvent.type === "text_delta") {
        currentTurnText += event.assistantMessageEvent.delta;
        input.onTextDelta?.(event.assistantMessageEvent.delta);
      }
    }
  });

  const onAbort = () => {
    const reason = getAbortReasonText(input.signal);
    input.traceCollector?.recordSignal({
      kind: reason.startsWith("watchdog_") ? "watchdog" : "abort",
      reason,
      afterToolCalls: toolCallCount,
      afterLlmTurns: llmTurnCount,
      atOffsetMs: Math.max(0, Math.round(performance.now() - loopStartedAt)),
    });
    agent.abort();
  };
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (input.signal.aborted) {
      agent.abort();
    } else if (input.livenessCheck && !input.livenessCheck()) {
      livenessAborted = true;
    } else {
      await agent.prompt(input.promptMessage);
    }
  } catch (error) {
    promptErrorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    steerOpen = false;
    input.setSteerHandler?.(undefined);
    input.signal.removeEventListener("abort", onAbort);
    unsubscribe();
  }

  const stateLastAssistant =
    [...agent.state.messages]
      .reverse()
      .find((msg): msg is AssistantMessage => msg.role === "assistant") ?? null;
  return resolveSessionLoopResult({
    signal: input.signal,
    livenessAborted,
    promptErrorMessage,
    agentErrorMessage: agent.state.errorMessage,
    budgetExceededReason,
    finalAssistant: lastAssistantMessage ?? stateLastAssistant,
    finalTurnText,
    lastAnyTurnText,
    blockedToolAttempts,
    toolCallCount,
    llmTurnCount,
    toolExecutions: toolExecutions.sort((a, b) => a.seq - b.seq),
  });
}

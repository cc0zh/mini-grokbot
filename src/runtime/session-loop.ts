import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type QueueMode,
  type StreamFn,
  type ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, StopReason } from "@earendil-works/pi-ai";
import type { DeskBlockedToolAttempt } from "../contracts/index.js";
import { extractToolGateDenialCode, type ToolGate } from "../governance/tool-gate.js";
import type { DeskToolActivityEvent } from "../orchestration/desk-types.js";
import { formatToolDetail } from "./desk-formatters.js";
import { escapePromptData } from "./prompt-data.js";
import { toolProgressPhrase, toolRisk } from "./tools.js";

export type SessionProgressCause = "model" | "text" | "tool";

export type SessionActivityType =
  | "turn_start"
  | "turn_end"
  | "tool_execution_start"
  | "tool_execution_update"
  | "tool_execution_end"
  | "text_start"
  | "text_delta"
  | "toolcall_start"
  | "toolcall_delta"
  | "thinking_start"
  | "thinking_delta";

export interface SessionActivityEvent {
  type: SessionActivityType;
  cause: SessionProgressCause;
  toolName?: string;
}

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
}

export type RunSessionLoopPort = (input: RunSessionLoopInput) => Promise<RunSessionLoopResult>;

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
): { type: SessionActivityType; cause: SessionProgressCause } | null {
  switch (evtType) {
    case "text_start":
      return { type: "text_start", cause: "text" };
    case "text_delta":
      return { type: "text_delta", cause: "text" };
    case "toolcall_start":
      return { type: "toolcall_start", cause: "model" };
    case "toolcall_delta":
      return { type: "toolcall_delta", cause: "model" };
    case "thinking_start":
      return { type: "thinking_start", cause: "model" };
    case "thinking_delta":
      return { type: "thinking_delta", cause: "model" };
    default:
      return null;
  }
}

export async function runSessionLoop(input: RunSessionLoopInput): Promise<RunSessionLoopResult> {
  const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
  const boundToolNames = new Set(input.tools.map((tool) => tool.name));
  const knownAllowed = input.allowedToolNames ?? boundToolNames;
  const recordedBlockedCallIds = new Set<string>();
  const toolCallsMeta = new Map<string, { startedAt: number; detail: string | null }>();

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

  let steerOpen = true;
  input.setSteerHandler?.((steerText) => {
    if (!steerOpen || input.signal.aborted) return false;
    agent.steer({
      role: "user",
      content: [{ type: "text", text: `<steer>${escapePromptData(steerText)}</steer>` }],
      timestamp: Date.now(),
    });
    return true;
  });

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      llmTurnCount += 1;
      currentTurnText = "";
      input.onActivity?.({ type: "turn_start", cause: "model" });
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
      input.onActivity?.({ type: "turn_end", cause: "model" });
    } else if (event.type === "tool_execution_start") {
      toolCallCount += 1;
      if (!boundToolNames.has(event.toolName) && !knownAllowed.has(event.toolName)) {
        const decision = input.gate.evaluate(event.toolName, toolRisk(event.toolName), event.args);
        if (!decision.allowed) {
          blockedToolAttempts.push({ toolName: event.toolName, code: decision.code });
          recordedBlockedCallIds.add(event.toolCallId);
        }
      }
      input.onActivity?.({
        type: "tool_execution_start",
        cause: "tool",
        toolName: event.toolName,
      });
      const detail = formatToolDetail(event.toolName, event.args);
      toolCallsMeta.set(event.toolCallId, { startedAt: performance.now(), detail });
      input.onToolActivity?.({
        phase: "started",
        toolName: event.toolName,
        phrase: toolProgressPhrase(event.toolName),
        detail,
      });
    } else if (event.type === "tool_execution_update") {
      input.onActivity?.({
        type: "tool_execution_update",
        cause: "tool",
        toolName: event.toolName,
      });
    } else if (event.type === "tool_execution_end") {
      if (event.isError && !recordedBlockedCallIds.has(event.toolCallId)) {
        const denialCode = extractToolGateDenialCode(event.result);
        if (denialCode) {
          blockedToolAttempts.push({ toolName: event.toolName, code: denialCode });
          recordedBlockedCallIds.add(event.toolCallId);
        }
      }
      input.onActivity?.({
        type: "tool_execution_end",
        cause: "model",
        toolName: event.toolName,
      });
      const meta = toolCallsMeta.get(event.toolCallId);
      toolCallsMeta.delete(event.toolCallId);
      input.onToolActivity?.({
        phase: "finished",
        toolName: event.toolName,
        phrase: toolProgressPhrase(event.toolName),
        detail: meta?.detail ?? null,
        isError: Boolean(event.isError),
        durationMs:
          meta === undefined ? 0 : Math.max(0, Math.round(performance.now() - meta.startedAt)),
      });
    } else if (event.type === "message_update") {
      const activity = mapMessageUpdateActivity(event.assistantMessageEvent.type);
      if (activity) {
        input.onActivity?.(activity);
      }
      if (event.assistantMessageEvent.type === "text_delta") {
        currentTurnText += event.assistantMessageEvent.delta;
        input.onTextDelta?.(event.assistantMessageEvent.delta);
      }
    }
  });

  const onAbort = () => agent.abort();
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
  const finalAssistant = lastAssistantMessage ?? stateLastAssistant;
  const stopReason = finalAssistant?.stopReason ?? null;
  const rawError =
    finalAssistant?.errorMessage ?? agent.state.errorMessage ?? promptErrorMessage ?? null;

  if (input.signal.aborted || livenessAborted || stopReason === "aborted") {
    return {
      status: "aborted",
      finalTurnText,
      lastAnyTurnText,
      stopReason,
      errorMessage:
        rawError ?? (livenessAborted ? "liveness_aborted" : getAbortReasonText(input.signal)),
      blockedToolAttempts,
      toolCallCount,
      llmTurnCount,
    };
  }

  if (
    promptErrorMessage ||
    stopReason === "error" ||
    agent.state.errorMessage ||
    finalAssistant?.errorMessage
  ) {
    return {
      status: "error",
      finalTurnText,
      lastAnyTurnText,
      stopReason,
      errorMessage: rawError ?? "upstream_model_error",
      blockedToolAttempts,
      toolCallCount,
      llmTurnCount,
    };
  }

  if (stopReason === "length" || budgetExceededReason !== null) {
    return {
      status: "truncated",
      finalTurnText,
      lastAnyTurnText,
      stopReason,
      errorMessage: rawError ?? budgetExceededReason ?? "model_output_truncated",
      blockedToolAttempts,
      toolCallCount,
      llmTurnCount,
    };
  }

  if (stopReason === "stop" || stopReason === "toolUse" || stopReason === "deferred") {
    return {
      status: "completed",
      finalTurnText,
      lastAnyTurnText,
      stopReason,
      errorMessage: null,
      blockedToolAttempts,
      toolCallCount,
      llmTurnCount,
    };
  }

  return {
    status: "error",
    finalTurnText,
    lastAnyTurnText,
    stopReason,
    errorMessage: rawError ?? "empty_model_response",
    blockedToolAttempts,
    toolCallCount,
    llmTurnCount,
  };
}

export const runSessionLoopPort: RunSessionLoopPort = runSessionLoop;

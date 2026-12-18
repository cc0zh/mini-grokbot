import { createHash } from "node:crypto";
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type QueueMode,
  type StreamFn,
  type ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, StopReason } from "@earendil-works/pi-ai";
import type { DeskBlockedToolAttempt } from "../../shared/session-protocol.js";
import {
  createTurnThinkSplitter,
  type LlmStreamRetryPolicy,
  wrapStreamFnWithTransientRetry,
} from "../infra/llm-stream-retry.js";
import {
  DESK_STEER_CLOSE_TAG,
  DESK_STEER_OPEN_TAG,
  escapePromptData,
} from "../infra/prompt-xml.js";
import type { TurnTraceCollector } from "../infra/trace-store.js";
import { hydrateUserMessageContent } from "../session/desk-context.js";
import { formatToolDetail } from "../session/desk-formatters.js";
import type { ToolExecutionCapture } from "../session/receipt-schemas.js";
import type { PromptVisionLookup } from "../session/replay-messages.js";
import type {
  DeskToolActivityEvent,
  SessionActivityEvent,
  SessionActivityType,
  SessionProgressCause,
} from "../session/session-types.js";
import type { ToolPolicyRegistryView } from "../tools/tool-core.js";
import { extractToolGateDenialCode, type ToolGate } from "../tools/tool-gate.js";
import { wrapStreamFnWithKeepaliveActivity } from "./trace-tap.js";

export type {
  LlmStreamRetryPolicy,
  SessionActivityEvent,
  SessionActivityType,
  SessionProgressCause,
};
export { createTurnThinkSplitter };

export type SessionLoopStatus = "completed" | "truncated" | "aborted" | "error";

export interface RunSessionLoopInput {
  model: Model<Api>;
  streamFn: StreamFn;
  systemPrompt: string;
  historyMessages: AgentMessage[];
  promptMessage: string;
  tools: AgentTool[];
  gate: ToolGate;
  policyView?: ToolPolicyRegistryView | undefined;
  allowedToolNames?: ReadonlySet<string> | undefined;
  sessionId: string;
  signal: AbortSignal;
  steeringMode?: QueueMode | undefined;
  toolExecution?: ToolExecutionMode | undefined;
  setSteerHandler?: ((handler: ((text: string) => boolean) | undefined) => void) | undefined;
  onActivity?: ((evt: SessionActivityEvent) => void) | undefined;
  onTextDelta?: ((delta: string, meta?: { readonly reset?: boolean }) => void) | undefined;
  onThinkingDelta?: ((delta: string, meta?: { readonly reset?: boolean }) => void) | undefined;
  onToolActivity?: ((evt: DeskToolActivityEvent) => void) | undefined;
  onToolExecution?: ((capture: ToolExecutionCapture) => void) | undefined;
  livenessCheck?: (() => boolean) | undefined;
  maxLlmTurns?: number | undefined;
  maxToolCalls?: number | undefined;
  traceCollector?: TurnTraceCollector | undefined;
  vision?: PromptVisionLookup | undefined;
  retryPolicy?: LlmStreamRetryPolicy | undefined;
}

export interface RunSessionLoopResult {
  status: SessionLoopStatus;
  finalTurnText: string;
  lastAnyTurnText: string;
  thinkingText: string | null;
  thinkingDurationMs: number;
  stopReason: StopReason | null;
  errorMessage: string | null;
  blockedToolAttempts: DeskBlockedToolAttempt[];
  toolCallCount: number;
  llmTurnCount: number;
  toolExecutions: ToolExecutionCapture[];
}

function getAbortReasonText(signal: AbortSignal): string {
  if (signal.reason instanceof Error && signal.reason.message) return signal.reason.message;
  if (typeof signal.reason === "string" && signal.reason.trim()) return signal.reason.trim();
  return "aborted";
}

function extractRawToolOutput(result: unknown): string {
  const res = result as { content?: Array<{ type?: string; text?: string }> } | undefined;
  if (Array.isArray(res?.content)) {
    return res.content
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text ?? "")
      .join("\n");
  }
  if (res && typeof res === "object" && "__deskToolImage" in res && "meta" in res) {
    return JSON.stringify((res as { meta: unknown }).meta);
  }
  return typeof result === "string" ? result : JSON.stringify(result ?? "");
}

const ACTIVITY_EVENT_MAP: Readonly<
  Record<string, { kind: SessionActivityType; cause: SessionProgressCause }>
> = Object.freeze({
  text_start: { kind: "text_start", cause: "text" },
  text_delta: { kind: "text_delta", cause: "text" },
  toolcall_start: { kind: "toolcall_start", cause: "model" },
  toolcall_delta: { kind: "toolcall_delta", cause: "model" },
  thinking_start: { kind: "thinking_start", cause: "model" },
  thinking_delta: { kind: "thinking_delta", cause: "model" },
});

export async function runSessionLoop(input: RunSessionLoopInput): Promise<RunSessionLoopResult> {
  const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
  const boundToolNames = new Set(input.tools.map((tool) => tool.name));
  const knownAllowed = input.allowedToolNames ?? boundToolNames;
  const recordedBlockedCallIds = new Set<string>();
  const toolCallsMeta = new Map<
    string,
    {
      startedAt: number;
      detail: string | null;
      args: Record<string, unknown>;
      seq: number;
      llmTurnIndex: number;
    }
  >();
  const toolExecutions: ToolExecutionCapture[] = [];
  const splitter = createTurnThinkSplitter({
    onTextDelta: input.onTextDelta,
    onThinkingDelta: input.onThinkingDelta,
  });

  let execSeq = 0;
  let finalTurnText = "";
  let lastAnyTurnText = "";
  let lastAssistantMessage: AssistantMessage | null = null;
  let toolCallCount = 0;
  let llmTurnCount = 0;
  let livenessAborted = false;
  let budgetExceededReason: string | null = null;
  let promptErrorMessage: string | null = null;

  const checkStale = () => {
    if (input.livenessCheck && !input.livenessCheck()) {
      livenessAborted = true;
      agent.abort();
      return true;
    }
    return false;
  };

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
    streamFn: wrapStreamFnWithTransientRetry(
      wrapStreamFnWithKeepaliveActivity(input.streamFn, input.onActivity),
      {
        signal: input.signal,
        livenessCheck: input.livenessCheck,
        policy: input.retryPolicy,
        onRetryAttemptStart: () => {
          splitter.resetFailedAttempt();
          input.onActivity?.({ kind: "stream_keepalive", cause: "model", at: Date.now() });
        },
      },
    ),
    prepareRequest: () => {
      checkStale();
    },
    beforeToolCall: () => {
      if (checkStale()) {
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
      if (checkStale()) return { action: "end" };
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
    const steerWrapped = `${DESK_STEER_OPEN_TAG}${escapePromptData(steerText)}${DESK_STEER_CLOSE_TAG}`;
    agent.steer({
      role: "user",
      content: hydrateUserMessageContent(steerWrapped, input.vision),
      timestamp: Date.now(),
    });
    return true;
  });

  const onToolStart = (event: { toolName: string; toolCallId: string; args: unknown }) => {
    const desc = input.policyView?.get(event.toolName);
    if (!boundToolNames.has(event.toolName) && !knownAllowed.has(event.toolName)) {
      const decision = input.gate.evaluate(event.toolName, desc?.risk ?? "write", event.args);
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
    const detail = formatToolDetail(event.toolName, event.args, desc);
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
      llmTurnIndex: llmTurnCount,
    });
    input.onToolActivity?.({
      phase: "started",
      toolName: event.toolName,
      phrase: desc?.progressPhrase ?? "正在使用工具",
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
    const meta = toolCallsMeta.get(event.toolCallId);
    toolCallsMeta.delete(event.toolCallId);
    const targetKey =
      typeof meta?.args.path === "string" && meta.args.path.length > 0
        ? meta.args.path
        : `${event.toolName}:${meta?.detail ?? ""}`;
    const durationMs =
      meta === undefined ? 0 : Math.max(0, Math.round(performance.now() - meta.startedAt));
    const rawOutput = extractRawToolOutput(event.result);
    const observationHash = createHash("sha256")
      .update(`${event.toolName}\0${JSON.stringify(meta?.args ?? {})}\0${rawOutput}`)
      .digest("hex")
      .slice(0, 24);
    input.onActivity?.({
      kind: "tool_execution_end",
      cause: "model",
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      isError: Boolean(event.isError),
      targetKey,
      observationHash,
      at: Date.now(),
    });
    const capture: ToolExecutionCapture = {
      seq: meta?.seq ?? toolExecutions.length + 1,
      llmTurnIndex: meta?.llmTurnIndex ?? llmTurnCount,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: meta?.args ?? {},
      rawOutput,
      ok: !event.isError,
      durationMs,
    };
    toolExecutions.push(capture);
    input.onToolExecution?.(capture);
    const desc = input.policyView?.get(event.toolName);
    input.onToolActivity?.({
      phase: "finished",
      toolName: event.toolName,
      phrase: desc?.progressPhrase ?? "正在使用工具",
      detail: meta?.detail ?? null,
      isError: Boolean(event.isError),
      durationMs,
    });
  };

  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      llmTurnCount += 1;
      splitter.resetTurn();
      input.onActivity?.({ kind: "turn_start", cause: "model", at: Date.now() });
    } else if (event.type === "turn_end") {
      const assistantMsg = event.message.role === "assistant" ? event.message : null;
      if (assistantMsg) lastAssistantMessage = assistantMsg;
      const { turnBody } = splitter.flushTurn(assistantMsg);
      if (turnBody) {
        lastAnyTurnText = turnBody;
        if (event.toolResults.length === 0 && assistantMsg?.stopReason === "stop")
          finalTurnText = turnBody;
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
      const activity = ACTIVITY_EVENT_MAP[event.assistantMessageEvent.type];
      if (activity) input.onActivity?.({ ...activity, at: Date.now() });
      if (event.assistantMessageEvent.type === "thinking_delta") {
        splitter.pushNativeThinking(event.assistantMessageEvent.delta);
      } else if (event.assistantMessageEvent.type === "text_delta") {
        splitter.pushTextDelta(event.assistantMessageEvent.delta);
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
    if (input.signal.aborted) agent.abort();
    else if (!checkStale()) {
      await agent.prompt({
        role: "user",
        content: hydrateUserMessageContent(input.promptMessage, input.vision),
        timestamp: Date.now(),
      });
    }
  } catch (error) {
    promptErrorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    steerOpen = false;
    input.setSteerHandler?.(undefined);
    input.signal.removeEventListener("abort", onAbort);
    unsubscribe();
  }

  const finalAssistant =
    lastAssistantMessage ??
    [...agent.state.messages]
      .reverse()
      .find((msg): msg is AssistantMessage => msg.role === "assistant") ??
    null;
  const stopReason = finalAssistant?.stopReason ?? null;
  const rawError =
    finalAssistant?.errorMessage ?? agent.state.errorMessage ?? promptErrorMessage ?? null;
  const finalizedThink = splitter.finalize();
  const base = {
    finalTurnText,
    lastAnyTurnText,
    thinkingText: finalizedThink.thinkingText,
    thinkingDurationMs: finalizedThink.thinkingDurationMs,
    stopReason,
    blockedToolAttempts,
    toolCallCount,
    llmTurnCount,
    toolExecutions: toolExecutions.sort((a, b) => a.seq - b.seq),
  };
  if (input.signal.aborted || livenessAborted || stopReason === "aborted") {
    return {
      ...base,
      status: "aborted",
      errorMessage:
        rawError ?? (livenessAborted ? "liveness_aborted" : getAbortReasonText(input.signal)),
    };
  }
  if (rawError || stopReason === "error") {
    return { ...base, status: "error", errorMessage: rawError ?? "upstream_model_error" };
  }
  if (stopReason === "length" || budgetExceededReason !== null) {
    return {
      ...base,
      status: "truncated",
      errorMessage: budgetExceededReason ?? "model_output_truncated",
    };
  }
  const completed = stopReason === "stop" || stopReason === "toolUse" || stopReason === "deferred";
  return completed
    ? { ...base, status: "completed", errorMessage: null }
    : { ...base, status: "error", errorMessage: "empty_model_response" };
}

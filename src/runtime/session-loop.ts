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
  type VisionHydrationOptions,
} from "../contracts/index.js";
import { extractToolGateDenialCode, type ToolGate } from "../governance/tool-gate.js";
import { hydrateUserMessageContent } from "./desk-context.js";
import { formatToolDetail } from "./desk-formatters.js";
import { toolProgressPhrase, toolRisk } from "./tools.js";
import { wrapStreamFnWithKeepaliveActivity } from "./trace-tap.js";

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
  onTextDelta?: (delta: string, meta?: { readonly reset?: boolean }) => void;
  onThinkingDelta?: (delta: string) => void;
  onToolActivity?: (evt: DeskToolActivityEvent) => void;
  onToolExecution?: (capture: ToolExecutionCapture) => void;
  livenessCheck?: () => boolean;
  maxLlmTurns?: number;
  maxToolCalls?: number;
  traceCollector?: TurnTraceCollector;
  vision?: VisionHydrationOptions;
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

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

function splitStaticThinkBlock(raw: string): {
  thinking: string;
  body: string;
} {
  const match = /^\s*<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/i.exec(raw);
  if (!match) return { thinking: "", body: raw.trim() };
  return { thinking: (match[1] ?? "").trim(), body: (match[2] ?? "").trim() };
}

function extractAssistantParts(msg: AssistantMessage | null): {
  thinking: string;
  text: string;
} {
  if (!msg) return { thinking: "", text: "" };
  const nativeThinking = msg.content
    .filter((b): b is { type: "thinking"; thinking: string } => b.type === "thinking")
    .map((b) => b.thinking)
    .join("")
    .trim();
  const rawText = msg.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  const split = splitStaticThinkBlock(rawText);
  const combinedThinking = [nativeThinking, split.thinking].filter(Boolean).join("\n\n");
  return { thinking: combinedThinking, text: split.body };
}

function trailingClosePrefixLen(buf: string): number {
  const lower = buf.toLowerCase();
  const maxCheck = Math.min(THINK_CLOSE.length - 1, lower.length);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (THINK_CLOSE.startsWith(lower.slice(-len))) return len;
  }
  return 0;
}

interface TurnThinkSplitter {
  resetTurn(): void;
  pushNativeThinking(delta: string): void;
  pushTextDelta(delta: string): void;
  flushTurn(fallbackMsg: AssistantMessage | null): {
    turnBody: string;
    turnThinking: string;
  };
  finalize(): { thinkingText: string | null; thinkingDurationMs: number };
}

export function createTurnThinkSplitter(callbacks: {
  onTextDelta?: ((delta: string, meta?: { readonly reset?: boolean }) => void) | undefined;
  onThinkingDelta?: ((delta: string) => void) | undefined;
}): TurnThinkSplitter {
  let phase: "detect_open" | "in_think" | "body" = "detect_open";
  let buf = "";
  let turnBody = "";
  let turnThinking = "";
  let hasEmittedBodyInPriorTurn = false;
  let emittedBodyInCurrentTurn = false;
  const allTurnThinkings: string[] = [];
  let firstThinkAt: number | null = null;
  let lastThinkAt: number | null = null;

  const emitThink = (chunk: string) => {
    if (!chunk) return;
    const now = performance.now();
    if (firstThinkAt === null) firstThinkAt = now;
    lastThinkAt = now;
    turnThinking += chunk;
    callbacks.onThinkingDelta?.(chunk);
  };

  const emitBody = (rawChunk: string) => {
    const chunk = turnBody.length === 0 ? rawChunk.replace(/^[\r\n]+/, "") : rawChunk;
    if (!chunk) return;
    turnBody += chunk;
    const shouldReset = !emittedBodyInCurrentTurn && hasEmittedBodyInPriorTurn;
    emittedBodyInCurrentTurn = true;
    if (shouldReset) {
      callbacks.onTextDelta?.(chunk, { reset: true });
      return;
    }
    callbacks.onTextDelta?.(chunk);
  };

  const drainInThinkBuffer = () => {
    const lower = buf.toLowerCase();
    const closeIdx = lower.indexOf(THINK_CLOSE);
    if (closeIdx >= 0) {
      emitThink(buf.slice(0, closeIdx));
      const after = buf.slice(closeIdx + THINK_CLOSE.length).replace(/^\r?\n/, "");
      buf = "";
      phase = "body";
      emitBody(after);
      return;
    }
    const hold = trailingClosePrefixLen(buf);
    const safeLen = buf.length - hold;
    if (safeLen > 0) {
      emitThink(buf.slice(0, safeLen));
      buf = buf.slice(safeLen);
    }
  };

  return {
    resetTurn() {
      if (emittedBodyInCurrentTurn) {
        hasEmittedBodyInPriorTurn = true;
      }
      emittedBodyInCurrentTurn = false;
      phase = "detect_open";
      buf = "";
      turnBody = "";
      turnThinking = "";
    },
    pushNativeThinking(delta: string) {
      emitThink(delta);
    },
    pushTextDelta(delta: string) {
      if (!delta) return;
      if (phase === "body") {
        emitBody(delta);
        return;
      }
      buf += delta;
      if (phase === "in_think") {
        drainInThinkBuffer();
        return;
      }
      const trimmed = buf.trimStart();
      if (trimmed.length === 0) {
        if (buf.length > 32) {
          phase = "body";
          emitBody(buf);
          buf = "";
        }
        return;
      }
      const lower = trimmed.toLowerCase();
      if (lower.length < THINK_OPEN.length && THINK_OPEN.startsWith(lower)) {
        return;
      }
      if (lower.startsWith(THINK_OPEN)) {
        buf = trimmed.slice(THINK_OPEN.length).replace(/^\r?\n/, "");
        phase = "in_think";
        drainInThinkBuffer();
        return;
      }
      phase = "body";
      emitBody(buf);
      buf = "";
    },
    flushTurn(fallbackMsg: AssistantMessage | null) {
      if (buf.length > 0) {
        if (phase === "in_think") emitThink(buf);
        else emitBody(buf);
        buf = "";
      }
      const fallback = extractAssistantParts(fallbackMsg);
      const resolvedThinking = turnThinking.trim() || fallback.thinking;
      if (!turnThinking.trim() && fallback.thinking) {
        emitThink(fallback.thinking);
      }
      const resolvedBody = turnBody.trim() || fallback.text;
      if (resolvedThinking) {
        allTurnThinkings.push(resolvedThinking);
      }
      return { turnBody: resolvedBody, turnThinking: resolvedThinking };
    },
    finalize() {
      const joined = allTurnThinkings.join("\n\n").trim();
      const durationMs =
        firstThinkAt !== null && lastThinkAt !== null
          ? Math.max(0, Math.round(lastThinkAt - firstThinkAt))
          : 0;
      return {
        thinkingText: joined.length > 0 ? joined : null,
        thinkingDurationMs: durationMs,
      };
    },
  };
}

function getAbortReasonText(signal: AbortSignal): string {
  if (signal.reason instanceof Error && signal.reason.message) return signal.reason.message;
  if (typeof signal.reason === "string" && signal.reason.trim()) return signal.reason.trim();
  return "aborted";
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

function resolveSessionLoopResult(params: {
  signal: AbortSignal;
  livenessAborted: boolean;
  promptErrorMessage: string | null;
  agentErrorMessage: string | undefined;
  budgetExceededReason: string | null;
  finalAssistant: AssistantMessage | null;
  finalTurnText: string;
  lastAnyTurnText: string;
  thinkingText: string | null;
  thinkingDurationMs: number;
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
    thinkingText: params.thinkingText,
    thinkingDurationMs: params.thinkingDurationMs,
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
  if (rawError || stopReason === "error") {
    return {
      ...base,
      status: "error",
      errorMessage: rawError ?? "upstream_model_error",
    };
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
    streamFn: wrapStreamFnWithKeepaliveActivity(input.streamFn, input.onActivity),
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
    const steerWrapped = `${DESK_STEER_OPEN_TAG}${escapePromptData(steerText)}${DESK_STEER_CLOSE_TAG}`;
    agent.steer({
      role: "user",
      content: hydrateUserMessageContent(steerWrapped, input.vision),
      timestamp: Date.now(),
    });
    return true;
  });

  const onToolStart = (event: { toolName: string; toolCallId: string; args: unknown }) => {
    if (!boundToolNames.has(event.toolName) && !knownAllowed.has(event.toolName)) {
      const decision = input.gate.evaluate(event.toolName, toolRisk(event.toolName), event.args);
      if (!decision.allowed) {
        blockedToolAttempts.push({
          toolName: event.toolName,
          code: decision.code,
        });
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
      llmTurnIndex: llmTurnCount,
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
        blockedToolAttempts.push({
          toolName: event.toolName,
          code: denialCode,
        });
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
    const rawOutput = (() => {
      const res = event.result as
        | { content?: Array<{ type?: string; text?: string }>; details?: unknown }
        | undefined;
      if (Array.isArray(res?.content)) {
        return res.content
          .filter((c) => c?.type === "text" && typeof c.text === "string")
          .map((c) => c.text ?? "")
          .join("\n");
      }
      if (res && typeof res === "object" && "__deskToolImage" in res && "meta" in res) {
        return JSON.stringify((res as { meta: unknown }).meta);
      }
      return typeof event.result === "string" ? event.result : JSON.stringify(event.result ?? "");
    })();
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
      splitter.resetTurn();
      input.onActivity?.({
        kind: "turn_start",
        cause: "model",
        at: Date.now(),
      });
    } else if (event.type === "turn_end") {
      const assistantMsg = event.message.role === "assistant" ? event.message : null;
      if (assistantMsg) {
        lastAssistantMessage = assistantMsg;
      }
      const { turnBody } = splitter.flushTurn(assistantMsg);
      if (turnBody) {
        lastAnyTurnText = turnBody;
        if (event.toolResults.length === 0 && assistantMsg?.stopReason === "stop") {
          finalTurnText = turnBody;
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
      const activity = ACTIVITY_EVENT_MAP[event.assistantMessageEvent.type];
      if (activity) {
        input.onActivity?.({ ...activity, at: Date.now() });
      }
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
    if (input.signal.aborted) {
      agent.abort();
    } else if (input.livenessCheck && !input.livenessCheck()) {
      livenessAborted = true;
    } else {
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

  const stateLastAssistant =
    [...agent.state.messages]
      .reverse()
      .find((msg): msg is AssistantMessage => msg.role === "assistant") ?? null;
  const finalizedThink = splitter.finalize();
  return resolveSessionLoopResult({
    signal: input.signal,
    livenessAborted,
    promptErrorMessage,
    agentErrorMessage: agent.state.errorMessage,
    budgetExceededReason,
    finalAssistant: lastAssistantMessage ?? stateLastAssistant,
    finalTurnText,
    lastAnyTurnText,
    thinkingText: finalizedThink.thinkingText,
    thinkingDurationMs: finalizedThink.thinkingDurationMs,
    blockedToolAttempts,
    toolCallCount,
    llmTurnCount,
    toolExecutions: toolExecutions.sort((a, b) => a.seq - b.seq),
  });
}

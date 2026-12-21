import { createHash } from "node:crypto";
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type QueueMode,
  type StreamFn,
  type ThinkingLevel,
  type ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import {
  type Api,
  type AssistantMessage,
  createInitialSystemMessage,
  createModels,
  createProvider,
  type Model,
  type StopReason,
  toToolDeclaration,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { DeskBlockedToolAttempt, RawLlmUsage } from "../../shared/session-protocol.js";
import type { AttachmentCasStore } from "../infra/attachment-cas.js";
import { isTreeHashExecTool } from "../infra/exec-argv.js";
import {
  createTurnThinkSplitter,
  isTransientLlmStreamError,
  type LlmStreamRetryPolicy,
  resolveLlmStreamRetryPolicyFromEnv,
  wrapStreamFnWithTransientRetry,
} from "../infra/llm-stream-retry.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  reasoningEffort,
  resolveModelConfig,
} from "../infra/model-config.js";
import {
  DESK_STEER_CLOSE_TAG,
  DESK_STEER_OPEN_TAG,
  escapePromptData,
} from "../infra/prompt-xml.js";
import { type Clock, systemClock } from "../infra/timers.js";
import type {
  ExternalTapeResolver,
  TraceRawToolCall,
  TurnTraceCollector,
} from "../infra/trace-store.js";
import {
  type MemoryCompactionDistillRequest,
  type MemoryCompactionDistillResult,
  MemoryCompactionPrompt,
} from "../memory/memory-compaction.js";
import { createPtcDispatcher, type PtcEvents, ptcStoreKeysBlock } from "../tools/run-code.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type DefinedTool,
  type ToolContext,
  type ToolPolicyRegistryView,
  type TopicCapabilityRegistry,
  type WorkerToolResolutionOptions,
} from "../tools/tool-core.js";
import {
  createToolGate,
  extractToolGateDenialCode,
  type ToolGate,
  wrapToolsWithGate,
} from "../tools/tool-gate.js";
import {
  createWebCapabilityProvider,
  type WebCapabilityProvider,
  type WebCapabilityProviderOptions,
} from "../tools/web-tools.js";
import {
  type CompactionFrame,
  resolveCompactionBudget,
  type SessionCompaction,
} from "./session-compaction.js";
import {
  buildSecretarySystemPrompt,
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatToolDetail,
  hydrateUserMessageContent,
  WORKER_SYSTEM_PROMPT,
} from "./session-prompts.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  DeskToolActivityEvent,
  EmpiricalTurnEvidence,
  ObservedFileMutation,
  ObservedScriptRun,
  PromptVisionLookup,
  SessionActivityEvent,
  SessionActivityType,
  SessionProgressCause,
  ToolExecutionCapture,
  TurnPromptContextSpec,
  TurnToolBindingSpec,
} from "./session-types.js";

const DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS = 5_000;

function createKeepaliveTappedFetch(params: {
  readonly baseFetch: typeof fetch;
  readonly onChunkActivity: () => void;
  readonly now: () => number;
}): typeof fetch {
  const { baseFetch, now } = params;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const res = await baseFetch(input, init);
    if (!res.ok || !res.body) return res;
    let lastEmitMs: number | null = null;
    const reader = res.body.getReader();
    const tappedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (value.byteLength > 0) {
          const currentMs = now();
          if (
            lastEmitMs === null ||
            currentMs - lastEmitMs >= DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS
          ) {
            lastEmitMs = currentMs;
            params.onChunkActivity();
          }
        }
        controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(tappedBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }) as typeof fetch;
}

function withModelTransport({
  streamFn,
  llmFetch,
  clock,
  onActivity,
}: RunSessionLoopInput): StreamFn {
  return (model, context, options) => {
    const baseFetch = llmFetch ?? options?.fetch ?? globalThis.fetch;
    const fetch = onActivity
      ? createKeepaliveTappedFetch({
          baseFetch,
          now: clock.nowPerfMs,
          onChunkActivity: () =>
            onActivity({
              kind: "stream_keepalive",
              cause: "model",
              at: clock.nowMs(),
            }),
        })
      : baseFetch;
    return streamFn(model, context, { ...options, fetch });
  };
}

function extractPostExecTreeSha256(rawOutput: string): string | undefined {
  const trimmed = rawOutput.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { postExecTreeSha256?: unknown };
    return typeof parsed.postExecTreeSha256 === "string" && parsed.postExecTreeSha256.length > 0
      ? parsed.postExecTreeSha256
      : undefined;
  } catch {
    return undefined;
  }
}

function enrichSingleToolExecution(exec: ToolExecutionCapture): ToolExecutionCapture {
  if (exec.postExecTreeSha256 || !isTreeHashExecTool(exec.toolName)) {
    return exec;
  }
  const postExecTreeSha256 = extractPostExecTreeSha256(exec.rawOutput);
  return postExecTreeSha256 ? { ...exec, postExecTreeSha256 } : exec;
}

function enrichToolExecutions(executions: readonly ToolExecutionCapture[]): ToolExecutionCapture[] {
  return executions.map(enrichSingleToolExecution);
}

function createUsageAccumulator() {
  const total: RawLlmUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let seen = false;
  return {
    record(u: RawLlmUsage) {
      seen = true;
      total.inputTokens += u.inputTokens;
      total.outputTokens += u.outputTokens;
      total.cacheReadTokens += u.cacheReadTokens;
      total.cacheWriteTokens += u.cacheWriteTokens;
    },
    snapshot(): RawLlmUsage | undefined {
      return seen ? { ...total } : undefined;
    },
  };
}

interface RawToolCallBuilder {
  id: string;
  name: string;
  rawArguments: string;
}

function collectProviderToolCalls(
  rawCalls: unknown,
  toolCalls: Map<number, RawToolCallBuilder>,
): void {
  if (!Array.isArray(rawCalls)) return;
  for (const item of rawCalls) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      index?: unknown;
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const idx = typeof rec.index === "number" ? rec.index : toolCalls.size;
    const current = toolCalls.get(idx) ?? { id: "", name: "", rawArguments: "" };
    if (typeof rec.id === "string" && rec.id) current.id = rec.id;
    if (typeof rec.function?.name === "string" && rec.function.name) {
      current.name += rec.function.name;
    }
    if (typeof rec.function?.arguments === "string") {
      current.rawArguments += rec.function.arguments;
    }
    toolCalls.set(idx, current);
  }
}

function nonNegInt(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

function readUsageObject(raw: unknown): RawLlmUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? (u.prompt_tokens_details as Record<string, unknown>)
      : null;
  const inputTokens = nonNegInt(u.prompt_tokens ?? u.input_tokens);
  const outputTokens = nonNegInt(u.completion_tokens ?? u.output_tokens);
  const cacheReadTokens = nonNegInt(
    details?.cached_tokens ??
      u.cache_read_input_tokens ??
      u.prompt_cache_hit_tokens ??
      u.cached_tokens,
  );
  const cacheWriteTokens = nonNegInt(
    details?.cache_write_tokens ?? u.cache_creation_input_tokens ?? u.prompt_cache_write_tokens,
  );
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
    return null;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function extractRawUsageFromChunk(data: unknown): RawLlmUsage | null {
  if (!data || typeof data !== "object") return null;
  const rec = data as { usage?: unknown; choices?: unknown };
  const top = readUsageObject(rec.usage);
  if (top) return top;
  if (!Array.isArray(rec.choices) || rec.choices.length === 0) return null;
  const first = rec.choices[0];
  return first && typeof first === "object"
    ? readUsageObject((first as { usage?: unknown }).usage)
    : null;
}

function fallbackUsageFromMessage(message: AssistantMessage): RawLlmUsage | undefined {
  const u = message.usage;
  if (!u) return undefined;
  const cacheReadTokens = nonNegInt(u.cacheRead);
  const cacheWriteTokens = nonNegInt(u.cacheWrite);
  const inputTokens = nonNegInt(u.input) + cacheReadTokens + cacheWriteTokens;
  const outputTokens = nonNegInt(u.output);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function collectProviderChunk(
  data: unknown,
  textChunks: string[],
  toolCalls: Map<number, RawToolCallBuilder>,
): void {
  if (!data || typeof data !== "object") return;
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return;
  const first = choices[0];
  if (!first || typeof first !== "object") return;
  const delta = (first as { delta?: unknown }).delta;
  if (!delta || typeof delta !== "object") return;

  const content = (delta as { content?: unknown }).content;
  if (typeof content === "string" && content.length > 0) {
    textChunks.push(content);
  }
  collectProviderToolCalls((delta as { tool_calls?: unknown }).tool_calls, toolCalls);
}

function extractFallbackToolCalls(message: AssistantMessage): TraceRawToolCall[] {
  const out: TraceRawToolCall[] = [];
  for (const block of message.content) {
    if (block.type === "toolCall") {
      out.push({
        id: block.id,
        name: block.name,
        rawArguments: JSON.stringify(block.arguments ?? {}),
      });
    }
  }
  return out;
}

function extractFallbackTextChunks(message: AssistantMessage): string[] {
  const out: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.length > 0) {
      out.push(block.text);
    }
  }
  return out;
}

function wrapStreamFnWithTraceTap(
  baseStreamFn: StreamFn,
  params: {
    clock: Clock;
    traceCollector: TurnTraceCollector | undefined;
    systemPromptHash: string;
    historyStats: {
      historyTotal: number;
      historyIncluded: number;
      historyOmitted: number;
    };
    extraHeaders?: Readonly<Record<string, string>> | undefined;
    onUsage?: ((usage: RawLlmUsage) => void) | undefined;
    onSettled?: ReturnType<SessionCompaction["beginTurn"]>["settled"] | undefined;
  },
): StreamFn {
  const { traceCollector, systemPromptHash, historyStats, extraHeaders, onUsage } = params;
  if (!traceCollector && !extraHeaders && !onUsage && !params.onSettled) return baseStreamFn;

  let turnIndex = 0;
  return (model, context, options) => {
    const currentTurn = turnIndex;
    turnIndex += 1;
    const startedAt = params.clock.nowPerfMs();
    const textChunks: string[] = [];
    const toolCalls = new Map<number, RawToolCallBuilder>();
    let rawChunkUsage: RawLlmUsage | null = null;
    const prevObserver = options?.onProviderStreamEvent;

    const mergedHeaders = extraHeaders
      ? { ...options?.headers, ...extraHeaders }
      : options?.headers;
    const mergedOptions = {
      ...options,
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
      onProviderStreamEvent: (data: unknown, m: typeof model) => {
        const chunkUsage = extractRawUsageFromChunk(data);
        if (chunkUsage) rawChunkUsage = chunkUsage;
        if (traceCollector) collectProviderChunk(data, textChunks, toolCalls);
        return prevObserver?.(data, m);
      },
    };

    const streamOrPromise = baseStreamFn(model, context, mergedOptions);
    if (!traceCollector && !onUsage && !params.onSettled) {
      return streamOrPromise;
    }

    const finalize = (stream: Awaited<ReturnType<StreamFn>>) => {
      void stream
        .result()
        .then((message) => {
          const usage = rawChunkUsage ?? fallbackUsageFromMessage(message);
          params.onSettled?.(context.messages, message);
          if (usage) onUsage?.(usage);
          if (!traceCollector) return;
          const orderedCalls: TraceRawToolCall[] =
            toolCalls.size > 0
              ? [...toolCalls.entries()]
                  .sort((a, b) => a[0] - b[0])
                  .map(([, call], idx) => ({
                    id: call.id || `call_${currentTurn}_${idx}`,
                    name: call.name,
                    rawArguments: call.rawArguments,
                  }))
              : extractFallbackToolCalls(message);
          const finalText = textChunks.length > 0 ? textChunks : extractFallbackTextChunks(message);
          traceCollector.recordLlmFrame({
            turnIndex: currentTurn,
            systemPromptHash,
            historyStats: { ...historyStats },
            textChunks: finalText,
            toolCalls: orderedCalls,
            stopReason: message.stopReason ?? null,
            errorMessage: message.errorMessage ?? null,
            elapsedMs: Math.max(0, Math.round(params.clock.nowPerfMs() - startedAt)),
            ...(usage ? { usage } : {}),
          });
        })
        .catch((err) => {
          if (rawChunkUsage) onUsage?.(rawChunkUsage);
          traceCollector?.recordLlmFrame({
            turnIndex: currentTurn,
            systemPromptHash,
            historyStats: { ...historyStats },
            textChunks,
            toolCalls: [...toolCalls.values()],
            stopReason: "error",
            errorMessage: err instanceof Error ? err.message : String(err),
            elapsedMs: Math.max(0, Math.round(params.clock.nowPerfMs() - startedAt)),
            ...(rawChunkUsage ? { usage: rawChunkUsage } : {}),
          });
        });
    };

    if (streamOrPromise && typeof (streamOrPromise as Promise<unknown>).then === "function") {
      return (streamOrPromise as Promise<Awaited<ReturnType<StreamFn>>>).then((stream) => {
        finalize(stream);
        return stream;
      });
    }
    finalize(streamOrPromise as Awaited<ReturnType<StreamFn>>);
    return streamOrPromise;
  };
}

async function runTappedWebSearch(
  query: string,
  liveSearch: (q: string) => Promise<unknown>,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
): Promise<unknown> {
  const startedAt = performance.now();
  const result = externalTape?.resolveWebSearch
    ? await externalTape.resolveWebSearch(query)
    : await liveSearch(query);
  traceCollector?.recordWebSearch({
    query,
    result,
    elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
  });
  return result;
}

async function runTappedWebFetch(
  url: string,
  liveFetch: (u: string) => Promise<unknown>,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
): Promise<unknown> {
  const startedAt = performance.now();
  const result = externalTape?.resolveWebFetch
    ? await externalTape.resolveWebFetch(url)
    : await liveFetch(url);
  traceCollector?.recordWebFetch({
    url,
    result,
    elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
  });
  return result;
}

interface ScriptReadReconciler {
  readonly isStale?: (() => boolean) | undefined;
  readonly capturePreScriptReadState?: (() => unknown) | undefined;
  readonly reconcilePostScriptReadState?: ((preState: unknown) => readonly string[]) | undefined;
}

async function runTappedProjectScript(
  input: { command: string; args?: string[]; cwd?: string; timeoutMs?: number },
  liveExec: () => Promise<unknown>,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
  reconciler?: ScriptReadReconciler,
): Promise<unknown> {
  const preReadState = reconciler?.capturePreScriptReadState?.();
  const startedAt = performance.now();
  const rawResult = externalTape?.resolveProjectScript
    ? await externalTape.resolveProjectScript(input)
    : await liveExec();
  const modifiedTracked =
    !reconciler?.isStale?.() && preReadState !== undefined
      ? (reconciler?.reconcilePostScriptReadState?.(preReadState) ?? [])
      : [];
  const result =
    modifiedTracked.length > 0 &&
    rawResult &&
    typeof rawResult === "object" &&
    !Array.isArray(rawResult)
      ? { ...(rawResult as Record<string, unknown>), scriptModifiedReadFiles: [...modifiedTracked] }
      : rawResult;
  traceCollector?.recordProjectScript({
    command: input.command,
    ...(input.args ? { args: [...input.args] } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    result,
    elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
  });
  return result;
}

type SessionLoopStatus = "completed" | "truncated" | "aborted" | "error";

interface RunSessionLoopInput {
  globalConstraints?: (() => string) | undefined;
  ptcEvents?: PtcEvents | undefined;
  thinkingLevel?: ThinkingLevel;
  prepareMessages?: ReturnType<SessionCompaction["beginTurn"]>["prepare"] | undefined;
  clock: Clock;
  llmFetch: typeof fetch | undefined;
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

interface RunSessionLoopResult {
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

async function runSessionLoop(input: RunSessionLoopInput): Promise<RunSessionLoopResult> {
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
    now: input.clock.nowPerfMs,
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
      thinkingLevel: input.thinkingLevel ?? "off",
      systemPrompt: input.systemPrompt,
      tools: input.tools,
      messages: input.historyMessages,
    },
    sessionId: input.sessionId,
    steeringMode: input.steeringMode ?? "all",
    toolExecution: input.toolExecution ?? "parallel",
    streamFn: wrapStreamFnWithTransientRetry(withModelTransport(input), {
      prepareMessages: input.prepareMessages,
      signal: input.signal,
      livenessCheck: input.livenessCheck,
      policy: input.retryPolicy,
      clock: input.clock,
      onRetryAttemptStart: () => {
        splitter.resetFailedAttempt();
        input.onActivity?.({ kind: "stream_keepalive", cause: "model", at: input.clock.nowMs() });
      },
    }),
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

  const loopStartedAt = input.clock.nowPerfMs();
  let steerOpen = true;
  input.setSteerHandler?.((steerText) => {
    if (!steerOpen || input.signal.aborted) return false;
    input.traceCollector?.recordSignal({
      kind: "steer",
      text: steerText,
      afterToolCalls: toolCallCount,
      afterLlmTurns: llmTurnCount,
      atOffsetMs: Math.max(0, Math.round(input.clock.nowPerfMs() - loopStartedAt)),
    });
    const steerWrapped = `${DESK_STEER_OPEN_TAG}${escapePromptData(steerText)}${DESK_STEER_CLOSE_TAG}`;
    agent.steer({
      role: "user",
      content: hydrateUserMessageContent(
        [input.globalConstraints?.(), steerWrapped].filter(Boolean).join("\n"),
        input.vision,
      ),
      timestamp: input.clock.nowMs(),
    });
    return true;
  });

  const onToolStart = (
    event: { toolName: string; toolCallId: string; args: unknown },
    child = false,
  ) => {
    const desc = input.policyView?.get(event.toolName);
    if (!child && !boundToolNames.has(event.toolName) && !knownAllowed.has(event.toolName)) {
      const decision = input.gate.evaluate(event.toolName, desc?.risk ?? "write", event.args);
      if (!decision.allowed) {
        blockedToolAttempts.push({ toolName: event.toolName, code: decision.code });
        recordedBlockedCallIds.add(event.toolCallId);
      }
    }
    input.onActivity?.({
      kind: child ? "tool_execution_update" : "tool_execution_start",
      cause: "tool",
      toolName: event.toolName,
      at: input.clock.nowMs(),
    });
    const detail = formatToolDetail(event.toolName, event.args, desc);
    execSeq += 1;
    const argsObj =
      event.args && typeof event.args === "object" && !Array.isArray(event.args)
        ? (event.args as Record<string, unknown>)
        : {};
    toolCallsMeta.set(event.toolCallId, {
      startedAt: input.clock.nowPerfMs(),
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

  const onToolEnd = (
    event: {
      toolName: string;
      toolCallId: string;
      isError: boolean;
      result: unknown;
    },
    child = false,
  ) => {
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
      meta === undefined ? 0 : Math.max(0, Math.round(input.clock.nowPerfMs() - meta.startedAt));
    const rawOutput = extractRawToolOutput(event.result);
    const observationHash = createHash("sha256")
      .update(`${event.toolName}\0${JSON.stringify(meta?.args ?? {})}\0${rawOutput}`)
      .digest("hex")
      .slice(0, 24);
    input.onActivity?.({
      kind: child ? "tool_execution_update" : "tool_execution_end",
      cause: child ? "tool" : "model",
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      isError: Boolean(event.isError),
      targetKey,
      observationHash,
      at: input.clock.nowMs(),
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

  // Child calls are work inside one model tool step. Share receipt sequencing,
  // baselines and activity, without counting each child as another model step.
  if (input.ptcEvents) {
    input.ptcEvents.start = (event) => onToolStart(event, true);
    input.ptcEvents.end = (event) => onToolEnd(event, true);
  }
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      llmTurnCount += 1;
      splitter.resetTurn();
      input.onActivity?.({ kind: "turn_start", cause: "model", at: input.clock.nowMs() });
    } else if (event.type === "turn_end") {
      const assistantMsg = event.message.role === "assistant" ? event.message : null;
      if (assistantMsg) lastAssistantMessage = assistantMsg;
      const { turnBody } = splitter.flushTurn(assistantMsg);
      if (turnBody) {
        lastAnyTurnText = turnBody;
        if (event.toolResults.length === 0 && assistantMsg?.stopReason === "stop")
          finalTurnText = turnBody;
      }
      input.onActivity?.({ kind: "turn_end", cause: "model", at: input.clock.nowMs() });
    } else if (event.type === "tool_execution_start") {
      toolCallCount += 1;
      onToolStart(event);
    } else if (event.type === "tool_execution_update") {
      input.onActivity?.({
        kind: "tool_execution_update",
        cause: "tool",
        toolName: event.toolName,
        at: input.clock.nowMs(),
      });
    } else if (event.type === "tool_execution_end") {
      onToolEnd(event);
    } else if (event.type === "message_update") {
      const activity = ACTIVITY_EVENT_MAP[event.assistantMessageEvent.type];
      if (activity) input.onActivity?.({ ...activity, at: input.clock.nowMs() });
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
      atOffsetMs: Math.max(0, Math.round(input.clock.nowPerfMs() - loopStartedAt)),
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
        timestamp: input.clock.nowMs(),
      });
    }
  } catch (error) {
    promptErrorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    steerOpen = false;
    input.setSteerHandler?.(undefined);
    input.signal.removeEventListener("abort", onAbort);
    if (input.ptcEvents) {
      delete input.ptcEvents.start;
      delete input.ptcEvents.end;
    }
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

interface WorkspaceObservationCollector {
  opSeq: number;
  changedFiles: Set<string>;
  fileMutations: ObservedFileMutation[];
  verificationNotes: string[];
  scriptRuns: ObservedScriptRun[];
}

function recordObservedFileChange(
  collector: WorkspaceObservationCollector,
  fallbackPath: string,
  result: unknown,
): void {
  if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) return;
  const rawPath = (result as { path?: unknown }).path;
  const relPath = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : fallbackPath;
  if (relPath.length > 0 && relPath.length <= 260 && !relPath.includes("\0")) {
    collector.opSeq += 1;
    collector.changedFiles.add(relPath);
    collector.fileMutations.push({ path: relPath, seq: collector.opSeq });
  }
}

function recordObservedScriptRun(
  collector: WorkspaceObservationCollector,
  command: string,
  scriptArgs: readonly string[] | undefined,
  result: unknown,
): void {
  if (!result || typeof result !== "object") return;
  const rec = result as {
    ok?: unknown;
    exitCode?: unknown;
    timedOut?: unknown;
    code?: unknown;
    postExecTreeSha256?: unknown;
    stdout?: unknown;
    verificationResult?: unknown;
  };
  const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
  const timedOut = rec.timedOut === true;
  const blockedCode = typeof rec.code === "string" ? rec.code : undefined;
  const ok = rec.ok === true && !timedOut && !blockedCode;
  const postExecTreeSha256 =
    typeof rec.postExecTreeSha256 === "string" && rec.postExecTreeSha256.length > 0
      ? rec.postExecTreeSha256
      : undefined;
  let verificationResult: "executed" | "dry_run" | "no_tests" | undefined;
  if (
    rec.verificationResult === "executed" ||
    rec.verificationResult === "dry_run" ||
    rec.verificationResult === "no_tests"
  ) {
    verificationResult = rec.verificationResult;
  } else if (typeof rec.stdout === "string") {
    for (const line of rec.stdout.split(/\r?\n/).reverse()) {
      try {
        const parsed = JSON.parse(line) as { verification?: unknown };
        if (
          parsed.verification === "executed" ||
          parsed.verification === "dry_run" ||
          parsed.verification === "no_tests"
        ) {
          verificationResult = parsed.verification;
          break;
        }
      } catch {
        // Tool output is allowed to contain ordinary test logs around the marker.
      }
    }
  }
  collector.opSeq += 1;
  collector.scriptRuns.push({
    command,
    ...(scriptArgs && scriptArgs.length > 0 ? { args: [...scriptArgs] } : {}),
    ok,
    exitCode,
    timedOut,
    ...(blockedCode ? { blockedCode } : {}),
    ...(verificationResult ? { verificationResult } : {}),
    seq: collector.opSeq,
    ...(postExecTreeSha256 ? { postExecTreeSha256 } : {}),
  });
  const fullCmd =
    scriptArgs && scriptArgs.length > 0 ? `${command.trim()} ${scriptArgs.join(" ")}` : command;
  const label = fullCmd.replace(/\s+/g, " ").trim().slice(0, 60) || "script";
  if (ok) {
    collector.verificationNotes.push(`${label}: ok (exit 0)`);
    return;
  }
  if (timedOut) {
    collector.verificationNotes.push(`${label}: timeout`);
    return;
  }
  if (blockedCode) {
    collector.verificationNotes.push(`${label}: blocked (${blockedCode})`);
    return;
  }
  collector.verificationNotes.push(`${label}: failed (exit ${exitCode ?? "error"})`);
}

function resolveMagpieHeadersForRequest(
  request: AgentTurnExecutionRequest,
): Record<string, string> {
  const sessionPrefix =
    request.promptSpec.plane === "control"
      ? "desk:secretary"
      : `desk:${request.promptSpec.sessionKind ?? "coworker"}:${request.threadId}`;
  const isSubagentLike =
    request.promptSpec.plane === "data" &&
    (request.promptSpec.sessionKind === "subagent" ||
      Boolean(request.toolSpec.plane === "data" && request.toolSpec.workflowRunId));
  return {
    "X-Magpie-Session": sessionPrefix,
    ...(isSubagentLike ? { "X-Magpie-Subagent": request.runId } : {}),
  };
}

function bindGatedTurnTools(params: {
  request: AgentTurnExecutionRequest;
  toolSpec: TurnToolBindingSpec;
  definedTools: readonly DefinedTool[];
  capabilityRegistry: TopicCapabilityRegistry;
  webProvider: WebCapabilityProvider;
  env: NodeJS.ProcessEnv;
  attachmentCas: AttachmentCasStore | undefined;
  collector: WorkspaceObservationCollector;
  externalTape: ExternalTapeResolver | undefined;
  supportsVision: boolean;
}): {
  tools: AgentTool[];
  gate: ToolGate;
  allowedToolNames?: ReadonlySet<string>;
  ptcEvents?: PtcEvents;
} {
  const {
    request,
    toolSpec,
    definedTools,
    capabilityRegistry,
    webProvider,
    env,
    attachmentCas,
    collector,
    externalTape,
    supportsVision,
  } = params;
  const policyView = capabilityRegistry.policyView;
  const riskOf = (name: string) => policyView.get(name)?.risk ?? "write";
  if (toolSpec.plane === "control") {
    const gate = createToolGate({
      runId: request.runId,
      threadId: request.threadId,
      trustLevel: request.trustLevel,
      sessionKind: toolSpec.sessionKind,
      actorTopicId: toolSpec.actorTopicId,
      policyView,
      onDecisionLog: (line) => console.log(line),
    });
    const bound = bindSecretaryTools(definedTools, {
      signal: request.signal,
      toolHandlers: request.threadId === "secretary" ? toolSpec.toolHandlers : {},
    });
    return {
      tools: wrapToolsWithGate(bound, gate, riskOf),
      gate,
      allowedToolNames: policyView.secretaryToolSet,
    };
  }

  const executionRootDir =
    toolSpec.executionRootDir && toolSpec.executionRootDir.length > 0
      ? toolSpec.executionRootDir
      : toolSpec.topic.workspacePath;
  const toolOptions: WorkerToolResolutionOptions = {
    ...(toolSpec.sessionKind !== undefined ? { sessionKind: toolSpec.sessionKind } : {}),
    ...(toolSpec.sandboxMode !== undefined ? { sandboxMode: toolSpec.sandboxMode } : {}),
    ...(toolSpec.callerDepth !== undefined ? { callerDepth: toolSpec.callerDepth } : {}),
    ...(toolSpec.allowedPacks !== undefined ? { allowedPacks: toolSpec.allowedPacks } : {}),
    agentType: toolSpec.agentType,
    ...(toolSpec.workflowRunId !== undefined ? { workflowRunId: toolSpec.workflowRunId } : {}),
  };
  const gate = createToolGate({
    runId: request.runId,
    threadId: request.threadId,
    trustLevel: request.trustLevel,
    sessionKind: toolSpec.sessionKind,
    ...(toolSpec.writeScope !== undefined ? { writeScope: toolSpec.writeScope } : {}),
    topicId: toolSpec.topic.id,
    capabilityRegistry,
    resolveTargetTopicId: toolSpec.resolveTargetTopicId,
    onDecisionLog: (line) => console.log(line),
    ...toolOptions,
  });
  const stale = { ok: false, code: "stale_epoch" };
  const isTurnStale = () =>
    request.signal.aborted || (request.livenessCheck !== undefined && !request.livenessCheck());
  const guardFileMutation = (relPath: string): Record<string, unknown> | null => {
    if (isTurnStale()) return stale;
    const f = toolSpec.checkFileWriteFreshness?.(relPath);
    return f && !f.ok
      ? {
          ok: false,
          code: f.code,
          path: f.path,
          reason: f.reason,
          receiptId: f.receiptId,
          error: f.message,
        }
      : null;
  };
  const ptc = createPtcDispatcher(definedTools, gate, toolSpec.ptcStore, isTurnStale);
  const dataContext: ToolContext = {
    ptc: ptc.host,
    topicId: toolSpec.topic.id,
    workspacePath: toolSpec.topic.workspacePath,
    executionRootDir,
    ...(toolSpec.readonlyMounts ? { readonlyMounts: toolSpec.readonlyMounts } : {}),
    supportsVision,
    ...(attachmentCas ? { attachmentCas } : {}),
    env,
    signal: request.signal,
    ...(toolSpec.activatedGlobalSkillDirs
      ? { activatedGlobalSkillDirs: toolSpec.activatedGlobalSkillDirs }
      : {}),
    isTurnStale,
    guardFileMutation,
    recordObservedFileChange: (fallbackPath, res) =>
      recordObservedFileChange(collector, fallbackPath, res),
    runTappedProjectScript: (scriptInput, liveExec) =>
      runTappedProjectScript(scriptInput, liveExec, externalTape, request.traceCollector, {
        capturePreScriptReadState: toolSpec.capturePreScriptReadState,
        reconcilePostScriptReadState: toolSpec.reconcilePostScriptReadState,
        isStale: isTurnStale,
      }),
    recordObservedScriptRun: (cmd, args, res) => recordObservedScriptRun(collector, cmd, args, res),
    toolHandlers: toolSpec.toolHandlers,
    ...(toolSpec.listSnapshotFiles && {
      listSnapshotFiles: toolSpec.listSnapshotFiles.bind(toolSpec),
    }),
    ...(toolSpec.readSnapshotFile && {
      readSnapshotFile: toolSpec.readSnapshotFile.bind(toolSpec),
    }),
    webSearch: (query) =>
      runTappedWebSearch(
        query,
        webProvider.webSearch.bind(webProvider),
        externalTape,
        request.traceCollector,
      ),
    webFetch: (url) =>
      runTappedWebFetch(
        url,
        webProvider.webFetch.bind(webProvider),
        externalTape,
        request.traceCollector,
      ),
    ...(toolSpec.onExecStart && { onExecStart: toolSpec.onExecStart.bind(toolSpec) }),
    ...(toolSpec.onExecEnd && { onExecEnd: toolSpec.onExecEnd.bind(toolSpec) }),
  };
  const bound = bindWorkerToolsForTopic(
    definedTools,
    toolSpec.topic.id,
    capabilityRegistry,
    dataContext,
    toolOptions,
  );
  const tools = wrapToolsWithGate(bound, gate, riskOf);
  ptc.bind(tools);
  return { tools, gate, ptcEvents: ptc.events };
}

function assembleEnvelopeForSpec(params: {
  secretarySystemPrompt: string;
  stateReminder?: string | undefined;
  stablePrefix?: string | undefined;
  request: AgentTurnExecutionRequest;
  promptSpec: TurnPromptContextSpec;
  tools: readonly AgentTool[];
  model: Model<Api>;
  vision: PromptVisionLookup;
}) {
  const { request, promptSpec, tools, model, vision } = params;
  const modelMeta = { api: model.api, provider: model.provider, id: model.id };
  if (promptSpec.plane === "control") {
    const systemPrompt = params.secretarySystemPrompt;
    const assembled = buildSecretaryUserPrompt({
      stateReminder: params.stateReminder,
      stablePrefix: params.stablePrefix,
      history: request.history,
      situation: promptSpec.situation,
      ...(request.handoffSummary ? { handoffSummary: request.handoffSummary } : {}),
      hardRules: request.hardRules,
      ...(promptSpec.silentUpdates.length > 0 ? { silentUpdates: promptSpec.silentUpdates } : {}),
      currentText: promptSpec.inputText,
      isUpdatesTurn: promptSpec.isUpdatesTurn,
      ...(promptSpec.availableSkillsXml
        ? { availableSkillsXml: promptSpec.availableSkillsXml }
        : {}),
      ...(promptSpec.loadedSkills ? { loadedSkills: promptSpec.loadedSkills } : {}),
      systemPrompt,
      tools,
      contextWindow: model.contextWindow,
      model: modelMeta,
      vision,
    });
    return {
      roleTag: promptSpec.sessionKind,
      sessionId: "desk:secretary",
      systemPrompt,
      ...assembled,
    };
  }

  const systemPrompt = WORKER_SYSTEM_PROMPT;
  const assembled = buildWorkerUserPrompt({
    stateReminder: params.stateReminder,
    ptcReminder: ptcStoreKeysBlock(
      request.toolSpec.plane === "data" ? (request.toolSpec.ptcStore?.index() ?? []) : [],
    ),
    stablePrefix: params.stablePrefix,
    history: request.history,
    ...(request.replayReceipts ? { replayReceipts: request.replayReceipts } : {}),
    ...(promptSpec.staleReads && promptSpec.staleReads.length > 0
      ? { staleReads: promptSpec.staleReads }
      : {}),
    ...(request.handoffSummary ? { handoffSummary: request.handoffSummary } : {}),
    hardRules: request.hardRules,
    ...(promptSpec.memoryIndex.length > 0 ? { memoryIndex: promptSpec.memoryIndex } : {}),
    ...(promptSpec.l2RemainingCount ? { l2RemainingCount: promptSpec.l2RemainingCount } : {}),
    ...(promptSpec.recentCheckpoints.length > 0
      ? { recentCheckpoints: promptSpec.recentCheckpoints }
      : {}),
    currentTask: promptSpec.inputText,
    ...(promptSpec.availableSkillsXml ? { availableSkillsXml: promptSpec.availableSkillsXml } : {}),
    ...(promptSpec.loadedSkills ? { loadedSkills: promptSpec.loadedSkills } : {}),
    ...(promptSpec.activatedGlobalSkillDirs
      ? { activatedGlobalSkillDirs: promptSpec.activatedGlobalSkillDirs }
      : {}),
    topicMeta: {
      topicId: promptSpec.topic.id,
      topicTitle: promptSpec.topic.title,
      workerName: promptSpec.workerName,
      isHumanTurn: promptSpec.isHumanTurn,
    },
    systemPrompt,
    tools,
    contextWindow: model.contextWindow,
    model: modelMeta,
    vision,
  });
  return {
    roleTag: promptSpec.sessionKind,
    sessionId: `desk:${promptSpec.sessionKind}:${request.threadId}`,
    systemPrompt,
    ...assembled,
  };
}

export function createAgentTurnDriver({
  compaction,
  clock = systemClock,
  llmFetch,
  retryRandom,
  env,
  capabilityRegistry,
  tools: definedTools = [],
  attachmentCas,
  externalTape,
  webCapabilityOptions,
}: {
  compaction?: SessionCompaction;
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  tools?: readonly DefinedTool[] | undefined;
  attachmentCas?: AttachmentCasStore | undefined;
  externalTape?: ExternalTapeResolver;
  webCapabilityOptions?: WebCapabilityProviderOptions;
  clock?: Clock | undefined;
  llmFetch?: typeof fetch | undefined;
  retryRandom?: (() => number) | undefined;
}): AgentTurnDriver {
  const secretarySystemPrompt = buildSecretarySystemPrompt(capabilityRegistry.policyView);
  const webProvider = createWebCapabilityProvider(env, webCapabilityOptions);
  let paidLlmCalls = 0;

  async function resolveLiveModel(options?: {
    readonly useBackgroundModel?: boolean;
    readonly extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<{
    liveModel: Model<Api>;
    liveStreamFn: StreamFn;
    config: Awaited<ReturnType<typeof resolveModelConfig>>;
  }> {
    const config = await resolveModelConfig(env);
    const activeModelId = options?.useBackgroundModel ? config.backgroundModelId : config.modelId;
    const provider = "openai-compatible";
    const model: Model<Api> = {
      id: activeModelId,
      name: activeModelId,
      provider,
      baseUrl: config.baseUrl,
      api: "openai-completions",
      reasoning:
        reasoningEffort(
          options?.useBackgroundModel
            ? (config.backgroundReasoningEffort ?? config.reasoningEffort)
            : config.reasoningEffort,
        ) !== "off",
      input: config.supportsVision ? ["text", "image"] : ["text"],
      contextWindow: config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: config.explicitMaxTokens ?? Math.max(config.maxTokens, 16_384),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(options?.extraHeaders ? { headers: { ...options.extraHeaders } } : {}),
    };
    const models = createModels();
    models.setProvider(
      createProvider({
        id: provider,
        baseUrl: config.baseUrl,
        auth: {
          apiKey: {
            name: "OPENAI_API_KEY",
            resolve: async () => ({ auth: { apiKey: config.apiKey } }),
          },
        },
        models: [model],
        api: openAICompletionsApi(),
      }),
    );
    return {
      config,
      liveModel: model,
      liveStreamFn: (m, ctx, opts) => {
        paidLlmCalls += 1;
        return models.streamSimple(m, ctx, opts);
      },
    };
  }

  function compactionFrame(
    threadId: string,
    runEpoch: number,
    sessionId: string,
    systemPrompt: string,
    stablePrefix: string,
    tools: AgentTool[],
    live: Awaited<ReturnType<typeof resolveLiveModel>>,
    hardRules: AgentTurnExecutionRequest["hardRules"],
  ): CompactionFrame {
    const system = createInitialSystemMessage(systemPrompt, tools.map(toToolDeclaration));
    if (!system) throw new Error("Missing system prompt");
    const { liveModel: model, config } = live;
    const mainEffort = reasoningEffort(config.reasoningEffort);
    const effort = reasoningEffort(config.backgroundReasoningEffort, mainEffort);
    return {
      threadId,
      runEpoch,
      system,
      stablePrefix,
      rules: [...hardRules.global, ...hardRules.topic].map((r) => r.summary),
      model: { api: model.api, provider: model.provider, id: model.id },
      vision: { supportsVision: model.input.includes("image"), attachmentCas },
      budget: resolveCompactionBudget(model.contextWindow, model.maxTokens, config.compaction),
      route: {
        sessionId,
        mainModel: model.id,
        mainEffort,
        effort,
        model: {
          ...model,
          id: config.backgroundModelId,
          name: config.backgroundModelId,
          reasoning: effort !== "off",
        },
        stream: async (target, context, options) => {
          const route =
            target.id === model.id ? live : await resolveLiveModel({ useBackgroundModel: true });
          return route.liveStreamFn(target, context, {
            ...options,
            ...(llmFetch ? { fetch: llmFetch } : {}),
          });
        },
      },
    };
  }

  return {
    close() {
      compaction?.close();
    },
    resetSessionContext(threadId) {
      if (!compaction) throw new Error("Session compaction unavailable");
      return compaction.resetSessionContext(threadId);
    },
    discardPending(threadId) {
      compaction?.discardPending(threadId);
    },
    async handoff(data, epoch, reason) {
      if (!compaction) throw new Error("Session compaction unavailable");
      const sessionId =
        data.kind === "dispatcher" ? "desk:secretary" : `desk:${data.sessionKind}:${data.threadId}`;
      const live = await resolveLiveModel({ extraHeaders: { "X-Magpie-Session": sessionId } });
      const tools =
        data.kind === "dispatcher"
          ? bindSecretaryTools(definedTools)
          : bindWorkerToolsForTopic(
              definedTools,
              data.topic.id,
              capabilityRegistry,
              {},
              {
                sessionKind: data.sessionKind,
                agentType: data.agentType,
                callerDepth: data.worker.depth,
                allowedPacks: data.worker.allowedPacks,
                workflowRunId: data.worker.workflowRunId,
              },
            );
      const system = data.kind === "dispatcher" ? secretarySystemPrompt : WORKER_SYSTEM_PROMPT;
      return compaction.manual(
        compactionFrame(
          data.threadId,
          epoch,
          sessionId,
          system,
          compaction.frozenPrefix(data.threadId) ?? "",
          tools,
          live,
          data.hardRules,
        ),
        reason,
      );
    },
    async distillTopicMemory(
      request: MemoryCompactionDistillRequest,
    ): Promise<MemoryCompactionDistillResult> {
      try {
        const bucket = request.topicId ?? "secretary";
        const compactionSessionId = `desk:compaction:${bucket}`;
        const magpieHeaders = {
          "X-Magpie-Session": compactionSessionId,
          "X-Magpie-Subagent": `mem-compact-${bucket}`,
        };
        const { liveModel: model, liveStreamFn } = await resolveLiveModel({
          useBackgroundModel: true,
          extraHeaders: magpieHeaders,
        });
        const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
          clock,
          traceCollector: undefined,
          systemPromptHash: "",
          historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
          extraHeaders: magpieHeaders,
        });
        const gate = createToolGate({
          runId: `mem-compact-${bucket}`,
          threadId: compactionSessionId,
          trustLevel: "delegated",
          sessionKind: "coworker",
          onDecisionLog: (line) => console.log(line),
        });
        const loopResult = await runSessionLoop({
          clock,
          llmFetch,
          model,
          streamFn,
          systemPrompt: MemoryCompactionPrompt.SYSTEM_PROMPT,
          historyMessages: [],
          promptMessage: MemoryCompactionPrompt.buildUserPrompt(request),
          tools: [],
          gate,
          allowedToolNames: new Set(),
          sessionId: compactionSessionId,
          signal: request.signal,
          maxLlmTurns: 1,
          maxToolCalls: 0,
          retryPolicy: { ...resolveLlmStreamRetryPolicyFromEnv(env), random: retryRandom },
        });
        if (loopResult.status === "aborted" || loopResult.status === "error") {
          const msg = loopResult.errorMessage ?? loopResult.status;
          return {
            ok: false,
            errorKind: isTransientLlmStreamError(msg, loopResult.status)
              ? "transient_network"
              : "fatal",
            errorMessage: msg,
          };
        }
        const rawText = loopResult.finalTurnText || loopResult.lastAnyTurnText;
        const parsed = MemoryCompactionPrompt.parseReply(rawText);
        if (!parsed.ok) {
          return {
            ok: false,
            errorKind: "invalid_output",
            errorMessage: parsed.errorMessage,
            rawText,
          };
        }
        return {
          ok: true,
          rawText,
          noop: parsed.noop,
          candidates: parsed.candidates,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          errorKind: isTransientLlmStreamError(msg) ? "transient_network" : "fatal",
          errorMessage: msg,
        };
      }
    },

    async executeTurn(request: AgentTurnExecutionRequest): Promise<AgentTurnExecutionResult> {
      const collector: WorkspaceObservationCollector = {
        opSeq: 0,
        changedFiles: new Set<string>(),
        fileMutations: [],
        verificationNotes: [],
        scriptRuns: [],
      };
      const magpieHeaders = resolveMagpieHeadersForRequest(request);
      const live = await resolveLiveModel({
        extraHeaders: magpieHeaders,
      });
      const { liveModel: model, liveStreamFn } = live;
      const supportsVision = model.input.includes("image");
      const vision: PromptVisionLookup = {
        supportsVision,
        ...(attachmentCas ? { attachmentCas } : {}),
      };
      const { tools, gate, allowedToolNames, ptcEvents } = bindGatedTurnTools({
        request,
        toolSpec: request.toolSpec,
        definedTools,
        capabilityRegistry,
        webProvider,
        env,
        attachmentCas,
        collector,
        externalTape,
        supportsVision,
      });
      const reminders = compaction?.reminders(request.threadId, request.handoffSummary);
      const assembled = assembleEnvelopeForSpec({
        secretarySystemPrompt,
        stateReminder: reminders?.text,
        stablePrefix: compaction?.frozenPrefix(request.threadId),
        request,
        promptSpec: request.promptSpec,
        tools,
        model,
        vision,
      });
      const frame = compactionFrame(
        request.threadId,
        request.runEpoch ?? 0,
        assembled.sessionId,
        assembled.systemPrompt,
        assembled.stablePrefix,
        tools,
        live,
        request.hardRules,
      );
      const window = compaction?.beginTurn(
        frame,
        request.inputMessageId ?? null,
        [frame.system, ...assembled.historyMessages],
        request.signal,
        reminders?.through,
      );
      const systemPromptHash = createHash("sha256").update(assembled.systemPrompt).digest("hex");
      const usageAcc = createUsageAccumulator();
      const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
        clock,
        traceCollector: request.traceCollector,
        systemPromptHash,
        historyStats: {
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
        },
        extraHeaders: magpieHeaders,
        onUsage: usageAcc.record,
        onSettled: window?.settled,
      });

      const loopResult = await runSessionLoop({
        ptcEvents,
        prepareMessages: window?.prepare,
        thinkingLevel: frame.route.mainEffort,
        clock,
        llmFetch,
        model,
        streamFn,
        systemPrompt: assembled.systemPrompt,
        historyMessages: assembled.historyMessages,
        promptMessage: assembled.promptMessage,
        vision,
        tools,
        gate,
        policyView: capabilityRegistry.policyView,
        allowedToolNames,
        sessionId: assembled.sessionId,
        signal: request.signal,
        maxLlmTurns: request.maxLlmTurns,
        maxToolCalls: request.maxToolCalls,
        livenessCheck: request.livenessCheck,
        setSteerHandler: request.setSteerHandler,
        globalConstraints:
          request.toolSpec.plane === "data" && compaction
            ? () => compaction.globalConstraints()
            : undefined,
        onActivity: request.onActivity,
        onTextDelta: request.onTextDelta,
        onThinkingDelta: request.onThinkingDelta,
        onToolActivity: request.onToolActivity,
        onToolExecution: request.onToolExecution
          ? (cap: ToolExecutionCapture) => request.onToolExecution?.(enrichSingleToolExecution(cap))
          : undefined,
        traceCollector: request.traceCollector,
        retryPolicy: { ...resolveLlmStreamRetryPolicyFromEnv(env), random: retryRandom },
      });

      const promptSpec = request.promptSpec;
      const isControl = promptSpec.plane === "control";
      const hasUntrusted =
        "hasUntrustedWrapper" in assembled ? assembled.hasUntrustedWrapper : false;
      console.log(
        JSON.stringify({
          type: "desk_turn",
          role: isControl ? "secretary" : "worker",
          sessionKind: assembled.roleTag,
          mode: "live",
          paidLlmCalls,
          ...(promptSpec.plane === "data" ? { topicId: promptSpec.topic.id } : {}),
          blockedCount: loopResult.blockedToolAttempts.length,
          systemPromptHash,
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
          hasDynamicSituation: isControl,
          hasUntrustedWrapper: hasUntrusted,
          isUpdatesTurn: promptSpec.plane === "control" ? promptSpec.isUpdatesTurn : false,
          outcomeStatus: loopResult.status,
          stopReason: loopResult.stopReason,
          llmTurnCount: loopResult.llmTurnCount,
          toolCallCount: loopResult.toolCallCount,
        }),
      );

      const evidence: EmpiricalTurnEvidence = {
        dispatchedWorkers: [],
        changedFiles: [...collector.changedFiles].slice(0, 32),
        fileMutations: collector.fileMutations,
        verificationNotes: collector.verificationNotes,
        scriptRuns: collector.scriptRuns,
        askRequest: null,
      };

      const usage = usageAcc.snapshot();
      return {
        ...(window ? { afterTurn: window.afterTurn } : {}),
        status: loopResult.status,
        finalTurnText: loopResult.finalTurnText,
        lastAnyTurnText: loopResult.lastAnyTurnText,
        thinkingText: loopResult.thinkingText,
        thinkingDurationMs: loopResult.thinkingDurationMs,
        stopReason: loopResult.stopReason,
        errorMessage: loopResult.errorMessage,
        blockedToolAttempts: loopResult.blockedToolAttempts,
        llmTurnCount: loopResult.llmTurnCount,
        toolCallCount: loopResult.toolCallCount,
        historyStats: {
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
        },
        evidence,
        ...(usage ? { usage } : {}),
        toolExecutions: enrichToolExecutions(loopResult.toolExecutions),
      };
    },
  };
}

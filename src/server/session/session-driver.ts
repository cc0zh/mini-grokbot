import { createHash } from "node:crypto";
import {
  Agent,
  type AgentMessage,
  type AgentTool,
  type QueueMode,
  type StreamFn,
  type ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import {
  type Api,
  type AssistantMessage,
  createModels,
  createProvider,
  type Model,
  type StopReason,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { DeskBlockedToolAttempt, RawLlmUsage } from "../../shared/session-protocol.js";
import type { AttachmentCasPort } from "../infra/attachment-cas.js";
import { ImagePolicy } from "../infra/image-policy.js";
import {
  createTurnThinkSplitter,
  type LlmStreamRetryPolicy,
  resolveLlmStreamRetryPolicyFromEnv,
  wrapStreamFnWithTransientRetry,
} from "../infra/llm-stream-retry.js";
import { DEFAULT_CONTEXT_WINDOW, resolveModelConfig } from "../infra/model-config.js";
import {
  DESK_STEER_CLOSE_TAG,
  DESK_STEER_OPEN_TAG,
  escapePromptData,
} from "../infra/prompt-xml.js";
import type {
  ExternalTapeResolver,
  TraceRawToolCall,
  TurnTraceCollector,
} from "../infra/trace-store.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";
import { MemoryCompactionPrompt } from "../memory/memory-compaction-policy.js";

import { runProjectScript } from "../tools/project-exec.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type DefinedTool,
  isTreeHashExecTool,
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
import { resolveVerifiedCowSandboxMounts } from "../workspace/workspace-cow-sandbox.js";
import type { EditProjectFileInput } from "../workspace/workspace-edit-types.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceFileRange,
  readWorkspaceRawFile,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../workspace/workspace-fs.js";
import type { WorkspaceToolHooks } from "../workspace/workspace-port.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../workspace/workspace-query.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatToolDetail,
  hydrateUserMessageContent,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "./session-prompts.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  DeskToolActivityEvent,
  EmpiricalTurnEvidence,
  MemoryCompactionDistillRequest,
  MemoryCompactionDistillResult,
  ObservedFileMutation,
  ObservedScriptRun,
  PromptVisionLookup,
  SessionActivityEvent,
  SessionActivityType,
  SessionProgressCause,
  ToolExecutionCapture,
  TurnPromptContextSpec,
  TurnToolBindingSpec,
  PromptVisionLookup as VisionHydrationOptions,
} from "./session-types.js";

const DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS = 5_000;

function createKeepaliveTappedFetch(params: {
  readonly baseFetch?: typeof fetch | undefined;
  readonly onChunkActivity: () => void;
  readonly throttleMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}): typeof fetch {
  const baseFetch = params.baseFetch ?? globalThis.fetch;
  const throttleMs = Math.max(0, params.throttleMs ?? DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS);
  const nowFn = params.now ?? (() => performance.now());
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
          const currentMs = nowFn();
          if (lastEmitMs === null || currentMs - lastEmitMs >= throttleMs) {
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

function wrapStreamFnWithKeepaliveActivity(
  baseStreamFn: StreamFn,
  onActivity: ((evt: SessionActivityEvent) => void) | undefined,
  throttleMs = DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS,
): StreamFn {
  if (!onActivity) return baseStreamFn;
  return (model, context, options) => {
    const tappedFetch = createKeepaliveTappedFetch({
      baseFetch: options?.fetch,
      throttleMs,
      onChunkActivity: () => {
        onActivity({
          kind: "stream_keepalive",
          cause: "model",
          at: Date.now(),
        });
      },
    });
    return baseStreamFn(model, context, {
      ...options,
      fetch: tappedFetch,
    });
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
    traceCollector: TurnTraceCollector | undefined;
    systemPromptHash: string;
    historyStats: {
      historyTotal: number;
      historyIncluded: number;
      historyOmitted: number;
    };
    extraHeaders?: Readonly<Record<string, string>> | undefined;
    onUsage?: ((usage: RawLlmUsage) => void) | undefined;
  },
): StreamFn {
  const { traceCollector, systemPromptHash, historyStats, extraHeaders, onUsage } = params;
  if (!traceCollector && !extraHeaders && !onUsage) return baseStreamFn;

  let turnIndex = 0;
  return (model, context, options) => {
    const currentTurn = turnIndex;
    turnIndex += 1;
    const startedAt = performance.now();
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
    if (!traceCollector && !onUsage) {
      return streamOrPromise;
    }

    const finalize = (stream: Awaited<ReturnType<StreamFn>>) => {
      void stream
        .result()
        .then((message) => {
          const usage = rawChunkUsage ?? fallbackUsageFromMessage(message);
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
            elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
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
            elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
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

const RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_SVG_PREVIEW_BYTES = 256 * 1024;
const HEADER_PROBE_BYTES = 65_536;

function readSvgTextPreview(wp: string, relPath: string): unknown {
  const raw = readWorkspaceRawFile(wp, relPath, { maxBytes: MAX_SVG_PREVIEW_BYTES + 1 });
  if (!raw.ok) return raw;
  const truncated = raw.size > MAX_SVG_PREVIEW_BYTES;
  const content = (truncated ? raw.bytes.subarray(0, MAX_SVG_PREVIEW_BYTES) : raw.bytes).toString(
    "utf8",
  );
  return {
    ok: true,
    preview: {
      previewKind: "text" as const,
      path: raw.path,
      size: raw.size,
      mtimeMs: raw.mtimeMs,
      content,
      truncated,
    },
    totalLines: content.length === 0 ? 0 : content.split(/\r?\n/).length,
  };
}

function readRasterProjectImage(params: {
  readonly wp: string;
  readonly relPath: string;
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasPort | undefined;
  readonly head: Extract<ReturnType<typeof readWorkspaceRawFile>, { ok: true }>;
  readonly raster: ReturnType<typeof ImagePolicy.inspectRasterImage>;
}): unknown {
  const { wp, relPath, supportsVision, attachmentCas, head, raster } = params;
  const baseMeta = {
    ok: true,
    kind: "image",
    path: head.path,
    mimeType: raster.mimeType,
    width: raster.width,
    height: raster.height,
    bytes: head.size,
  };
  if (!supportsVision) {
    return { ...baseMeta, visionInjected: false, note: "Current model has vision disabled" };
  }
  if (!raster.ok) {
    return {
      ...baseMeta,
      visionInjected: false,
      limitExceeded: raster.code,
      note: `Image (${raster.width}x${raster.height}, ${head.size} bytes) exceeds vision limits (max 2000x2000px, <=32MP, <=3538944 bytes). Adjust viewport or downscale via script before reading.`,
    };
  }
  const raw = readWorkspaceRawFile(wp, relPath);
  if (!raw.ok) return raw;
  const verified = ImagePolicy.inspectRasterImage(raw.bytes);
  if (!verified.ok) {
    return {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      visionInjected: false,
      limitExceeded: verified.code,
      note: verified.reason,
    };
  }
  const sha256 = attachmentCas
    ? attachmentCas.putVerifiedImage({
        bytes: raw.bytes,
        mimeType: verified.mimeType,
        width: verified.width,
        height: verified.height,
      }).sha256
    : createHash("sha256").update(raw.bytes).digest("hex");
  return {
    __deskToolImage: { mimeType: verified.mimeType, data: raw.bytes.toString("base64") },
    meta: {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      casSha256: sha256,
      casRef: `cas:${sha256}`,
      visionInjected: true,
    },
  };
}

function readProjectFileWithVision(params: {
  readonly topicId: string;
  readonly wp: string | null;
  readonly relPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly attachmentCas?: AttachmentCasPort | undefined;
  readonly options?: { offset?: number; limit?: number; supportsVision?: boolean } | undefined;
}): unknown {
  const { topicId, wp, relPath, env, attachmentCas, options } = params;
  if (!wp) return { ok: false, code: "workspace_not_bound" };
  const head = readWorkspaceRawFile(wp, relPath, { maxBytes: HEADER_PROBE_BYTES });
  if (!head.ok) return head;
  const raster = ImagePolicy.inspectRasterImage(head.bytes, head.size);
  if (raster.matchedRasterHeader) {
    return readRasterProjectImage({
      wp,
      relPath,
      supportsVision: options?.supportsVision ?? ImagePolicy.resolveVisionSupport(env),
      attachmentCas,
      head,
      raster,
    });
  }
  if (!raster.isSvgText && RASTER_IMAGE_EXTS.has(head.ext)) {
    return {
      ok: false,
      code: "unsupported_image_format",
      path: head.path,
      bytes: head.size,
      note: raster.reason,
    };
  }
  if (options?.offset !== undefined || options?.limit !== undefined) {
    return readWorkspaceFileRange(wp, relPath, options);
  }
  if (head.ext === ".svg" || raster.isSvgText) return readSvgTextPreview(wp, relPath);
  const res = previewWorkspaceFile(wp, topicId, relPath);
  if (res.ok && "content" in res.preview) {
    const c = res.preview.content;
    return { ...res, totalLines: c.length === 0 ? 0 : c.split(/\r?\n/).length };
  }
  return res;
}

export function createWorkspaceHooks(env: NodeJS.ProcessEnv, attachmentCas?: AttachmentCasPort) {
  return {
    listProjectFiles: (_topicId: string, wp: string | null) =>
      isBoundWorkspaceDir(wp)
        ? { ok: true, entries: listWorkspaceTree(wp) }
        : { ok: false, code: "workspace_not_bound" },
    readProjectFile: (
      topicId: string,
      wp: string | null,
      relPath: string,
      options?: { offset?: number; limit?: number; supportsVision?: boolean },
    ) => readProjectFileWithVision({ topicId, wp, relPath, env, attachmentCas, options }),
    writeProjectFile: (_topicId: string, wp: string | null, relPath: string, content: string) =>
      wp ? writeWorkspaceFile(wp, relPath, content) : { ok: false, code: "workspace_not_bound" },
    editProjectFile: (_topicId: string, wp: string | null, input: EditProjectFileInput) =>
      wp ? editWorkspaceFile(wp, input.path, input) : { ok: false, code: "workspace_not_bound" },
    grepProjectFiles: (
      _topicId: string,
      wp: string | null,
      input: {
        pattern: string;
        path?: string;
        glob?: string;
        caseSensitive?: boolean;
        maxResults?: number;
      },
    ) => (wp ? grepWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" }),
    findProjectFiles: (
      _topicId: string,
      wp: string | null,
      input: { pattern?: string; path?: string; maxResults?: number },
    ) => (wp ? findWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" }),
    runProjectScript: async (
      wp: string | null,
      input: {
        command: string;
        args?: string[];
        cwd?: string;
        timeoutMs?: number;
        signal?: AbortSignal;
        executionRootDir?: string | null;
        readonlyMounts?: readonly CowReadonlyMount[];
        activatedGlobalSkillDirs?: readonly string[];
      },
    ) => {
      const execRoot =
        input.executionRootDir && input.executionRootDir.length > 0 ? input.executionRootDir : wp;
      const readonlyMounts = input.readonlyMounts ?? resolveVerifiedCowSandboxMounts(execRoot, wp);
      const result = await runProjectScript({
        rootDir: execRoot,
        ...(readonlyMounts.length > 0 ? { readonlyMounts } : {}),
        command: input.command,
        ...(input.args ? { args: input.args } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.activatedGlobalSkillDirs
          ? { activatedGlobalSkillDirs: input.activatedGlobalSkillDirs }
          : {}),
        env,
      });
      if (execRoot && isBoundWorkspaceDir(execRoot) && result.code !== "workspace_not_bound") {
        return {
          ...result,
          postExecTreeSha256: computeManifestTreeSha256(scanWorkspaceManifest(execRoot)),
        };
      }
      return result;
    },
  };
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
  };
  const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
  const timedOut = rec.timedOut === true;
  const blockedCode = typeof rec.code === "string" ? rec.code : undefined;
  const ok = rec.ok === true && !timedOut && !blockedCode;
  const postExecTreeSha256 =
    typeof rec.postExecTreeSha256 === "string" && rec.postExecTreeSha256.length > 0
      ? rec.postExecTreeSha256
      : undefined;
  collector.opSeq += 1;
  collector.scriptRuns.push({
    command,
    ...(scriptArgs && scriptArgs.length > 0 ? { args: [...scriptArgs] } : {}),
    ok,
    exitCode,
    timedOut,
    ...(blockedCode ? { blockedCode } : {}),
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

function buildWorkspaceToolContext(
  topicId: string,
  executionRootDir: string | null,
  signal: AbortSignal,
  livenessCheck: (() => boolean) | undefined,
  workspaceHooks: WorkspaceToolHooks | undefined,
  collector: WorkspaceObservationCollector,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
  supportsVision: boolean,
  activatedGlobalSkillDirs?: Set<string>,
  checkFileWriteFreshness?: Extract<
    TurnToolBindingSpec,
    { plane: "data" }
  >["checkFileWriteFreshness"],
  readonlyMounts?: Extract<TurnToolBindingSpec, { plane: "data" }>["readonlyMounts"],
  scriptReadReconciler?: {
    readonly capturePreScriptReadState?: (() => unknown) | undefined;
    readonly reconcilePostScriptReadState?: ((preState: unknown) => readonly string[]) | undefined;
  },
): Partial<ToolContext> {
  const unbound = { ok: false, code: "workspace_not_bound" };
  const stale = { ok: false, code: "stale_epoch" };
  const isTurnStale = () => signal.aborted || (livenessCheck !== undefined && !livenessCheck());
  const guardFileMutation = (relPath: string) => {
    if (isTurnStale()) return stale;
    const f = checkFileWriteFreshness?.(relPath);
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
  return {
    executionRootDir,
    ...(readonlyMounts ? { readonlyMounts } : {}),
    supportsVision,
    listProjectFiles: () =>
      workspaceHooks ? workspaceHooks.listProjectFiles(topicId, executionRootDir) : unbound,
    readProjectFile: (relPath, options) =>
      workspaceHooks
        ? workspaceHooks.readProjectFile(topicId, executionRootDir, relPath, {
            ...options,
            supportsVision: options?.supportsVision ?? supportsVision,
          })
        : unbound,
    writeProjectFile: (relPath, content) => {
      const blocked = guardFileMutation(relPath);
      if (blocked) return blocked;
      const res = workspaceHooks
        ? workspaceHooks.writeProjectFile(topicId, executionRootDir, relPath, content)
        : unbound;
      recordObservedFileChange(collector, relPath, res);
      return res;
    },
    editProjectFile: (editInput) => {
      const blocked = guardFileMutation(editInput.path);
      if (blocked) return blocked;
      const res = workspaceHooks?.editProjectFile
        ? workspaceHooks.editProjectFile(topicId, executionRootDir, editInput)
        : unbound;
      recordObservedFileChange(collector, editInput.path, res);
      return res;
    },
    grepProjectFiles: (grepInput) =>
      workspaceHooks?.grepProjectFiles
        ? workspaceHooks.grepProjectFiles(topicId, executionRootDir, grepInput)
        : unbound,
    findProjectFiles: (findInput) =>
      workspaceHooks?.findProjectFiles
        ? workspaceHooks.findProjectFiles(topicId, executionRootDir, findInput)
        : unbound,
    runProjectScript: async (args) => {
      if (isTurnStale()) return stale;
      const scriptRoot =
        args.executionRootDir && args.executionRootDir.length > 0
          ? args.executionRootDir
          : executionRootDir;
      const scriptInput = {
        command: args.command,
        ...(args.args ? { args: args.args } : {}),
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      };
      const res = await runTappedProjectScript(
        scriptInput,
        async () => {
          if (!workspaceHooks) return unbound;
          const skillDirs = activatedGlobalSkillDirs?.size
            ? [...activatedGlobalSkillDirs]
            : undefined;
          const effectiveMounts = args.readonlyMounts ?? readonlyMounts;
          return workspaceHooks.runProjectScript(scriptRoot, {
            ...scriptInput,
            signal,
            ...(effectiveMounts ? { readonlyMounts: effectiveMounts } : {}),
            ...(skillDirs ? { activatedGlobalSkillDirs: skillDirs } : {}),
          });
        },
        externalTape,
        traceCollector,
        { ...scriptReadReconciler, isStale: isTurnStale },
      );
      recordObservedScriptRun(collector, args.command, args.args, res);
      return res;
    },
  };
}

function bindGatedTurnTools(params: {
  request: AgentTurnExecutionRequest;
  toolSpec: TurnToolBindingSpec;
  definedTools: readonly DefinedTool[];
  capabilityRegistry: TopicCapabilityRegistry;
  webProvider: WebCapabilityProvider;
  workspaceHooks: WorkspaceToolHooks | undefined;
  collector: WorkspaceObservationCollector;
  externalTape: ExternalTapeResolver | undefined;
  supportsVision: boolean;
}): {
  tools: AgentTool[];
  gate: ToolGate;
  allowedToolNames?: ReadonlySet<string>;
} {
  const {
    request,
    toolSpec,
    definedTools,
    capabilityRegistry,
    webProvider,
    workspaceHooks,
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
      toolHandlers: toolSpec.toolHandlers,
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
  const dataContext: ToolContext = {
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
    ...buildWorkspaceToolContext(
      toolSpec.topic.id,
      executionRootDir,
      request.signal,
      request.livenessCheck,
      workspaceHooks,
      collector,
      externalTape,
      request.traceCollector,
      supportsVision,
      toolSpec.activatedGlobalSkillDirs,
      toolSpec.checkFileWriteFreshness,
      toolSpec.readonlyMounts,
      {
        capturePreScriptReadState: toolSpec.capturePreScriptReadState,
        reconcilePostScriptReadState: toolSpec.reconcilePostScriptReadState,
      },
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
  return { tools: wrapToolsWithGate(bound, gate, riskOf), gate };
}

function assembleEnvelopeForSpec(params: {
  request: AgentTurnExecutionRequest;
  promptSpec: TurnPromptContextSpec;
  tools: readonly AgentTool[];
  model: Model<Api>;
  vision: VisionHydrationOptions;
}) {
  const { request, promptSpec, tools, model, vision } = params;
  const modelMeta = { api: model.api, provider: model.provider, id: model.id };
  if (promptSpec.plane === "control") {
    const systemPrompt = SECRETARY_SYSTEM_PROMPT;
    const assembled = buildSecretaryUserPrompt({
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
  env,
  capabilityRegistry,
  tools: definedTools = [],
  workspaceHooks,
  attachmentCas,
  externalTape,
  webCapabilityOptions,
}: {
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  tools?: readonly DefinedTool[] | undefined;
  workspaceHooks?: WorkspaceToolHooks;
  attachmentCas?: VisionHydrationOptions["attachmentCas"];
  externalTape?: ExternalTapeResolver;
  webCapabilityOptions?: WebCapabilityProviderOptions;
}): AgentTurnDriver {
  const webProvider = createWebCapabilityProvider(env, webCapabilityOptions);
  let paidLlmCalls = 0;

  async function resolveLiveModel(options?: {
    readonly useBackgroundModel?: boolean;
    readonly extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<{
    liveModel: Model<Api>;
    liveStreamFn: StreamFn;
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
      reasoning: false,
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
      liveModel: model,
      liveStreamFn: (m, ctx, opts) => {
        paidLlmCalls += 1;
        return models.streamSimple(m, ctx, opts);
      },
    };
  }

  return {
    getPaidLlmCallCount: () => paidLlmCalls,

    async distillTopicMemory(
      request: MemoryCompactionDistillRequest,
    ): Promise<MemoryCompactionDistillResult> {
      try {
        const compactionSessionId = `desk:compaction:${request.topicId}`;
        const magpieHeaders = {
          "X-Magpie-Session": compactionSessionId,
          "X-Magpie-Subagent": `mem-compact-${request.topicId}`,
        };
        const { liveModel: model, liveStreamFn } = await resolveLiveModel({
          useBackgroundModel: true,
          extraHeaders: magpieHeaders,
        });
        const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
          traceCollector: undefined,
          systemPromptHash: "",
          historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
          extraHeaders: magpieHeaders,
        });
        const gate = createToolGate({
          runId: `mem-compact-${request.topicId}`,
          threadId: compactionSessionId,
          trustLevel: "delegated",
          sessionKind: "coworker",
          onDecisionLog: (line) => console.log(line),
        });
        const loopResult = await runSessionLoop({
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
          retryPolicy: resolveLlmStreamRetryPolicyFromEnv(env),
        });
        if (loopResult.status === "aborted" || loopResult.status === "error") {
          const msg = loopResult.errorMessage ?? loopResult.status;
          return {
            ok: false,
            errorKind: MemoryCompactionPrompt.isTransientError(msg) ? "transient_network" : "fatal",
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
          errorKind: MemoryCompactionPrompt.isTransientError(msg) ? "transient_network" : "fatal",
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
      const { liveModel: model, liveStreamFn } = await resolveLiveModel({
        extraHeaders: magpieHeaders,
      });
      const supportsVision = model.input.includes("image");
      const vision: VisionHydrationOptions = {
        supportsVision,
        ...(attachmentCas ? { attachmentCas } : {}),
      };
      const { tools, gate, allowedToolNames } = bindGatedTurnTools({
        request,
        toolSpec: request.toolSpec,
        definedTools,
        capabilityRegistry,
        webProvider,
        workspaceHooks,
        collector,
        externalTape,
        supportsVision,
      });
      const assembled = assembleEnvelopeForSpec({
        request,
        promptSpec: request.promptSpec,
        tools,
        model,
        vision,
      });
      const systemPromptHash = createHash("sha256").update(assembled.systemPrompt).digest("hex");
      const usageAcc = createUsageAccumulator();
      const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
        traceCollector: request.traceCollector,
        systemPromptHash,
        historyStats: {
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
        },
        extraHeaders: magpieHeaders,
        onUsage: usageAcc.record,
      });

      const loopResult = await runSessionLoop({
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
        onActivity: request.onActivity,
        onTextDelta: request.onTextDelta,
        onThinkingDelta: request.onThinkingDelta,
        onToolActivity: request.onToolActivity,
        onToolExecution: request.onToolExecution
          ? (cap: ToolExecutionCapture) => request.onToolExecution?.(enrichSingleToolExecution(cap))
          : undefined,
        traceCollector: request.traceCollector,
        retryPolicy: resolveLlmStreamRetryPolicyFromEnv(env),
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

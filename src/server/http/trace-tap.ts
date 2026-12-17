import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { RawLlmUsage } from "../../shared/session-protocol.js";
import type {
  ExternalTapeResolver,
  TraceRawToolCall,
  TurnTraceCollector,
} from "../infra/trace-store.js";
import type { ToolExecutionCapture } from "../session/receipt-schemas.js";
import type { SessionActivityEvent } from "../session/session-types.js";
import { isTreeHashExecTool } from "../tools/tool-spec.js";

export const DEFAULT_STREAM_KEEPALIVE_THROTTLE_MS = 5_000;

export function createKeepaliveTappedFetch(params: {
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

export function wrapStreamFnWithKeepaliveActivity(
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

export function enrichSingleToolExecution(exec: ToolExecutionCapture): ToolExecutionCapture {
  if (exec.postExecTreeSha256 || !isTreeHashExecTool(exec.toolName)) {
    return exec;
  }
  const postExecTreeSha256 = extractPostExecTreeSha256(exec.rawOutput);
  return postExecTreeSha256 ? { ...exec, postExecTreeSha256 } : exec;
}

export function enrichToolExecutions(
  executions: readonly ToolExecutionCapture[],
): ToolExecutionCapture[] {
  return executions.map(enrichSingleToolExecution);
}

export function createUsageAccumulator() {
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

export function wrapStreamFnWithTraceTap(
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

export async function runTappedWebSearch(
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

export async function runTappedWebFetch(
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

export interface ScriptReadReconciler {
  readonly isStale?: (() => boolean) | undefined;
  readonly capturePreScriptReadState?: (() => unknown) | undefined;
  readonly reconcilePostScriptReadState?: ((preState: unknown) => readonly string[]) | undefined;
}

export async function runTappedProjectScript(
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

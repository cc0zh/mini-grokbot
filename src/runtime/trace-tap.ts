import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExternalTapeResolver,
  TraceRawToolCall,
  TurnTraceCollector,
} from "../contracts/index.js";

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
  },
): StreamFn {
  const { traceCollector, systemPromptHash, historyStats } = params;
  if (!traceCollector) return baseStreamFn;

  let turnIndex = 0;
  return (model, context, options) => {
    const currentTurn = turnIndex;
    turnIndex += 1;
    const startedAt = performance.now();
    const textChunks: string[] = [];
    const toolCalls = new Map<number, RawToolCallBuilder>();
    const prevObserver = options?.onProviderStreamEvent;

    const mergedOptions = {
      ...options,
      onProviderStreamEvent: (data: unknown, m: typeof model) => {
        collectProviderChunk(data, textChunks, toolCalls);
        return prevObserver?.(data, m);
      },
    };

    const streamOrPromise = baseStreamFn(model, context, mergedOptions);
    const finalize = (stream: Awaited<ReturnType<StreamFn>>) => {
      void stream
        .result()
        .then((message) => {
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
          });
        })
        .catch((err) => {
          traceCollector.recordLlmFrame({
            turnIndex: currentTurn,
            systemPromptHash,
            historyStats: { ...historyStats },
            textChunks,
            toolCalls: [...toolCalls.values()],
            stopReason: "error",
            errorMessage: err instanceof Error ? err.message : String(err),
            elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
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

export async function runTappedProjectScript(
  input: { command: string; args?: string[]; timeoutMs?: number },
  liveExec: () => Promise<unknown>,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
): Promise<unknown> {
  const startedAt = performance.now();
  const result = externalTape?.resolveProjectScript
    ? await externalTape.resolveProjectScript(input)
    : await liveExec();
  traceCollector?.recordProjectScript({
    command: input.command,
    ...(input.args ? { args: [...input.args] } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    result,
    elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
  });
  return result;
}

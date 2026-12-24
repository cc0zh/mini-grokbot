import { createHash, randomUUID } from "node:crypto";
import { createParser } from "eventsource-parser";
import type {
  CoreSseEvent,
  ExecutionEvidence,
  ExecutionFailureCode,
  ExecutionOutcome,
  Message,
  MessageAttachmentRef,
  MessagePart,
  ModelOverride,
  Run,
  RunPolicy,
  RunUsage,
  Thread,
} from "../../shared/core.js";
import type { DecisionCard, DecisionRecord } from "../../shared/decisions.js";
import type { ExecutionEventType } from "../../shared/trace.js";
import type { KernelDb } from "../db.js";
import { type Clock, createKeyedAsyncMutex, systemClock } from "../infra/timers.js";
import { createSnapshot } from "../workspace.js";
import { threadTools } from "./capabilities.js";
import type {
  CompactionContext,
  CompactionStrategy,
  ContextContributor,
  EphemeralReminderProvider,
  ToolContextEnhancer,
  TurnInputAugmenter,
  TurnLifecycleHook,
  TurnToolObserver,
} from "./context.js";
import type { ExecuteApprovedToolParams } from "./decisions.js";
import { createTurnNursery, type SpawnTurnCapability, type SpawnTurnNursery } from "./execution.js";
import { intersectRunPolicy } from "./policy.js";
import {
  createToolRegistry,
  ErrorCircuitBreaker,
  type KernelToolContext,
  type OpenAiToolSchema,
  type ToolCallResult,
  type ToolRegistry,
} from "./tools.js";
import { createSpanId, createTraceId, type ExecutionTraceRecorder } from "./trace.js";

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TURNS = 24;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 400;
const DEFAULT_COMPACT_CHAR_THRESHOLD = 48_000;
const DEFAULT_KEEP_RECENT_MESSAGES = 6;
const DEFAULT_MAX_CONCURRENT_RUNS = 8;
const MAX_SINGLE_MESSAGE_CHARS = 32_000;

export const DEFAULT_BASE_SYSTEM_PROMPT = [
  "You are an autonomous engineering agent operating inside an isolated workspace.",
  "Use provided tools carefully and report exact verified results.",
].join("\n");

export type AttachmentDataUrlLoader = (
  workspacePath: string,
  att: MessageAttachmentRef,
) => string | null;

export interface CoreSessionConfig<TContext extends KernelToolContext = KernelToolContext> {
  readonly db: KernelDb;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly baseSystemPrompt?: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: string;
  readonly contextWindow?: number;
  readonly maxConcurrentRuns?: number;
  readonly clock?: Clock;
  readonly llmFetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly retryRandom?: () => number;
  readonly idleTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseMs?: number;
  readonly compactCharThreshold?: number;
  readonly toolRegistry?: ToolRegistry<TContext>;
  readonly contextContributors?: readonly ContextContributor[];
  readonly inputAugmenters?: readonly TurnInputAugmenter[];
  readonly toolObservers?: readonly TurnToolObserver[];
  readonly lifecycleHooks?: readonly TurnLifecycleHook[];
  readonly reminderProviders?: readonly EphemeralReminderProvider[];
  readonly compactionStrategy?: CompactionStrategy;
  readonly enhanceToolContext?: ToolContextEnhancer<TContext>;
  readonly mintSpawnTurn?: CoreRunTurnRequest["mintSpawnTurn"];
  readonly loadAttachmentDataUrl?: AttachmentDataUrlLoader;
  readonly trace?: ExecutionTraceRecorder;
  readonly onEvent?: (event: CoreSseEvent) => void;
}

export interface CoreRunTurnRequest {
  readonly threadId: string;
  readonly workspacePath: string;
  readonly inputText: string;
  readonly attachments?: MessageAttachmentRef[];
  readonly runId?: string;
  readonly policy?: RunPolicy;
  readonly modelOverride?: ModelOverride;
  readonly signal?: AbortSignal;
  readonly takeCheckpoint?: boolean;
  readonly delegationDepth?: number;
  readonly traceId?: string;
  readonly parentSpanId?: string;
  readonly observers?: readonly TurnToolObserver[];
  readonly lifecycleHooks?: readonly TurnLifecycleHook[];
  readonly enhanceToolContext?: ToolContextEnhancer<KernelToolContext>;
  readonly mintSpawnTurn?: (opts: {
    readonly callerPolicy: RunPolicy;
    readonly parentRunId: string;
    readonly parentSpanId: string;
    readonly traceId: string;
    readonly parentDepth: number;
    readonly parentSignal: AbortSignal;
    readonly nursery: SpawnTurnNursery;
  }) => SpawnTurnCapability;
}

export interface SideQueryRequest {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly threadId?: string;
  readonly upToMessageId?: number;
  readonly modelOverride?: ModelOverride;
  readonly signal?: AbortSignal;
}

export interface SideQueryResult {
  readonly text: string;
  readonly usage: RunUsage;
  readonly finishReason: string;
  readonly model: string;
}

export interface CoreRunTurnResult {
  readonly run: Run;
  readonly outcome: ExecutionOutcome;
  readonly replyText: string | null;
  readonly failureCode: ExecutionFailureCode | null;
  readonly stopReason: "stop" | "aborted" | "error";
  readonly livenessReason: string | null;
  readonly systemPromptHash: string;
  readonly changedFiles: string[];
  readonly blockedToolAttempts: Array<{ toolName: string; code: string }>;
  readonly llmTurnCount: number;
  readonly toolCallCount: number;
  readonly decisionCard: DecisionCard | null;
  readonly traceId?: string;
}

interface FrozenThreadPrefix {
  readonly systemPrompt: string;
  readonly systemPromptHash: string;
  readonly fingerprints: ReadonlyMap<string, string>;
}

interface ParsedToolCall {
  id: string;
  name: string;
  rawArguments: string;
}

interface StreamTurnSuccess {
  readonly ok: true;
  readonly rawText: string;
  readonly toolCalls: ParsedToolCall[];
  readonly finishReason: string;
  readonly usage: RunUsage;
}

interface StreamTurnFailure {
  readonly ok: false;
  readonly code: "timeout" | "context_overflow" | "aborted" | "transient" | "permanent";
  readonly message: string;
}

type StreamTurnOutcome = StreamTurnSuccess | StreamTurnFailure;

type OpenAiContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAiContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function extractThinkingAndText(text: string): { thinking: string; cleanText: string } {
  const thinkParts: string[] = [];
  const cleanText = text
    .replace(/<think>([\s\S]*?)<\/think>\s*/gi, (_match, body: string) => {
      const trimmed = body.trim();
      if (trimmed) thinkParts.push(trimmed);
      return "";
    })
    .trim();
  return { thinking: thinkParts.join("\n\n"), cleanText };
}

function isContextOverflowError(status: number, bodyText: string): boolean {
  if (status === 400 || status === 413) {
    return /context_length_exceeded|context_overflow|maximum context length|input_too_large/i.test(
      bodyText,
    );
  }
  return false;
}

function isTransientStreamError(message: string): boolean {
  return /unexpected EOF|\bEOF\b|ECONNRESET|socket hang up|premature close|502|503|504|429/i.test(
    message,
  );
}

function createAbortSignalWithTimeout(
  clock: Clock,
  timeoutMs: number | undefined,
  callerSignal: AbortSignal | undefined,
): { signal: AbortSignal; didTimeout(): boolean; cleanup(): void } {
  const controller = new AbortController();
  let timer: { clear(): void } | undefined;
  let timedOut = false;

  const onCallerAbort = () => controller.abort(callerSignal?.reason ?? new Error("aborted"));
  if (callerSignal?.aborted) {
    onCallerAbort();
  } else if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = clock.timer(() => {
      timedOut = true;
      controller.abort(new Error("policy_timeout"));
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup() {
      timer?.clear();
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function truncateOversizedContent(text: string): string {
  if (text.length <= MAX_SINGLE_MESSAGE_CHARS) return text;
  const head = text.slice(0, MAX_SINGLE_MESSAGE_CHARS - 120);
  return `${head}\n... [message truncated: ${text.length} chars]`;
}

export function findSafeCompactionCutoff(
  messages: readonly Pick<Message, "role" | "content">[],
  targetCutoff: number,
): number {
  let idx = Math.max(0, Math.min(targetCutoff, messages.length));
  while (idx > 0 && messages[idx]?.role === "tool") {
    idx -= 1;
  }
  if (
    idx > 0 &&
    messages[idx]?.role === "assistant" &&
    (messages[idx]?.content.parts ?? []).some((p) => p.type === "tool_call") &&
    messages[idx + 1]?.role === "tool"
  ) {
    return idx;
  }
  return idx;
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(private readonly maxConcurrent: number) {}

  private release = () => {
    this.active = Math.max(0, this.active - 1);
    while (this.waiters.length > 0 && this.active < this.maxConcurrent) {
      const next = this.waiters.shift();
      if (!next) break;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) continue;
      this.active += 1;
      let released = false;
      next.resolve(() => {
        if (released) return;
        released = true;
        this.release();
      });
    }
  };

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("aborted"));
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        this.release();
      });
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: {
        resolve: (release: () => void) => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error("aborted"));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }
}

function dbMessagesToOpenAi(
  messages: readonly Message[],
  workspacePath?: string,
  loadAttachmentDataUrl?: AttachmentDataUrlLoader,
): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const text = truncateOversizedContent(msg.content.text ?? "");
      const imageParts = (msg.content.parts ?? []).filter(
        (p): p is { type: "image"; attachment: MessageAttachmentRef } => p.type === "image",
      );
      if (imageParts.length > 0 && workspacePath && loadAttachmentDataUrl) {
        const contentParts: OpenAiContentPart[] = [{ type: "text", text }];
        for (const img of imageParts) {
          const dataUrl = loadAttachmentDataUrl(workspacePath, img.attachment);
          if (dataUrl) {
            contentParts.push({ type: "image_url", image_url: { url: dataUrl } });
          }
        }
        out.push({ role: "user", content: contentParts });
      } else {
        out.push({ role: "user", content: text });
      }
    } else if (msg.role === "system") {
      out.push({ role: "system", content: truncateOversizedContent(msg.content.text ?? "") });
    } else if (msg.role === "assistant") {
      const toolCalls = (msg.content.parts ?? [])
        .filter(
          (
            p,
          ): p is {
            type: "tool_call";
            call: { id: string; name: string; arguments: Record<string, unknown> };
          } => p.type === "tool_call",
        )
        .map((p) => ({
          id: p.call.id,
          type: "function" as const,
          function: { name: p.call.name, arguments: JSON.stringify(p.call.arguments) },
        }));
      const text = msg.content.text ? truncateOversizedContent(msg.content.text) : null;
      out.push({
        role: "assistant",
        content: text ?? (toolCalls.length ? null : ""),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
    } else if (msg.role === "tool") {
      const part = (msg.content.parts ?? []).find((p) => p.type === "tool_result");
      if (part && part.type === "tool_result") {
        out.push({
          role: "tool",
          tool_call_id: part.toolCallId,
          content: truncateOversizedContent(part.content),
        });
      } else {
        out.push({ role: "tool", content: truncateOversizedContent(msg.content.text ?? "") });
      }
    }
  }
  return out;
}

export class CoreSessionEngine<TContext extends KernelToolContext = KernelToolContext> {
  private readonly clock: Clock;
  private readonly threadMutex = createKeyedAsyncMutex();
  private readonly semaphore: AsyncSemaphore;
  private readonly frozenPrefixes = new Map<string, FrozenThreadPrefix>();
  private readonly activeRuns = new Map<string, string>();
  private readonly latestRunIdByThread = new Map<string, string>();
  private readonly lastUsageByThread = new Map<string, RunUsage | null>();
  private readonly injectedQueues = new Map<string, string[]>();
  private readonly toolRegistry: ToolRegistry<TContext>;
  private readonly baseSystemPrompt: string;
  private readonly trace: ExecutionTraceRecorder;

  constructor(private readonly cfg: CoreSessionConfig<TContext>) {
    this.clock = cfg.clock ?? systemClock;
    this.semaphore = new AsyncSemaphore(
      Math.max(1, cfg.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS),
    );
    this.toolRegistry = cfg.toolRegistry ?? createToolRegistry<TContext>([]);
    this.baseSystemPrompt = cfg.baseSystemPrompt ?? DEFAULT_BASE_SYSTEM_PROMPT;
    this.trace = cfg.trace ?? cfg.db.trace;
  }

  runWithThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    return this.threadMutex.withLock(threadId, fn);
  }

  resetThreadPrefix(threadId: string): void {
    this.frozenPrefixes.delete(threadId);
  }

  hasActiveRun(threadId: string): boolean {
    return this.activeRuns.has(threadId);
  }

  injectMessage(threadId: string, text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.activeRuns.has(threadId)) return false;
    const queue = this.injectedQueues.get(threadId) ?? [];
    queue.push(trimmed);
    this.injectedQueues.set(threadId, queue);
    return true;
  }

  async executeApprovedTool(params: ExecuteApprovedToolParams): Promise<ToolCallResult> {
    const signal = params.signal ?? new AbortController().signal;
    const lifecycleHooks = this.cfg.lifecycleHooks ?? [];
    let effectiveArgs: Record<string, unknown> = params.args;
    for (const hook of lifecycleHooks) {
      if (!hook.beforeTool) continue;
      const decision = await hook.beforeTool({
        threadId: params.threadId,
        runId: params.runId,
        toolName: params.toolName,
        args: effectiveArgs,
        workspacePath: params.workspacePath,
        policy: params.policy,
      });
      if (!decision) continue;
      if (decision.action === "rewrite") {
        effectiveArgs = decision.args;
      } else if (decision.action === "block") {
        const code = decision.code ?? "hook_blocked";
        return {
          content: `BLOCKED (${code}): ${decision.reason}`,
          isError: true,
          blockedCode: code,
        };
      }
    }

    const nursery = createTurnNursery();
    const traceId = this.trace.findTraceIdByRunId(params.runId) ?? createTraceId();
    const spanId = createSpanId();
    const spawnTurn = this.cfg.mintSpawnTurn?.({
      callerPolicy: params.policy,
      parentRunId: params.runId,
      parentSpanId: spanId,
      traceId,
      parentDepth: 0,
      parentSignal: signal,
      nursery,
    });
    const baseCtx: KernelToolContext = {
      db: threadTools(this.cfg.db, params.threadId),
      threadId: params.threadId,
      runId: params.runId,
      workspacePath: params.workspacePath,
      policy: params.policy,
      signal,
      traceId,
      spanId,
      bypassApproval: true,
      ...(spawnTurn ? { spawnTurn } : {}),
      onThreadUpdated: (updatedThread) => {
        this.cfg.onEvent?.({ type: "thread.upsert", thread: updatedThread });
      },
    };
    const meta = {
      threadId: params.threadId,
      runId: params.runId,
      workspacePath: params.workspacePath,
      policy: params.policy,
      delegationDepth: 0,
      signal,
      traceId,
      spanId,
    };
    const toolCtx: TContext = this.cfg.enhanceToolContext
      ? this.cfg.enhanceToolContext(baseCtx, meta)
      : (baseCtx as TContext);
    try {
      return await this.toolRegistry.execute(toolCtx, params.toolName, effectiveArgs);
    } finally {
      nursery.abortAll();
      await nursery.settleAll();
    }
  }

  private getOrFreezePrefix(
    threadId: string,
    workspacePath: string,
  ): {
    prefix: FrozenThreadPrefix;
    changedNotices: string[];
  } {
    const contributors = this.cfg.contextContributors ?? [];
    const fragments = contributors.map((contributor) => ({
      contributor,
      fragment: contributor.readSystemFragment({ workspacePath }),
    }));

    const existing = this.frozenPrefixes.get(threadId);
    if (existing) {
      const changedNotices: string[] = [];
      for (const { contributor, fragment } of fragments) {
        if (existing.fingerprints.get(contributor.id) !== fragment.fingerprint) {
          const notice = contributor.formatChangedNotice?.();
          if (notice) changedNotices.push(notice);
        }
      }
      return { prefix: existing, changedNotices };
    }

    const extraBlocks = fragments
      .map((entry) => entry.fragment.content.trim())
      .filter((content) => content.length > 0);
    const systemPrompt =
      extraBlocks.length > 0
        ? `${this.baseSystemPrompt}\n\n${extraBlocks.join("\n\n")}`
        : this.baseSystemPrompt;
    const fingerprints = new Map<string, string>(
      fragments.map(({ contributor, fragment }) => [contributor.id, fragment.fingerprint]),
    );
    const created: FrozenThreadPrefix = {
      systemPrompt,
      systemPromptHash: sha256Hex(systemPrompt),
      fingerprints,
    };
    this.frozenPrefixes.set(threadId, created);
    return { prefix: created, changedNotices: [] };
  }

  private resolveModelParams(
    threadModel?: string | null,
    override?: ModelOverride,
  ): {
    readonly model: string;
    readonly maxTokens: number;
    readonly contextWindow: number | undefined;
    readonly reasoningEffort: string | undefined;
  } {
    const overrideModel = override?.model?.trim();
    const persistedModel = typeof threadModel === "string" ? threadModel.trim() : "";
    const model = overrideModel || persistedModel || this.cfg.model;
    return {
      model,
      maxTokens: override?.maxTokens ?? this.cfg.maxTokens ?? 16_384,
      contextWindow: override?.contextWindow ?? this.cfg.contextWindow,
      reasoningEffort: override?.reasoningEffort ?? this.cfg.reasoningEffort,
    };
  }

  private getLastUsageForThread(threadId: string): RunUsage | null {
    if (this.lastUsageByThread.has(threadId)) {
      return this.lastUsageByThread.get(threadId) ?? null;
    }
    const runs = this.cfg.db.listRunsForThread(threadId);
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const usage = runs[i]?.usage;
      if (usage) return usage;
    }
    return null;
  }

  async invokeLlmSideQuery(req: SideQueryRequest): Promise<SideQueryResult> {
    let thread: Thread | null = null;
    if (req.threadId !== undefined) {
      thread = this.cfg.db.getThread(req.threadId);
      if (!thread) {
        throw new Error(`Thread not found: ${req.threadId}`);
      }
    }

    const resolved = this.resolveModelParams(thread?.model, req.modelOverride);
    const wireMessages: OpenAiMessage[] = [];
    if (req.systemPrompt !== undefined && req.systemPrompt.length > 0) {
      wireMessages.push({ role: "system", content: req.systemPrompt });
    }

    if (thread && req.threadId !== undefined) {
      const useCompactedWindow =
        thread.compactedBeforeId !== null &&
        (req.upToMessageId === undefined || req.upToMessageId >= thread.compactedBeforeId);
      if (useCompactedWindow && thread.compactedSummary) {
        wireMessages.push({
          role: "system",
          content: `Earlier conversation summary:\n${thread.compactedSummary}`,
        });
      }
      let snapshotMessages = this.cfg.db.listActiveMessages(
        req.threadId,
        useCompactedWindow ? { afterId: thread.compactedBeforeId ?? 0 } : undefined,
      );
      if (req.upToMessageId !== undefined) {
        const maxId = req.upToMessageId;
        snapshotMessages = snapshotMessages.filter((m) => m.id <= maxId);
      }
      const topic = thread.topicId ? this.cfg.db.getTopic(thread.topicId) : null;
      const workspacePath = thread.worktreePath ?? topic?.workspacePath;
      wireMessages.push(
        ...dbMessagesToOpenAi(snapshotMessages, workspacePath, this.cfg.loadAttachmentDataUrl),
      );
    }

    wireMessages.push({ role: "user", content: req.prompt });

    const signal = req.signal ?? new AbortController().signal;
    const maxRetries = this.cfg.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryBaseMs = this.cfg.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;

    let streamResult: StreamTurnOutcome | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      streamResult = await this.streamSingleLlmTurn({
        messages: wireMessages,
        tools: [],
        signal,
        model: resolved.model,
        maxTokens: resolved.maxTokens,
        ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}),
      });
      if (streamResult.ok) break;
      if (streamResult.code !== "transient" || attempt === maxRetries) {
        break;
      }
      const rng = this.cfg.retryRandom ?? Math.random;
      const jitter = 0.85 + rng() * 0.3;
      const backoffMs = Math.max(1, Math.round(retryBaseMs * 2.5 ** attempt * jitter));
      const slept = await this.clock.sleep(backoffMs, signal);
      if (!slept) {
        streamResult = { ok: false, code: "aborted", message: "aborted" };
        break;
      }
    }

    if (!streamResult || !streamResult.ok) {
      throw new Error(streamResult?.message ?? "Unknown LLM error during side query");
    }

    const { cleanText } = extractThinkingAndText(streamResult.rawText);
    return {
      text: cleanText,
      usage: streamResult.usage,
      finishReason: streamResult.finishReason,
      model: resolved.model,
    };
  }

  private async streamSingleLlmTurn(params: {
    messages: OpenAiMessage[];
    tools: OpenAiToolSchema[];
    signal: AbortSignal;
    model?: string;
    maxTokens?: number;
    reasoningEffort?: string;
    onDelta?: (text: string) => void;
  }): Promise<StreamTurnOutcome> {
    const fetchFn = this.cfg.llmFetch;
    if (!fetchFn) {
      return { ok: false, code: "permanent", message: "No llmFetch transport configured." };
    }
    const idleMs = this.cfg.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const turnAbort = new AbortController();
    let idleTimedOut = false;

    const onParentAbort = () => turnAbort.abort(params.signal.reason ?? new Error("aborted"));
    if (params.signal.aborted) {
      onParentAbort();
    } else {
      params.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let idleTimer: { clear(): void } | undefined;
    const resetWatchdog = () => {
      idleTimer?.clear();
      if (idleMs > 0) {
        idleTimer = this.clock.timer(() => {
          idleTimedOut = true;
          turnAbort.abort(new Error("watchdog_idle_model"));
        }, idleMs);
      }
    };

    try {
      const endpoint = `${this.cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const effectiveModel = params.model ?? this.cfg.model;
      const effectiveMaxTokens = params.maxTokens ?? this.cfg.maxTokens ?? 16_384;
      const effectiveReasoningEffort = params.reasoningEffort ?? this.cfg.reasoningEffort;
      resetWatchdog();
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: effectiveModel,
          stream: true,
          max_tokens: effectiveMaxTokens,
          ...(effectiveReasoningEffort ? { reasoning_effort: effectiveReasoningEffort } : {}),
          messages: params.messages,
          ...(params.tools.length > 0 ? { tools: params.tools } : {}),
        }),
        signal: turnAbort.signal,
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        if (isContextOverflowError(response.status, errText)) {
          return {
            ok: false,
            code: "context_overflow",
            message: `${response.status} ${errText || "context_length_exceeded"}`.trim(),
          };
        }
        return {
          ok: false,
          code: response.status >= 500 || response.status === 429 ? "transient" : "permanent",
          message: `HTTP ${response.status} ${errText}`.trim(),
        };
      }

      if (!response.body) {
        return { ok: false, code: "permanent", message: "Empty response body from LLM endpoint." };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let rawText = "";
      let finishReason = "stop";
      const toolCallsMap = new Map<number, ParsedToolCall>();
      const usage: RunUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };

      const parser = createParser({
        onEvent(event) {
          const payload = event.data.trim();
          if (!payload || payload === "[DONE]") return;
          let chunk: Record<string, unknown>;
          try {
            chunk = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            // Incomplete / corrupt JSON chunk mid-stream; ignore safely
            return;
          }
          const choices = Array.isArray(chunk.choices)
            ? (chunk.choices as Array<Record<string, unknown>>)
            : [];
          const choice = choices[0];
          if (choice) {
            if (typeof choice.finish_reason === "string") {
              finishReason = choice.finish_reason;
            }
            const delta = choice.delta as Record<string, unknown> | undefined;
            if (delta && typeof delta.content === "string" && delta.content.length > 0) {
              rawText += delta.content;
              params.onDelta?.(delta.content);
            }
            const deltaTools = Array.isArray(delta?.tool_calls)
              ? (delta.tool_calls as Array<Record<string, unknown>>)
              : [];
            for (const tc of deltaTools) {
              const index = typeof tc.index === "number" ? tc.index : 0;
              const existing = toolCallsMap.get(index) ?? {
                id: typeof tc.id === "string" ? tc.id : `call_${index}`,
                name: "",
                rawArguments: "",
              };
              if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
              const fn = tc.function as Record<string, unknown> | undefined;
              if (fn) {
                if (typeof fn.name === "string") existing.name += fn.name;
                if (typeof fn.arguments === "string") existing.rawArguments += fn.arguments;
              }
              toolCallsMap.set(index, existing);
            }
          }
          const rawUsage = chunk.usage as Record<string, unknown> | undefined;
          if (rawUsage) {
            if (typeof rawUsage.prompt_tokens === "number")
              usage.inputTokens = rawUsage.prompt_tokens;
            if (typeof rawUsage.completion_tokens === "number")
              usage.outputTokens = rawUsage.completion_tokens;
          }
        },
      });

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Any received bytes (including SSE `: keepalive` comments) prove upstream liveness.
        resetWatchdog();
        parser.feed(decoder.decode(value, { stream: true }));
      }
      const trailing = decoder.decode();
      if (trailing) {
        parser.feed(trailing);
      }
      // Flush any final SSE event that ended without a trailing blank line before EOF
      parser.feed("\n\n");

      const toolCalls = [...toolCallsMap.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => call);
      return { ok: true, rawText, toolCalls, finishReason, usage };
    } catch (err) {
      if (idleTimedOut) {
        return { ok: false, code: "timeout", message: "watchdog_idle_model" };
      }
      if (params.signal.aborted) {
        return { ok: false, code: "aborted", message: "aborted" };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (isTransientStreamError(msg)) {
        return { ok: false, code: "transient", message: msg };
      }
      return { ok: false, code: "permanent", message: msg };
    } finally {
      idleTimer?.clear();
      params.signal.removeEventListener("abort", onParentAbort);
    }
  }

  private async maybeCompactThread(
    threadId: string,
    opts: {
      readonly workspacePath: string;
      readonly model: string;
      readonly contextWindow?: number;
      readonly signal?: AbortSignal;
      readonly force?: boolean;
    },
  ): Promise<boolean> {
    const threshold = this.cfg.compactCharThreshold ?? DEFAULT_COMPACT_CHAR_THRESHOLD;
    const thread = this.cfg.db.getThread(threadId);
    if (!thread) return false;
    const active = this.cfg.db.listActiveMessages(threadId, {
      afterId: thread.compactedBeforeId ?? 0,
    });
    if (active.length === 0) return false;
    const totalChars = active.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0);
    const lastUsage = this.getLastUsageForThread(threadId);
    const contextWindow = opts.contextWindow ?? this.cfg.contextWindow ?? 0;
    const force = opts.force === true;
    const strategy = this.cfg.compactionStrategy;

    const compactionCtx: CompactionContext = {
      threadId,
      workspacePath: opts.workspacePath,
      model: opts.model,
      contextWindow,
      messages: active,
      existingSummary: thread.compactedSummary,
      lastUsage,
      estimatedChars: totalChars,
    };

    if (!force) {
      if (strategy) {
        if (!strategy.shouldCompact(compactionCtx)) {
          return false;
        }
      } else {
        const exceededChars =
          totalChars > threshold && active.length > DEFAULT_KEEP_RECENT_MESSAGES;
        const exceededTokens =
          contextWindow > 0 &&
          lastUsage !== null &&
          lastUsage.inputTokens > contextWindow * 0.85 &&
          active.length > 1;
        if (!exceededChars && !exceededTokens) {
          return false;
        }
      }
    }

    const configuredKeepRecent = strategy?.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES;
    const keepRecent = force
      ? Math.min(2, active.length - 1)
      : Math.min(Math.max(0, configuredKeepRecent), Math.max(0, active.length - 1));
    const rawCutoff = active.length - keepRecent;
    let cutoffIdx = findSafeCompactionCutoff(active, rawCutoff);

    if ((force || strategy) && cutoffIdx <= 0) {
      cutoffIdx = active.length > 1 ? active.length - 1 : 1;
    }
    if (cutoffIdx <= 0) return false;

    const older = active.slice(0, cutoffIdx);
    const lastOlder = older[older.length - 1];
    if (!lastOlder) return false;

    let nextSummary: string | null = null;
    if (strategy?.buildPrompt && this.cfg.llmFetch) {
      const prompt = strategy.buildPrompt({ ...compactionCtx, messagesToCompact: older });
      try {
        const sideResult = await this.invokeLlmSideQuery({
          prompt,
          modelOverride: {
            model: opts.model,
            ...strategy.modelOverride,
          },
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        const summarized = sideResult.text.trim();
        if (summarized.length > 0) {
          nextSummary = summarized;
        }
      } catch {
        // Fall back to deterministic digest compaction if summary LLM call fails.
      }
    }

    if (nextSummary === null) {
      const digestLines = older.map((m) => {
        const chunks: string[] = [];
        if (m.content.text) {
          chunks.push(m.content.text.replace(/\s+/g, " ").slice(0, 140));
        }
        for (const p of m.content.parts ?? []) {
          if (p.type === "tool_result") {
            const preview = p.content.replace(/\s+/g, " ").slice(0, 160);
            chunks.push(`tool_result(${p.name}${p.isError ? ":ERR" : ""}): ${preview}`);
          } else if (p.type === "tool_call") {
            chunks.push(`tool_call(${p.call.name})`);
          } else if (p.type === "image") {
            chunks.push(`[image:${p.attachment.name}]`);
          } else if (p.type === "decision_ref") {
            chunks.push(`[decision:${p.decisionId}:${p.status}] ${p.title}`);
          } else if (p.type === "artifact_ref") {
            chunks.push(`[artifact:${p.kind}] ${p.label} (${p.ref})`);
          }
        }
        return `- [${m.role}#${m.id}] ${chunks.join(" | ")}`;
      });
      nextSummary = [
        thread.compactedSummary ?? "",
        `Compacted messages up to #${lastOlder.id}:`,
        ...digestLines,
      ]
        .filter(Boolean)
        .join("\n");
    }

    this.cfg.db.updateThreadCompaction(threadId, nextSummary, lastOlder.id, this.clock.nowMs());
    this.lastUsageByThread.set(threadId, null);
    return true;
  }

  async runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult> {
    return this.threadMutex.withLock(req.threadId, async () => {
      const thread = this.cfg.db.getThread(req.threadId);
      if (!thread) {
        throw new Error(`Thread not found: ${req.threadId}`);
      }
      // Monotonic policy intersection: topic.defaultPolicy ∩ thread.defaultPolicy ∩ req.policy.
      const topic = thread.topicId ? this.cfg.db.getTopic(thread.topicId) : null;
      const threadCeiling: RunPolicy = topic?.defaultPolicy
        ? intersectRunPolicy(topic.defaultPolicy, thread.defaultPolicy)
        : thread.defaultPolicy;
      const effectivePolicy: RunPolicy = intersectRunPolicy(threadCeiling, req.policy);
      const effectiveModel = this.resolveModelParams(thread.model, req.modelOverride);

      const runId = req.runId ?? `run_${randomUUID().slice(0, 12)}`;
      const currentDepth = req.delegationDepth ?? 0;
      const traceId = req.traceId ?? createTraceId();
      const parentSpanId = req.parentSpanId ?? null;
      const runSpanId = createSpanId();
      const recordTrace = (
        event: Omit<
          Parameters<ExecutionTraceRecorder["record"]>[0],
          "traceId" | "threadId" | "runId" | "spanId" | "parentSpanId"
        > & { spanId?: string; parentSpanId?: string | null },
      ) =>
        this.trace.record({
          traceId,
          spanId: event.spanId ?? runSpanId,
          parentSpanId: event.parentSpanId === undefined ? parentSpanId : event.parentSpanId,
          threadId: req.threadId,
          runId,
          ...event,
        });

      let releaseSlot: (() => void) | null = null;
      if (currentDepth === 0) {
        try {
          releaseSlot = await this.semaphore.acquire(req.signal);
        } catch {
          const abortedNow = this.clock.nowMs();
          const { prefix } = this.getOrFreezePrefix(req.threadId, req.workspacePath);
          const canceledRun: Run = {
            id: runId,
            threadId: req.threadId,
            status: "canceled",
            policy: effectivePolicy,
            decision: null,
            usage: null,
            error: "aborted",
            startedAt: abortedNow,
            finishedAt: abortedNow,
          };
          this.cfg.db.insertRun(canceledRun);
          this.cfg.onEvent?.({ type: "run.upsert", run: canceledRun });
          recordTrace({
            eventType: "run.canceled",
            status: "canceled",
            durationMs: 0,
            errorCode: "aborted",
            summary: { reason: "semaphore_aborted" },
            createdAt: abortedNow,
          });
          const evidence: ExecutionEvidence = {
            runId,
            threadId: req.threadId,
            changedFiles: [],
            blockedToolAttempts: [],
            llmTurnCount: 0,
            toolCallCount: 0,
          };
          const outcome: ExecutionOutcome = {
            kind: "canceled",
            reason: "aborted",
            replyText: null,
            evidence,
          };
          return {
            run: canceledRun,
            outcome,
            replyText: null,
            failureCode: "aborted",
            stopReason: "aborted",
            livenessReason: null,
            systemPromptHash: prefix.systemPromptHash,
            changedFiles: [],
            blockedToolAttempts: [],
            llmTurnCount: 0,
            toolCallCount: 0,
            decisionCard: null,
            traceId,
          };
        }
      }

      const now = this.clock.nowMs();
      const maxTurns = effectivePolicy.maxTurns ?? DEFAULT_MAX_TURNS;
      const maxRetries = this.cfg.maxRetries ?? DEFAULT_MAX_RETRIES;
      const retryBaseMs = this.cfg.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;

      const { signal, didTimeout, cleanup } = createAbortSignalWithTimeout(
        this.clock,
        effectivePolicy.timeoutMs,
        req.signal,
      );
      const nursery = createTurnNursery();

      let run: Run = {
        id: runId,
        threadId: req.threadId,
        status: "running",
        policy: effectivePolicy,
        decision: null,
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      };
      this.latestRunIdByThread.set(req.threadId, runId);
      this.activeRuns.set(req.threadId, runId);
      this.cfg.db.insertRun(run);
      this.cfg.onEvent?.({ type: "run.upsert", run });
      recordTrace({
        eventType: "run.started",
        status: "running",
        summary: {
          model: effectiveModel.model,
          delegationDepth: currentDepth,
        },
        createdAt: now,
      });

      const isStaleWriteback = (): boolean => {
        if (this.latestRunIdByThread.get(req.threadId) !== runId) return true;
        const dbRun = this.cfg.db.getRun(runId);
        if (!dbRun) return true;
        return (
          dbRun.status === "completed" || dbRun.status === "failed" || dbRun.status === "canceled"
        );
      };

      const changedFilesSet = new Set<string>();
      const blockedToolAttempts: Array<{ toolName: string; code: string }> = [];
      let llmTurnCount = 0;
      let toolCallCount = 0;
      let decisionCard: DecisionCard | null = null;
      const breaker = new ErrorCircuitBreaker(3);

      const { prefix, changedNotices } = this.getOrFreezePrefix(req.threadId, req.workspacePath);
      const observers: readonly TurnToolObserver[] = [
        ...(this.cfg.toolObservers ?? []),
        ...(req.observers ?? []),
      ];
      const lifecycleHooks: readonly TurnLifecycleHook[] = [
        ...(this.cfg.lifecycleHooks ?? []),
        ...(req.lifecycleHooks ?? []),
      ];
      const pendingHookReminders: string[] = [];
      const pushReminders = (items?: readonly string[]): void => {
        if (!items) return;
        for (const item of items) {
          const trimmed = item.trim();
          if (trimmed) pendingHookReminders.push(trimmed);
        }
      };
      let finalStopReason: CoreRunTurnResult["stopReason"] = "error";
      let finalReply: string | null = null;
      const cumulativeUsage: RunUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      let hasUsage = false;

      const finishWith = (
        status: Run["status"],
        opts: {
          replyText: string | null;
          failureCode?: CoreRunTurnResult["failureCode"];
          stopReason?: CoreRunTurnResult["stopReason"];
          livenessReason?: string | null;
          error?: string | null;
        },
      ): CoreRunTurnResult => {
        const invalidWaitingDecision = status === "waiting_decision" && decisionCard === null;
        const effectiveStatus: Run["status"] = invalidWaitingDecision ? "failed" : status;
        const effectiveFailureCode: ExecutionFailureCode | null = invalidWaitingDecision
          ? "error"
          : (opts.failureCode ??
            (status === "canceled" ? "aborted" : status === "failed" ? "error" : null));
        const effectiveStopReason: CoreRunTurnResult["stopReason"] = invalidWaitingDecision
          ? "error"
          : (opts.stopReason ??
            (status === "canceled" ? "aborted" : status === "failed" ? "error" : "stop"));
        const effectiveError: string | null = invalidWaitingDecision
          ? (opts.error ?? "Missing decision card for waiting_decision status")
          : (opts.error ?? null);

        finalStopReason = effectiveStopReason;
        const finishedAt = this.clock.nowMs();
        const staleWriteback = isStaleWriteback();
        if (!staleWriteback) {
          const updated = this.cfg.db.updateRun(runId, {
            status: effectiveStatus,
            decision: decisionCard,
            usage: hasUsage ? cumulativeUsage : null,
            error: effectiveError,
            finishedAt,
            expectedStatuses: ["running", "waiting_decision"],
          });
          if (updated) {
            run = updated;
            const committedRun = run;
            this.cfg.db.afterCommit(() =>
              this.cfg.onEvent?.({ type: "run.upsert", run: committedRun }),
            );
          }
        } else {
          const latest = this.cfg.db.getRun(runId);
          if (latest) run = latest;
        }

        const terminalEventType: ExecutionEventType = staleWriteback
          ? "run.canceled"
          : effectiveStatus === "completed"
            ? "run.completed"
            : effectiveStatus === "waiting_decision"
              ? "run.waiting_decision"
              : effectiveStatus === "canceled"
                ? "run.canceled"
                : "run.failed";
        const terminalStatus = staleWriteback ? "canceled" : effectiveStatus;
        const terminalErrorCode = staleWriteback ? "stale_run_superseded" : effectiveFailureCode;
        recordTrace({
          ...(decisionCard ? { decisionId: decisionCard.id } : {}),
          eventType: terminalEventType,
          status: terminalStatus,
          durationMs: Math.max(0, finishedAt - now),
          ...(terminalErrorCode ? { errorCode: terminalErrorCode } : {}),
          summary: {
            llmTurnCount,
            toolCallCount,
            changedFileCount: changedFilesSet.size,
            stopReason: effectiveStopReason,
            ...(opts.livenessReason ? { livenessReason: opts.livenessReason } : {}),
          },
          createdAt: finishedAt,
        });

        const changedFiles = [...changedFilesSet];
        const evidence: ExecutionEvidence = {
          runId,
          threadId: req.threadId,
          changedFiles,
          blockedToolAttempts: [...blockedToolAttempts],
          llmTurnCount,
          toolCallCount,
        };

        let outcome: ExecutionOutcome;
        if (staleWriteback) {
          outcome = {
            kind: "canceled",
            reason: "stale_run_superseded",
            replyText: opts.replyText,
            evidence,
          };
        } else if (effectiveStatus === "waiting_decision" && decisionCard) {
          outcome = {
            kind: "waiting_decision",
            decisionId: decisionCard.id,
            decision: decisionCard,
            replyText: opts.replyText,
            evidence,
          };
        } else if (effectiveStatus === "completed") {
          outcome = {
            kind: "completed",
            replyText: opts.replyText,
            evidence,
          };
        } else if (effectiveStatus === "canceled") {
          outcome = {
            kind: "canceled",
            reason: effectiveError ?? "canceled",
            replyText: opts.replyText,
            evidence,
          };
        } else {
          const failureCode: ExecutionFailureCode = effectiveFailureCode ?? "error";
          const retryable = failureCode === "timeout" || failureCode === "context_overflow";
          outcome = {
            kind: "failed",
            failureCode,
            error: effectiveError ?? opts.livenessReason ?? failureCode,
            retryable,
            replyText: opts.replyText,
            evidence,
          };
        }

        return {
          run,
          outcome,
          replyText: opts.replyText,
          failureCode: effectiveFailureCode,
          stopReason: effectiveStopReason,
          livenessReason: opts.livenessReason ?? null,
          systemPromptHash: prefix.systemPromptHash,
          changedFiles,
          blockedToolAttempts,
          llmTurnCount,
          toolCallCount,
          decisionCard,
          traceId,
        };
      };

      const finishAborted = (replyText: string | null) =>
        finishWith(didTimeout() ? "failed" : "canceled", {
          replyText,
          failureCode: didTimeout() ? "timeout" : "aborted",
          stopReason: "aborted",
          ...(didTimeout() ? { livenessReason: "policy_timeout" } : {}),
          error: didTimeout() ? "policy_timeout" : "aborted",
        });

      try {
        let checkpointRef: string | null = null;
        if (req.takeCheckpoint) {
          const snap = await createSnapshot(req.workspacePath, req.threadId, runId);
          checkpointRef = snap.ref;
        }

        const tailNotices: string[] = [];
        for (const augmenter of this.cfg.inputAugmenters ?? []) {
          const extra = augmenter.augment({
            threadId: req.threadId,
            workspacePath: req.workspacePath,
            inputText: req.inputText,
            policy: effectivePolicy,
          });
          for (const item of extra) {
            if (item) tailNotices.push(item);
          }
        }
        if (effectivePolicy.readOnly) {
          tailNotices.push(
            "[Policy notice: readOnly=true for this turn; mutating tools are blocked.]",
          );
        }
        if (effectivePolicy.network === false) {
          tailNotices.push(
            "[Policy notice: network=false for this turn; network tools are blocked.]",
          );
        }
        if (effectivePolicy.allowDelegation === false) {
          tailNotices.push(
            "[Policy notice: allowDelegation=false for this turn; delegation tools are blocked.]",
          );
        }
        for (const notice of changedNotices) {
          tailNotices.push(notice);
        }
        const userText =
          tailNotices.length > 0 ? `${req.inputText}\n\n${tailNotices.join("\n")}` : req.inputText;

        const attachments =
          req.attachments && req.attachments.length > 0 ? req.attachments : undefined;
        const userParts: MessagePart[] | undefined = attachments
          ? [
              { type: "text", text: userText },
              ...attachments.map((attachment) => ({ type: "image" as const, attachment })),
            ]
          : undefined;

        const userMsg = this.cfg.db.appendMessage({
          threadId: req.threadId,
          runId,
          role: "user",
          content: {
            text: userText,
            ...(userParts ? { parts: userParts } : {}),
            ...(attachments ? { attachments } : {}),
          },
          checkpointRef,
          createdAt: this.clock.nowMs(),
        });
        this.cfg.onEvent?.({ type: "message.upsert", message: userMsg });

        const drainInjectedMessages = (): number => {
          if (isStaleWriteback()) return 0;
          const queued = this.injectedQueues.get(req.threadId);
          if (!queued || queued.length === 0) return 0;
          const items = queued.splice(0, queued.length);
          for (const injectedText of items) {
            const injectedMsg = this.cfg.db.appendMessage({
              threadId: req.threadId,
              runId,
              role: "user",
              content: { text: injectedText, meta: { injected: true } },
              createdAt: this.clock.nowMs(),
            });
            this.cfg.onEvent?.({ type: "message.upsert", message: injectedMsg });
          }
          return items.length;
        };

        const buildWireMessages = (ephemeralReminders: readonly string[]): OpenAiMessage[] => {
          const currentThread = this.cfg.db.getThread(req.threadId);
          const activeMessages = this.cfg.db.listActiveMessages(req.threadId, {
            afterId: currentThread?.compactedBeforeId ?? 0,
          });
          const msgs: OpenAiMessage[] = [{ role: "system", content: prefix.systemPrompt }];
          if (currentThread?.compactedSummary) {
            msgs.push({
              role: "system",
              content: `Earlier conversation summary:\n${currentThread.compactedSummary}`,
            });
          }
          msgs.push(
            ...dbMessagesToOpenAi(
              activeMessages,
              req.workspacePath,
              this.cfg.loadAttachmentDataUrl,
            ),
          );
          if (ephemeralReminders.length > 0) {
            const reminderText = ephemeralReminders
              .map((r) => `<system-reminder>\n${r}\n</system-reminder>`)
              .join("\n");
            msgs.push({ role: "user", content: reminderText });
          }
          return msgs;
        };

        for (let turn = 0; turn < maxTurns; turn += 1) {
          drainInjectedMessages();

          for (const hook of lifecycleHooks) {
            if (!hook.beforeLlmStep) continue;
            const stepOutcome = await hook.beforeLlmStep({
              threadId: req.threadId,
              runId,
              workspacePath: req.workspacePath,
              policy: effectivePolicy,
              stepIndex: turn,
              model: effectiveModel.model,
            });
            if (stepOutcome) {
              pushReminders(stepOutcome.injectReminders);
              if (stepOutcome.abortReason) {
                return finishWith("canceled", {
                  replyText: finalReply,
                  failureCode: "aborted",
                  stopReason: "aborted",
                  error: stepOutcome.abortReason,
                });
              }
            }
          }

          await this.maybeCompactThread(req.threadId, {
            workspacePath: req.workspacePath,
            model: effectiveModel.model,
            ...(effectiveModel.contextWindow !== undefined
              ? { contextWindow: effectiveModel.contextWindow }
              : {}),
            signal,
          });

          const stepReminders: string[] = [];
          for (const provider of this.cfg.reminderProviders ?? []) {
            const collected = await provider.collectReminders({
              threadId: req.threadId,
              runId,
              workspacePath: req.workspacePath,
              policy: effectivePolicy,
              stepIndex: turn,
            });
            for (const item of collected) {
              const trimmed = item.trim();
              if (trimmed) stepReminders.push(trimmed);
            }
          }
          if (pendingHookReminders.length > 0) {
            stepReminders.push(...pendingHookReminders.splice(0, pendingHookReminders.length));
          }

          // Re-resolve tool declarations on each LLM step so dynamic providers
          // can disclose tools mid-run while keeping threadCeiling cache stability
          // and deterministic alphabetical ordering.
          const modelTools = this.toolRegistry.getOpenAiToolSchemas(threadCeiling, {
            threadId: req.threadId,
            workspacePath: req.workspacePath,
            policy: effectivePolicy,
          });

          let wireMessages = buildWireMessages(stepReminders);

          llmTurnCount += 1;
          let streamResult: StreamTurnOutcome | null = null;
          let overflowRetried = false;

          for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
            if (attempt > 0) {
              this.cfg.onEvent?.({
                type: "run.delta.reset",
                runId,
                threadId: req.threadId,
              });
            }
            streamResult = await this.streamSingleLlmTurn({
              messages: wireMessages,
              tools: modelTools,
              signal,
              model: effectiveModel.model,
              maxTokens: effectiveModel.maxTokens,
              ...(effectiveModel.reasoningEffort
                ? { reasoningEffort: effectiveModel.reasoningEffort }
                : {}),
              onDelta: (delta) =>
                this.cfg.onEvent?.({
                  type: "run.delta",
                  runId,
                  threadId: req.threadId,
                  text: delta,
                }),
            });
            if (streamResult.ok) break;

            if (streamResult.code === "context_overflow" && !overflowRetried) {
              overflowRetried = true;
              const compacted = await this.maybeCompactThread(req.threadId, {
                workspacePath: req.workspacePath,
                model: effectiveModel.model,
                ...(effectiveModel.contextWindow !== undefined
                  ? { contextWindow: effectiveModel.contextWindow }
                  : {}),
                signal,
                force: true,
              });
              if (compacted) {
                this.cfg.onEvent?.({
                  type: "run.delta.reset",
                  runId,
                  threadId: req.threadId,
                });
                wireMessages = buildWireMessages(stepReminders);
                attempt -= 1;
                continue;
              }
              break;
            }

            if (streamResult.code !== "transient" || attempt === maxRetries) {
              break;
            }
            const rng = this.cfg.retryRandom ?? Math.random;
            const jitter = 0.85 + rng() * 0.3;
            const backoffMs = Math.max(1, Math.round(retryBaseMs * 2.5 ** attempt * jitter));
            const slept = await this.clock.sleep(backoffMs, signal);
            if (!slept) {
              streamResult = { ok: false, code: "aborted", message: "aborted" };
              break;
            }
          }

          if (!streamResult || !streamResult.ok) {
            if (streamResult?.code === "timeout") {
              return finishWith("failed", {
                replyText: null,
                failureCode: "timeout",
                stopReason: "aborted",
                livenessReason: "watchdog_idle_model",
                error: "watchdog_idle_model",
              });
            }
            if (streamResult?.code === "context_overflow") {
              return finishWith("failed", {
                replyText: null,
                failureCode: "context_overflow",
                error: streamResult.message,
              });
            }
            if (streamResult?.code === "aborted") return finishAborted(null);
            return finishWith("failed", {
              replyText: null,
              error: streamResult?.message ?? "Unknown LLM error",
            });
          }

          if (
            streamResult.usage.inputTokens > 0 ||
            streamResult.usage.outputTokens > 0 ||
            streamResult.usage.cacheReadTokens > 0 ||
            streamResult.usage.cacheWriteTokens > 0
          ) {
            hasUsage = true;
            this.lastUsageByThread.set(req.threadId, { ...streamResult.usage });
            cumulativeUsage.inputTokens += streamResult.usage.inputTokens;
            cumulativeUsage.outputTokens += streamResult.usage.outputTokens;
            cumulativeUsage.cacheReadTokens += streamResult.usage.cacheReadTokens;
            cumulativeUsage.cacheWriteTokens += streamResult.usage.cacheWriteTokens;
          }

          const { thinking, cleanText } = extractThinkingAndText(streamResult.rawText);
          const parsedToolCalls = streamResult.toolCalls.map((tc) => {
            let parsedArgs: Record<string, unknown> = {};
            try {
              const value = JSON.parse(tc.rawArguments || "{}");
              if (value && typeof value === "object") {
                parsedArgs = value as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
            return { id: tc.id, name: tc.name, arguments: parsedArgs };
          });

          if (isStaleWriteback()) {
            return finishWith("canceled", { replyText: null, error: "stale_run_superseded" });
          }

          const assistantParts = [
            ...(thinking ? [{ type: "thinking" as const, text: thinking }] : []),
            ...parsedToolCalls.map((call) => ({ type: "tool_call" as const, call })),
          ];
          const assistantMsg = this.cfg.db.appendMessage({
            threadId: req.threadId,
            runId,
            role: "assistant",
            content: {
              text: cleanText,
              ...(assistantParts.length ? { parts: assistantParts } : {}),
            },
            createdAt: this.clock.nowMs(),
          });
          this.cfg.onEvent?.({ type: "message.upsert", message: assistantMsg });

          if (parsedToolCalls.length === 0) {
            if (drainInjectedMessages() > 0 && turn + 1 < maxTurns) {
              continue;
            }
            finalReply = cleanText;
            return finishWith("completed", { replyText: finalReply });
          }

          for (const call of parsedToolCalls) {
            if (signal.aborted) return finishAborted(cleanText || null);
            toolCallCount += 1;
            const toolSpanId = createSpanId();
            const toolStartedAt = this.clock.nowMs();
            recordTrace({
              spanId: toolSpanId,
              parentSpanId: runSpanId,
              eventType: "tool.started",
              status: "running",
              summary: {
                toolName: call.name,
                toolCallId: call.id,
                args: call.arguments,
              },
              createdAt: toolStartedAt,
            });
            this.cfg.onEvent?.({
              type: "run.tool",
              runId,
              threadId: req.threadId,
              phase: "started",
              toolCallId: call.id,
              toolName: call.name,
            });

            let effectiveArgs: Record<string, unknown> = call.arguments;
            let blockedByHook: { reason: string; code: string } | null = null;
            for (const hook of lifecycleHooks) {
              if (!hook.beforeTool) continue;
              const decision = await hook.beforeTool({
                threadId: req.threadId,
                runId,
                toolName: call.name,
                args: effectiveArgs,
                workspacePath: req.workspacePath,
                policy: effectivePolicy,
              });
              if (!decision) continue;
              pushReminders(decision.injectReminders);
              if (decision.action === "rewrite") {
                effectiveArgs = decision.args;
              } else if (decision.action === "block") {
                blockedByHook = {
                  reason: decision.reason,
                  code: decision.code ?? "hook_blocked",
                };
                break;
              }
            }

            let res: ToolCallResult;
            if (blockedByHook) {
              blockedToolAttempts.push({ toolName: call.name, code: blockedByHook.code });
              res = {
                content: `BLOCKED (${blockedByHook.code}): ${blockedByHook.reason}`,
                isError: true,
                blockedCode: blockedByHook.code,
              };
            } else {
              const beforeTokens: unknown[] = [];
              for (const obs of observers) {
                beforeTokens.push(
                  obs.beforeTool
                    ? await obs.beforeTool({
                        toolName: call.name,
                        args: effectiveArgs,
                        workspacePath: req.workspacePath,
                        runId,
                      })
                    : undefined,
                );
              }

              const currentDepth = req.delegationDepth ?? 0;
              const mintSpawnTurn = req.mintSpawnTurn ?? this.cfg.mintSpawnTurn;
              const spawnTurn = mintSpawnTurn?.({
                callerPolicy: effectivePolicy,
                parentRunId: runId,
                parentSpanId: toolSpanId,
                traceId,
                parentDepth: currentDepth,
                parentSignal: signal,
                nursery,
              });
              const baseCtx: KernelToolContext = {
                db: threadTools(this.cfg.db, req.threadId),
                threadId: req.threadId,
                delegationDepth: currentDepth,
                runId,
                workspacePath: req.workspacePath,
                policy: effectivePolicy,
                signal,
                traceId,
                spanId: toolSpanId,
                ...(spawnTurn ? { spawnTurn } : {}),
                onThreadUpdated: (updatedThread) => {
                  this.cfg.onEvent?.({ type: "thread.upsert", thread: updatedThread });
                },
                onFileChanged: (rel) => {
                  changedFilesSet.add(rel);
                },
                onDecisionRequested: (card) => {
                  decisionCard = card;
                },
                onBlockedAttempt: (toolName, code) => {
                  blockedToolAttempts.push({ toolName, code });
                },
              };
              const meta = {
                threadId: req.threadId,
                runId,
                workspacePath: req.workspacePath,
                policy: effectivePolicy,
                delegationDepth: currentDepth,
                signal,
                traceId,
                spanId: toolSpanId,
              };
              let toolCtx: TContext = this.cfg.enhanceToolContext
                ? this.cfg.enhanceToolContext(baseCtx, meta)
                : (baseCtx as TContext);
              if (req.enhanceToolContext) {
                toolCtx = req.enhanceToolContext(toolCtx, meta) as TContext;
              }

              res = await this.toolRegistry.execute(toolCtx, call.name, effectiveArgs, breaker);

              for (const hook of lifecycleHooks) {
                if (!hook.afterTool) continue;
                const afterOutcome = await hook.afterTool({
                  threadId: req.threadId,
                  runId,
                  toolName: call.name,
                  args: effectiveArgs,
                  result: res,
                  workspacePath: req.workspacePath,
                  policy: effectivePolicy,
                });
                if (afterOutcome) {
                  pushReminders(afterOutcome.injectReminders);
                  if (afterOutcome.result) {
                    res = afterOutcome.result;
                    decisionCard = res.decisionCard ?? null;
                  }
                }
              }

              for (let i = 0; i < observers.length; i += 1) {
                const obs = observers[i];
                if (obs?.afterTool) {
                  await obs.afterTool({
                    toolName: call.name,
                    args: effectiveArgs,
                    result: res,
                    workspacePath: req.workspacePath,
                    runId,
                    beforeToken: beforeTokens[i],
                  });
                }
              }
            }

            const toolFinishedAt = this.clock.nowMs();
            const toolEventType: ExecutionEventType = res.blockedCode
              ? "tool.blocked"
              : res.isError
                ? "tool.failed"
                : "tool.completed";
            const toolStatus = res.blockedCode ? "blocked" : res.isError ? "failed" : "completed";
            const toolErrorCode = res.blockedCode ?? (res.isError ? "tool_error" : null);
            recordTrace({
              spanId: toolSpanId,
              parentSpanId: runSpanId,
              ...(res.decisionCard ? { decisionId: res.decisionCard.id } : {}),
              eventType: toolEventType,
              status: toolStatus,
              durationMs: Math.max(0, toolFinishedAt - toolStartedAt),
              ...(toolErrorCode ? { errorCode: toolErrorCode } : {}),
              summary: {
                toolName: call.name,
                toolCallId: call.id,
                isError: res.isError,
                ...(res.blockedCode ? { blockedCode: res.blockedCode } : {}),
              },
              createdAt: toolFinishedAt,
            });

            if (isStaleWriteback()) {
              return finishWith("canceled", {
                replyText: cleanText || null,
                error: "stale_run_superseded",
              });
            }

            let decisionRecord: DecisionRecord | null = null;
            let decisionNow = 0;
            if (res.decisionCard) {
              const decisionMeta: Record<string, unknown> = {
                ...(res.decisionCard.meta ?? {}),
                ...(typeof res.decisionCard.meta?.traceId === "string" ? {} : { traceId }),
                ...(typeof res.decisionCard.meta?.parentSpanId === "string"
                  ? {}
                  : { parentSpanId: toolSpanId }),
              };
              const enrichedCard: DecisionCard = {
                ...res.decisionCard,
                meta: decisionMeta,
              };
              decisionCard = enrichedCard;
              decisionNow = this.clock.nowMs();
              decisionRecord = {
                id: enrichedCard.id,
                runId,
                threadId: req.threadId,
                topicId: thread.topicId,
                owner: { kind: "run", id: runId },
                title: enrichedCard.title,
                blocks: enrichedCard.blocks,
                options: enrichedCard.options,
                ...(enrichedCard.allowFreeText !== undefined
                  ? { allowFreeText: enrichedCard.allowFreeText }
                  : {}),
                status: enrichedCard.status,
                expiresAt:
                  typeof enrichedCard.meta?.expiresAt === "number"
                    ? enrichedCard.meta.expiresAt
                    : null,
                ...(enrichedCard.resolution ? { resolution: enrichedCard.resolution } : {}),
                meta: decisionMeta,
                createdAt: decisionNow,
                updatedAt: decisionNow,
              };
            }
            const persistToolResult = () => {
              if (res.decisionCard && decisionRecord) {
                const persistedDecision = this.cfg.db.upsertDecision(decisionRecord);
                const emittedDecision = persistedDecision;
                this.cfg.db.afterCommit(() =>
                  this.cfg.onEvent?.({ type: "decision.upsert", decision: emittedDecision }),
                );
                recordTrace({
                  parentSpanId: toolSpanId,
                  decisionId: persistedDecision.id,
                  eventType: "decision.created",
                  status: persistedDecision.status,
                  summary: {
                    ownerKind: persistedDecision.owner.kind,
                    title: persistedDecision.title,
                  },
                  createdAt: decisionNow,
                });
              }

              const toolParts: MessagePart[] = [
                {
                  type: "tool_result",
                  toolCallId: call.id,
                  name: call.name,
                  content: res.content,
                  isError: res.isError,
                },
                ...(res.decisionCard
                  ? [
                      {
                        type: "decision_ref" as const,
                        decisionId: res.decisionCard.id,
                        title: res.decisionCard.title,
                        status: res.decisionCard.status,
                      },
                    ]
                  : []),
              ];

              const toolMsg = this.cfg.db.appendMessage({
                threadId: req.threadId,
                runId,
                role: "tool",
                content: {
                  parts: toolParts,
                },
                createdAt: this.clock.nowMs(),
              });
              this.cfg.db.afterCommit(() => {
                this.cfg.onEvent?.({ type: "message.upsert", message: toolMsg });
                this.cfg.onEvent?.({
                  type: "run.tool",
                  runId,
                  threadId: req.threadId,
                  phase: "finished",
                  toolCallId: call.id,
                  toolName: call.name,
                  isError: res.isError,
                });
              });

              if (res.decisionCard) {
                return finishWith("waiting_decision", { replyText: cleanText || null });
              }
              return null;
            };
            const parkedResult = res.decisionCard
              ? this.cfg.db.transaction(persistToolResult)
              : persistToolResult();
            if (parkedResult) return parkedResult;
          }
        }

        return finishWith("failed", {
          replyText: finalReply,
          failureCode: "max_turns",
          error: `Exceeded maxTurns (${maxTurns})`,
        });
      } catch (err) {
        if (signal.aborted) return finishAborted(finalReply);
        return finishWith("failed", {
          replyText: finalReply,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        nursery.abortAll();
        await nursery.settleAll();
        if (this.activeRuns.get(req.threadId) === runId) {
          this.activeRuns.delete(req.threadId);
          this.injectedQueues.delete(req.threadId);
        }
        cleanup();
        releaseSlot?.();
        for (const hook of lifecycleHooks) {
          if (!hook.afterTurn) continue;
          try {
            await hook.afterTurn({
              threadId: req.threadId,
              runId,
              workspacePath: req.workspacePath,
              policy: effectivePolicy,
              stopReason: finalStopReason,
              llmTurnCount,
              toolCallCount,
            });
          } catch {
            // Best-effort cleanup hook: never corrupt run completion or leave locks dirty.
          }
        }
      }
    });
  }
}

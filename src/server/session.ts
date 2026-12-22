import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type {
  DecisionCard,
  Message,
  MessageAttachmentRef,
  MessagePart,
  Run,
  RunPolicy,
  RunUsage,
  SseEvent,
} from "../shared/protocol.js";
import type { KernelDb } from "./db.js";
import { type Clock, createKeyedAsyncMutex, systemClock } from "./infra/timers.js";
import type { WebFetchDnsLookup, WebFetchFn } from "./infra/web-fetch-guard.js";
import { formatMemoryBlock, readMemorySnapshot } from "./memory.js";
import { activateSkill, type SkillScanOptions } from "./skills.js";
import {
  ErrorCircuitBreaker,
  type ExternalTapeResolver,
  executeToolCall,
  getOpenAiToolSchemas,
  type ScriptExecutionRecord,
  type WebSearchImpl,
} from "./tools.js";
import { computeWorkspaceTreeSha256, createSnapshot } from "./workspace.js";

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TURNS = 24;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 400;
const DEFAULT_COMPACT_CHAR_THRESHOLD = 48_000;
const DEFAULT_KEEP_RECENT_MESSAGES = 6;

const BASE_SYSTEM_PROMPT = [
  "You are an autonomous engineering agent operating inside an isolated workspace.",
  "Follow owner rules strictly. Do not attempt to modify RULES.md.",
  "Use provided tools carefully and report exact verified results.",
].join("\n");

export interface SessionConfig {
  readonly db: KernelDb;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly maxTokens?: number;
  readonly reasoningEffort?: string;
  readonly contextWindow?: number;
  readonly globalDataDir?: string | null;
  readonly skills?: SkillScanOptions;
  readonly clock?: Clock;
  readonly llmFetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly retryRandom?: () => number;
  readonly idleTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseMs?: number;
  readonly compactCharThreshold?: number;
  readonly externalTape?: ExternalTapeResolver;
  readonly webSearch?: WebSearchImpl;
  readonly webFetchImpl?: WebFetchFn;
  readonly webLookupImpl?: WebFetchDnsLookup;
  readonly onDelegateTask?: (input: {
    parentThreadId: string;
    parentPolicy: RunPolicy;
    workspacePath: string;
    delegationDepth: number;
    title: string;
    prompt: string;
    readOnly?: boolean;
    timeoutMs?: number;
    isolatedWorktree?: boolean;
    signal: AbortSignal;
  }) => Promise<{ content: string; isError: boolean }>;
  readonly onCompareCandidates?: (input: {
    parentThreadId: string;
    parentPolicy: RunPolicy;
    workspacePath: string;
    delegationDepth: number;
    title: string;
    candidates: Array<{ id: string; label: string; prompt: string }>;
    verifyCommand?: string[];
    timeoutMs?: number;
    signal: AbortSignal;
  }) => Promise<{ content: string; isError: boolean; decisionCard?: DecisionCard }>;
  readonly onEvent?: (event: SseEvent) => void;
}

export interface RunTurnRequest {
  readonly threadId: string;
  readonly workspacePath: string;
  readonly inputText: string;
  readonly attachments?: MessageAttachmentRef[];
  readonly runId?: string;
  readonly policy?: RunPolicy;
  readonly signal?: AbortSignal;
  readonly takeCheckpoint?: boolean;
  readonly delegationDepth?: number;
}

export interface RunTurnResult {
  readonly run: Run;
  readonly replyText: string | null;
  readonly failureCode: null | "timeout" | "context_overflow" | "max_turns" | "aborted" | "error";
  readonly stopReason: "stop" | "aborted" | "error";
  readonly livenessReason: string | null;
  readonly systemPromptHash: string;
  readonly changedFiles: string[];
  readonly blockedToolAttempts: Array<{ toolName: string; code: string }>;
  readonly scriptRecords: ScriptExecutionRecord[];
  readonly llmTurnCount: number;
  readonly toolCallCount: number;
  readonly verificationStatus: "passed" | "unverified" | null;
  readonly treeVerified: boolean | null;
  readonly verifiedTreeSha256: string | null;
  readonly decisionCard: DecisionCard | null;
}

interface FrozenThreadPrefix {
  readonly systemPrompt: string;
  readonly systemPromptHash: string;
  readonly memoryFingerprint: string;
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

function isVerificationCommand(command: string, args: readonly string[]): boolean {
  const joined = [command, ...args].join(" ").toLowerCase();
  if (/arch-check|biome|prettier|format/.test(joined)) return false;
  return /--test|\bvitest\b|\bjest\b|\bpytest\b|\btsc\b|test\.mjs|typecheck/.test(joined);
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

const MAX_SINGLE_MESSAGE_CHARS = 32_000;

function truncateOversizedContent(text: string): string {
  if (text.length <= MAX_SINGLE_MESSAGE_CHARS) return text;
  const head = text.slice(0, MAX_SINGLE_MESSAGE_CHARS - 120);
  return `${head}\n... [message truncated: ${text.length} chars]`;
}

/**
 * Slides a candidate compaction cutoff index so that the retained tail NEVER starts
 * with an orphaned `tool` message and the compacted prefix never leaves a dangling
 * `assistant(tool_calls)` without its matching `tool` results.
 */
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

function loadAttachmentDataUrl(
  workspacePath: string | undefined,
  att: MessageAttachmentRef,
): string | null {
  if (!workspacePath) return null;
  const fileName = path.basename(att.relPath);
  if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) return null;
  const attachDir = path.join(path.resolve(workspacePath), ".desk", "attachments");
  const abs = path.join(attachDir, fileName);
  if (!existsSync(abs)) return null;
  try {
    const dirReal = realpathSync.native(attachDir);
    const absReal = realpathSync.native(abs);
    const rel = path.relative(dirReal, absReal);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    const base64 = readFileSync(absReal).toString("base64");
    return `data:${att.mimeType};base64,${base64}`;
  } catch {
    return null;
  }
}

function dbMessagesToOpenAi(messages: readonly Message[], workspacePath?: string): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      const text = truncateOversizedContent(msg.content.text ?? "");
      const imageParts = (msg.content.parts ?? []).filter(
        (p): p is { type: "image"; attachment: MessageAttachmentRef } => p.type === "image",
      );
      if (imageParts.length > 0 && workspacePath) {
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

export class SessionEngine {
  private readonly clock: Clock;
  private readonly threadMutex = createKeyedAsyncMutex();
  private readonly frozenPrefixes = new Map<string, FrozenThreadPrefix>();
  private readonly toolsJson = getOpenAiToolSchemas();

  constructor(private readonly cfg: SessionConfig) {
    this.clock = cfg.clock ?? systemClock;
  }

  /**
   * Executes a critical section under the exact same per-thread mutex as `runTurn`.
   */
  runWithThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    return this.threadMutex.withLock(threadId, fn);
  }

  /**
   * Explicitly resets a thread's frozen system prefix (e.g., after user resets context).
   */
  resetThreadPrefix(threadId: string): void {
    this.frozenPrefixes.delete(threadId);
  }

  private getOrFreezePrefix(
    threadId: string,
    workspacePath: string,
  ): {
    prefix: FrozenThreadPrefix;
    memoryChangedSinceFreeze: boolean;
  } {
    const snap = readMemorySnapshot(workspacePath, this.cfg.globalDataDir ?? undefined);
    const existing = this.frozenPrefixes.get(threadId);
    if (existing) {
      return {
        prefix: existing,
        memoryChangedSinceFreeze: existing.memoryFingerprint !== snap.fingerprint,
      };
    }
    const memBlock = formatMemoryBlock(snap);
    const systemPrompt = memBlock ? `${BASE_SYSTEM_PROMPT}\n\n${memBlock}` : BASE_SYSTEM_PROMPT;
    const created: FrozenThreadPrefix = {
      systemPrompt,
      systemPromptHash: sha256Hex(systemPrompt),
      memoryFingerprint: snap.fingerprint,
    };
    this.frozenPrefixes.set(threadId, created);
    return { prefix: created, memoryChangedSinceFreeze: false };
  }

  private async streamSingleLlmTurn(params: {
    messages: OpenAiMessage[];
    signal: AbortSignal;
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
      resetWatchdog();
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          stream: true,
          max_tokens: this.cfg.maxTokens ?? 16_384,
          ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
          messages: params.messages,
          tools: this.toolsJson,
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
      let buffer = "";
      let rawText = "";
      let finishReason = "stop";
      const toolCallsMap = new Map<number, ParsedToolCall>();
      const usage: RunUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Any received bytes (including SSE `: keepalive` comments) prove upstream liveness.
        resetWatchdog();
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");

          if (!line || line.startsWith(":")) continue;
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          let chunk: Record<string, unknown>;
          try {
            chunk = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            // Incomplete / corrupt JSON chunk mid-stream; wait for EOF or next line
            continue;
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
        }
      }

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

  private async maybeCompactThread(threadId: string, opts?: { force?: boolean }): Promise<boolean> {
    const threshold = this.cfg.compactCharThreshold ?? DEFAULT_COMPACT_CHAR_THRESHOLD;
    const thread = this.cfg.db.getThread(threadId);
    if (!thread) return false;
    const active = this.cfg.db.listActiveMessages(threadId, {
      afterId: thread.compactedBeforeId ?? 0,
    });
    if (active.length === 0) return false;
    const totalChars = active.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0);
    const force = opts?.force === true;
    if (!force && (totalChars <= threshold || active.length <= DEFAULT_KEEP_RECENT_MESSAGES)) {
      return false;
    }

    const keepRecent = force ? Math.min(2, active.length - 1) : DEFAULT_KEEP_RECENT_MESSAGES;
    const rawCutoff = active.length - keepRecent;
    let cutoffIdx = findSafeCompactionCutoff(active, rawCutoff);

    // On forced compaction, if cutoff slid to 0 because of a tool pair or tiny history,
    // still compact up to the last message if there is >1 message, or summarize all history if needed.
    if (force && cutoffIdx <= 0) {
      cutoffIdx = active.length > 1 ? active.length - 1 : 1;
    }
    if (cutoffIdx <= 0) return false;

    const older = active.slice(0, cutoffIdx);
    const lastOlder = older[older.length - 1];
    if (!lastOlder) return false;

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
        }
      }
      return `- [${m.role}#${m.id}] ${chunks.join(" | ")}`;
    });
    const nextSummary = [
      thread.compactedSummary ?? "",
      `Compacted messages up to #${lastOlder.id}:`,
      ...digestLines,
    ]
      .filter(Boolean)
      .join("\n");

    this.cfg.db.updateThreadCompaction(threadId, nextSummary, lastOlder.id, this.clock.nowMs());
    return true;
  }

  async runTurn(req: RunTurnRequest): Promise<RunTurnResult> {
    return this.threadMutex.withLock(req.threadId, async () => {
      const now = this.clock.nowMs();
      const thread = this.cfg.db.getThread(req.threadId);
      if (!thread) {
        throw new Error(`Thread not found: ${req.threadId}`);
      }
      const mergedPolicy: RunPolicy = {
        ...thread.defaultPolicy,
        ...(req.policy ?? {}),
      };
      const runId = req.runId ?? `run_${randomUUID().slice(0, 12)}`;
      const maxTurns = mergedPolicy.maxTurns ?? DEFAULT_MAX_TURNS;
      const maxRetries = this.cfg.maxRetries ?? DEFAULT_MAX_RETRIES;
      const retryBaseMs = this.cfg.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;

      const { signal, didTimeout, cleanup } = createAbortSignalWithTimeout(
        this.clock,
        mergedPolicy.timeoutMs,
        req.signal,
      );

      let run: Run = {
        id: runId,
        threadId: req.threadId,
        status: "running",
        policy: mergedPolicy,
        decision: null,
        usage: null,
        error: null,
        startedAt: now,
        finishedAt: null,
      };
      this.cfg.db.insertRun(run);
      this.cfg.onEvent?.({ type: "run.upsert", run });

      const changedFilesSet = new Set<string>();
      const blockedToolAttempts: Array<{ toolName: string; code: string }> = [];
      const scriptRecords: ScriptExecutionRecord[] = [];
      const verifiedHashes = new Set<string>();
      let lastObservedTreeHash: string | null = null;
      let llmTurnCount = 0;
      let toolCallCount = 0;
      let decisionCard: DecisionCard | null = null;
      const breaker = new ErrorCircuitBreaker(3);

      const { prefix, memoryChangedSinceFreeze } = this.getOrFreezePrefix(
        req.threadId,
        req.workspacePath,
      );

      try {
        let checkpointRef: string | null = null;
        if (req.takeCheckpoint) {
          const snap = await createSnapshot(req.workspacePath, req.threadId, runId);
          checkpointRef = snap.ref;
        }

        const tailNotices: string[] = [];
        const slashMatch = /^\/([a-zA-Z0-9_-]+)(?:\s|$)/.exec(req.inputText.trim());
        if (slashMatch?.[1]) {
          const skillName = slashMatch[1];
          const loaded = activateSkill(skillName, {
            workspacePath: req.workspacePath,
            globalSkillsDir: this.cfg.skills?.globalSkillsDir ?? null,
            builtinSkillsDir: this.cfg.skills?.builtinSkillsDir ?? null,
          });
          if (loaded) {
            tailNotices.push(
              `[Activated skill: ${loaded.name} (${loaded.layer})]\n${loaded.content}`,
            );
          }
        }
        if (mergedPolicy.readOnly) {
          tailNotices.push(
            "[Policy notice: readOnly=true for this turn; mutating tools are blocked.]",
          );
        }
        if (memoryChangedSinceFreeze) {
          tailNotices.push(
            "[Memory notice: RULES.md or MEMORY.md changed since thread prefix was frozen.]",
          );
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
            failureCode: RunTurnResult["failureCode"];
            stopReason: RunTurnResult["stopReason"];
            livenessReason?: string | null;
            error?: string | null;
          },
        ): RunTurnResult => {
          const updated = this.cfg.db.updateRun(runId, {
            status,
            decision: decisionCard,
            usage: hasUsage ? cumulativeUsage : null,
            error: opts.error ?? null,
            finishedAt: this.clock.nowMs(),
          });
          if (updated) {
            run = updated;
            this.cfg.onEvent?.({ type: "run.upsert", run });
          }

          let verificationStatus: "passed" | "unverified" | null = null;
          let treeVerified: boolean | null = null;
          let verifiedTreeSha256: string | null = null;
          if (lastObservedTreeHash !== null && changedFilesSet.size > 0) {
            if (verifiedHashes.has(lastObservedTreeHash)) {
              verificationStatus = "passed";
              treeVerified = true;
              verifiedTreeSha256 = lastObservedTreeHash;
            } else {
              verificationStatus = "unverified";
              treeVerified = false;
            }
          }

          return {
            run,
            replyText: opts.replyText,
            failureCode: opts.failureCode,
            stopReason: opts.stopReason,
            livenessReason: opts.livenessReason ?? null,
            systemPromptHash: prefix.systemPromptHash,
            changedFiles: [...changedFilesSet],
            blockedToolAttempts,
            scriptRecords,
            llmTurnCount,
            toolCallCount,
            verificationStatus,
            treeVerified,
            verifiedTreeSha256,
            decisionCard,
          };
        };

        let finalReply: string | null = null;

        const buildWireMessages = (): OpenAiMessage[] => {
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
          msgs.push(...dbMessagesToOpenAi(activeMessages, req.workspacePath));
          return msgs;
        };

        for (let turn = 0; turn < maxTurns; turn += 1) {
          await this.maybeCompactThread(req.threadId);
          let wireMessages = buildWireMessages();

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
              signal,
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
              const compacted = await this.maybeCompactThread(req.threadId, { force: true });
              if (compacted) {
                this.cfg.onEvent?.({
                  type: "run.delta.reset",
                  runId,
                  threadId: req.threadId,
                });
                wireMessages = buildWireMessages();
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
                stopReason: "error",
                error: streamResult.message,
              });
            }
            if (streamResult?.code === "aborted") {
              if (didTimeout()) {
                return finishWith("failed", {
                  replyText: null,
                  failureCode: "timeout",
                  stopReason: "aborted",
                  livenessReason: "policy_timeout",
                  error: "policy_timeout",
                });
              }
              return finishWith("canceled", {
                replyText: null,
                failureCode: "aborted",
                stopReason: "aborted",
                error: "aborted",
              });
            }
            return finishWith("failed", {
              replyText: null,
              failureCode: "error",
              stopReason: "error",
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
            finalReply = cleanText;
            return finishWith("completed", {
              replyText: finalReply,
              failureCode: null,
              stopReason: "stop",
            });
          }

          for (const call of parsedToolCalls) {
            if (signal.aborted) {
              if (didTimeout()) {
                return finishWith("failed", {
                  replyText: cleanText || null,
                  failureCode: "timeout",
                  stopReason: "aborted",
                  livenessReason: "policy_timeout",
                  error: "policy_timeout",
                });
              }
              return finishWith("canceled", {
                replyText: cleanText || null,
                failureCode: "aborted",
                stopReason: "aborted",
                error: "aborted",
              });
            }
            toolCallCount += 1;
            this.cfg.onEvent?.({
              type: "run.tool",
              runId,
              threadId: req.threadId,
              phase: "started",
              toolCallId: call.id,
              toolName: call.name,
            });
            const preExecTree =
              call.name === "run_project_script"
                ? await computeWorkspaceTreeSha256(req.workspacePath)
                : null;
            const currentDepth = req.delegationDepth ?? 0;
            const res = await executeToolCall(
              {
                db: this.cfg.db,
                threadId: req.threadId,
                runId,
                workspacePath: req.workspacePath,
                globalDataDir: this.cfg.globalDataDir ?? null,
                policy: mergedPolicy,
                signal,
                skills: this.cfg.skills ?? { workspacePath: req.workspacePath },
                delegationDepth: currentDepth,
                ...(this.cfg.externalTape ? { externalTape: this.cfg.externalTape } : {}),
                ...(this.cfg.webSearch ? { webSearch: this.cfg.webSearch } : {}),
                ...(this.cfg.webFetchImpl ? { webFetchImpl: this.cfg.webFetchImpl } : {}),
                ...(this.cfg.webLookupImpl ? { webLookupImpl: this.cfg.webLookupImpl } : {}),
                onThreadUpdated: (updatedThread) => {
                  this.cfg.onEvent?.({ type: "thread.upsert", thread: updatedThread });
                },
                ...(this.cfg.onDelegateTask
                  ? {
                      onDelegateTask: (input) =>
                        this.cfg.onDelegateTask!({
                          ...input,
                          parentThreadId: req.threadId,
                          parentPolicy: mergedPolicy,
                          workspacePath: req.workspacePath,
                          delegationDepth: currentDepth + 1,
                          signal,
                        }),
                    }
                  : {}),
                ...(this.cfg.onCompareCandidates
                  ? {
                      onCompareCandidates: (input) =>
                        this.cfg.onCompareCandidates!({
                          ...input,
                          parentThreadId: req.threadId,
                          parentPolicy: mergedPolicy,
                          workspacePath: req.workspacePath,
                          delegationDepth: currentDepth + 1,
                          signal,
                        }),
                    }
                  : {}),
                onFileChanged: (rel) => {
                  changedFilesSet.add(rel);
                },
                onScriptExecuted: (rec) => {
                  scriptRecords.push(rec);
                  const postHash = rec.result.postExecTreeSha256 ?? null;
                  if (postHash) {
                    lastObservedTreeHash = postHash;
                    if (preExecTree && preExecTree !== postHash) {
                      // Self-formatting or script side-effect invalidated previous hashes
                      verifiedHashes.clear();
                    }
                    if (rec.result.ok && isVerificationCommand(rec.command, rec.args)) {
                      verifiedHashes.add(postHash);
                    }
                  }
                },
                onDecisionRequested: (card) => {
                  decisionCard = card;
                },
                onBlockedAttempt: (toolName, code) => {
                  blockedToolAttempts.push({ toolName, code });
                },
              },
              call.name,
              call.arguments,
              breaker,
            );

            const toolMsg = this.cfg.db.appendMessage({
              threadId: req.threadId,
              runId,
              role: "tool",
              content: {
                parts: [
                  {
                    type: "tool_result",
                    toolCallId: call.id,
                    name: call.name,
                    content: res.content,
                    isError: res.isError,
                  },
                ],
              },
              createdAt: this.clock.nowMs(),
            });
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

            if (res.decisionCard) {
              return finishWith("waiting_decision", {
                replyText: cleanText || null,
                failureCode: null,
                stopReason: "stop",
              });
            }
          }
        }

        return finishWith("failed", {
          replyText: finalReply,
          failureCode: "max_turns",
          stopReason: "error",
          error: `Exceeded maxTurns (${maxTurns})`,
        });
      } finally {
        cleanup();
      }
    });
  }
}

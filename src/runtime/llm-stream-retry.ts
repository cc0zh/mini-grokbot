import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import { startUnrefTimer } from "../contracts/timers.js";

export const DEFAULT_LLM_STREAM_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 400;
const SECOND_RETRY_MULTIPLIER = 2.5;
const DEFAULT_MAX_DELAY_MS = 4_000;
const DEFAULT_JITTER_RATIO = 0.15;

export interface LlmStreamRetryPolicy {
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly jitterRatio?: number | undefined;
  readonly random?: (() => number) | undefined;
}

const PERMANENT_LLM_ERROR_RE =
  /(?:^(?:error:\s*)?(?:400|401|403|404|422)\b|\b(?:http[\s/]*|status(?:\s*code)?\s*[:=]?\s*)(?:400|401|403|404|422)\b|\b(?:400|401|403|404|422)\s+(?:status\s+code|bad\s+request|unauthorized|forbidden|not\s+found|unprocessable|circuit)|circuit[_\s-]*breaker|unauthorized|forbidden|invalid[_\s-]*api[_\s-]*key|authentication|model[_\s-]*not[_\s-]*found|endpoint[_\s-]*not[_\s-]*found|unprocessable|context[_\s-]*(?:length|window|limit|overflow)|maximum context|too many tokens|prompt is too long|request too large|insufficient_quota|billing[_\s-]*hard[_\s-]*limit|\baborted\b|\babort_err\b|user[_\s-]*cancell?ed)/i;

const TRANSIENT_LLM_STREAM_ERROR_RE =
  /(?:TRANSIENT_|^(?:error:\s*)?(?:408|429|500|502|503|504|52[0-9])\b|\b(?:http[\s/]*|status(?:\s*code)?\s*[:=]?\s*)(?:408|429|500|502|503|504|52[0-9])\b|\b(?:408|429|500|502|503|504|52[0-9])\s+(?:status\s+code|too\s+many|internal|bad\s+gateway|service\s+unavailable|gateway\s+timeout)|unexpected[_\s-]*eof|\beof\b|premature close|stream ended without|stream (?:disconnected|was interrupted|closed)|other side closed|\bterminated\b|socket hang up|connection (?:closed|reset|terminated|timed out|aborted)|econnreset|econnrefused|etimedout|epipe|enotfound|fetch failed|network error|bad gateway|service unavailable|gateway timeout|internal server error|temporarily unavailable|overloaded|rate[_\s-]*limit|too many requests|you can retry your request|try your request again|please retry your request)/i;

export function isTransientLlmStreamError(
  rawError: string | null | undefined,
  stopReason?: string | null,
): boolean {
  if (stopReason === "aborted") return false;
  const cleaned = (rawError ?? "").trim();
  if (!cleaned) return false;
  if (PERMANENT_LLM_ERROR_RE.test(cleaned)) return false;
  return TRANSIENT_LLM_STREAM_ERROR_RE.test(cleaned);
}

function resolveEnvInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function resolveLlmStreamRetryPolicyFromEnv(
  env: NodeJS.ProcessEnv | undefined,
): LlmStreamRetryPolicy | undefined {
  if (!env) return undefined;
  const maxRetries = resolveEnvInt(env.DESK_LLM_STREAM_MAX_RETRIES);
  const baseDelayMs = resolveEnvInt(env.DESK_LLM_RETRY_BASE_MS);
  if (maxRetries === undefined && baseDelayMs === undefined) return undefined;
  return {
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    ...(baseDelayMs !== undefined ? { baseDelayMs } : {}),
  };
}

export function computeLlmStreamRetryDelayMs(
  attemptIndex: number,
  policy?: LlmStreamRetryPolicy,
): number {
  const baseMs =
    policy?.baseDelayMs ??
    resolveEnvInt(process.env.DESK_LLM_RETRY_BASE_MS) ??
    DEFAULT_BASE_DELAY_MS;
  if (baseMs <= 0) return 0;
  const maxMs = Math.max(baseMs, policy?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const rawStep =
    attemptIndex <= 0 ? baseMs : Math.round(baseMs * SECOND_RETRY_MULTIPLIER ** attemptIndex);
  const clamped = Math.min(maxMs, rawStep);
  const jitter = Math.min(0.5, Math.max(0, policy?.jitterRatio ?? DEFAULT_JITTER_RATIO));
  if (jitter === 0) return clamped;
  const rng = policy?.random ?? Math.random;
  const factor = 1 - jitter + rng() * (2 * jitter);
  return Math.max(1, Math.round(clamped * factor));
}

function sleepAbortable(delayMs: number, signal: AbortSignal): Promise<"ok" | "aborted"> {
  if (signal.aborted) return Promise.resolve("aborted");
  if (delayMs <= 0) return Promise.resolve("ok");
  return new Promise((resolve) => {
    const onAbort = () => {
      timer.clear();
      resolve("aborted");
    };
    const timer = startUnrefTimer(() => {
      signal.removeEventListener("abort", onAbort);
      resolve("ok");
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function synthesizeErrorAssistantMessage(
  model: Model<Api>,
  errorMessage: string,
  aborted: boolean,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

async function consumeSingleAttempt(
  baseStreamFn: StreamFn,
  args: Parameters<StreamFn>,
  outer: AssistantMessageEventStream,
  forwardedStart: boolean,
  abortedCheck: () => boolean,
): Promise<
  | { readonly outcome: "done"; readonly forwardedStart: boolean }
  | {
      readonly outcome: "error";
      readonly forwardedStart: boolean;
      readonly reason: "aborted" | "error";
      readonly error: AssistantMessage;
    }
> {
  let didForwardStart = forwardedStart;
  try {
    const inner = await baseStreamFn(...args);
    for await (const evt of inner) {
      if (evt.type === "start") {
        if (!didForwardStart) {
          didForwardStart = true;
          outer.push(evt);
        }
      } else if (evt.type === "done") {
        outer.push(evt);
        return { outcome: "done", forwardedStart: didForwardStart };
      } else if (evt.type === "error") {
        return {
          outcome: "error",
          forwardedStart: didForwardStart,
          reason: evt.reason,
          error: evt.error,
        };
      } else {
        outer.push(evt);
      }
    }
    const finalMsg = await inner.result();
    if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
      return {
        outcome: "error",
        forwardedStart: didForwardStart,
        reason: finalMsg.stopReason === "aborted" ? "aborted" : "error",
        error: finalMsg,
      };
    }
    outer.push({
      type: "done",
      reason:
        finalMsg.stopReason === "length" || finalMsg.stopReason === "toolUse"
          ? finalMsg.stopReason
          : "stop",
      message: finalMsg,
    });
    return { outcome: "done", forwardedStart: didForwardStart };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAborted = abortedCheck() || (err instanceof Error && err.name === "AbortError");
    return {
      outcome: "error",
      forwardedStart: didForwardStart,
      reason: isAborted ? "aborted" : "error",
      error: synthesizeErrorAssistantMessage(args[0], msg, isAborted),
    };
  }
}

export function wrapStreamFnWithTransientRetry(
  baseStreamFn: StreamFn,
  options: {
    readonly signal: AbortSignal;
    readonly livenessCheck?: (() => boolean) | undefined;
    readonly policy?: LlmStreamRetryPolicy | undefined;
    readonly onRetryAttemptStart?:
      | ((info: {
          readonly attempt: number;
          readonly previousError: string;
          readonly delayMs: number;
        }) => void)
      | undefined;
  },
): StreamFn {
  const configuredMax =
    options.policy?.maxRetries ??
    resolveEnvInt(process.env.DESK_LLM_STREAM_MAX_RETRIES) ??
    DEFAULT_LLM_STREAM_MAX_RETRIES;
  const maxRetries = Math.min(5, Math.max(0, configuredMax));

  return (...args: Parameters<StreamFn>) => {
    const outer = createAssistantMessageEventStream();
    const isAbortedOrDead = () =>
      options.signal.aborted ||
      Boolean(args[2]?.signal?.aborted) ||
      (options.livenessCheck !== undefined && !options.livenessCheck());

    const driveRetries = async () => {
      let forwardedStart = false;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const res = await consumeSingleAttempt(
          baseStreamFn,
          args,
          outer,
          forwardedStart,
          isAbortedOrDead,
        );
        forwardedStart = res.forwardedStart;
        if (res.outcome === "done") {
          outer.end();
          return;
        }
        const errText = res.error.errorMessage ?? "";
        const canRetry =
          attempt < maxRetries &&
          res.reason !== "aborted" &&
          !isAbortedOrDead() &&
          isTransientLlmStreamError(errText, res.error.stopReason);
        if (!canRetry) {
          const finalReason = isAbortedOrDead() || res.reason === "aborted" ? "aborted" : "error";
          const finalErr =
            finalReason === "aborted" && res.error.stopReason !== "aborted"
              ? { ...res.error, stopReason: "aborted" as const }
              : res.error;
          outer.push({ type: "error", reason: finalReason, error: finalErr });
          outer.end();
          return;
        }
        const delayMs = computeLlmStreamRetryDelayMs(attempt, options.policy);
        const slept = await sleepAbortable(delayMs, options.signal);
        if (slept === "aborted" || isAbortedOrDead()) {
          outer.push({
            type: "error",
            reason: "aborted",
            error: { ...res.error, stopReason: "aborted" },
          });
          outer.end();
          return;
        }
        options.onRetryAttemptStart?.({
          attempt: attempt + 1,
          previousError: errText,
          delayMs,
        });
      }
    };

    driveRetries().catch((unexpected) => {
      const msg = unexpected instanceof Error ? unexpected.message : String(unexpected);
      outer.push({
        type: "error",
        reason: isAbortedOrDead() ? "aborted" : "error",
        error: synthesizeErrorAssistantMessage(args[0], msg, isAbortedOrDead()),
      });
      outer.end();
    });

    return outer;
  };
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

export interface TurnThinkSplitter {
  resetTurn(): void;
  resetFailedAttempt(): void;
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
  onThinkingDelta?: ((delta: string, meta?: { readonly reset?: boolean }) => void) | undefined;
}): TurnThinkSplitter {
  let phase: "detect_open" | "in_think" | "body" = "detect_open";
  let buf = "";
  let turnBody = "";
  let turnThinking = "";
  let hasEmittedBodyInPriorTurn = false;
  let emittedBodyInCurrentTurn = false;
  let emittedThinkingInCurrentTurn = false;
  let pendingThinkingReset = false;
  const allTurnThinkings: string[] = [];
  let firstThinkAt: number | null = null;
  let lastThinkAt: number | null = null;

  const emitThink = (chunk: string) => {
    if (!chunk) return;
    const now = performance.now();
    if (firstThinkAt === null) firstThinkAt = now;
    lastThinkAt = now;
    turnThinking += chunk;
    const shouldReset = !emittedThinkingInCurrentTurn && pendingThinkingReset;
    emittedThinkingInCurrentTurn = true;
    if (shouldReset) {
      pendingThinkingReset = false;
      callbacks.onThinkingDelta?.(chunk, { reset: true });
      return;
    }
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
      emittedThinkingInCurrentTurn = false;
      pendingThinkingReset = false;
      phase = "detect_open";
      buf = "";
      turnBody = "";
      turnThinking = "";
    },
    resetFailedAttempt() {
      if (emittedBodyInCurrentTurn) {
        hasEmittedBodyInPriorTurn = true;
      }
      if (emittedThinkingInCurrentTurn) {
        pendingThinkingReset = true;
      }
      emittedBodyInCurrentTurn = false;
      emittedThinkingInCurrentTurn = false;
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

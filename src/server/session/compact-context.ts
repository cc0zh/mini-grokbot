import type { StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  normalizeContext,
} from "@earendil-works/pi-ai";
import type { Message as DisplayMessage } from "../../shared/session-protocol.js";
import { classifyLlmError } from "../infra/llm-stream-retry.js";
import type { Clock } from "../infra/timers.js";
import {
  COMPACTION_PROTOCOL,
  checkpointControl,
  parseSegmentCheckpoint,
  type SegmentCheckpoint,
  unavailableCheckpoint,
} from "./compaction-protocol.js";
import { type CompactionBudget, estimateProjected } from "./context-footprint.js";
import type { WorkingStateEntry } from "./working-state.js";

export type SharedFallback = "tool_call" | "empty_text" | "input_overflow";
export type CheckpointShape = "shared_prefix" | "isolated";
const efforts: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function reasoningEffort(
  value: string | undefined,
  fallback: ThinkingLevel = "off",
): ThinkingLevel {
  return efforts.find((e) => e === value?.trim()) ?? fallback;
}

export interface CheckpointRoute {
  readonly model: Model<Api>;
  readonly mainModel: string;
  readonly effort: ThinkingLevel;
  readonly mainEffort: ThinkingLevel;
  readonly sessionId: string;
  readonly stream: StreamFn;
}

interface GenerationInput {
  readonly route: CheckpointRoute;
  readonly messages: readonly Message[];
  readonly fixedLength: number;
  readonly covered: readonly DisplayMessage[];
  readonly ledger: readonly WorkingStateEntry[];
  readonly budget: CompactionBudget;
  readonly signal: AbortSignal;
  readonly clock: Clock;
  readonly onFallback: (reason: SharedFallback) => void;
}

export function canSharePrefix(route: CheckpointRoute) {
  return (
    route.mainModel === route.model.id &&
    efforts.indexOf(route.effort) >= efforts.indexOf(route.mainEffort)
  );
}

function buildRequest(shape: CheckpointShape, messages: readonly Message[], control: string) {
  const shared = shape === "shared_prefix";
  const text = shared ? `${COMPACTION_PROTOCOL}\n${control}` : control;
  const history = shared
    ? messages
    : messages.flatMap((m): Message[] => {
        if (m.role === "system") return [];
        if (m.role !== "assistant") return [m];
        const content = m.content.filter((block) => block.type !== "thinking");
        return content.length ? [{ ...m, content }] : [];
      });
  return normalizeContext({
    ...(!shared ? { systemPrompt: COMPACTION_PROTOCOL, tools: [] } : {}),
    messages: [...history, { role: "user", content: [{ type: "text", text }], timestamp: 0 }],
  });
}

type Answer =
  | { kind: "success"; checkpoint: SegmentCheckpoint }
  | { kind: SharedFallback | "invalid" | "unavailable" | "media_rejected" };

function providerFailure(message: string): Answer {
  const classification = classifyLlmError(message);
  if (classification === "context_overflow" || /\b413\b/u.test(message))
    return { kind: "input_overflow" };
  if (
    /too many images|image limit|invalid image|unsupported (?:image|media)|media count|image input.*not supported/iu.test(
      message,
    )
  )
    return { kind: "media_rejected" };
  // A refusal, invalid request or unrecognized provider error cannot authorize
  // replacing history with a deterministic handoff.
  if (/\b4(?!08|29)\d\d\b/u.test(message)) return { kind: "invalid" };
  return classification === "transient" ||
    /\b(?:408|429|5\d\d|econn\w*|enet\w*|enotfound|etimedout|eai_again|offline|timeout|timed out|fetch failed|connection (?:error|refused|reset|closed)|network (?:error|unreachable)|socket hang up)\b/iu.test(
      message,
    )
    ? { kind: "unavailable" }
    : { kind: "invalid" };
}

function classifyResponse(message: AssistantMessage, covered: readonly DisplayMessage[]): Answer {
  if (classifyLlmError(message) === "context_overflow") return { kind: "input_overflow" };
  if (
    message.stopReason === "toolUse" ||
    message.content.some((block) => block.type === "toolCall")
  )
    return { kind: "tool_call" };
  if (message.stopReason === "error") return providerFailure(message.errorMessage ?? "");
  if (message.stopReason === "aborted") return { kind: "invalid" };
  const text = message.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
    .replace(/^(?:\s*<think>[\s\S]*?<\/think>\s*)+/iu, "")
    .trim();
  if (!text) return { kind: "empty_text" };
  const checkpoint = parseSegmentCheckpoint(
    text,
    covered.map((m) => m.id),
  );
  return checkpoint ? { kind: "success", checkpoint } : { kind: "invalid" };
}

async function request(
  input: GenerationInput,
  shape: CheckpointShape,
  control: string,
): Promise<Answer> {
  const { signal, route, clock } = input;
  signal.throwIfAborted();
  const context = buildRequest(shape, input.messages, control);
  const timeout = new AbortController();
  const timer = clock.timer(() => timeout.abort(), 60_000);
  const combined = AbortSignal.any([signal, timeout.signal]);
  const response = async () => {
    const stream = await route.stream(route.model, context, {
      signal: combined,
      ...(shape === "shared_prefix" ? { sessionId: route.sessionId } : {}),
      ...(route.effort === "off" ? {} : { reasoning: route.effort }),
      maxTokens: Math.min(route.model.maxTokens, Math.max(1024, input.budget.rebuildBudget)),
    });
    return stream.result();
  };
  let cancel: (() => void) | undefined;
  const abort = new Promise<never>((_, reject) => {
    cancel = () => reject(combined.reason);
    combined.addEventListener("abort", cancel, { once: true });
  });
  let answer: AssistantMessage;
  try {
    answer = await Promise.race([response(), abort]);
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.signal.aborted) return { kind: "unavailable" };
    const message = error instanceof Error ? error.message : String(error);
    return providerFailure(message);
  } finally {
    if (cancel) combined.removeEventListener("abort", cancel);
    timer.clear();
  }
  signal.throwIfAborted();
  if (timeout.signal.aborted) return { kind: "unavailable" };
  return classifyResponse(answer, input.covered);
}

// No Agent loop here. Tool calls in checkpoint output are never executed.
async function generate(input: GenerationInput, preview: number) {
  const control = checkpointControl(
    input.covered,
    input.ledger,
    Math.floor(input.budget.rebuildBudget * 0.4),
    preview,
  );
  const shape: CheckpointShape = canSharePrefix(input.route) ? "shared_prefix" : "isolated";
  let result = await request(input, shape, control);
  if (result.kind === "unavailable") result = await request(input, shape, control);
  if (
    shape === "shared_prefix" &&
    (result.kind === "tool_call" ||
      result.kind === "empty_text" ||
      result.kind === "input_overflow")
  ) {
    input.onFallback(result.kind);
    result = await request(input, "isolated", control);
    // Only one shape fallback. A single failed transport here has not exhausted
    // the provider retry budget, so continue the ladder without a local handoff.
    if (result.kind === "unavailable") return { kind: "retry_candidate" } as const;
  }
  return result;
}

export async function generateSegment(input: GenerationInput) {
  const result = await generate(input, 64);
  return result.kind === "success" ? result.checkpoint : null;
}

function stripToolBodies(messages: readonly Message[], max: number): Message[] {
  return messages.map((m) => {
    if (m.role !== "toolResult") return m;
    return {
      ...m,
      content: m.content.map((p) =>
        p.type !== "text" || p.text.length <= max + 12
          ? p
          : { ...p, text: `${p.text.slice(0, max)}…[工具输出已省略]` },
      ),
    };
  });
}

function stripMedia(messages: readonly Message[]): Message[] {
  return messages.map((m) => {
    if ((m.role !== "toolResult" && m.role !== "user") || typeof m.content === "string") return m;
    return {
      ...m,
      content: m.content.map((p) =>
        p.type === "image" ? { type: "text" as const, text: "[附件已省略]" } : p,
      ),
    };
  });
}

/** A running turn is never cut out of the transcript. If a completed tool round
 * alone fills the window, its model-visible copy can shrink after checkpointing.
 * Preserve every call ID, the matching result, and all user/steer text. */
export function reduceRunningTail(tail: readonly Message[]) {
  const reduced = stripMedia(stripToolBodies(tail, 512));
  return estimateProjected(reduced) < estimateProjected(tail) ? reduced : null;
}

// Remove a whole call/result group together. Preserve the first system message and
// the user's requests through the middle-deletion step, and the newest ask to the end.
function middleDeletion(messages: readonly Message[]) {
  return messages.filter(
    (msg) =>
      msg.role === "system" ||
      msg.role === "user" ||
      (msg.role === "assistant" && !msg.content.some((b) => b.type === "toolCall")),
  );
}

// Only a checkpoint candidate is shortened here. The live ask, raw messages and
// the ordinal table remain intact. Keep both ends of an oversized historical ask.
function minimalQuery(message: Extract<Message, { role: "user" }>, budget: CompactionBudget) {
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  const edge = Math.max(64, Math.min(1024, Math.floor(budget.providerInputLimit / 8)));
  if (text.length <= 2 * edge + 32) return message;
  const start = text.slice(0, edge).replace(/[\uD800-\uDBFF]$/u, "");
  const end = text.slice(-edge).replace(/^[\uDC00-\uDFFF]/u, "");
  return { ...message, content: `${start}\n…[中段已省略，可按消息引用读取原文]…\n${end}` };
}

function* candidates(input: GenerationInput, keep: number) {
  const fixed = input.messages.slice(0, input.fixedLength);
  let body = input.messages.slice(input.fixedLength);
  yield { messages: input.messages, keep, preview: 64, mediaFree: false };
  if (body.some((m) => m.role === "toolResult")) {
    if (
      body.some(
        (m) =>
          m.role === "toolResult" &&
          m.content.some((p) => p.type === "text" && p.text.length > 524),
      )
    ) {
      body = stripToolBodies(body, 512);
      yield {
        messages: [...fixed, ...body],
        keep: Math.floor(keep / 2),
        preview: 40,
        mediaFree: false,
      };
    }
    body = stripToolBodies(body, 0);
    yield {
      messages: [...fixed, ...body],
      keep: Math.floor(keep / 4),
      preview: 24,
      mediaFree: false,
    };
  }
  if (body.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image"))) {
    body = stripMedia(body);
    yield {
      messages: [...fixed, ...body],
      keep: Math.floor(keep / 8),
      preview: 16,
      mediaFree: true,
    };
  }
  const middle = middleDeletion(body);
  if (middle.length !== body.length) {
    yield { messages: [...fixed, ...middle], keep: 0, preview: 12, mediaFree: true };
  }
  const last = middle.findLast((m) => m.role === "user");
  if (last) {
    const minimal = minimalQuery(last, input.budget);
    if (minimal !== last || middle.length > 1)
      yield { messages: [...fixed, minimal], keep: 0, preview: 0, mediaFree: true };
  }
}

export async function compactContext(
  input: GenerationInput,
  keepRecentTokens: number,
  admit: (result: SegmentCheckpoint, keep: number) => "committed" | "rejected" | "conflict",
) {
  let mediaRejected = false;
  for (const candidate of candidates(input, keepRecentTokens)) {
    input.signal.throwIfAborted();
    if (mediaRejected && !candidate.mediaFree) continue;
    const result = await generate({ ...input, messages: candidate.messages }, candidate.preview);
    input.signal.throwIfAborted();
    if (result.kind === "media_rejected") mediaRejected = true;
    if (result.kind === "unavailable") {
      // Exhaustion of a transport, never size rejection or malformed output.
      return admit(unavailableCheckpoint(input.covered), 0);
    }
    if (result.kind !== "success") continue;
    // Shrink retained history locally before paying for a new generation.
    // Each rejected projection (including its ledger delta) is rolled back.
    for (const keep of new Set([candidate.keep, Math.floor(candidate.keep / 2), 0])) {
      const verdict = admit(result.checkpoint, keep);
      if (verdict !== "rejected") return verdict;
    }
  }
  return "rejected";
}

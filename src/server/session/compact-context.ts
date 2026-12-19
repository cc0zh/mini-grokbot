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
  SegmentCheckpointFormatError,
  unavailableCheckpoint,
} from "./compaction-protocol.js";
import { type CompactionBudget, estimateProjected } from "./context-footprint.js";
import {
  buildMiddleDeletionCandidate,
  hasMedia,
  minimalGenuineQuery,
  stripMedia,
  stripToolBodies,
} from "./history-reduction.js";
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
  try {
    return {
      kind: "success",
      checkpoint: parseSegmentCheckpoint(
        text,
        covered.map((m) => m.id),
        covered,
      ),
    };
  } catch (error) {
    if (error instanceof SegmentCheckpointFormatError) return { kind: "invalid" };
    throw error;
  }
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

type Stage = "h0" | "hall" | "hvideo" | "hmid" | "hmin";
interface Candidate {
  stage: Stage;
  messages: readonly Message[];
  preview: number;
  keep: number;
}

function controlFor(input: GenerationInput, stage: Stage, preview: number) {
  return `candidate=${stage}\n${checkpointControl(
    input.covered,
    input.ledger,
    Math.floor(input.budget.rebuildBudget * 0.4),
    preview,
    input.clock.nowMs(),
  )}`;
}

// A transport retry is local to the candidate. Switching the request shape
// does not replenish it and never executes tools from checkpoint output.
async function generate(input: GenerationInput, stage: Stage, preview: number): Promise<Answer> {
  const control = controlFor(input, stage, preview);
  let shape: CheckpointShape = canSharePrefix(input.route) ? "shared_prefix" : "isolated";
  let retried = false;
  for (;;) {
    const result = await request(input, shape, control);
    if (result.kind === "unavailable" && !retried) {
      retried = true;
      continue;
    }
    if (
      shape === "shared_prefix" &&
      (result.kind === "tool_call" ||
        result.kind === "empty_text" ||
        result.kind === "input_overflow")
    ) {
      input.onFallback(result.kind);
      shape = "isolated";
      continue;
    }
    return result;
  }
}

export function generateSegment(input: GenerationInput) {
  return generate(input, "h0", 64);
}
export type SegmentAnswer = Awaited<ReturnType<typeof generateSegment>>;

function* candidates(input: GenerationInput, keep: number): Generator<Candidate> {
  const fixed = input.messages.slice(0, input.fixedLength);
  const body = input.messages.slice(input.fixedLength);
  // h0 keeps the exact main request, including attachment/path descriptors.
  yield { stage: "h0", messages: input.messages, keep, preview: 64 };
  const hall = stripToolBodies(body);
  if (body.some((m) => m.role === "toolResult"))
    yield { stage: "hall", messages: [...fixed, ...hall], keep: Math.floor(keep / 2), preview: 40 };
  const hvideo = stripMedia(hall);
  if (hasMedia(hall))
    yield {
      stage: "hvideo",
      messages: [...fixed, ...hvideo],
      keep: Math.floor(keep / 4),
      preview: 24,
    };
  const shape = canSharePrefix(input.route) ? "shared_prefix" : "isolated";
  const control = controlFor(input, "hmid", 12);
  const middle = buildMiddleDeletionCandidate(
    hvideo,
    (trial) =>
      estimateProjected(buildRequest(shape, [...fixed, ...trial], control).messages) <=
      input.budget.providerInputLimit,
  );
  if (middle) yield { stage: "hmid", messages: [...fixed, ...middle], keep: 0, preview: 12 };
  const minimal = minimalGenuineQuery(input.covered, input.budget.providerInputLimit);
  if (minimal) yield { stage: "hmin", messages: [...fixed, minimal], keep: 0, preview: 0 };
}

export async function compactContext(
  input: GenerationInput,
  keepRecentTokens: number,
  admit: (result: SegmentCheckpoint, keep: number) => "committed" | "rejected" | "conflict",
  attempted?: SegmentAnswer,
) {
  let mediaRejected = false;
  for (const candidate of candidates(input, keepRecentTokens)) {
    input.signal.throwIfAborted();
    if (mediaRejected && candidate.stage === "hall") continue;
    const result =
      candidate.stage === "h0" && attempted
        ? attempted
        : await generate(
            { ...input, messages: candidate.messages },
            candidate.stage,
            candidate.preview,
          );
    input.signal.throwIfAborted();
    if (result.kind === "media_rejected") mediaRejected = true;
    if (result.kind === "unavailable") {
      return admit(unavailableCheckpoint(input.covered), 0);
    }
    if (result.kind !== "success") continue;
    for (const keep of new Set([candidate.keep, Math.floor(candidate.keep / 2), 0])) {
      const verdict = admit(result.checkpoint, keep);
      if (verdict !== "rejected") return verdict;
    }
  }
  return "rejected";
}

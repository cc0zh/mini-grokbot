import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { RawLlmUsage } from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS } from "../infra/model-config.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";

export const TOOL_RESULT_WATERMARK_BYTES = 256 * 1024;

export function resolveCompactionBudget(
  contextWindow: number = DEFAULT_CONTEXT_WINDOW,
  maxOutputTokens: number = DEFAULT_MAX_TOKENS,
  env: Readonly<Record<string, string | undefined>> = {},
) {
  const outputReserveTokens = Math.min(maxOutputTokens, Math.floor(contextWindow / 4));
  const effectiveWindow = contextWindow - outputReserveTokens;
  const hardLine = Math.floor((effectiveWindow * 95) / 100);
  const softLine =
    parsePositiveIntEnv(env.SESSION_ROLL_TOKENS) ?? Math.floor((effectiveWindow * 60) / 100);
  const rebuildBudget = Math.min(Math.floor(softLine / 5), 25000);
  const providerInputLimit = Math.min(
    effectiveWindow,
    parsePositiveIntEnv(env.OPENAI_INPUT_LIMIT) ?? effectiveWindow,
  );
  return {
    effectiveWindow,
    outputReserveTokens,
    softLine,
    hardLine,
    rebuildBudget,
    providerInputLimit,
  };
}

export type CompactionBudget = ReturnType<typeof resolveCompactionBudget>;

export function exceedsToolResultWatermark(messages: readonly Message[]) {
  let bytes = 0;
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    let first = true;
    for (const part of message.content) {
      if (part.type !== "text") continue;
      bytes += Buffer.byteLength(part.text) + Number(!first);
      first = false;
      if (bytes > TOOL_RESULT_WATERMARK_BYTES) return true;
    }
  }
  return false;
}

// Native Pi requests already include the system prompt and tool declarations at index 0.
// Do not charge replay for timestamps, response metadata, tool details or billed reasoning.
function projection(message: Message) {
  switch (message.role) {
    case "system":
      return {
        role: message.role,
        content: message.content,
        tools: message.toolsAdded,
        sections: message.sections,
        removed: message.toolsRemoved,
      };
    case "assistant":
      return {
        role: message.role,
        content: message.content.filter((part) => part.type !== "thinking"),
      };
    case "toolResult":
      return {
        role: message.role,
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        content: message.content,
      };
    case "user":
      return { role: message.role, content: message.content };
  }
}

export function estimateProjected(messages: readonly Message[]): number {
  let tokens = 0;
  for (const msg of messages) {
    const projected = projection(msg);
    const content = projected.content;
    if (typeof content === "string") {
      tokens += estimateTextTokens(content);
    } else {
      for (const part of content) {
        if (part.type === "image") tokens += 1024;
        else tokens += estimateTextTokens(part.type === "text" ? part.text : JSON.stringify(part));
      }
    }
    if (msg.role === "system") {
      if (msg.toolsAdded?.length) tokens += estimateTextTokens(JSON.stringify(msg.toolsAdded));
      if (msg.sections) tokens += estimateTextTokens(JSON.stringify(msg.sections));
    }
    if (msg.role === "toolResult") tokens += estimateTextTokens(msg.toolCallId + msg.toolName);
    tokens += 6;
  }
  return tokens;
}

export interface AnchorScope {
  readonly threadId: string;
  readonly model: string;
  readonly runEpoch: number;
}

interface Anchor extends AnchorScope {
  readonly systemToolsSha256: string;
  readonly prefixDigest: string;
  readonly promptLength: number;
  readonly anchoredPromptTokens: number;
}

function fingerprint(messages: readonly Message[]) {
  const hash = createHash("sha256");
  for (const m of messages) hash.update(JSON.stringify(projection(m))).update("\n");
  return hash.digest("hex");
}

export function systemToolsSha256(messages: readonly Message[]) {
  return fingerprint(messages.filter((m) => m.role === "system"));
}

export class ProviderUsageAnchors {
  private readonly byThread = new Map<string, Anchor>();

  record(scope: AnchorScope, prompt: readonly Message[], usage: RawLlmUsage) {
    const input = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
    const anchoredPromptTokens = input.reduce((sum, n) => sum + n, 0);
    if (
      !input.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isSafeInteger(anchoredPromptTokens) ||
      anchoredPromptTokens <= 0
    )
      return;
    this.byThread.delete(scope.threadId);
    this.byThread.set(scope.threadId, {
      threadId: scope.threadId,
      model: scope.model,
      runEpoch: scope.runEpoch,
      systemToolsSha256: systemToolsSha256(prompt),
      prefixDigest: fingerprint(prompt),
      promptLength: prompt.length,
      anchoredPromptTokens,
    });
    const oldest = this.byThread.keys().next();
    if (this.byThread.size > 512 && !oldest.done) this.byThread.delete(oldest.value);
  }

  invalidate(threadId: string) {
    this.byThread.delete(threadId);
  }

  resolve(scope: AnchorScope, messages: readonly Message[]) {
    const value = this.byThread.get(scope.threadId);
    if (
      !value ||
      value.model !== scope.model ||
      value.runEpoch !== scope.runEpoch ||
      messages.length < value.promptLength ||
      value.systemToolsSha256 !== systemToolsSha256(messages) ||
      value.prefixDigest !== fingerprint(messages.slice(0, value.promptLength))
    )
      return undefined;
    return value;
  }
}

function serializedBytes(messages: readonly Message[]) {
  return Buffer.byteLength(JSON.stringify({ messages: messages.map(projection) }));
}

function measureLocal(messages: readonly Message[]) {
  return {
    source: "local_estimate" as const,
    inputTokens: estimateProjected(messages),
    serializedBytes: serializedBytes(messages),
  };
}

export function measureContextFootprint(
  scope: AnchorScope,
  messages: readonly Message[],
  anchors: ProviderUsageAnchors,
) {
  const anchor = anchors.resolve(scope, messages);
  if (!anchor) return measureLocal(messages);
  const estimatedSuffixTokens = estimateProjected(messages.slice(anchor.promptLength));
  return {
    source: "provider_anchor" as const,
    inputTokens: anchor.anchoredPromptTokens + estimatedSuffixTokens,
    serializedBytes: serializedBytes(messages),
    anchoredPromptTokens: anchor.anchoredPromptTokens,
    estimatedSuffixTokens,
  };
}

export function measurePair(before: readonly Message[], after: readonly Message[]) {
  return { before: measureLocal(before), after: measureLocal(after) };
}

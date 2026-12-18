import { randomUUID } from "node:crypto";
import type {
  MemoryCompactionDistillRequest,
  MemoryCompactionDistillResult,
} from "../memory/memory-compaction.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
} from "./session-types.js";

const NOOP_DISTILL_RESULT: MemoryCompactionDistillResult = Object.freeze({
  ok: true,
  rawText: '{"noop":true,"candidates":[]}',
  noop: true,
  candidates: [],
});

export interface WireMsg {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
}

export interface WireReq {
  readonly tools?: ReadonlyArray<{
    type?: string;
    name?: string;
    function?: {
      name?: string;
      parameters?: { properties?: Record<string, unknown> };
    };
  }>;
  readonly messages?: readonly WireMsg[];
}

export function readWireMsgText(msg: WireMsg | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((p) =>
        typeof p === "object" && p && "text" in p
          ? String((p as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return String(msg.content ?? "");
}

export function decodePromptEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function extractLastUserRaw(messages: readonly WireMsg[]): string {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readWireMsgText(m).includes("<steer>"),
  );
  return idx >= 0 ? readWireMsgText(messages[idx]) : "";
}

export function extractLastUserDecoded(messages: readonly WireMsg[]): string {
  const raw = extractLastUserRaw(messages);
  const histIdx = raw.lastIndexOf("</history>");
  const tail = histIdx >= 0 ? raw.slice(histIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

export function getCurrentTurnToolMessages(messages: readonly WireMsg[]): WireMsg[] {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readWireMsgText(m).includes("<steer>"),
  );
  return (idx >= 0 ? messages.slice(idx + 1) : messages).filter((m) => m.role === "tool");
}

export function makeSseChunksResponse(
  chunks: ReadonlyArray<{
    readonly delta?: Record<string, unknown>;
    readonly finishReason?: string | null;
  }>,
  model = "fixture-sse-model",
): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const body = `${chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: c.delta ?? {}, finish_reason: c.finishReason ?? null }],
        })}\n\n`,
    )
    .join("")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

export function sseText(text: string, model?: string): Response {
  return makeSseChunksResponse(
    [
      { delta: { role: "assistant" } },
      { delta: { content: text } },
      { delta: {}, finishReason: "stop" },
    ],
    model,
  );
}

export function sseTools(
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
  model?: string,
): Response {
  return makeSseChunksResponse(
    [
      { delta: { role: "assistant" } },
      {
        delta: {
          tool_calls: calls.map((c, index) => ({
            index,
            id: `call_${index}_${randomUUID().slice(0, 8)}`,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
      },
      { delta: {}, finishReason: "tool_calls" },
    ],
    model,
  );
}

export function sseToolCall(name: string, args: Record<string, unknown>, model?: string): Response {
  return sseTools([{ name, args }], model);
}

export function makeCompletedTurnResult(
  text = "ok",
  extraEvidence?: Partial<AgentTurnExecutionResult["evidence"]>,
): AgentTurnExecutionResult {
  return {
    status: "completed",
    finalTurnText: text,
    lastAnyTurnText: text,
    stopReason: "stop",
    errorMessage: null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: {
      dispatchedWorkers: [],
      changedFiles: [],
      verificationNotes: [],
      askRequest: null,
      ...extraEvidence,
    },
  };
}

export function createInertTurnDriver(options?: {
  readonly paidLlmCallCount?: number;
  readonly distillTopicMemory?: (
    request: MemoryCompactionDistillRequest,
  ) => Promise<MemoryCompactionDistillResult>;
}): AgentTurnDriver {
  return {
    getPaidLlmCallCount: () => options?.paidLlmCallCount ?? 0,
    distillTopicMemory: options?.distillTopicMemory ?? (async () => NOOP_DISTILL_RESULT),
    executeTurn: async () => makeCompletedTurnResult("ok"),
  };
}

export interface ControlledPendingTurn {
  readonly request: AgentTurnExecutionRequest;
  readonly resolve: (result: AgentTurnExecutionResult) => void;
  readonly reject: (err: unknown) => void;
}

export function createControlledTurnDriver() {
  const byRunId = new Map<string, ControlledPendingTurn>();
  const ordered: ControlledPendingTurn[] = [];
  const driver: AgentTurnDriver = {
    getPaidLlmCallCount: () => ordered.length,
    distillTopicMemory: async () => NOOP_DISTILL_RESULT,
    executeTurn: (request) =>
      new Promise<AgentTurnExecutionResult>((resolve, reject) => {
        const entry: ControlledPendingTurn = { request, resolve, reject };
        byRunId.set(request.runId, entry);
        ordered.push(entry);
      }),
  };
  return { driver, byRunId, ordered };
}

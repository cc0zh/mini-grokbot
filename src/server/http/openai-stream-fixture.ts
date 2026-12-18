import { randomUUID } from "node:crypto";
import { expect, onTestFinished } from "vitest";

export interface WireMessage {
  role: string;
  readonly tool_calls?: readonly unknown[];
  content?: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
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
  readonly messages?: readonly WireMessage[];
}

export function readWireMsgText(msg: WireMessage | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content?.map((part) => part.text ?? "").join("") ?? "";
}

function decodePromptEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function lastUserIndex(messages: readonly WireMessage[]) {
  return messages.findLastIndex(
    (m) => m.role === "user" && !readWireMsgText(m).includes("<steer>"),
  );
}

export function extractLastUserRaw(messages: readonly WireMessage[]): string {
  const idx = lastUserIndex(messages);
  return idx >= 0 ? readWireMsgText(messages[idx]) : "";
}

export function extractLastUserDecoded(messages: readonly WireMessage[]): string {
  const raw = extractLastUserRaw(messages);
  const histIdx = raw.lastIndexOf("</history>");
  const tail = histIdx >= 0 ? raw.slice(histIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

export function getCurrentTurnToolMessages(messages: readonly WireMessage[]): WireMessage[] {
  const idx = lastUserIndex(messages);
  return (idx >= 0 ? messages.slice(idx + 1) : messages).filter((m) => m.role === "tool");
}

export function messageText(messages: WireMessage[]) {
  return messages.map(readWireMsgText).join("\n");
}

interface ChatRequest {
  headers: Headers;
  model: string;
  stream: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  tools?: Array<{ type: string; function: { name: string } }>;
  messages: WireMessage[];
}

type Reply = (model: string) => Response;

/** Script only the upstream HTTP boundary. A discovery request or an extra turn must fail the test. */
export function serveCompletions(...replies: Reply[]) {
  const env = {
    AI_MODE: "live",
    OPENAI_BASE_URL: "http://inproc-openai-compat.local/v1",
    OPENAI_API_KEY: "offline-bearer-credential",
  };
  const requests: ChatRequest[] = [];
  const unexpected: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const reply = replies[requests.length];
    if (!reply || req.method !== "POST" || req.url !== `${env.OPENAI_BASE_URL}/chat/completions`) {
      unexpected.push(`${req.method} ${req.url}`);
      return new Response("Unexpected request", { status: 400 });
    }
    const body = (await req.json()) as Omit<ChatRequest, "headers">;
    requests.push({ ...body, headers: req.headers });
    return reply(body.model);
  };
  onTestFinished(() => {
    globalThis.fetch = original;
    expect(unexpected).toEqual([]);
    expect(requests).toHaveLength(replies.length);
  });
  return { env, requests };
}

type FinishReason = "tool_calls" | "content_filter" | "stop";

/** Encode a single completion, including streams paced by a virtual clock or a real HTTP socket. */
export function createCompletionEncoder(model = "fixture-sse-model") {
  const id = `chatcmpl-${randomUUID()}`;
  const encoder = new TextEncoder();
  return (
    delta: Record<string, unknown>,
    finishReason: FinishReason | null = null,
    usage?: Record<string, unknown>,
  ) => {
    const chunk = {
      id,
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      usage,
    };
    return encoder.encode(
      `data: ${JSON.stringify(chunk)}\n\n${finishReason ? "data: [DONE]\n\n" : ""}`,
    );
  };
}

export function streamDeltas(
  deltas: Record<string, unknown>[],
  options: {
    finishReason?: FinishReason;
    chunkBytes?: number;
    usage?: Record<string, unknown>;
  } = {},
): Reply {
  return (model) => {
    const frame = createCompletionEncoder(model);
    const bytes = Buffer.concat([
      frame({ role: "assistant" }),
      ...deltas.map((delta) => frame(delta)),
      frame({}, options.finishReason ?? "stop", options.usage),
    ]);
    const size = options.chunkBytes ?? 64;
    if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("invalid SSE chunk size");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size)
          controller.enqueue(bytes.subarray(i, i + size));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  };
}

export function sseText(content: string, model = "fixture-sse-model"): Response {
  return streamDeltas([{ content }])(model);
}

export function sseTools(
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
  model = "fixture-sse-model",
): Response {
  const tool_calls = calls.map(({ name, args }, index) => ({
    index,
    id: `call_${index}_${randomUUID().slice(0, 8)}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }));
  return streamDeltas([{ tool_calls }], { finishReason: "tool_calls" })(model);
}

export function sseToolCall(name: string, args: Record<string, unknown>, model?: string): Response {
  return sseTools([{ name, args }], model);
}

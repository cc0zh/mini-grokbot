import { randomUUID } from "node:crypto";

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
      description?: string;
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

/** Decode the actual provider wire request, including retries and tool results. */
export function modelTransport(
  reply: (turn: {
    request: Request;
    body: WireReq;
    secretary: boolean;
    messages: readonly WireMessage[];
    user: string;
    results: WireMessage[];
  }) => Response | Promise<Response>,
): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const body = (await request.json()) as WireReq;
    const messages = body.messages ?? [];
    return reply({
      request,
      body,
      secretary: request.headers.get("x-magpie-session") === "desk:secretary",
      messages,
      user: extractLastUserRaw(messages),
      results: getCurrentTurnToolMessages(messages),
    });
  };
}

type Reply = (model: string) => Response;

type FinishReason = "tool_calls" | "content_filter" | "length" | "stop";

/** Encode a single completion, including streams paced by a virtual clock or a real HTTP socket. */
export function createCompletionEncoder(
  model = "fixture-sse-model",
  id = `chatcmpl-${randomUUID()}`,
) {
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

export function checkpointText(
  summary: string,
  ledger: readonly unknown[] = [],
  media: readonly unknown[] = [],
  hints = "按 #1 查原文",
): string {
  return [
    "## 目标与当前话题",
    summary,
    "## 进行中的事与下一步",
    "无",
    "## 刚完成的事",
    "无",
    "## 等待中的事",
    "无",
    "## 检索线索",
    hints,
    "<ledger>",
    ...ledger.map((op) => JSON.stringify(op)),
    "</ledger>",
    "<media>",
    ...media.map((op) => JSON.stringify(op)),
    "</media>",
  ].join("\n");
}

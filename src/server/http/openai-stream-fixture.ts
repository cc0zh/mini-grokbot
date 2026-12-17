import { randomUUID } from "node:crypto";
import { expect, onTestFinished } from "vitest";

export interface WireMessage {
  role: string;
  content?: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
}

export function messageText(messages: WireMessage[]) {
  return messages
    .flatMap(({ content }) => (Array.isArray(content) ? content.map((part) => part.text) : content))
    .join("\n");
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

export function streamDeltas(
  deltas: Record<string, unknown>[],
  options: {
    finishReason?: "tool_calls";
    chunkBytes?: number;
    usage?: Record<string, unknown>;
  } = {},
): Reply {
  return (model) => {
    const id = `chatcmpl-${randomUUID()}`;
    const frames = [{ role: "assistant" }, ...deltas, {}].map((delta, i) => {
      const last = i === deltas.length + 1;
      const chunk = {
        id,
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [
          { index: 0, delta, finish_reason: last ? (options.finishReason ?? "stop") : null },
        ],
        usage: last ? options.usage : undefined,
      };
      return `data: ${JSON.stringify(chunk)}\n\n`;
    });
    const bytes = new TextEncoder().encode(`${frames.join("")}data: [DONE]\n\n`);
    const size = options.chunkBytes ?? 64;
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

export function toolCalls(name: string, ...args: Record<string, unknown>[]): Reply {
  const calls = args.map((input, index) => ({
    index,
    id: `call_${randomUUID()}`,
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
  }));
  return streamDeltas([{ tool_calls: calls }], { finishReason: "tool_calls" });
}

export function textReply(content: string): Reply {
  return streamDeltas([{ content }]);
}

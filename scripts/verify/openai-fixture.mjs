import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

export const FIXTURE_MODEL = "local-test-model";
export const FIXTURE_API_KEY = "local-loopback-key";

function decodePromptEntities(text) {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function extractLastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return "";
  const raw = Array.isArray(lastUser.content)
    ? lastUser.content
        .map((part) => (part && typeof part.text === "string" ? part.text : ""))
        .join("")
    : typeof lastUser.content === "string"
      ? lastUser.content
      : String(lastUser.content ?? "");
  const historyIdx = raw.lastIndexOf("</history>");
  const tail = historyIdx >= 0 ? raw.slice(historyIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

export function extractTopicWorkerId(body, topicId) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return undefined;
  const raw = Array.isArray(lastUser.content)
    ? lastUser.content
        .map((part) => (part && typeof part.text === "string" ? part.text : ""))
        .join("")
    : typeof lastUser.content === "string"
      ? lastUser.content
      : String(lastUser.content ?? "");
  const topicStart = raw.indexOf(`<topic id="${topicId}"`);
  if (topicStart < 0) return undefined;
  const topicEnd = raw.indexOf("</topic>", topicStart);
  const block = topicEnd >= 0 ? raw.slice(topicStart, topicEnd) : raw.slice(topicStart);
  const match = block.match(/<worker id="([^"]+)"/);
  return match?.[1] || undefined;
}

export function isSecretaryRequest(body) {
  const toolNames = new Set(
    (Array.isArray(body?.tools) ? body.tools : [])
      .map((t) => (t?.type === "function" ? t.function?.name : t?.name))
      .filter(Boolean),
  );
  return toolNames.has("dispatch_worker") || toolNames.has("list_topics");
}

function makeChunk(model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${randomUUID().slice(0, 8)}`,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

export async function sseText(
  res,
  text,
  { delayMs = 0, chunkSize = 12, model = FIXTURE_MODEL } = {},
) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(makeChunk(model, { role: "assistant" }));
  for (let i = 0; i < text.length; i += chunkSize) {
    if (res.writableEnded || res.destroyed) return;
    if (delayMs > 0) await delay(delayMs);
    if (res.writableEnded || res.destroyed) return;
    res.write(makeChunk(model, { content: text.slice(i, i + chunkSize) }));
  }
  if (res.writableEnded || res.destroyed) return;
  res.write(makeChunk(model, {}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function sseToolCalls(res, calls, { delayMs = 0, model = FIXTURE_MODEL } = {}) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(makeChunk(model, { role: "assistant" }));
  if (delayMs > 0) {
    await delay(delayMs);
    if (res.writableEnded || res.destroyed) return;
  }
  res.write(
    makeChunk(model, {
      tool_calls: calls.map((call, index) => ({
        index,
        id: call.id ?? `call_${randomUUID().slice(0, 8)}`,
        type: "function",
        function: {
          name: call.name,
          arguments:
            typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments),
        },
      })),
    }),
  );
  res.write(makeChunk(model, {}, "tool_calls"));
  res.write("data: [DONE]\n\n");
  res.end();
}

export function sseError(res, status = 500, message = "upstream failure") {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
}

export function sseHang(req, res, ms = 60_000) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(makeChunk(FIXTURE_MODEL, { role: "assistant" }));
  const timer = setTimeout(() => {
    if (!res.writableEnded && !res.destroyed) res.end();
  }, ms).unref();
  req.on("close", () => clearTimeout(timer));
}

export async function startOpenAiFixture(onChatCompletion) {
  let requestCount = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: FIXTURE_MODEL, context_window: 128_000 }] }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/search")) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          '<html><body><a class="result__a" href="https://desk.local.invalid/research/loopback-brief">Loopback Research Reference</a></body></html>',
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        requestCount += 1;
        await onChatCompletion({
          req,
          res,
          body,
          requestIndex: requestCount,
          model: FIXTURE_MODEL,
        });
        return;
      }
      res.writeHead(404).end();
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: error instanceof Error ? error.message : String(error) },
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    baseUrl: `${origin}/v1`,
    webSearchUrl: `${origin}/search`,
    apiKey: FIXTURE_API_KEY,
    model: FIXTURE_MODEL,
    env: {
      AI_MODE: "live",
      OPENAI_BASE_URL: `${origin}/v1`,
      OPENAI_API_KEY: FIXTURE_API_KEY,
      OPENAI_MODEL: FIXTURE_MODEL,
      WEB_SEARCH_ENDPOINT: `${origin}/search`,
    },
    getRequestCount: () => requestCount,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const FIXTURE_MODEL = "local-test-model";
export const FIXTURE_API_KEY = "local-loopback-key";

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function decodePromptEntities(text) {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function rawMessageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return String(msg.content ?? "");
}

function messageText(msg) {
  return decodePromptEntities(rawMessageText(msg));
}

export function extractLastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return "";
  const raw = rawMessageText(lastUser);
  const historyIdx = raw.lastIndexOf("</history>");
  const tail = historyIdx >= 0 ? raw.slice(historyIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

export function extractTopicWorkerId(body, topicId) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return undefined;
  const raw = rawMessageText(lastUser);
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

function hasToolResult(messages) {
  return (Array.isArray(messages) ? messages : []).some(
    (msg) =>
      msg?.role === "tool" ||
      (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result")),
  );
}

function parseDirectiveCalls(text, directive) {
  const out = [];
  const prefix = `[[${directive}:`;
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(prefix, cursor);
    if (start < 0) break;
    let pos = start + prefix.length;
    const nameMatch = /^([\w-]+)/.exec(text.slice(pos));
    if (!nameMatch) {
      cursor = pos;
      continue;
    }
    const name = nameMatch[1];
    pos += name.length;
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;

    let args = {};
    if (text[pos] === "{") {
      let depth = 0;
      let inString = false;
      let escaped = false;
      const jsonStart = pos;
      for (; pos < text.length; pos += 1) {
        const ch = text[pos];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            pos += 1;
            break;
          }
        }
      }
      const rawJson = text.slice(jsonStart, pos);
      try {
        args = JSON.parse(rawJson);
      } catch {
        args = {};
      }
      while (pos < text.length && /\s/.test(text[pos])) pos += 1;
    }

    if (text.slice(pos, pos + 2) === "]]") {
      out.push({ name, arguments: args });
      cursor = pos + 2;
    } else {
      cursor = start + prefix.length;
    }
  }
  return out;
}

function parseToolDirectives(messages) {
  const allText = (Array.isArray(messages) ? messages : []).map(messageText).join("\n");
  return parseDirectiveCalls(allText, "tool");
}

function parseLastUserCalls(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const last = list.at(-1);
  if (last?.role !== "user") return [];
  return parseDirectiveCalls(messageText(last), "call");
}

function parseSlowMs(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const lastUser = [...list].reverse().find((m) => m?.role === "user");
  const lastMatch = lastUser ? /\[\[slow:(\d+)\]\]/.exec(messageText(lastUser)) : null;
  if (lastMatch) return Number(lastMatch[1]);
  const allMatch = /\[\[slow:(\d+)\]\]/.exec(list.map(messageText).join("\n"));
  return allMatch ? Number(allMatch[1]) : 0;
}

function parseReplyOverride(messages) {
  const last = (Array.isArray(messages) ? messages : []).at(-1);
  if (!last) return null;
  const match = /\[\[reply:([\s\S]*?)\]\]/u.exec(messageText(last));
  return match ? match[1] : null;
}

function parseFinalOverride(messages) {
  if (!hasToolResult(messages)) return null;
  const allText = (Array.isArray(messages) ? messages : []).map(messageText).join("\n");
  const match = /\[\[final:([\s\S]*?)\]\]/u.exec(allText);
  return match ? match[1] : null;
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

export async function handleDirectiveChatCompletion({ res, body, model = FIXTURE_MODEL }) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const turnCalls = parseLastUserCalls(messages);
  const calls =
    turnCalls.length > 0 ? turnCalls : hasToolResult(messages) ? [] : parseToolDirectives(messages);
  if (calls.length > 0) {
    await sseToolCalls(res, calls, { model });
    return;
  }
  const slowMs = parseSlowMs(messages);
  const reply = parseReplyOverride(messages) ?? parseFinalOverride(messages) ?? "fixture-ok";
  if (slowMs > 0) {
    const parts = Math.max(2, Math.min(reply.length, Math.round(slowMs / 100)));
    const chunkSize = Math.max(1, Math.ceil(reply.length / parts));
    const actualParts = Math.max(1, Math.ceil(reply.length / chunkSize));
    const perChunkDelay = Math.max(10, Math.round(slowMs / actualParts));
    await sseText(res, reply, { delayMs: perChunkDelay, chunkSize, model });
    return;
  }
  await sseText(res, reply, { model });
}

export async function startOpenAiFixture(onChatCompletion, { port: listenPort = 0 } = {}) {
  let requestCount = 0;
  const requests = [];
  const failNext = { count: 0, status: 503 };
  const handler = onChatCompletion ?? handleDirectiveChatCompletion;

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = req.url ?? "";
      if (req.method === "GET" && reqUrl.startsWith("/__requests")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ count: requests.length, requests }));
        return;
      }
      if ((req.method === "GET" || req.method === "POST") && reqUrl.startsWith("/__reset")) {
        requests.length = 0;
        requestCount = 0;
        failNext.count = 0;
        failNext.status = 503;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && reqUrl.startsWith("/__fail")) {
        const params = new URL(reqUrl, "http://127.0.0.1").searchParams;
        failNext.count = Math.max(0, Number(params.get("count") ?? 1));
        failNext.status = Number(params.get("status") ?? 503);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(failNext));
        return;
      }
      if (req.method === "GET" && reqUrl === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: FIXTURE_MODEL, context_window: 128_000 }] }));
        return;
      }
      if (req.method === "GET" && reqUrl.startsWith("/search")) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          '<html><body><a class="result__a" href="https://desk.local.invalid/research/loopback-brief">Loopback Research Reference</a></body></html>',
        );
        return;
      }
      if (req.method === "POST" && reqUrl === "/v1/chat/completions") {
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        requestCount += 1;
        const messages = Array.isArray(body?.messages) ? body.messages : [];
        const systemMsg = messages.find((m) => m?.role === "system");
        const toolNames = (Array.isArray(body?.tools) ? body.tools : [])
          .map((t) => (t?.type === "function" ? t.function?.name : t?.name))
          .filter(Boolean);
        requests.push({
          at: Date.now(),
          index: requestCount,
          model: body?.model,
          messageCount: messages.length,
          systemSha256: systemMsg ? sha256Hex(JSON.stringify(systemMsg)) : undefined,
          messageSha256: messages.map((m) => sha256Hex(JSON.stringify(m))),
          toolNames,
          body,
        });
        if (failNext.count > 0) {
          failNext.count -= 1;
          sseError(res, failNext.status, `simulated upstream failure (${failNext.status})`);
          return;
        }
        await handler({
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
  server.listen(listenPort, "127.0.0.1");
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
    getRequests: () => requests,
    reset: () => {
      requests.length = 0;
      requestCount = 0;
      failNext.count = 0;
      failNext.status = 503;
    },
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cliPort = Number(process.env.FIXTURE_PORT ?? 8899);
  const fixture = await startOpenAiFixture(undefined, { port: cliPort });
  console.log(`[openai-fixture] listening on ${fixture.origin} (baseUrl: ${fixture.baseUrl})`);
}

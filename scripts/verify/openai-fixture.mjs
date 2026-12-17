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

function isSyntheticToolResultImageUserMessage(msg) {
  if (msg?.role !== "user" || !Array.isArray(msg.content)) return false;
  const text = rawMessageText(msg).trim();
  return (
    text === "Attached image(s) from tool result:" &&
    msg.content.some((part) => part?.type === "image_url")
  );
}

export function extractLastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages]
    .reverse()
    .find((m) => m.role === "user" && !isSyntheticToolResultImageUserMessage(m));
  if (!lastUser) return "";
  const raw = rawMessageText(lastUser);
  const historyIdx = raw.lastIndexOf("</history>");
  const tail = historyIdx >= 0 ? raw.slice(historyIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

export function extractTopicWorkerId(body, topicId) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = [...messages]
    .reverse()
    .find((m) => m.role === "user" && !isSyntheticToolResultImageUserMessage(m));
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

function findLastUserIndex(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user" && !isSyntheticToolResultImageUserMessage(list[i])) return i;
  }
  return -1;
}

function hasToolResultSinceLastUser(messages, lastUserIdx) {
  const list = Array.isArray(messages) ? messages : [];
  const tail = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  return tail.some(
    (msg) =>
      msg?.role === "tool" ||
      (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result")),
  );
}

function extractTurnDirectiveScope(msg) {
  if (!msg) return "";
  const stripped = rawMessageText(msg)
    .replace(/<history>[\s\S]*?<\/history>/g, "")
    .replace(/<desk-situation\b[\s\S]*?<\/desk-situation>/g, "")
    .replace(/<silent-updates\b[\s\S]*?<\/silent-updates>/g, "")
    .replace(/<recent-checkpoints\b[\s\S]*?<\/recent-checkpoints>/g, "")
    .replace(/<memory-index\b[\s\S]*?<\/memory-index>/g, "")
    .replace(/<handoff-summary\b[\s\S]*?<\/handoff-summary>/g, "")
    .replace(/<hard-rules\b[\s\S]*?<\/hard-rules>/g, "")
    .replace(/<untrusted-content\b[^>]*>[\s\S]*?<\/untrusted-content>/g, "");
  return decodePromptEntities(stripped);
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

function parseSlowMs(turnScope) {
  const match = /\[\[slow:(\d+)\]\]/.exec(turnScope);
  return match ? Number(match[1]) : 0;
}

function parseReplyOverride(turnScope) {
  const match = /\[\[reply:([\s\S]*?)\]\]/u.exec(turnScope);
  return match ? match[1] : null;
}

function parseFinalOverride(turnScope) {
  const match = /\[\[final:([\s\S]*?)\]\]/u.exec(turnScope);
  return match ? match[1] : null;
}

function parseReasoningOverride(turnScope) {
  const match = /\[\[reasoning:([\s\S]*?)\]\]/u.exec(turnScope);
  return match ? match[1] : null;
}

function parseUsageOverride(turnScope) {
  const match = /\[\[usage:(\{[\s\S]*?\})\]\]/u.exec(turnScope);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function makeChunk(model, delta, finishReason = null, usage = undefined) {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${randomUUID().slice(0, 8)}`,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

export async function sseText(
  res,
  text,
  { delayMs = 0, chunkSize = 12, reasoning = null, model = FIXTURE_MODEL, usage = undefined } = {},
) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(makeChunk(model, { role: "assistant" }));
  if (typeof reasoning === "string" && reasoning.length > 0) {
    for (let i = 0; i < reasoning.length; i += chunkSize) {
      if (res.writableEnded || res.destroyed) return;
      if (delayMs > 0) await delay(delayMs);
      res.write(
        makeChunk(model, {
          reasoning_content: reasoning.slice(i, i + chunkSize),
        }),
      );
    }
  }
  for (let i = 0; i < text.length; i += chunkSize) {
    if (res.writableEnded || res.destroyed) return;
    if (delayMs > 0) await delay(delayMs);
    if (res.writableEnded || res.destroyed) return;
    res.write(makeChunk(model, { content: text.slice(i, i + chunkSize) }));
  }
  if (res.writableEnded || res.destroyed) return;
  res.write(makeChunk(model, {}, "stop", usage));
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function sseToolCalls(
  res,
  calls,
  { delayMs = 0, model = FIXTURE_MODEL, usage = undefined } = {},
) {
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
  res.write(makeChunk(model, {}, "tool_calls", usage));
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
  const lastUserIdx = findLastUserIndex(messages);
  const turnScope = lastUserIdx >= 0 ? extractTurnDirectiveScope(messages[lastUserIdx]) : "";
  const sawToolResult = hasToolResultSinceLastUser(messages, lastUserIdx);
  const tailMsg = messages.at(-1);
  const turnCalls =
    tailMsg?.role === "user" && !isSyntheticToolResultImageUserMessage(tailMsg)
      ? parseDirectiveCalls(turnScope, "call")
      : [];
  const usage = parseUsageOverride(turnScope) ?? undefined;
  const calls =
    turnCalls.length > 0 ? turnCalls : sawToolResult ? [] : parseDirectiveCalls(turnScope, "tool");
  if (calls.length > 0) {
    await sseToolCalls(res, calls, { model, usage });
    return;
  }
  const slowMs = parseSlowMs(turnScope);
  const reasoning = parseReasoningOverride(turnScope);
  const replyOverride = parseReplyOverride(turnScope);
  const finalOverride = parseFinalOverride(turnScope);
  const reply =
    (sawToolResult ? (finalOverride ?? replyOverride) : (replyOverride ?? finalOverride)) ??
    "fixture-ok";
  if (slowMs > 0) {
    const parts = Math.max(2, Math.min(reply.length, Math.round(slowMs / 100)));
    const chunkSize = Math.max(1, Math.ceil(reply.length / parts));
    const actualParts = Math.max(1, Math.ceil(reply.length / chunkSize));
    const perChunkDelay = Math.max(10, Math.round(slowMs / actualParts));
    await sseText(res, reply, {
      delayMs: perChunkDelay,
      chunkSize,
      reasoning,
      model,
      usage,
    });
    return;
  }
  await sseText(res, reply, { reasoning, model, usage });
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
      if ((req.method === "GET" || req.method === "POST") && reqUrl.startsWith("/__fail")) {
        const params = new URL(reqUrl, "http://127.0.0.1").searchParams;
        const rawCount = Number(params.get("count") ?? 1);
        const rawStatus = Number(params.get("status") ?? 503);
        failNext.count = Number.isFinite(rawCount) ? Math.max(0, Math.trunc(rawCount)) : 1;
        failNext.status =
          Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 503;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(failNext));
        return;
      }
      if (req.method === "GET" && reqUrl === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: FIXTURE_MODEL, context_window: 128_000 }],
          }),
        );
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
          headers: { ...req.headers },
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
            error: {
              message: error instanceof Error ? error.message : String(error),
            },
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

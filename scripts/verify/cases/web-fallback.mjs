import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createService } from "../../../dist/transport/service.js";

const TOKEN = "web-fallback-blackbox-token";
const MODEL = "web-fallback-fixture-model";

export default async function verifyWebFallback() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-web-fallback-"));
  const origFetch = globalThis.fetch;
  let webHandler = async () => new Response("unconfigured", { status: 500 });
  const observedToolOutputs = [];
  let scenarioCall = null;
  let fixtureError = null;

  const upstream = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const readText = (m) =>
        typeof m?.content === "string"
          ? m.content
          : Array.isArray(m?.content)
            ? m.content.map((p) => p?.text ?? "").join("")
            : "";

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${randomUUID().slice(0, 8)}`,
            object: "chat.completion.chunk",
            created: 1,
            model: MODEL,
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      };
      chunk({ role: "assistant" });
      if (lastMsg?.role === "tool") {
        observedToolOutputs.push(JSON.parse(readText(lastMsg)));
        chunk({ content: "网络工具验证完成。" });
        chunk({}, "stop");
      } else if (scenarioCall) {
        chunk({
          tool_calls: [
            {
              index: 0,
              id: `call_${randomUUID().slice(0, 8)}`,
              type: "function",
              function: {
                name: scenarioCall.tool,
                arguments: JSON.stringify(scenarioCall.args),
              },
            },
          ],
        });
        chunk({}, "tool_calls");
      } else {
        chunk({ content: "ok" });
        chunk({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (err) {
      fixtureError ??= err;
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await once(upstream.listen(0, "127.0.0.1"), "listening");
  const port = upstream.address().port;

  globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : String(input?.url ?? input);
    if (url.startsWith(`http://127.0.0.1:${port}`)) {
      return origFetch(input, init);
    }
    return webHandler(url, init);
  };

  const service = createService({
    dbPath: join(dir, "web.sqlite"),
    accessToken: TOKEN,
    env: {
      AI_MODE: "live",
      OPENAI_API_KEY: "test-key",
      OPENAI_BASE_URL: `http://127.0.0.1:${port}`,
      OPENAI_MODEL: MODEL,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });

  try {
    const topicRes = await service.app.request("http://desk.local/api/v1/desk/topics", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "网络降级验证主题",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      }),
    });
    assert.equal(topicRes.status, 201);
    const topic = await topicRes.json();
    const worker = service.desk.store.createWorkerSession({
      topicId: topic.id,
      name: "WebWorker",
    });

    const runWorkerTool = async (tool, args) => {
      observedToolOutputs.length = 0;
      scenarioCall = { tool, args };
      const send = await service.app.request(
        `http://desk.local/api/v1/desk/sessions/${worker.id}/messages`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ submissionId: randomUUID(), text: `run ${tool}` }),
        },
      );
      assert.equal(send.status, 200);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (fixtureError) throw fixtureError;
        if (observedToolOutputs.length > 0 && !service.desk.store.getActiveRunId(worker.id)) {
          return observedToolOutputs[0];
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`timed out waiting for ${tool}`);
    };

    // Case A: Exa MCP fails 1st attempt (503) -> succeeds on 2nd attempt
    let exaCallsA = 0;
    webHandler = async (url) => {
      if (url.includes("mcp.exa.ai")) {
        exaCallsA += 1;
        if (exaCallsA === 1) return new Response("upstream busy", { status: 503 });
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  text: "Title: Retry Recovered Result\nURL: https://example.com/recovered\nText: Second attempt succeeded.",
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    };
    const resA = await runWorkerTool("web_search", { query: "exa retry test" });
    assert.equal(resA.ok, true);
    assert.equal(resA.source, "exa_mcp");
    assert.equal(exaCallsA, 2);
    assert.equal(resA.results[0]?.url, "https://example.com/recovered");

    // Case B: Exa MCP fails twice -> Direct HTML search fetch succeeds
    let exaCallsB = 0;
    let directCallsB = 0;
    webHandler = async (url) => {
      if (url.includes("mcp.exa.ai")) {
        exaCallsB += 1;
        return new Response("timeout", { status: 504 });
      }
      if (url.includes("duckduckgo.com")) {
        directCallsB += 1;
        return new Response(
          `<html><body>
            <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://sqlite.org/stricttables.html")}">SQLite STRICT Tables</a>
            <a class="result__snippet">Strict type enforcement in SQLite 3.37+</a>
          </body></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    };
    const resB = await runWorkerTool("web_search", { query: "sqlite strict" });
    assert.equal(resB.ok, true);
    assert.equal(resB.source, "direct_fetch");
    assert.equal(exaCallsB, 2);
    assert.equal(directCallsB, 1);
    assert.equal(resB.results[0]?.url, "https://sqlite.org/stricttables.html");
    assert.equal(resB.results[0]?.title, "SQLite STRICT Tables");

    // Case C: Both Exa MCP & Direct fetch fail -> clean <memory-index> / memory_upsert fallbackHint
    webHandler = async () => {
      throw new Error("network unreachable");
    };
    const resC = await runWorkerTool("web_search", { query: "offline fallback" });
    assert.equal(resC.ok, false);
    assert.equal(resC.code, "web_search_failed");
    assert.equal(resC.fallbackHint?.includes("<memory-index>"), true);
    assert.equal(resC.fallbackHint?.includes("memory_search"), true);
    assert.equal(resC.fallbackHint?.includes("memory_upsert"), false);

    // Case D: webFetch retries once on transient failure, and returns fallbackHint when exhausted
    let fetchCallsD = 0;
    webHandler = async () => {
      fetchCallsD += 1;
      if (fetchCallsD === 1) throw new Error("ECONNRESET");
      return new Response(
        "<html><title>Fetched OK</title><body><p>Recovered body</p></body></html>",
        { status: 200 },
      );
    };
    const okFetch = await runWorkerTool("web_fetch", { url: "https://example.com/article" });
    assert.equal(okFetch.ok, true);
    assert.equal(fetchCallsD, 2);
    assert.equal(okFetch.title, "Fetched OK");
    assert.equal(okFetch.rawBody.includes("Recovered body"), true);

    webHandler = async () => new Response("bad gateway", { status: 502 });
    const failFetch = await runWorkerTool("web_fetch", { url: "https://example.com/down" });
    assert.equal(failFetch.ok, false);
    assert.equal(failFetch.code, "fetch_http_502");
    assert.equal(failFetch.fallbackHint?.includes("<memory-index>"), true);
  } finally {
    globalThis.fetch = origFetch;
    service.close();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

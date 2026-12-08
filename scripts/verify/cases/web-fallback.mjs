import assert from "node:assert/strict";
import { createWebCapabilityProvider } from "../../../dist/runtime/web-capabilities.js";

export default async function verifyWebFallback() {
  // Case A: Exa MCP fails 1st attempt (503) -> succeeds on 2nd attempt
  {
    let exaCalls = 0;
    const provider = createWebCapabilityProvider(
      { AI_MODE: "live" },
      {
        retryDelayMs: 5,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("mcp.exa.ai")) {
            exaCalls += 1;
            if (exaCalls === 1) {
              return new Response("upstream busy", { status: 503 });
            }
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
        },
      },
    );
    const res = await provider.webSearch("exa retry test");
    assert.equal(res.ok, true);
    assert.equal(res.source, "exa_mcp");
    assert.equal(exaCalls, 2);
    assert.equal(res.results[0]?.url, "https://example.com/recovered");
  }

  // Case B: Exa MCP fails twice -> Direct HTML search fetch succeeds
  {
    let exaCalls = 0;
    let directCalls = 0;
    const provider = createWebCapabilityProvider(
      { AI_MODE: "live" },
      {
        retryDelayMs: 5,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("mcp.exa.ai")) {
            exaCalls += 1;
            return new Response("timeout", { status: 504 });
          }
          if (url.includes("duckduckgo.com")) {
            directCalls += 1;
            return new Response(
              `<html><body>
                <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://sqlite.org/stricttables.html")}">SQLite STRICT Tables</a>
                <a class="result__snippet">Strict type enforcement in SQLite 3.37+</a>
              </body></html>`,
              { status: 200, headers: { "Content-Type": "text/html" } },
            );
          }
          throw new Error(`unexpected URL: ${url}`);
        },
      },
    );
    const res = await provider.webSearch("sqlite strict");
    assert.equal(res.ok, true);
    assert.equal(res.source, "direct_fetch");
    assert.equal(exaCalls, 2);
    assert.equal(directCalls, 1);
    assert.equal(res.results[0]?.url, "https://sqlite.org/stricttables.html");
    assert.equal(res.results[0]?.title, "SQLite STRICT Tables");
  }

  // Case C: Both Exa MCP & Direct fetch fail -> clean <memory-index> / memory_upsert fallbackHint
  {
    const provider = createWebCapabilityProvider(
      { AI_MODE: "live" },
      {
        retryDelayMs: 5,
        fetchImpl: async () => {
          throw new Error("network unreachable");
        },
      },
    );
    const res = await provider.webSearch("offline fallback");
    assert.equal(res.ok, false);
    assert.equal(res.code, "web_search_failed");
    assert.equal(res.fallbackHint?.includes("<memory-index>"), true);
    assert.equal(res.fallbackHint?.includes("memory_upsert"), true);
  }

  // Case D: webFetch retries once on transient failure, and returns fallbackHint when exhausted
  {
    let fetchCalls = 0;
    const retryingProvider = createWebCapabilityProvider(
      { AI_MODE: "live" },
      {
        retryDelayMs: 5,
        fetchImpl: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) throw new Error("ECONNRESET");
          return new Response(
            "<html><title>Fetched OK</title><body><p>Recovered body</p></body></html>",
            {
              status: 200,
            },
          );
        },
      },
    );
    const okRes = await retryingProvider.webFetch("https://example.com/article");
    assert.equal(okRes.ok, true);
    assert.equal(fetchCalls, 2);
    assert.equal(okRes.title, "Fetched OK");
    assert.equal(okRes.rawBody.includes("Recovered body"), true);

    const failProvider = createWebCapabilityProvider(
      { AI_MODE: "live" },
      {
        retryDelayMs: 5,
        fetchImpl: async () => new Response("bad gateway", { status: 502 }),
      },
    );
    const failRes = await failProvider.webFetch("https://example.com/down");
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, "fetch_http_502");
    assert.equal(failRes.fallbackHint?.includes("<memory-index>"), true);
  }
}

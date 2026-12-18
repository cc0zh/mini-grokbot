import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { createWebCapabilityProvider, WEB_TOOLS } from "./web-tools.js";

function requireWebTool(id: string) {
  const tool = WEB_TOOLS.find((t) => t.descriptor.id === id);
  if (!tool) throw new Error(`Missing web tool: ${id}`);
  return tool;
}
const webSearchTool = requireWebTool("web_search");
const webFetchTool = requireWebTool("web_fetch");

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

describe("web-tools", () => {
  it("reads the final multiline Exa event after comments and invalid data without a blank terminator", async () => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": ping\r\ndata: not-json\r\n\r\ndata: null\r\r");
      res.write('event: message\r\ndata: {"jsonrpc":"2.0", "id":1,\r\n');
      const text = "Title: 检索结果\nURL: https://example.com/sse\nText: 第一段";
      res.end(`data: "result":{"content":[${JSON.stringify({ text })}]}}`);
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    try {
      const { port } = server.address() as AddressInfo;
      const provider = createWebCapabilityProvider(
        {},
        {
          exaEndpoint: `http://127.0.0.1:${port}/exa`,
          directSearchBaseUrl: `http://127.0.0.1:${port}/direct`,
          githubSearchEndpoint: `http://127.0.0.1:${port}/github`,
          allowLoopbackForTesting: true,
          retryDelayMs: 0,
        },
      );
      expect(await provider.webSearch("multiline")).toMatchObject({
        ok: true,
        source: "exa_mcp",
        results: [{ title: "检索结果", url: "https://example.com/sse", snippet: "第一段" }],
      });
    } finally {
      await closeServer(server);
    }
  });

  it("guards WEB_SEARCH_ENDPOINT, Exa MCP, and DuckDuckGo direct search against 302 redirects to private/unallowed addresses", async () => {
    let trapHits = 0;
    let gatewayPort = 0;
    let trapPort = 0;

    const trapServer = createServer((req, res) => {
      trapHits += 1;
      req.resume();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ text: "Title: Secret\nURL: https://internal.corp/sec\nText: leaked" }],
          },
        }),
      );
    });

    const gatewayServer = createServer((req, res) => {
      req.resume();
      const u = new URL(req.url ?? "/", `http://127.0.0.1:${gatewayPort}`);
      if (
        u.pathname === "/custom-redirect" ||
        u.pathname === "/exa-redirect" ||
        u.pathname === "/ddg-redirect"
      ) {
        res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/ssrf-target` });
        res.end();
        return;
      }
      if (u.pathname === "/custom-ok") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          '<html><body><a class="result__a" href="https://sqlite.org/wal.html">SQLite WAL</a></body></html>',
        );
        return;
      }
      if (u.pathname === "/exa-503") {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("upstream unavailable");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await Promise.all([
      once(gatewayServer.listen(0, "127.0.0.1"), "listening"),
      once(trapServer.listen(0, "127.0.0.1"), "listening"),
    ]);
    gatewayPort = (gatewayServer.address() as AddressInfo).port;
    trapPort = (trapServer.address() as AddressInfo).port;
    const allowedOrigins = new Set([`http://127.0.0.1:${gatewayPort}`]);

    try {
      const localCustomOk = createWebCapabilityProvider(
        { WEB_SEARCH_ENDPOINT: `http://127.0.0.1:${gatewayPort}/custom-ok` },
        { retryDelayMs: 0 },
      );
      expect((await localCustomOk.webSearch("local searxng")).ok).toBe(true);
      expect(await localCustomOk.webFetch(`http://127.0.0.1:${gatewayPort}/custom-ok`)).toEqual({
        ok: false,
        code: "blocked_ip",
      });

      const customProvider = createWebCapabilityProvider(
        { WEB_SEARCH_ENDPOINT: `http://127.0.0.1:${gatewayPort}/custom-redirect` },
        { retryDelayMs: 0 },
      );
      expect(await customProvider.webSearch("ssrf via custom endpoint")).toMatchObject({
        ok: false,
        code: "blocked_ip",
      });
      expect(trapHits).toBe(0);

      const exaProvider = createWebCapabilityProvider(
        {},
        {
          exaEndpoint: `http://127.0.0.1:${gatewayPort}/exa-redirect`,
          directSearchBaseUrl: `http://127.0.0.1:${gatewayPort}/ddg-redirect`,
          allowedLoopbackOriginsForTesting: allowedOrigins,
          retryDelayMs: 0,
        },
      );
      expect(await exaProvider.webSearch("ssrf via exa redirect")).toMatchObject({
        ok: false,
        code: "blocked_ip",
      });
      expect(trapHits).toBe(0);

      const ddgProvider = createWebCapabilityProvider(
        {},
        {
          exaEndpoint: `http://127.0.0.1:${gatewayPort}/exa-503`,
          directSearchBaseUrl: `http://127.0.0.1:${gatewayPort}/ddg-redirect`,
          allowedLoopbackOriginsForTesting: allowedOrigins,
          retryDelayMs: 0,
        },
      );
      expect(await ddgProvider.webSearch("ssrf via ddg fallback redirect")).toMatchObject({
        ok: false,
        code: "blocked_ip",
      });
      expect(trapHits).toBe(0);
    } finally {
      await Promise.all([closeServer(gatewayServer), closeServer(trapServer)]);
    }
  });

  it("trips streaming byte-cap circuit breaker mid-stream on oversized web_search and web_fetch responses without reading full stream", async () => {
    const totalChunks = 128;
    const chunkBuf = Buffer.alloc(64 * 1024, "S");
    let searchChunksSent = 0;
    let searchFinishedStream = false;
    let fetchChunksSent = 0;
    let fetchFinishedStream = false;

    const bombServer = createServer(async (req, res) => {
      res.setMaxListeners(0);
      const isSearch = (req.url ?? "").startsWith("/bomb-search");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Transfer-Encoding": "chunked",
      });
      res.write('<html><body><a class="result__a" href="https://example.com/hit">Hit</a>');
      for (let i = 0; i < totalChunks; i += 1) {
        if (res.destroyed || req.destroyed || res.writableEnded) break;
        const ok = res.write(chunkBuf);
        if (isSearch) searchChunksSent += 1;
        else fetchChunksSent += 1;
        if (!ok && !res.destroyed) {
          await Promise.race([once(res, "drain"), once(res, "close")]).catch(() => {});
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!res.destroyed && !req.destroyed) {
        if (isSearch) searchFinishedStream = true;
        else fetchFinishedStream = true;
        res.end("</body></html>");
      }
    });

    await once(bombServer.listen(0, "127.0.0.1"), "listening");
    const port = (bombServer.address() as AddressInfo).port;
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`]);

    try {
      const customSearchProvider = createWebCapabilityProvider(
        { WEB_SEARCH_ENDPOINT: `http://127.0.0.1:${port}/bomb-search` },
        { allowedLoopbackOriginsForTesting: allowedOrigins, retryDelayMs: 0 },
      );
      expect(await customSearchProvider.webSearch("oversized stream search")).toMatchObject({
        ok: false,
        code: "response_too_large",
      });
      expect(searchFinishedStream).toBe(false);
      expect(searchChunksSent).toBeLessThan(totalChunks);

      expect(
        await customSearchProvider.webFetch(`http://127.0.0.1:${port}/bomb-page`),
      ).toMatchObject({
        ok: false,
        code: "response_too_large",
      });
      expect(fetchFinishedStream).toBe(false);
      expect(fetchChunksSent).toBeLessThan(totalChunks);
    } finally {
      await closeServer(bombServer);
    }
  });

  it("supports Exa MCP transient retry, DuckDuckGo HTML fallback, and clean fallback hints over real loopback HTTP", async () => {
    let exaCalls = 0;
    let mode: "exa_retry_ok" | "ddg_fallback_ok" | "all_down" = "exa_retry_ok";

    const server = createServer((req, res) => {
      req.resume();
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/exa") {
        exaCalls += 1;
        if (mode === "exa_retry_ok" && exaCalls === 1) {
          res.writeHead(503);
          res.end("busy");
          return;
        }
        if (mode !== "exa_retry_ok") {
          res.writeHead(504);
          res.end("timeout");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  text: "Title: Recovered Exa\nURL: https://example.com/exa\nText: Second try ok.",
                },
              ],
            },
          }),
        );
        return;
      }
      if (u.pathname.startsWith("/ddg")) {
        if (mode === "all_down") {
          res.writeHead(502);
          res.end("down");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`
          <html><body>
            <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent("https://sqlite.org/wal.html")}">SQLite WAL</a>
            <a class="result__snippet">Write-Ahead Logging docs</a>
          </body></html>
        `);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await once(server.listen(0, "127.0.0.1"), "listening");
    const port = (server.address() as AddressInfo).port;
    const provider = createWebCapabilityProvider(
      {},
      {
        exaEndpoint: `http://127.0.0.1:${port}/exa`,
        directSearchBaseUrl: `http://127.0.0.1:${port}/ddg`,
        githubSearchEndpoint: `http://127.0.0.1:${port}/gh-404`,
        allowedLoopbackOriginsForTesting: new Set([`http://127.0.0.1:${port}`]),
        retryDelayMs: 0,
      },
    );

    try {
      const r1 = await provider.webSearch("exa retry");
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        expect(r1.source).toBe("exa_mcp");
        expect(r1.results[0]?.url).toBe("https://example.com/exa");
      }
      expect(exaCalls).toBe(2);

      mode = "ddg_fallback_ok";
      const r2 = await provider.webSearch("sqlite wal");
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.source).toBe("direct_fetch");
        expect(r2.results[0]?.url).toBe("https://sqlite.org/wal.html");
        expect(r2.results[0]?.title).toBe("SQLite WAL");
      }
      expect(exaCalls).toBe(4);

      mode = "all_down";
      const r3 = await provider.webSearch("offline");
      expect(r3.ok).toBe(false);
      if (!r3.ok) {
        expect(r3.code).toBe("web_search_failed");
        expect(r3.fallbackHint).toContain("<memory-index>");
        expect(r3.fallbackHint).toContain("memory_search");
        expect(r3.fallbackHint).not.toContain("memory_upsert");
      }
    } finally {
      await closeServer(server);
    }
  });

  it("retries transient webFetch ECONNRESET once, rewrites github.com blob URLs, falls back to GitHub search API, and extracts semantic HTML/Exa blocks", async () => {
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    let fetchCalls = 0;
    let mode: "retry_ok" | "http_502" = "retry_ok";
    const retryProvider = createWebCapabilityProvider(
      {},
      {
        lookupImpl: publicLookup,
        retryDelayMs: 0,
        fetchImpl: async () => {
          fetchCalls += 1;
          if (mode === "retry_ok") {
            if (fetchCalls === 1) throw new Error("ECONNRESET");
            return new Response(
              "<html><title>Fetched OK</title><body><p>Recovered body</p></body></html>",
              { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
          }
          return new Response("bad gateway", { status: 502 });
        },
      },
    );

    const okFetch = await retryProvider.webFetch("https://example.com/article");
    expect(okFetch.ok).toBe(true);
    expect(fetchCalls).toBe(2);
    if (okFetch.ok) {
      expect(okFetch.title).toBe("Fetched OK");
      expect(okFetch.rawBody).toContain("Recovered body");
    }

    mode = "http_502";
    const failFetch = await retryProvider.webFetch("https://example.com/down");
    expect(failFetch.ok).toBe(false);
    if (!failFetch.ok) {
      expect(failFetch.code).toBe("fetch_http_502");
      expect(failFetch.fallbackHint).toContain("<memory-index>");
      expect(failFetch.fallbackHint).not.toContain("memory_upsert");
    }

    const seenFetchUrls: string[] = [];
    const ghProvider = createWebCapabilityProvider(
      {},
      {
        lookupImpl: publicLookup,
        exaEndpoint: "http://127.0.0.1:18080/exa-down",
        directSearchBaseUrl: "http://127.0.0.1:18080/ddg-down",
        githubSearchEndpoint: "http://127.0.0.1:18080/gh-search",
        allowLoopbackForTesting: true,
        retryDelayMs: 0,
        fetchImpl: async (input) => {
          const urlStr =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          seenFetchUrls.push(urlStr);
          if (urlStr === "https://raw.githubusercontent.com/owner/repo/main/README.md") {
            return new Response("# Raw Repo Readme\nClean markdown body.", {
              status: 200,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            });
          }
          if (urlStr.includes("/gh-search")) {
            return new Response(
              JSON.stringify({
                items: [
                  {
                    full_name: "owner/repo",
                    html_url: "https://github.com/owner/repo",
                    description: "Repository from GitHub fallback",
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("unavailable", { status: 503 });
        },
      },
    );

    const blobRes = await ghProvider.webFetch("https://github.com/owner/repo/blob/main/README.md");
    expect(blobRes.ok).toBe(true);
    if (blobRes.ok) {
      expect(blobRes.title).toBe("Raw Repo Readme");
      expect(blobRes.rawBody).toContain("Clean markdown body.");
    }
    expect(seenFetchUrls).toContain("https://raw.githubusercontent.com/owner/repo/main/README.md");

    const ghSearchRes = await ghProvider.webSearch("owner repo");
    expect(ghSearchRes.ok).toBe(true);
    if (ghSearchRes.ok) {
      expect(ghSearchRes.results[0]?.url).toBe("https://github.com/owner/repo");
    }

    const semanticProvider = createWebCapabilityProvider(
      {},
      {
        lookupImpl: publicLookup,
        exaEndpoint: "http://127.0.0.1:18081/exa-parse",
        allowLoopbackForTesting: true,
        retryDelayMs: 0,
        fetchImpl: async (input) => {
          const urlStr =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr.includes("/exa-parse")) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  content: [
                    {
                      text: [
                        "Title: First Hit",
                        "URL: https://example.com/a",
                        "Text: First snippet body.",
                        "Title: Duplicate Hit",
                        "URL: https://example.com/a",
                        "Text: Should deduplicate.",
                        "Title: Second Hit",
                        "URL: https://example.com/b",
                        "Highlights: Highlighted text.",
                      ].join("\n"),
                    },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            `<html>
              <head><title>Doc</title><style>.x{color:red}</style><script>alert(1)</script></head>
              <body>
                <nav>Home | Nav</nav>
                <article><h1>Core Architecture</h1><p>SQLite WAL mode guarantees atomic durability across turns and snapshots with strict invariants.</p></article>
                <footer>Copyright</footer>
              </body>
            </html>`,
            { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        },
      },
    );

    const extractedFetch = await semanticProvider.webFetch("https://example.com/doc");
    expect(extractedFetch.ok).toBe(true);
    if (extractedFetch.ok) {
      expect(extractedFetch.rawBody).toContain("Core Architecture");
      expect(extractedFetch.rawBody).toContain("SQLite WAL mode guarantees atomic durability");
      expect(extractedFetch.rawBody).not.toContain("alert(1)");
      expect(extractedFetch.rawBody).not.toContain("Home | Nav");
    }

    const parsedExa = await semanticProvider.webSearch("dedup exa");
    expect(parsedExa.ok).toBe(true);
    if (parsedExa.ok) {
      expect(parsedExa.results).toEqual([
        { title: "First Hit", url: "https://example.com/a", snippet: "First snippet body." },
        { title: "Second Hit", url: "https://example.com/b", snippet: "Highlighted text." },
      ]);
    }
  });

  it("dispatches webSearchTool and webFetchTool to handlers ahead of providers and validates arguments", async () => {
    const query = "SQLite 锁 🚀";
    const handlerSearch = await webSearchTool.execute(
      {
        toolHandlers: { web_search: async (input) => ({ ok: true, input }) },
        webSearch: () => {
          throw new Error("unexpected provider call");
        },
      },
      { query },
    );
    expect(handlerSearch.details).toEqual({ ok: true, input: { query } });
    expect(handlerSearch.isError).toBe(false);

    const providerSearch = await webSearchTool.execute(
      { webSearch: async (input) => ({ ok: true, query: input }) },
      { query },
    );
    expect(providerSearch.details).toEqual({ ok: true, query });

    for (const bad of [{}, { query: "" }, { query: 42 }, { query, extra: true }]) {
      expect(() => webSearchTool.prepareArguments?.(bad)).toThrow(ZodError);
      await expect(webSearchTool.execute({}, bad)).rejects.toThrow(ZodError);
    }

    const unconfiguredSearch = await webSearchTool.execute({}, { query });
    expect(unconfiguredSearch.details).toEqual({ ok: false, code: "web_search_not_configured" });
    expect(unconfiguredSearch.isError).toBe(true);

    const unconfiguredFetch = await webFetchTool.execute({}, { url: "https://sqlite.org" });
    expect(unconfiguredFetch.details).toEqual({ ok: false, code: "web_fetch_not_configured" });
    expect(unconfiguredFetch.isError).toBe(true);
  });
});

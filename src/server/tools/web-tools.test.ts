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

const transport = {
  lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
  retryDelayMs: 0,
  exaEndpoint: "https://search.example/exa",
  directSearchBaseUrl: "https://search.example/ddg",
  githubSearchEndpoint: "https://search.example/gh",
};

describe("web-tools", () => {
  it("reads the final multiline Exa event after comments and invalid data without a blank terminator", async () => {
    const text = "Title: 检索结果\nURL: https://example.com/sse\nText: 第一段";
    const wire = [
      ": ping\r\ndata: not-json\r\n\r\ndata: null\r\r",
      'event: message\r\ndata: {"jsonrpc":"2.0", "id":1,\r\n',
      `data: "result":{"content":[${JSON.stringify({ text })}]}}`,
    ];
    const provider = createWebCapabilityProvider(
      {},
      {
        ...transport,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (const chunk of wire) controller.enqueue(Buffer.from(chunk));
                controller.close();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
      },
    );
    expect(await provider.webSearch("multiline")).toMatchObject({
      ok: true,
      source: "exa_mcp",
      results: [{ title: "检索结果", url: "https://example.com/sse", snippet: "第一段" }],
    });
  });

  it("limits access to the configured local search origin and rechecks custom, Exa and fallback redirects", async () => {
    const local = "http://127.0.0.1:18080/search";
    const trap = "http://127.0.0.1:18081/private";
    const hits: string[] = [];
    let redirect = false;
    let fallback = false;
    const options = {
      ...transport,
      fetchImpl: async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        hits.push(url);
        if (url === local && !redirect)
          return new Response(
            '<a class="result__a" href="https://sqlite.org/wal.html">SQLite WAL</a>',
          );
        if (fallback && url === transport.exaEndpoint) return new Response("busy", { status: 503 });
        return Response.redirect(trap, 302);
      },
    };
    const custom = createWebCapabilityProvider({ WEB_SEARCH_ENDPOINT: local }, options);
    expect((await custom.webSearch("local searxng")).ok).toBe(true);
    const denied = { ok: false, code: "blocked_ip" };
    expect(await custom.webFetch(local)).toMatchObject(denied);
    expect(hits).toEqual([local]);
    redirect = true;
    expect(await custom.webSearch("custom")).toMatchObject(denied);
    const provider = createWebCapabilityProvider({}, options);
    expect(await provider.webSearch("exa")).toMatchObject(denied);
    fallback = true;
    expect(await provider.webSearch("ddg")).toMatchObject(denied);
    expect(hits.at(-1)).toContain("/ddg");
    expect(hits).not.toContain(trap);
  });

  it.each(["webSearch", "webFetch"] as const)(
    "cancels oversized %s streams before reading the full response",
    async (method) => {
      let pulled = 0;
      let cancelled = "";
      const provider = createWebCapabilityProvider(
        { WEB_SEARCH_ENDPOINT: "https://search.example/feed" },
        {
          ...transport,
          maxResponseBytes: 1024,
          fetchImpl: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (++pulled > 16) controller.close();
                  else controller.enqueue(new Uint8Array(512));
                },
                cancel(reason) {
                  cancelled = reason;
                },
              }),
            ),
        },
      );
      expect(await provider[method]("https://search.example/page")).toMatchObject({
        ok: false,
        code: "response_too_large",
      });
      expect(cancelled).toBe("web_response_too_large");
      expect(pulled).toBeLessThan(16);
    },
  );

  it("supports Exa MCP transient retry, DuckDuckGo HTML fallback and clean fallback hints", async () => {
    let exaCalls = 0;
    let mode: "exa_retry_ok" | "ddg_fallback_ok" | "all_down" = "exa_retry_ok";
    const provider = createWebCapabilityProvider(
      {},
      {
        ...transport,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/exa") {
            exaCalls++;
            if (exaCalls === 1 || mode !== "exa_retry_ok")
              return new Response("busy", { status: 503 });
            return Response.json({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    text: "Title: Recovered Exa\nURL: https://example.com/exa\nText: Second try ok.",
                  },
                ],
              },
            });
          }
          if (url.pathname.startsWith("/ddg") && mode !== "all_down")
            return new Response(
              '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsqlite.org%2Fwal.html">SQLite WAL</a><a class="result__snippet">Write-Ahead Logging docs</a>',
              { headers: { "Content-Type": "text/html" } },
            );
          return new Response("down", { status: 502 });
        },
      },
    );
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
        exaEndpoint: "https://search.example/exa-down",
        directSearchBaseUrl: "https://search.example/ddg-down",
        githubSearchEndpoint: "https://search.example/gh-search",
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
        exaEndpoint: "https://search.example/exa-parse",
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

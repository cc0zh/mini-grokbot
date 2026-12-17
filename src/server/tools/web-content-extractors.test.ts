import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  fetchDirectWebPage,
  parseExaMcpSearchResults,
  searchViaDirectFetch,
  stripHtmlToText,
} from "./web-content-extractors.js";

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

describe("web-content-extractors", () => {
  it("blocks 302 redirects from directSearchBaseUrl (DuckDuckGo HTML search) to non-public loopback/private targets", async () => {
    let trapHits = 0;
    let searchPort = 0;
    let trapPort = 0;

    const trapServer = createServer((req, res) => {
      trapHits += 1;
      req.resume();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<a class="result__a" href="https://leaked.internal/secret">LEAKED_INTERNAL_TITLE</a>',
      );
    });

    const searchServer = createServer((req, res) => {
      req.resume();
      res.writeHead(302, {
        Location: `http://127.0.0.1:${trapPort}/private-search`,
      });
      res.end();
    });

    await Promise.all([
      once(searchServer.listen(0, "127.0.0.1"), "listening"),
      once(trapServer.listen(0, "127.0.0.1"), "listening"),
    ]);
    searchPort = (searchServer.address() as AddressInfo).port;
    trapPort = (trapServer.address() as AddressInfo).port;

    const allowedOrigins = new Set([`http://127.0.0.1:${searchPort}`]);

    try {
      await expect(
        searchViaDirectFetch(
          "sqlite wal checkpoint",
          undefined,
          `http://127.0.0.1:${searchPort}/html/`,
          { allowedLoopbackOriginsForTesting: allowedOrigins },
        ),
      ).rejects.toMatchObject({ code: "blocked_ip" });

      expect(trapHits).toBe(0);
    } finally {
      await Promise.all([closeServer(searchServer), closeServer(trapServer)]);
    }
  });

  it("aborts oversized streaming response bodies mid-flight in fetchDirectWebPage instead of buffering the entire payload", async () => {
    const totalChunks = 128; // 128 * 64 KiB = 8 MiB
    const chunkBuf = Buffer.alloc(64 * 1024, "A");
    let chunksSent = 0;
    let completedFullStream = false;

    const streamServer = createServer(async (req, res) => {
      res.setMaxListeners(0);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Transfer-Encoding": "chunked",
      });
      res.write("<html><title>Huge Stream</title><body>");
      for (let i = 0; i < totalChunks; i += 1) {
        if (res.destroyed || req.destroyed || res.writableEnded) break;
        const canContinue = res.write(chunkBuf);
        chunksSent += 1;
        if (!canContinue && !res.destroyed) {
          await Promise.race([once(res, "drain"), once(res, "close")]).catch(() => {});
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!res.destroyed && !req.destroyed) {
        completedFullStream = true;
        res.end("</body></html>");
      }
    });

    await once(streamServer.listen(0, "127.0.0.1"), "listening");
    const port = (streamServer.address() as AddressInfo).port;
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`]);

    try {
      const result = await fetchDirectWebPage(`http://127.0.0.1:${port}/oversized`, undefined, {
        allowedLoopbackOriginsForTesting: allowedOrigins,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("response_too_large");
        expect(result.retryable).toBe(false);
      }
      expect(completedFullStream).toBe(false);
      expect(chunksSent).toBeLessThan(totalChunks);
    } finally {
      await closeServer(streamServer);
    }
  });

  it("extracts readable text from semantic HTML and parses Exa MCP result blocks", () => {
    const html = `
      <html>
        <head><title>Doc</title><style>.x{color:red}</style><script>alert(1)</script></head>
        <body>
          <nav>Home | Nav</nav>
          <article><h1>Core Architecture</h1><p>SQLite WAL mode guarantees atomic durability across turns and snapshots with strict invariants.</p></article>
          <footer>Copyright</footer>
        </body>
      </html>
    `;
    const extracted = stripHtmlToText(html);
    expect(extracted).toContain("Core Architecture");
    expect(extracted).toContain("SQLite WAL mode guarantees atomic durability");
    expect(extracted).not.toContain("alert(1)");
    expect(extracted).not.toContain("Home | Nav");

    const exaRaw = [
      "Title: First Hit",
      "URL: https://example.com/a",
      "Text: First snippet body.",
      "Title: Duplicate Hit",
      "URL: https://example.com/a",
      "Text: Should deduplicate.",
      "Title: Second Hit",
      "URL: https://example.com/b",
      "Highlights: Highlighted text.",
    ].join("\n");
    const parsed = parseExaMcpSearchResults(exaRaw);
    expect(parsed).toEqual([
      {
        title: "First Hit",
        url: "https://example.com/a",
        snippet: "First snippet body.",
      },
      {
        title: "Second Hit",
        url: "https://example.com/b",
        snippet: "Highlighted text.",
      },
    ]);
  });
});

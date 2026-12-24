import { guardedWebFetch } from "../infra/web-fetch-guard.js";
import type { ToolDefinition, WebSearchResultItem } from "./types.js";

const WEB_FETCH_MAX_BYTES = 512 * 1024;
const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";

async function readBoundedResponseText(response: Response): Promise<{
  text: string;
  truncated: boolean;
}> {
  const contentLengthHeader = response.headers.get("content-length");
  const declaredLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
  let truncated = Number.isFinite(declaredLength) && declaredLength > WEB_FETCH_MAX_BYTES;
  let bodyText = "";
  const reader = response.body?.getReader();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        if (truncated && totalBytes >= WEB_FETCH_MAX_BYTES) {
          await reader.cancel("response_exceeded_512kib").catch(() => {});
          break;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const remaining = WEB_FETCH_MAX_BYTES - totalBytes;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel("response_exceeded_512kib").catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    bodyText = new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
  } else {
    const rawBuf = Buffer.from(await response.arrayBuffer());
    if (rawBuf.byteLength > WEB_FETCH_MAX_BYTES) {
      truncated = true;
      bodyText = rawBuf.subarray(0, WEB_FETCH_MAX_BYTES).toString("utf8");
    } else {
      bodyText = rawBuf.toString("utf8");
    }
  }
  return { text: bodyText, truncated };
}

function parseSearchResults(payload: unknown, limit: number): WebSearchResultItem[] {
  if (!payload || typeof payload !== "object") return [];
  const rawList = (payload as { results?: unknown }).results;
  if (!Array.isArray(rawList)) return [];
  const out: WebSearchResultItem[] = [];
  for (const item of rawList) {
    if (out.length >= limit) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const url = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!url) continue;
    const title = typeof rec.title === "string" ? rec.title.trim() : url;
    const snippetSource =
      typeof rec.snippet === "string"
        ? rec.snippet
        : typeof rec.text === "string"
          ? rec.text
          : Array.isArray(rec.highlights) && typeof rec.highlights[0] === "string"
            ? rec.highlights[0]
            : "";
    out.push({
      title,
      url,
      snippet: snippetSource.trim().slice(0, 400),
    });
  }
  return out;
}

export const webSearchTool: ToolDefinition = {
  declaration: {
    name: "web_search",
    description:
      "Search the web via configured Exa API (EXA_API_KEY) or custom WEB_SEARCH_ENDPOINT through the SSRF-guarded network boundary.",
    mutates: false,
    requiresNetwork: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        numResults: { type: "number" },
      },
      required: ["query"],
    },
  },
  async execute(args, ctx, { fail }) {
    const query = String(args.query ?? "").trim();
    if (!query) {
      return fail("web_search requires a non-empty query.", "invalid_args");
    }
    const rawNum = typeof args.numResults === "number" ? Math.trunc(args.numResults) : 5;
    const numResults = Math.min(10, Math.max(1, Number.isFinite(rawNum) ? rawNum : 5));

    if (ctx.webSearch) {
      const res = await ctx.webSearch(query, numResults, ctx.signal);
      return {
        content: JSON.stringify(res),
        isError: !res.ok,
        ...(!res.ok ? { blockedCode: res.code } : {}),
      };
    }

    const customEndpoint = process.env.WEB_SEARCH_ENDPOINT?.trim() ?? "";
    const exaApiKey = process.env.EXA_API_KEY?.trim() ?? "";
    if (!customEndpoint && !exaApiKey) {
      return {
        content: JSON.stringify({
          ok: false,
          code: "web_search_not_configured",
          error: "EXA_API_KEY is not configured and WEB_SEARCH_ENDPOINT is unset.",
          fallbackHint:
            "Configure EXA_API_KEY or WEB_SEARCH_ENDPOINT, or use workspace search tools (grep_project_files / find_project_files).",
        }),
        isError: true,
        blockedCode: "web_search_not_configured",
      };
    }

    const targetUrl = customEndpoint || EXA_SEARCH_ENDPOINT;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (!customEndpoint && exaApiKey) {
      headers["x-api-key"] = exaApiKey;
    }
    const payload = customEndpoint
      ? { query, numResults }
      : { query, numResults, contents: { text: { maxCharacters: 400 } } };

    try {
      const res = await guardedWebFetch(targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: ctx.signal,
        ...(ctx.webFetchImpl ? { fetchImpl: ctx.webFetchImpl } : {}),
        ...(ctx.webLookupImpl ? { lookupImpl: ctx.webLookupImpl } : {}),
      });
      let text: string;
      try {
        ({ text } = await readBoundedResponseText(res.response));
      } finally {
        res.release();
      }
      if (!res.response.ok) {
        return fail(
          `web_search upstream returned HTTP ${res.response.status}`,
          "web_search_failed",
        );
      }
      const parsed = JSON.parse(text) as unknown;
      const results = parseSearchResults(parsed, numResults);
      return {
        content: JSON.stringify({
          ok: true,
          source: customEndpoint ? "custom" : "exa",
          query,
          results,
        }),
        isError: false,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), "web_search_denied");
    }
  },
};

export const webFetchTool: ToolDefinition = {
  declaration: {
    name: "web_fetch",
    description: "Fetch an external HTTP/HTTPS URL through the SSRF-guarded network boundary.",
    mutates: false,
    requiresNetwork: true,
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  async execute(args, ctx, { fail }) {
    const url = String(args.url ?? "");
    try {
      const res = await guardedWebFetch(url, {
        signal: ctx.signal,
        ...(ctx.webFetchImpl ? { fetchImpl: ctx.webFetchImpl } : {}),
        ...(ctx.webLookupImpl ? { lookupImpl: ctx.webLookupImpl } : {}),
      });
      let text: string;
      let truncated: boolean;
      try {
        ({ text, truncated } = await readBoundedResponseText(res.response));
      } finally {
        res.release();
      }
      const finalBody = truncated ? `${text}\n[truncated at 512 KiB]` : text;
      return {
        content: JSON.stringify({
          ok: res.response.ok,
          status: res.response.status,
          url: res.finalUrl,
          truncated,
          body: finalBody,
        }),
        isError: !res.response.ok,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), "web_fetch_denied");
    }
  },
};

export const webTools: readonly ToolDefinition[] = [webSearchTool, webFetchTool];

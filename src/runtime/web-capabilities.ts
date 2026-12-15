import { setTimeout as waitMs } from "node:timers/promises";
import {
  DEFAULT_WEB_USER_AGENT,
  fetchDirectWebPage,
  MAX_WEB_FETCH_BODY_CHARS,
  parseExaMcpSearchResults,
  searchViaDirectFetch,
  stripHtmlToText,
  stripInlineHtmlToSingleLine,
} from "./web-content-extractors.js";
import type { WebFetchDnsLookup } from "./web-fetch-guard.js";

export { parseExaMcpSearchResults, stripHtmlToText };

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type WebSearchSource = "custom" | "deepseek" | "exa_mcp" | "direct_fetch";

export interface WebSearchResponse {
  ok: true;
  mode: "live";
  source?: WebSearchSource;
  query: string;
  results: WebSearchResult[];
}

export interface WebFetchResponse {
  ok: true;
  mode: "live";
  url: string;
  title: string;
  rawBody: string;
}

export interface WebCapabilityFailure {
  ok: false;
  code: string;
  fallbackHint?: string;
}

export interface WebCapabilityProvider {
  webSearch(query: string): Promise<WebSearchResponse | WebCapabilityFailure>;
  webFetch(url: string): Promise<WebFetchResponse | WebCapabilityFailure>;
}

export interface WebCapabilityProviderOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: WebFetchDnsLookup;
  allowLoopbackForTesting?: boolean;
  allowedLoopbackOriginsForTesting?: ReadonlySet<string>;
  maxRedirects?: number;
  exaEndpoint?: string;
  directSearchBaseUrl?: string;
  retryDelayMs?: number;
}

const WEB_FETCH_FALLBACK_HINT =
  "目标网页抓取失败，请直接基于 <hard-rules>、<memory-index> 与已有检索摘要整理结论（必要时调用 memory_search / memory_read 查阅既有经验），切勿空手退出。";

async function delayRetry(ms: number): Promise<void> {
  if (ms <= 0) return;
  await waitMs(ms);
}

function isDeepSeekHost(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.deepseek.com";
  } catch {
    return false;
  }
}

function deepSeekRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function parseSseDataEvents(raw: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // Ignore partial SSE frames.
    }
  }
  return events;
}

// Fallback pattern inspired by J3n5en/EnsoCode (src/agent/tools/webSearch.ts): zero-key Exa MCP.
async function searchViaExaMcp(
  query: string,
  fetchImpl: typeof fetch,
  exaEndpoint: string,
): Promise<WebSearchResult[] | null> {
  try {
    const response = await fetchImpl(exaEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "web_search_exa", arguments: { query, numResults: 5 } },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const raw = await response.text();
    const frames = raw.trimStart().startsWith("{")
      ? [JSON.parse(raw) as Record<string, unknown>]
      : parseSseDataEvents(raw);
    const msg = frames.find((f) => "result" in f || "error" in f) as
      | { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
      | undefined;
    if (!msg?.result || msg.result.isError) return null;
    const text = (msg.result.content ?? []).map((p) => p.text ?? "").join("\n");
    if (!text.trim()) return null;
    const results = parseExaMcpSearchResults(text);
    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}

async function searchViaDeepSeek(
  query: string,
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[] | null> {
  try {
    const response = await fetchImpl(`${deepSeekRoot(baseUrl)}/v1/tools/search`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: query.slice(0, 128),
        count: 5,
        need_content: false,
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      results?: Array<{
        title?: string;
        url?: string;
        snippet?: string;
        summary?: string;
      }>;
    };
    const results: WebSearchResult[] = [];
    for (const item of data.results ?? []) {
      const url = typeof item.url === "string" ? item.url.trim() : "";
      if (!/^https?:\/\//.test(url)) continue;
      results.push({
        title: (item.title ?? "").trim() || url,
        url,
        snippet: (item.summary || item.snippet || "").trim().slice(0, 400),
      });
    }
    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}

async function fetchViaDeepSeek(
  url: string,
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<WebFetchResponse | null> {
  try {
    const response = await fetchImpl(`${deepSeekRoot(baseUrl)}/v1/tools/fetch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: url.slice(0, 8192) }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { title?: string; content?: string };
    const content = typeof data.content === "string" ? data.content.trim() : "";
    if (!content) return null;
    return {
      ok: true,
      mode: "live",
      url,
      title: (data.title ?? "").trim().slice(0, 120) || new URL(url).hostname,
      rawBody: content.slice(0, MAX_WEB_FETCH_BODY_CHARS),
    };
  } catch {
    return null;
  }
}

/**
 * Provides web_search and web_fetch implementations strictly for Topic Workers.
 */
export function createWebCapabilityProvider(
  env: NodeJS.ProcessEnv,
  options: WebCapabilityProviderOptions = {},
): WebCapabilityProvider {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const exaEndpoint = options.exaEndpoint ?? "https://mcp.exa.ai/mcp?tools=web_search_exa";
  const directSearchBaseUrl = options.directSearchBaseUrl ?? "https://html.duckduckgo.com/html/";
  const retryDelayMs = options.retryDelayMs ?? 400;
  const guardOptions = {
    lookupImpl: options.lookupImpl,
    allowLoopbackForTesting: options.allowLoopbackForTesting,
    allowedLoopbackOriginsForTesting: options.allowedLoopbackOriginsForTesting,
    maxRedirects: options.maxRedirects,
  };

  return {
    async webSearch(query) {
      const clean = query.trim();
      if (!clean) return { ok: false, code: "invalid_query" };
      const customEndpoint = env.WEB_SEARCH_ENDPOINT?.trim();
      if (customEndpoint) {
        try {
          const response = await fetchImpl(customEndpoint, {
            headers: {
              Accept: "text/html,application/json",
              "User-Agent": DEFAULT_WEB_USER_AGENT,
            },
            signal: AbortSignal.timeout(8_000),
          });
          if (!response.ok) return { ok: false, code: `search_http_${response.status}` };
          const html = await response.text();
          const links = [
            ...html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi),
          ];
          const results = links.slice(0, 5).map((match) => ({
            title: stripInlineHtmlToSingleLine(match[2] ?? "", 120) || clean,
            url: match[1] ?? "",
            snippet: "",
          }));
          return { ok: true, mode: "live", source: "custom", query: clean, results };
        } catch {
          return { ok: false, code: "web_search_failed" };
        }
      }

      const baseUrl = env.OPENAI_BASE_URL?.trim();
      const apiKey = env.OPENAI_API_KEY?.trim();
      if (baseUrl && apiKey && isDeepSeekHost(baseUrl)) {
        const dsResults = await searchViaDeepSeek(clean, baseUrl, apiKey, fetchImpl);
        if (dsResults) {
          return { ok: true, mode: "live", source: "deepseek", query: clean, results: dsResults };
        }
      }

      let exaResults = await searchViaExaMcp(clean, fetchImpl, exaEndpoint);
      if (!exaResults) {
        await delayRetry(retryDelayMs);
        exaResults = await searchViaExaMcp(clean, fetchImpl, exaEndpoint);
      }
      if (exaResults) {
        return { ok: true, mode: "live", source: "exa_mcp", query: clean, results: exaResults };
      }

      const directResults = await searchViaDirectFetch(
        clean,
        fetchImpl,
        directSearchBaseUrl,
        guardOptions,
      );
      if (directResults) {
        return {
          ok: true,
          mode: "live",
          source: "direct_fetch",
          query: clean,
          results: directResults,
        };
      }

      return {
        ok: false,
        code: "web_search_failed",
        fallbackHint:
          "联网搜索暂时不可用（Exa MCP 重试及直连抓取均失败）。请立即基于 <hard-rules>、<memory-index> 与已有知识直接整理结论（必要时调用 memory_search / memory_read 查阅既有经验），并在文末简注“待联网复核”，切勿空手退出。",
      };
    },

    async webFetch(url) {
      let attempt = await fetchDirectWebPage(url, fetchImpl, guardOptions);
      if (attempt.ok) return attempt.page;
      if (attempt.denied) return { ok: false, code: attempt.code };

      if (attempt.retryable) {
        await delayRetry(retryDelayMs);
        attempt = await fetchDirectWebPage(url, fetchImpl, guardOptions);
        if (attempt.ok) return attempt.page;
        if (attempt.denied) return { ok: false, code: attempt.code };
      }

      if (attempt.targetVerified) {
        const baseUrl = env.OPENAI_BASE_URL?.trim();
        const apiKey = env.OPENAI_API_KEY?.trim();
        if (baseUrl && apiKey && isDeepSeekHost(baseUrl)) {
          const dsFetched = await fetchViaDeepSeek(url, baseUrl, apiKey, fetchImpl);
          if (dsFetched) return dsFetched;
        }
      }

      return {
        ok: false,
        code: attempt.code,
        fallbackHint: WEB_FETCH_FALLBACK_HINT,
      };
    },
  };
}

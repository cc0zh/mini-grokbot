import { SseDecoder } from "@earendil-works/pi-ai/utils/sse";
import { z } from "zod";
import { startUnrefTimer } from "../infra/timers.js";
import {
  cancelResponseBodySafe,
  guardedWebFetch,
  isWebFetchDenied,
  validateWebFetchUrl,
  type WebFetchDnsLookup,
  type WebFetchFn,
  type WebFetchGuardOptions,
} from "../infra/web-fetch-guard.js";
import { type DefinedTool, defineTool, formatJsonToolResult } from "./tool-core.js";

const MAX_WEB_FETCH_BODY_CHARS = 12_000;
const MAX_WEB_RESPONSE_BYTES = 512 * 1024;
const DIRECT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_WEB_USER_AGENT =
  "Mozilla/5.0 (compatible; mini-grokbot/0.1; +https://github.com/cc0zh/mini-grokbot)";
const DEFAULT_GITHUB_SEARCH_ENDPOINT = "https://api.github.com/search/repositories";
const WEB_FETCH_FALLBACK_HINT =
  "目标网页抓取失败，请直接基于 <hard-rules>、<memory-index> 与已有检索摘要整理结论（必要时调用 memory_search / memory_read 查阅既有经验），切勿空手退出。";

type WebSearchResult = {
  title: string;
  url: string;
  snippet: string;
};

type WebSearchSource = "custom" | "deepseek" | "exa_mcp" | "direct_fetch";

interface WebSearchOk {
  ok: true;
  mode: "live";
  source?: WebSearchSource;
  query: string;
  results: WebSearchResult[];
}

interface WebFetchOk {
  ok: true;
  mode: "live";
  url: string;
  title: string;
  rawBody: string;
}

interface WebFailure {
  ok: false;
  code: string;
  fallbackHint?: string;
}

export interface WebCapabilityProvider {
  webSearch(query: string): Promise<
    | {
        ok: true;
        mode: "live";
        source?: "custom" | "deepseek" | "exa_mcp" | "direct_fetch";
        query: string;
        results: WebSearchResult[];
      }
    | { ok: false; code: string; fallbackHint?: string }
  >;
  webFetch(
    url: string,
  ): Promise<
    | { ok: true; mode: "live"; url: string; title: string; rawBody: string }
    | { ok: false; code: string; fallbackHint?: string }
  >;
}

export interface WebCapabilityProviderOptions {
  fetchImpl?: WebFetchFn;
  lookupImpl?: WebFetchDnsLookup;
  allowLoopbackForTesting?: boolean;
  allowedLoopbackOriginsForTesting?: ReadonlySet<string>;
  maxRedirects?: number;
  maxResponseBytes?: number;
  exaEndpoint?: string;
  directSearchBaseUrl?: string;
  githubSearchEndpoint?: string;
  retryDelayMs?: number;
}

class WebResponseOversizeError extends Error {
  readonly code = "response_too_large" as const;
  constructor(maxBytes: number) {
    super(`Response body exceeded maximum byte limit (${maxBytes} bytes)`);
    this.name = "WebResponseOversizeError";
  }
}

function isWebResponseOversize(err: unknown): err is WebResponseOversizeError {
  return err instanceof WebResponseOversizeError;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes = MAX_WEB_RESPONSE_BYTES,
): Promise<Buffer> {
  const rawCl = response.headers.get("content-length")?.trim();
  if (rawCl && /^\d+$/.test(rawCl)) {
    const declaredLen = Number.parseInt(rawCl, 10);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      await cancelResponseBodySafe(response);
      throw new WebResponseOversizeError(maxBytes);
    }
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("web_response_too_large").catch(() => {});
        throw new WebResponseOversizeError(maxBytes);
      }
      chunks.push(chunk);
    }
  } catch (err) {
    if (!isWebResponseOversize(err)) {
      await reader.cancel("web_response_stream_error").catch(() => {});
    }
    throw err;
  }
  return Buffer.concat(chunks, totalBytes);
}

async function readBoundedResponseText(response: Response, maxBytes = MAX_WEB_RESPONSE_BYTES) {
  return (await readBoundedResponseBytes(response, maxBytes)).toString("utf8");
}

async function readBoundedResponseJson<T>(
  response: Response,
  maxBytes = MAX_WEB_RESPONSE_BYTES,
): Promise<T> {
  return JSON.parse(await readBoundedResponseText(response, maxBytes)) as T;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&#(\d{1,6});/g, (full, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    });
}

function stripHtmlNoiseBlocks(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ");
}

function stripLayoutChromeBlocks(html: string): string {
  return html
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, " ")
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, " ");
}

function htmlFragmentToPlainText(fragment: string, maxChars: number): string {
  const withBreaks = fragment
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|pre|blockquote|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withBreaks)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}

function stripHtmlToText(html: string, maxChars = MAX_WEB_FETCH_BODY_CHARS): string {
  const cleaned = stripHtmlNoiseBlocks(html);
  const articles = [...cleaned.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)]
    .map((m) => m[1] ?? "")
    .filter(Boolean);
  if (articles.length > 0) {
    const articleText = htmlFragmentToPlainText(articles.join("\n\n"), maxChars);
    if (articleText.length >= 80) return articleText;
  }
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned);
  if (mainMatch?.[1]) {
    const mainText = htmlFragmentToPlainText(stripLayoutChromeBlocks(mainMatch[1]), maxChars);
    if (mainText.length >= 80) return mainText;
  }
  const chromeStripped = htmlFragmentToPlainText(stripLayoutChromeBlocks(cleaned), maxChars);
  return chromeStripped.length > 0 ? chromeStripped : htmlFragmentToPlainText(cleaned, maxChars);
}

function stripInlineHtmlToSingleLine(html: string, maxChars: number): string {
  return stripHtmlToText(html, maxChars).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function isHtmlPayload(contentType: string, rawText: string): boolean {
  return (
    /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b|<title\b)/i.test(rawText) ||
    /\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)
  );
}

function formatPlainOrHtmlPage(
  reportedUrl: string,
  parsedUrl: URL,
  contentType: string,
  rawText: string,
): WebFetchOk {
  if (!isHtmlPayload(contentType, rawText)) {
    const normalized = rawText
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, MAX_WEB_FETCH_BODY_CHARS);
    const headingMatch = /^#\s+(.+)$/m.exec(normalized);
    const lastSeg = parsedUrl.pathname.split("/").filter(Boolean).at(-1);
    const fallbackTitle = headingMatch?.[1]?.trim() || lastSeg || parsedUrl.hostname;
    return {
      ok: true,
      mode: "live",
      url: reportedUrl,
      title: fallbackTitle.slice(0, 120),
      rawBody: normalized,
    };
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawText);
  const extractedTitle = titleMatch ? stripInlineHtmlToSingleLine(titleMatch[1] ?? "", 120) : "";
  return {
    ok: true,
    mode: "live",
    url: reportedUrl,
    title: extractedTitle || parsedUrl.hostname,
    rawBody: stripHtmlToText(rawText, MAX_WEB_FETCH_BODY_CHARS),
  };
}

function parseExaMcpSearchResults(text: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  for (const block of text.split(/(?=^Title:\s*)/m)) {
    const title = (/^Title:\s*(.+)$/m.exec(block)?.[1] ?? "").trim();
    const url = (/^URL:\s*(\S+)$/m.exec(block)?.[1] ?? "").trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) continue;
    if (results.some((r) => r.url === url)) continue;
    const bodyMatch = /^(?:Highlights|Text):\s*([\s\S]*)$/m.exec(block);
    const snippet = (bodyMatch?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
    results.push({ title: title || url, url, snippet });
    if (results.length >= 5) break;
  }
  return results;
}

async function tryFetchGitHubSpecialTarget(
  originalUrl: string,
  parsed: URL,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebFetchOk | null> {
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  const blobMatch = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(parsed.pathname);
  if (blobMatch) {
    const rawUrl = `https://raw.githubusercontent.com/${blobMatch[1]}/${blobMatch[2]}/${blobMatch[3]}`;
    try {
      const { response } = await guardedWebFetch(rawUrl, {
        ...guardBase,
        headers: {
          Accept: "text/plain,text/markdown,*/*",
          "User-Agent": DEFAULT_WEB_USER_AGENT,
        },
        timeoutMs: DIRECT_FETCH_TIMEOUT_MS,
      });
      if (response.ok) {
        const raw = await readBoundedResponseText(response, maxResponseBytes);
        return formatPlainOrHtmlPage(originalUrl, parsed, "text/plain", raw);
      }
      await cancelResponseBodySafe(response);
    } catch (err) {
      if (isWebFetchDenied(err) || isWebResponseOversize(err)) throw err;
      return null;
    }
  }
  const issueMatch = /^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d+)(?:\/|$)/.exec(parsed.pathname);
  if (!issueMatch) return null;
  const apiUrl = `https://api.github.com/repos/${issueMatch[1]}/${issueMatch[2]}/issues/${issueMatch[3]}`;
  try {
    const { response } = await guardedWebFetch(apiUrl, {
      ...guardBase,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      timeoutMs: DIRECT_FETCH_TIMEOUT_MS,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return null;
    }
    const data = await readBoundedResponseJson<{
      title?: string;
      state?: string;
      body?: string | null;
    }>(response, maxResponseBytes);
    const cleanTitle = (data.title ?? "").trim();
    const header = cleanTitle ? `# ${cleanTitle}${data.state ? ` [${data.state}]` : ""}` : "";
    const bodyText = [header, (data.body ?? "").trim()]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, MAX_WEB_FETCH_BODY_CHARS);
    if (!bodyText) return null;
    return {
      ok: true,
      mode: "live",
      url: originalUrl,
      title: (cleanTitle || parsed.hostname).slice(0, 120),
      rawBody: bodyText,
    };
  } catch (err) {
    if (isWebFetchDenied(err) || isWebResponseOversize(err)) throw err;
    return null;
  }
}

async function fetchDirectWebPage(
  url: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<
  | { readonly ok: true; readonly page: WebFetchOk }
  | {
      readonly ok: false;
      readonly code: string;
      readonly retryable: boolean;
      readonly denied: boolean;
      readonly targetVerified: boolean;
    }
> {
  let targetVerified = false;
  try {
    const parsedInitial = await validateWebFetchUrl(url, guardBase);
    targetVerified = true;
    const ghPage = await tryFetchGitHubSpecialTarget(
      url,
      parsedInitial,
      guardBase,
      maxResponseBytes,
    );
    if (ghPage) return { ok: true, page: ghPage };

    const { response, finalUrl, parsedFinalUrl, redirectCount } = await guardedWebFetch(url, {
      ...guardBase,
      headers: {
        Accept: "text/html,text/plain,text/markdown,application/json",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      timeoutMs: DIRECT_FETCH_TIMEOUT_MS,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return {
        ok: false,
        code: `fetch_http_${response.status}`,
        retryable: response.status >= 500 || response.status === 429,
        denied: false,
        targetVerified: true,
      };
    }
    const rawText = await readBoundedResponseText(response, maxResponseBytes);
    const contentType = response.headers.get("content-type") ?? "";
    const reportedUrl = redirectCount > 0 ? finalUrl : url;
    return {
      ok: true,
      page: formatPlainOrHtmlPage(reportedUrl, parsedFinalUrl, contentType, rawText),
    };
  } catch (err) {
    if (isWebFetchDenied(err)) {
      return {
        ok: false,
        code: err.code,
        retryable: false,
        denied: true,
        targetVerified: false,
      };
    }
    if (isWebResponseOversize(err)) {
      return {
        ok: false,
        code: err.code,
        retryable: false,
        denied: false,
        targetVerified: false,
      };
    }
    return {
      ok: false,
      code: "web_fetch_failed",
      retryable: true,
      denied: false,
      targetVerified,
    };
  }
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const href = rawHref.trim();
  if (!href) return "";
  try {
    const normalized = href.startsWith("//") ? `https:${href}` : href;
    const parsed = new URL(normalized, "https://html.duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg && /^https?:\/\//.test(uddg)) return uddg;
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    return /^https?:\/\//.test(href) ? href : "";
  }
  return "";
}

async function searchViaDuckDuckGoHtml(
  query: string,
  directSearchBaseUrl: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebSearchResult[] | null> {
  try {
    const separator = directSearchBaseUrl.includes("?") ? "&" : "?";
    const targetUrl = `${directSearchBaseUrl}${separator}q=${encodeURIComponent(query)}`;
    const { response } = await guardedWebFetch(targetUrl, {
      ...guardBase,
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      timeoutMs: 10_000,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return null;
    }
    const html = await readBoundedResponseText(response, maxResponseBytes);
    const linkMatches = [
      ...html.matchAll(
        /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
      ),
    ];
    const snippetMatches = [
      ...html.matchAll(
        /<(?:a|div|span)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi,
      ),
    ];
    const results: WebSearchResult[] = [];
    for (const [idx, match] of linkMatches.entries()) {
      const url = unwrapDuckDuckGoUrl(match[1] ?? "");
      if (!url || results.some((r) => r.url === url)) continue;
      const title = stripInlineHtmlToSingleLine(match[2] ?? "", 140) || url;
      const snippet = stripInlineHtmlToSingleLine(snippetMatches[idx]?.[1] ?? "", 400);
      results.push({ title, url, snippet });
      if (results.length >= 5) break;
    }
    return results.length > 0 ? results : null;
  } catch (err) {
    if (isWebFetchDenied(err) || isWebResponseOversize(err)) throw err;
    return null;
  }
}

async function searchViaGitHubPublicApi(
  query: string,
  githubSearchEndpoint: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebSearchResult[] | null> {
  try {
    const separator = githubSearchEndpoint.includes("?") ? "&" : "?";
    const endpoint = `${githubSearchEndpoint}${separator}q=${encodeURIComponent(query.slice(0, 160))}&per_page=5`;
    const { response } = await guardedWebFetch(endpoint, {
      ...guardBase,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      timeoutMs: 10_000,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return null;
    }
    const data = await readBoundedResponseJson<{
      items?: Array<{
        full_name?: string;
        html_url?: string;
        description?: string | null;
        stargazers_count?: number;
      }>;
    }>(response, maxResponseBytes);
    const results: WebSearchResult[] = [];
    for (const item of data.items ?? []) {
      const url = typeof item.html_url === "string" ? item.html_url.trim() : "";
      if (!/^https?:\/\//.test(url) || results.some((r) => r.url === url)) continue;
      const stars = typeof item.stargazers_count === "number" ? ` (★${item.stargazers_count})` : "";
      const name = (item.full_name ?? "").trim();
      results.push({
        title: `${name || url}${stars}`,
        url,
        snippet: (item.description ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
      });
      if (results.length >= 5) break;
    }
    return results.length > 0 ? results : null;
  } catch (err) {
    if (isWebFetchDenied(err) || isWebResponseOversize(err)) throw err;
    return null;
  }
}

async function searchViaDirectFetch(
  query: string,
  directSearchBaseUrl: string,
  githubSearchEndpoint: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebSearchResult[] | null> {
  const inlineUrlMatch = /https?:\/\/[^\s"'<>]+/i.exec(query);
  if (inlineUrlMatch) {
    const targetUrl = inlineUrlMatch[0];
    const directPage = await fetchDirectWebPage(targetUrl, guardBase, maxResponseBytes);
    if (directPage.ok && directPage.page.rawBody) {
      return [
        {
          title: directPage.page.title || targetUrl,
          url: targetUrl,
          snippet: directPage.page.rawBody.replace(/\s+/g, " ").slice(0, 400),
        },
      ];
    }
  }
  const ddgResults = await searchViaDuckDuckGoHtml(
    query,
    directSearchBaseUrl,
    guardBase,
    maxResponseBytes,
  );
  return (
    ddgResults ??
    (await searchViaGitHubPublicApi(query, githubSearchEndpoint, guardBase, maxResponseBytes))
  );
}

async function delayRetry(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    startUnrefTimer(resolve, ms);
  });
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

function parseExaResponse(body: Buffer) {
  const decoder = new SseDecoder();
  const frames = decoder.push(body).concat(decoder.end());
  // Exa can also return an unframed JSON-RPC response.
  if (frames.length === 0) return JSON.parse(body.toString("utf8"));
  for (const { data } of frames) {
    if (!data || data === "[DONE]") continue;
    try {
      const msg = JSON.parse(data);
      if (msg && typeof msg === "object" && ("result" in msg || "error" in msg)) return msg;
    } catch {
      // Ignore malformed frames and keep looking for the JSON-RPC response.
    }
  }
  return null;
}

async function searchViaExaMcp(
  query: string,
  exaEndpoint: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebSearchResult[] | null> {
  try {
    const { response } = await guardedWebFetch(exaEndpoint, {
      ...guardBase,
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
      timeoutMs: 15_000,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return null;
    }
    const body = await readBoundedResponseBytes(response, maxResponseBytes);
    const msg = parseExaResponse(body) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    } | null;
    if (!msg?.result || msg.result.isError) return null;
    const text = (msg.result.content ?? []).map((p) => p.text ?? "").join("\n");
    if (!text.trim()) return null;
    const results = parseExaMcpSearchResults(text);
    return results.length > 0 ? results : null;
  } catch (err) {
    if (isWebFetchDenied(err) || isWebResponseOversize(err)) throw err;
    return null;
  }
}

async function searchViaDeepSeek(
  query: string,
  baseUrl: string,
  apiKey: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebSearchResult[] | null> {
  try {
    const { response } = await guardedWebFetch(`${deepSeekRoot(baseUrl)}/v1/tools/search`, {
      ...guardBase,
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
      timeoutMs: 12_000,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return null;
    }
    const data = await readBoundedResponseJson<{
      results?: Array<{
        title?: string;
        url?: string;
        snippet?: string;
        summary?: string;
      }>;
    }>(response, maxResponseBytes);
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
  } catch (err) {
    if (isWebFetchDenied(err) || isWebResponseOversize(err)) throw err;
    return null;
  }
}

async function fetchViaDeepSeek(
  url: string,
  baseUrl: string,
  apiKey: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebFetchOk | null> {
  try {
    const { response } = await guardedWebFetch(`${deepSeekRoot(baseUrl)}/v1/tools/fetch`, {
      ...guardBase,
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: url.slice(0, 8192) }),
      timeoutMs: 12_000,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return null;
    }
    const data = await readBoundedResponseJson<{ title?: string; content?: string }>(
      response,
      maxResponseBytes,
    );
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

function withConfiguredEndpointLoopbackOrigin(
  endpoint: string,
  guardBase: WebFetchGuardOptions,
): WebFetchGuardOptions {
  try {
    const origin = new URL(endpoint.trim()).origin;
    const merged = new Set(guardBase.allowedLoopbackOriginsForTesting);
    merged.add(origin);
    return { ...guardBase, allowedLoopbackOriginsForTesting: merged };
  } catch {
    return guardBase;
  }
}

async function executeCustomWebSearch(
  query: string,
  customEndpoint: string,
  guardBase: WebFetchGuardOptions,
  maxResponseBytes: number,
): Promise<WebSearchOk | WebFailure> {
  try {
    const { response } = await guardedWebFetch(customEndpoint, {
      ...withConfiguredEndpointLoopbackOrigin(customEndpoint, guardBase),
      headers: {
        Accept: "text/html,application/json",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      timeoutMs: 8_000,
    });
    if (!response.ok) {
      await cancelResponseBodySafe(response);
      return { ok: false, code: `search_http_${response.status}` };
    }
    const html = await readBoundedResponseText(response, maxResponseBytes);
    const links = [
      ...html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi),
    ];
    const results = links.slice(0, 5).map((match) => ({
      title: stripInlineHtmlToSingleLine(match[2] ?? "", 120) || query,
      url: match[1] ?? "",
      snippet: "",
    }));
    return { ok: true, mode: "live", source: "custom", query, results };
  } catch (err) {
    if (isWebFetchDenied(err) || isWebResponseOversize(err)) {
      return { ok: false, code: err.code };
    }
    return { ok: false, code: "web_search_failed" };
  }
}

export function createWebCapabilityProvider(
  env: NodeJS.ProcessEnv,
  options: WebCapabilityProviderOptions = {},
): WebCapabilityProvider {
  const exaEndpoint = options.exaEndpoint ?? "https://mcp.exa.ai/mcp?tools=web_search_exa";
  const directSearchBaseUrl = options.directSearchBaseUrl ?? "https://html.duckduckgo.com/html/";
  const githubSearchEndpoint = options.githubSearchEndpoint ?? DEFAULT_GITHUB_SEARCH_ENDPOINT;
  const retryDelayMs = options.retryDelayMs ?? 400;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_WEB_RESPONSE_BYTES;
  const guardBase: WebFetchGuardOptions = {
    fetchImpl: options.fetchImpl,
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
        return executeCustomWebSearch(clean, customEndpoint, guardBase, maxResponseBytes);
      }

      try {
        const baseUrl = env.OPENAI_BASE_URL?.trim();
        const apiKey = env.OPENAI_API_KEY?.trim();
        if (baseUrl && apiKey && isDeepSeekHost(baseUrl)) {
          const dsResults = await searchViaDeepSeek(
            clean,
            baseUrl,
            apiKey,
            guardBase,
            maxResponseBytes,
          );
          if (dsResults) {
            return { ok: true, mode: "live", source: "deepseek", query: clean, results: dsResults };
          }
        }

        let exaResults = await searchViaExaMcp(clean, exaEndpoint, guardBase, maxResponseBytes);
        if (!exaResults) {
          await delayRetry(retryDelayMs);
          exaResults = await searchViaExaMcp(clean, exaEndpoint, guardBase, maxResponseBytes);
        }
        if (exaResults) {
          return { ok: true, mode: "live", source: "exa_mcp", query: clean, results: exaResults };
        }

        const directResults = await searchViaDirectFetch(
          clean,
          directSearchBaseUrl,
          githubSearchEndpoint,
          guardBase,
          maxResponseBytes,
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
      } catch (err) {
        if (isWebFetchDenied(err) || isWebResponseOversize(err)) {
          return { ok: false, code: err.code };
        }
      }

      return {
        ok: false,
        code: "web_search_failed",
        fallbackHint:
          "联网搜索暂时不可用（Exa MCP 重试及直连抓取均失败）。请立即基于 <hard-rules>、<memory-index> 与已有知识直接整理结论（必要时调用 memory_search / memory_read 查阅既有经验），并在文末简注“待联网复核”，切勿空手退出。",
      };
    },

    async webFetch(url) {
      let attempt = await fetchDirectWebPage(url, guardBase, maxResponseBytes);
      if (attempt.ok) return attempt.page;
      if (attempt.denied) return { ok: false, code: attempt.code };

      if (attempt.retryable) {
        await delayRetry(retryDelayMs);
        attempt = await fetchDirectWebPage(url, guardBase, maxResponseBytes);
        if (attempt.ok) return attempt.page;
        if (attempt.denied) return { ok: false, code: attempt.code };
      }

      if (attempt.targetVerified) {
        const baseUrl = env.OPENAI_BASE_URL?.trim();
        const apiKey = env.OPENAI_API_KEY?.trim();
        if (baseUrl && apiKey && isDeepSeekHost(baseUrl)) {
          const dsFetched = await fetchViaDeepSeek(
            url,
            baseUrl,
            apiKey,
            guardBase,
            maxResponseBytes,
          );
          if (dsFetched) return dsFetched;
        }
      }

      return { ok: false, code: attempt.code, fallbackHint: WEB_FETCH_FALLBACK_HINT };
    },
  };
}

const webSearchTool = defineTool({
  descriptor: {
    id: "web_search",
    label: "联网搜索",
    risk: "read",
    progressPhrase: "正在联网搜索",
    detailField: "query",
    capabilityPack: "web_search_fetch",
    delegatedPolicy: "allow",
  },
  description: "主题工作区联网搜索（仅限已挂载 web_search_fetch 能力包的执行会话使用）。",
  schema: z.strictObject({ query: z.string().min(1) }),
  select: ({ toolHandlers, webSearch }) => ({ fn: toolHandlers?.web_search, webSearch }),
  async execute({ fn, webSearch }, { query }) {
    const result = fn
      ? await fn({ query })
      : webSearch
        ? await webSearch(query)
        : { ok: false, code: "web_search_not_configured" };
    return formatJsonToolResult(result);
  },
});

const webFetchTool = defineTool({
  descriptor: {
    id: "web_fetch",
    label: "读取网页",
    risk: "read",
    progressPhrase: "正在读取网页",
    detailField: "url",
    detailFormat: "hostname",
    capabilityPack: "web_search_fetch",
    delegatedPolicy: "allow",
  },
  description: "主题工作区网页正文抓取（仅限已挂载 web_search_fetch 能力包的执行会话使用）。",
  schema: z.strictObject({ url: z.string().min(1) }),
  select: ({ toolHandlers, webFetch }) => ({ fn: toolHandlers?.web_fetch, webFetch }),
  async execute({ fn, webFetch }, { url }) {
    const result = fn
      ? await fn({ url })
      : webFetch
        ? await webFetch(url)
        : { ok: false, code: "web_fetch_not_configured" };
    return formatJsonToolResult(result);
  },
});

export const WEB_TOOLS: readonly DefinedTool[] = Object.freeze([webSearchTool, webFetchTool]);

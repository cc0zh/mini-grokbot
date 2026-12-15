import type { WebFetchResponse, WebSearchResult } from "./web-capabilities.js";
import {
  guardedWebFetch,
  isWebFetchDenied,
  validateWebFetchUrl,
  type WebFetchGuardOptions,
  type WebFetchValidateOptions,
} from "./web-fetch-guard.js";

export const MAX_WEB_FETCH_BODY_CHARS = 12_000;
export const DIRECT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_WEB_USER_AGENT =
  "Mozilla/5.0 (compatible; mini-grokbot/0.1; +https://github.com/cc0zh/mini-grokbot)";

export type DirectWebPageFetchResult =
  | {
      readonly ok: true;
      readonly page: WebFetchResponse;
      readonly finalUrl: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly retryable: boolean;
      readonly denied: boolean;
      readonly targetVerified: boolean;
    };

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

export function stripHtmlToText(html: string, maxChars = MAX_WEB_FETCH_BODY_CHARS): string {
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

export function stripInlineHtmlToSingleLine(html: string, maxChars: number): string {
  return stripHtmlToText(html, maxChars).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function isHtmlPayload(contentType: string, rawText: string): boolean {
  if (/^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b|<title\b)/i.test(rawText)) return true;
  if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) return true;
  return false;
}

function formatPlainOrHtmlPage(
  reportedUrl: string,
  parsedUrl: URL,
  contentType: string,
  rawText: string,
): WebFetchResponse {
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

export function parseExaMcpSearchResults(text: string): WebSearchResult[] {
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
): Promise<WebFetchResponse | null> {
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
        return formatPlainOrHtmlPage(originalUrl, parsed, "text/plain", await response.text());
      }
    } catch (err) {
      if (isWebFetchDenied(err)) throw err;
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
    if (!response.ok) return null;
    const data = (await response.json()) as {
      title?: string;
      state?: string;
      body?: string | null;
    };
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
    if (isWebFetchDenied(err)) throw err;
    return null;
  }
}

export async function fetchDirectWebPage(
  url: string,
  fetchImpl: typeof fetch,
  guardOptions: WebFetchValidateOptions & { readonly maxRedirects?: number | undefined } = {},
): Promise<DirectWebPageFetchResult> {
  let targetVerified = false;
  try {
    const parsedInitial = await validateWebFetchUrl(url, guardOptions);
    targetVerified = true;
    const guardBase: WebFetchGuardOptions = {
      ...guardOptions,
      fetchImpl,
    };
    const ghPage = await tryFetchGitHubSpecialTarget(url, parsedInitial, guardBase);
    if (ghPage) return { ok: true, page: ghPage, finalUrl: parsedInitial.toString() };

    const { response, finalUrl, parsedFinalUrl, redirectCount } = await guardedWebFetch(url, {
      ...guardBase,
      headers: {
        Accept: "text/html,text/plain,text/markdown,application/json",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      timeoutMs: DIRECT_FETCH_TIMEOUT_MS,
    });
    if (!response.ok) {
      return {
        ok: false,
        code: `fetch_http_${response.status}`,
        retryable: response.status >= 500 || response.status === 429,
        denied: false,
        targetVerified: true,
      };
    }
    const rawText = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const reportedUrl = redirectCount > 0 ? finalUrl : url;
    return {
      ok: true,
      page: formatPlainOrHtmlPage(reportedUrl, parsedFinalUrl, contentType, rawText),
      finalUrl,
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
  fetchImpl: typeof fetch,
  directSearchBaseUrl: string,
): Promise<WebSearchResult[] | null> {
  try {
    const response = await fetchImpl(`${directSearchBaseUrl}?q=${encodeURIComponent(query)}`, {
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const html = await response.text();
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
  } catch {
    return null;
  }
}

async function searchViaGitHubPublicApi(
  query: string,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[] | null> {
  try {
    const endpoint = `https://api.github.com/search/repositories?q=${encodeURIComponent(query.slice(0, 160))}&per_page=5`;
    const response = await fetchImpl(endpoint, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": DEFAULT_WEB_USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      items?: Array<{
        full_name?: string;
        html_url?: string;
        description?: string | null;
        stargazers_count?: number;
      }>;
    };
    const results: WebSearchResult[] = [];
    for (const item of data.items ?? []) {
      const url = typeof item.html_url === "string" ? item.html_url.trim() : "";
      if (!/^https?:\/\//.test(url) || results.some((r) => r.url === url)) continue;
      const stars = typeof item.stargazers_count === "number" ? ` (★${item.stargazers_count})` : "";
      const name = (item.full_name ?? "").trim();
      const title = `${name || url}${stars}`;
      const snippet = (item.description ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
      results.push({ title, url, snippet });
      if (results.length >= 5) break;
    }
    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}

export async function searchViaDirectFetch(
  query: string,
  fetchImpl: typeof fetch,
  directSearchBaseUrl: string,
  guardOptions?: WebFetchValidateOptions & { readonly maxRedirects?: number | undefined },
): Promise<WebSearchResult[] | null> {
  const inlineUrlMatch = /https?:\/\/[^\s"'<>]+/i.exec(query);
  if (inlineUrlMatch) {
    const targetUrl = inlineUrlMatch[0];
    const directPage = await fetchDirectWebPage(targetUrl, fetchImpl, guardOptions);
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
  const ddgResults = await searchViaDuckDuckGoHtml(query, fetchImpl, directSearchBaseUrl);
  return ddgResults ?? searchViaGitHubPublicApi(query, fetchImpl);
}

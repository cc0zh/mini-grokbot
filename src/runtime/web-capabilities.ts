export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResponse {
  ok: true;
  mode: "stub" | "live";
  query: string;
  results: WebSearchResult[];
}

export interface WebFetchResponse {
  ok: true;
  mode: "stub" | "live";
  url: string;
  title: string;
  rawBody: string;
}

export interface WebCapabilityProvider {
  webSearch(query: string): Promise<WebSearchResponse | { ok: false; code: string }>;
  webFetch(url: string): Promise<WebFetchResponse | { ok: false; code: string }>;
}

const MAX_WEB_FETCH_BODY_CHARS = 4_096;

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_WEB_FETCH_BODY_CHARS);
}

function stubSearchResults(query: string): WebSearchResult[] {
  const q = query.trim();
  if (/面试|系统设计|岗位|八股|算法/.test(q)) {
    return [
      {
        title: "高并发系统设计高频考点清单（2026 后端岗）",
        url: "https://desk.local.invalid/interview/system-design-checklist",
        snippet: "覆盖限流熔断、幂等状态机、读写分离与延迟队列排查套路，建议配合最近项目案例复盘。",
      },
      {
        title: "AI Agent 工程化面试追问 12 题",
        url: "https://desk.local.invalid/interview/agent-engineering-qa",
        snippet: "重点考察工具鉴权闸门、上下文预算裁剪、长任务失败恢复与人机协同边界。",
      },
    ];
  }
  if (/调研|项目|架构|竞品|sqlite|hono/i.test(q)) {
    return [
      {
        title: "本地优先个人 AI 指挥台架构实践",
        url: "https://desk.local.invalid/research/local-first-command-desk",
        snippet:
          "采用控制面/执行面解耦与按主题隔离的能力包设计，减少主对话噪音并保留可验证状态层。",
      },
      {
        title: "Node.js 22 SQLite STRICT + SSE 断线重连模式对比",
        url: "https://desk.local.invalid/research/sqlite-strict-sse-notes",
        snippet: "原地块级刷新配合独立状态表可保证 100% 用户勾选留存率，并维持低延迟长连接恢复。",
      },
    ];
  }
  return [
    {
      title: `主题资料索引：${q.slice(0, 40)}`,
      url: "https://desk.local.invalid/notes/topic-brief",
      snippet: `围绕「${q.slice(0, 60)}」整理的最新公开参考要点与可执行行动项。`,
    },
    {
      title: "结构化行动清单与风险核对模板",
      url: "https://desk.local.invalid/notes/action-template",
      snippet: "将调研结论拆分为已确认事实、关键风险与下一步核对项，便于直接沉淀到主题 Page。",
    },
  ];
}

function stubFetchBody(url: string): WebFetchResponse {
  if (url.includes("interview")) {
    return {
      ok: true,
      mode: "stub",
      url,
      title: "后端与 AI 工程面试冲刺参考正文",
      rawBody:
        "[RAW_WEB_BODY] 第一部分：系统设计必考限流（令牌桶/漏桶）、幂等提交（submission_id 去重）与乐观锁版本控制。第二部分：Agent 架构需讲清 ToolGate 越权拦截与上下文隔离。第三部分：建议准备 2 个量化指标支撑的项目深挖案例。",
    };
  }
  if (url.includes("research")) {
    return {
      ok: true,
      mode: "stub",
      url,
      title: "个人项目调研参考正文",
      rawBody:
        "[RAW_WEB_BODY] 调研对比发现，多面板同时弹窗会显著拉高认知负担；通过唯一唤醒队列 + 后台 Worker 静默沉淀活 Page，可在不打断主线的前提下持续推进项目调研。",
    };
  }
  return {
    ok: true,
    mode: "stub",
    url,
    title: "网页参考正文",
    rawBody: `[RAW_WEB_BODY] 目标页面（${url}）核心要点：1) 先核对主题历史背景，再补充外部依据；2) 所有结论以简洁区块写入主题活 Page；3) 原始网页正文仅停留在 Worker 沙箱内。`,
  };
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
async function searchViaExaMcp(query: string): Promise<WebSearchResult[] | null> {
  try {
    const response = await fetch("https://mcp.exa.ai/mcp?tools=web_search_exa", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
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

    const results: WebSearchResult[] = [];
    for (const match of text.matchAll(
      /^Title:\s*(.+)\r?\nURL:\s*(\S+)(?:\r?\nText:\s*([^\n]+))?/gm,
    )) {
      const title = (match[1] ?? "").trim();
      const url = (match[2] ?? "").trim();
      const snippet = (match[3] ?? "").trim().slice(0, 400);
      if (!/^https?:\/\//.test(url)) continue;
      if (results.some((r) => r.url === url)) continue;
      results.push({ title: title || url, url, snippet });
      if (results.length >= 5) break;
    }
    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}

async function searchViaDeepSeek(
  query: string,
  baseUrl: string,
  apiKey: string,
): Promise<WebSearchResult[] | null> {
  try {
    const response = await fetch(`${deepSeekRoot(baseUrl)}/v1/tools/search`, {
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
): Promise<WebFetchResponse | null> {
  try {
    const response = await fetch(`${deepSeekRoot(baseUrl)}/v1/tools/fetch`, {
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
 * Provides V1 web_search and web_fetch implementations strictly for Topic Workers.
 * Uses deterministic offline stubs unless AI_MODE=live (and WEB_CAPABILITY_MODE !== 'stub').
 */
export function createWebCapabilityProvider(env: NodeJS.ProcessEnv): WebCapabilityProvider {
  const liveEnabled = env.AI_MODE === "live" && env.WEB_CAPABILITY_MODE !== "stub";

  return {
    async webSearch(query) {
      const clean = query.trim();
      if (!clean) return { ok: false, code: "invalid_query" };
      if (!liveEnabled) {
        return {
          ok: true,
          mode: "stub",
          query: clean,
          results: stubSearchResults(clean),
        };
      }
      const customEndpoint = env.WEB_SEARCH_ENDPOINT?.trim();
      if (customEndpoint) {
        try {
          const response = await fetch(customEndpoint, {
            headers: { Accept: "text/html,application/json" },
            signal: AbortSignal.timeout(8_000),
          });
          if (!response.ok) return { ok: false, code: `search_http_${response.status}` };
          const html = await response.text();
          const links = [
            ...html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi),
          ];
          const results = links.slice(0, 5).map((match) => ({
            title: stripHtmlToText(match[2] ?? "").slice(0, 120) || clean,
            url: match[1] ?? "",
            snippet: "",
          }));
          return { ok: true, mode: "live", query: clean, results };
        } catch {
          return { ok: false, code: "web_search_failed" };
        }
      }

      const baseUrl = env.OPENAI_BASE_URL?.trim();
      const apiKey = env.OPENAI_API_KEY?.trim();
      if (baseUrl && apiKey && isDeepSeekHost(baseUrl)) {
        const dsResults = await searchViaDeepSeek(clean, baseUrl, apiKey);
        if (dsResults) return { ok: true, mode: "live", query: clean, results: dsResults };
      }

      const exaResults = await searchViaExaMcp(clean);
      if (exaResults) return { ok: true, mode: "live", query: clean, results: exaResults };

      return { ok: false, code: "web_search_failed" };
    },

    async webFetch(url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false, code: "invalid_url" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, code: "unsupported_protocol" };
      }
      const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
      if (!liveEnabled && !isLoopback) {
        return stubFetchBody(url);
      }
      if (liveEnabled && !isLoopback) {
        const baseUrl = env.OPENAI_BASE_URL?.trim();
        const apiKey = env.OPENAI_API_KEY?.trim();
        if (baseUrl && apiKey && isDeepSeekHost(baseUrl)) {
          const dsFetched = await fetchViaDeepSeek(url, baseUrl, apiKey);
          if (dsFetched) return dsFetched;
        }
      }
      try {
        const response = await fetch(parsed, {
          headers: { Accept: "text/html,text/plain,application/json" },
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) return { ok: false, code: `fetch_http_${response.status}` };
        const html = await response.text();
        const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
        return {
          ok: true,
          mode: liveEnabled ? "live" : "stub",
          url,
          title: titleMatch ? stripHtmlToText(titleMatch[1] ?? "").slice(0, 120) : parsed.hostname,
          rawBody: stripHtmlToText(html),
        };
      } catch {
        return { ok: false, code: "web_fetch_failed" };
      }
    },
  };
}

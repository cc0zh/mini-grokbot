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
    .slice(0, 16_384);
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
      try {
        const endpoint =
          env.WEB_SEARCH_ENDPOINT?.trim() ||
          `https://html.duckduckgo.com/html/?q=${encodeURIComponent(clean)}`;
        const response = await fetch(endpoint, {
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

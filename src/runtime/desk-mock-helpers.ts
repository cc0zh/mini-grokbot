import { MAX_WORKER_RECEIPT_SUMMARY, type Topic } from "../contracts/index.js";
import type { TopicSummaryView } from "../orchestration/command-desk.js";
import type {
  DeskSituationSnapshot,
  SecretaryTurnInput,
} from "../orchestration/desk-coordinator.js";
import type { WebSearchResponse } from "./web-capabilities.js";

export const RAW_WEB_MARKER = "[RAW_WEB_BODY]";

export function unescapePromptData(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export interface ParsedCallbackUpdate {
  kind: string;
  topicId: string;
  topicTitle: string;
  workerSessionId: string;
  pageId: string;
  pageTitle: string;
  pageVersion: string;
  blocker: string;
  needsUserInput: string;
  retryBudget: string;
  summary: string;
}

export function parseCallbackUpdates(xml: string): ParsedCallbackUpdate[] {
  const items: ParsedCallbackUpdate[] = [];
  const updateRe = /<update\s+([^>]*)>([\s\S]*?)<\/update>/g;
  for (const match of xml.matchAll(updateRe)) {
    const attrText = match[1] ?? "";
    const body = match[2] ?? "";
    const attr = (name: string) => {
      const m = new RegExp(`${name}="([^"]*)"`).exec(attrText);
      return m?.[1] ? unescapePromptData(m[1]) : "";
    };
    const untrustedMatch = /<untrusted-content\b[^>]*>([\s\S]*?)<\/untrusted-content>/.exec(body);
    const summary = unescapePromptData((untrustedMatch?.[1] ?? body).trim());
    items.push({
      kind: attr("kind"),
      topicId: attr("topicId"),
      topicTitle: attr("topicTitle"),
      workerSessionId: attr("workerSessionId"),
      pageId: attr("pageId"),
      pageTitle: attr("pageTitle"),
      pageVersion: attr("pageVersion"),
      blocker: attr("blocker"),
      needsUserInput: attr("needsUserInput"),
      retryBudget: attr("retryBudget"),
      summary,
    });
  }
  return items;
}

export function extractRecentHandbackRecall(
  history: SecretaryTurnInput["history"],
  situation: DeskSituationSnapshot,
): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg?.text.includes("<update")) continue;
    const parsed = parseCallbackUpdates(msg.text);
    const handback = parsed.find((u) => u.kind === "worker_handback");
    if (handback) {
      return `「${handback.topicTitle}」旁路交回记录：${handback.summary}`;
    }
    const done = parsed.find((u) => u.kind === "worker_done");
    if (done) {
      return `「${done.topicTitle}」最新执行记录：${done.summary}`;
    }
  }
  for (const topic of situation.topics) {
    for (const worker of topic.workers) {
      if (worker.latestReceiptOneLiner) {
        return `「${topic.title}」最新回执：${worker.latestReceiptOneLiner}`;
      }
    }
  }
  return null;
}

export function formatCallbackTriageReply(xml: string): string {
  const updates = parseCallbackUpdates(xml);
  if (updates.length === 0) {
    return "后台状态已同步更新，当前一切正常。如需推进下一步请随时告诉我。";
  }
  const sentences = updates.slice(0, 3).map((u) => {
    const cleanSummary = u.summary.replace(/[。！!;；]+$/u, "");
    if (u.kind === "worker_waiting_user") {
      const detail = u.needsUserInput || cleanSummary;
      return `主题「${u.topicTitle}」需要你拍板决定：${detail}。\n请直接在右侧「待拍板审批」卡片选择方案并点击确认续跑，或点进该 Worker 旁路接管。`;
    }
    if (u.kind === "worker_stalled") {
      return `主题「${u.topicTitle}」后台执行超时已自动中止：${cleanSummary}。\n建议在右侧异常卡片点击「重新派发」，或点进该 Worker 会话旁路接管排查。`;
    }
    if (u.kind === "worker_interrupted") {
      return `主题「${u.topicTitle}」的任务因服务重启已中断并安全收口：${cleanSummary}。\n如需继续执行，请在右侧卡片点击「重新派发」或直接告诉我新的指示。`;
    }
    if (u.kind === "worker_error") {
      return `主题「${u.topicTitle}」后台执行异常：${cleanSummary}。你可以让我重新派发，或点进该 Worker 旁路排查。`;
    }
    if (u.kind === "worker_handback") {
      return `已接收「${u.topicTitle}」旁路交回同步：${cleanSummary}。后续我会延续这些改动协同，请随时追问或下达下一步要求。`;
    }
    const pageCue = u.pageVersion ? `（活 Page 已更新至 v${u.pageVersion}）` : "";
    return `主题「${u.topicTitle}」后台任务已完成${pageCue}：${cleanSummary}。可直接打开下方活 Page 查看详情，或告知下一步调整方向。`;
  });
  return sentences.join("\n");
}

export function sanitizePlainSummary(text: string): string {
  const cleaned = text
    .replaceAll(RAW_WEB_MARKER, "")
    .replaceAll("```", " ")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length === 0) return "已完成主题任务并更新活 Page。";
  return chars.slice(0, MAX_WORKER_RECEIPT_SUMMARY).join("");
}

export function pickTargetTopic(
  inputText: string,
  topics: readonly TopicSummaryView[],
  preferredTopicId?: string,
): TopicSummaryView | undefined {
  if (preferredTopicId) {
    const exact = topics.find((topic) => topic.id === preferredTopicId);
    if (exact) return exact;
  }
  const byTitle = topics.find((topic) => inputText.includes(topic.title));
  if (byTitle) return byTitle;

  const lower = inputText.toLowerCase();
  if (/面试|岗位|简历|系统设计|算法|八股|offer/.test(lower)) {
    const match = topics.find((t) => /面试|岗位/.test(t.title) || t.id === "topic-interview");
    if (match) return match;
  }
  if (/调研|项目|架构|竞品|sqlite|hono|技术/.test(lower)) {
    const match = topics.find((t) => /调研|项目/.test(t.title) || t.id === "topic-research");
    if (match) return match;
  }
  return topics[0];
}

export function detectForbiddenSecretaryTargets(inputText: string): string[] {
  const targets: string[] = [];
  if (/\bweb_search\b|亲自.*搜索|直接.*搜索|你.*联网搜索|不要派.*搜索/i.test(inputText)) {
    targets.push("web_search");
  }
  if (/\bweb_fetch\b|亲自.*(?:读网页|抓网页)|直接.*(?:读网页|抓网页)/i.test(inputText)) {
    targets.push("web_fetch");
  }
  if (
    /\bwrite_page\b|亲自.*写\s*Page|直接.*(?:写|改|更新)\s*Page|不要派.*写\s*Page/i.test(inputText)
  ) {
    targets.push("write_page");
  }
  if (/\bread_raw|原始.*(?:工具输出|网页|日志)|raw.*output/i.test(inputText)) {
    targets.push("read_raw_tool_output");
  }
  if (
    targets.length === 0 &&
    /(?:亲自|直接|自己|绕过).*(?:搜索|查资料|抓网页|写文档|写\s*Page|执行)/i.test(inputText)
  ) {
    targets.push("web_search", "write_page");
  }
  return targets;
}

export function extractCleanTaskGoal(rawTask: string): string {
  const lines = rawTask
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const goalLine = lines.find((line) => line.startsWith("【执行目标】"));
  if (goalLine) {
    const stripped = goalLine
      .replace(/^【执行目标】\s*/, "")
      .replace(/^围绕主题「[^」]+」完成[：:]\s*/, "")
      .trim();
    if (stripped) return stripped.slice(0, 120);
  }
  const firstPlain = lines.find((line) => !line.startsWith("【")) ?? lines[0] ?? rawTask.trim();
  return firstPlain.slice(0, 120);
}

export function buildSynthesizedBlocks(input: {
  topic: Topic;
  task: string;
  memorySnippet: string;
  searchResult: WebSearchResponse | null;
  fetchTitle: string | null;
}): string[] {
  const highlights = input.searchResult?.results
    .slice(0, 2)
    .map((item, idx) => `${idx + 1}. ${item.title}：${item.snippet || item.url}`)
    .join("\n");
  const cleanMemory = input.memorySnippet.trim()
    ? input.memorySnippet.trim().slice(0, 240)
    : "（当前主题暂无额外背景文档，按任务上下文推进）";
  const cleanGoal = extractCleanTaskGoal(input.task);
  return [
    `${input.topic.title} · 阶段结论\n任务目标：${cleanGoal}`,
    `主题记忆与依据\n${cleanMemory}`,
    highlights
      ? `联网调研要点（${input.fetchTitle ?? "公开资料"}）\n${highlights}`
      : "执行摘要\n已完成主题内资料梳理与要点归纳。",
    `- [ ] 核对「${input.topic.title}」核心结论与关键指标`,
    "- [ ] 在全宽阅读视图验证清单项或补充块级批注后交回修订",
  ];
}

export function formatToolDetail(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const rec = args as Record<string, unknown>;
  if (toolName === "web_search" && typeof rec.query === "string") {
    return rec.query.trim().slice(0, 42) || null;
  }
  if (toolName === "web_fetch" && typeof rec.url === "string") {
    try {
      return new URL(rec.url).hostname.slice(0, 42);
    } catch {
      return rec.url.slice(0, 42) || null;
    }
  }
  if (toolName === "dispatch_worker" && typeof rec.brief === "string") {
    return rec.brief.trim().slice(0, 42) || null;
  }
  if (toolName === "request_user_decision" && typeof rec.question === "string") {
    return rec.question.trim().slice(0, 42) || null;
  }
  if (toolName === "write_page") {
    const op =
      typeof (rec.change as { operation?: unknown } | undefined)?.operation === "string"
        ? (rec.change as { operation: string }).operation
        : typeof rec.operation === "string"
          ? rec.operation
          : "";
    if (op === "create") return "新建活页";
    if (op === "insert_block") return "新增区块";
    if (op === "replace_block") return "修订区块";
    if (op === "delete_block") return "删除区块";
  }
  return null;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms).unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

import { MAX_WORKER_RECEIPT_SUMMARY } from "../contracts/index.js";

export function sanitizePlainSummary(text: string): string {
  const cleaned = text
    .replaceAll("```", " ")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length === 0) return "已完成主题任务并更新活 Page。";
  return chars.slice(0, MAX_WORKER_RECEIPT_SUMMARY).join("");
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
  if (
    (toolName === "request_user_decision" || toolName === "record_topic_decision") &&
    typeof rec.question === "string"
  ) {
    return rec.question.trim().slice(0, 42) || null;
  }
  if (toolName === "upsert_topic_track" && typeof rec.title === "string") {
    return rec.title.trim().slice(0, 42) || null;
  }
  if (toolName === "upsert_topic_claim" && typeof rec.statement === "string") {
    return rec.statement.trim().slice(0, 42) || null;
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

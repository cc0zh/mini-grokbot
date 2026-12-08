import { MAX_WORKER_RECEIPT_SUMMARY } from "../contracts/index.js";

export function sanitizePlainSummary(text: string): string {
  const cleaned = text
    .replaceAll("```", " ")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length === 0) return "已完成主题任务。";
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
  if (toolName === "request_user_decision" && typeof rec.question === "string") {
    return rec.question.trim().slice(0, 42) || null;
  }
  if (
    (toolName === "read_project_file" || toolName === "write_project_file") &&
    typeof rec.path === "string"
  ) {
    return rec.path.trim().slice(0, 42) || null;
  }
  if (toolName === "run_project_script" && typeof rec.command === "string") {
    return rec.command.trim().slice(0, 42) || null;
  }
  if (toolName === "update_task_progress" && typeof rec.stage === "string") {
    return rec.stage.trim().slice(0, 42) || null;
  }
  if (toolName === "memory_search" && typeof rec.query === "string") {
    return rec.query.trim().slice(0, 42) || null;
  }
  if (toolName === "memory_read" && typeof rec.id === "string") {
    return rec.id.trim().slice(0, 42) || null;
  }
  if (toolName === "memory_upsert" && typeof rec.summary === "string") {
    return rec.summary.trim().slice(0, 42) || null;
  }
  return null;
}

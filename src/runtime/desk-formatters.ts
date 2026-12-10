import { MAX_WORKER_RECEIPT_SUMMARY } from "../contracts/index.js";

export function sanitizePlainSummary(text: string, maxChars = MAX_WORKER_RECEIPT_SUMMARY): string {
  const withoutCode = text.replace(/```[\s\S]*?```/g, " ").replace(/```+/g, " ");
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\|?[\s:-]+\|[\s|:-]*$/.test(line));
  const cleanedLines = lines
    .map((line) => {
      const normalized = /^\|.*\|$/.test(line)
        ? line
            .replace(/^\|+|\|+$/g, "")
            .split("|")
            .map((cell) => cell.trim())
            .filter(Boolean)
            .join(" / ")
        : line
            .replace(/^#+\s*/, "")
            .replace(/^>\s*/, "")
            .replace(/^[-*+]\s+/, "- ");
      return normalized
        .replace(/[*`]/g, "")
        .replace(/__(.*?)__/g, "$1")
        .replace(/<[a-zA-Z!/][^>]*>/g, "")
        .replace(/<[a-zA-Z!/][^>]*>/g, "")
        .replaceAll("\0", "")
        .replace(/[ \t]+/g, " ")
        .trim();
    })
    .filter((line) => line.length > 0);
  const cleaned = cleanedLines.join("\n").trim();
  const chars = [...cleaned];
  if (chars.length === 0) return "已完成主题任务。";
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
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
  if (toolName === "create_topic" && typeof rec.title === "string") {
    return rec.title.trim().slice(0, 42) || null;
  }
  if (toolName === "dispatch_worker" && typeof rec.brief === "string") {
    return rec.brief.trim().slice(0, 42) || null;
  }
  if (toolName === "steer_worker" && typeof rec.instruction === "string") {
    return rec.instruction.trim().slice(0, 42) || null;
  }
  if (toolName === "request_user_decision" && typeof rec.question === "string") {
    return rec.question.trim().slice(0, 42) || null;
  }
  if (
    (toolName === "read_project_file" ||
      toolName === "write_project_file" ||
      toolName === "edit_project_file") &&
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
  if (typeof rec.path === "string") {
    return rec.path.trim().slice(0, 42) || null;
  }
  if (typeof rec.pattern === "string") {
    return rec.pattern.trim().slice(0, 42) || null;
  }
  return null;
}

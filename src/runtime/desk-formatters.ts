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

const TOOL_DETAIL_FIELD: Readonly<Record<string, string>> = {
  web_search: "query",
  create_topic: "title",
  dispatch_worker: "brief",
  steer_worker: "instruction",
  request_user_decision: "question",
  read_project_file: "path",
  write_project_file: "path",
  edit_project_file: "path",
  run_project_script: "command",
  update_task_progress: "stage",
  memory_search: "query",
  memory_read: "id",
  memory_upsert: "summary",
};

export function formatToolDetail(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const rec = args as Record<string, unknown>;
  if (toolName === "web_fetch" && typeof rec.url === "string") {
    try {
      return new URL(rec.url).hostname.slice(0, 42);
    } catch {
      return rec.url.slice(0, 42) || null;
    }
  }
  const preferredKey = TOOL_DETAIL_FIELD[toolName];
  const raw =
    (preferredKey && typeof rec[preferredKey] === "string" ? rec[preferredKey] : undefined) ??
    (typeof rec.path === "string" ? rec.path : undefined) ??
    (typeof rec.pattern === "string" ? rec.pattern : undefined);
  return typeof raw === "string" ? raw.trim().slice(0, 42) || null : null;
}

import { MAX_WORKER_RECEIPT_SUMMARY } from "../../shared/session-protocol.js";
import type { ToolDescriptor } from "../tools/tool-spec.js";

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
        .replace(/[*^`]/g, (m) => (m === "^" ? "^" : ""))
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

export function formatToolDetail(
  _toolName: string,
  args: unknown,
  meta?: Pick<ToolDescriptor, "detailField" | "detailFormat">,
): string | null {
  if (!args || typeof args !== "object") return null;
  const rec = args as Record<string, unknown>;
  const preferredKey = meta?.detailField;
  if (meta?.detailFormat === "hostname" && preferredKey && typeof rec[preferredKey] === "string") {
    const rawUrl = rec[preferredKey] as string;
    try {
      return new URL(rawUrl).hostname.slice(0, 42);
    } catch {
      return rawUrl.slice(0, 42) || null;
    }
  }
  const raw =
    (preferredKey && typeof rec[preferredKey] === "string"
      ? (rec[preferredKey] as string)
      : undefined) ??
    (typeof rec.path === "string" ? rec.path : undefined) ??
    (typeof rec.pattern === "string" ? rec.pattern : undefined);
  return typeof raw === "string" ? raw.trim().slice(0, 42) || null : null;
}

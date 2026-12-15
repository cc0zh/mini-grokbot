import { MAX_WORKER_RECEIPT_SUMMARY } from "../contracts/index.js";

const HTML_TAG_RE = /<[a-zA-Z!/][^>]*>/g;
const CODE_FENCE_BLOCK_RE = /```[\s\S]*?```/g;
const TABLE_SEPARATOR_RE = /^\|?[\s:-]+\|[\s|:-]*$/;
const BRIEF_GREETING_RE = /^(?:好的|行|嗯|ok|OK)\s*[，,：:、]?\s*/u;
const BRIEF_POLITE_RE = /^(?:请帮我|请|帮我|麻烦|协助|执行[:：]?)\s*/u;

function stripHtmlTagsRepeatedly(text: string): string {
  let current = text;
  for (let i = 0; i < 5; i += 1) {
    const next = current.replace(HTML_TAG_RE, "");
    if (next === current) break;
    current = next;
  }
  return current;
}

function clampCodepoints(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  if (maxChars === 1) return chars[0] ?? "";
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function sanitizeLine(rawLine: string): string {
  const normalized = /^\|.*\|$/.test(rawLine)
    ? rawLine
        .replace(/^\|+|\|+$/g, "")
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(" / ")
    : rawLine
        .replace(/^#+\s*/, "")
        .replace(/^>\s*/, "")
        .replace(/^[-*+]\s+/, "- ");
  const stripped = stripHtmlTagsRepeatedly(
    normalized
      .replace(/[*`]/g, "")
      .replace(/__(.*?)__/g, "$1")
      .replaceAll("\0", ""),
  );
  return stripped.replace(/[ \t]+/g, " ").trim();
}

export function sanitizePlainText(
  text: string,
  maxChars = MAX_WORKER_RECEIPT_SUMMARY,
  fallback = "",
): string {
  const withoutCode = text.replace(CODE_FENCE_BLOCK_RE, " ").replace(/```+/g, " ");
  const cleanedLines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TABLE_SEPARATOR_RE.test(line))
    .map(sanitizeLine)
    .filter((line) => line.length > 0);
  const cleaned = cleanedLines.join("\n").trim();
  if ([...cleaned].length === 0) {
    if (!fallback) return "";
    return sanitizePlainText(fallback, maxChars, "");
  }
  return clampCodepoints(cleaned, maxChars);
}

export function clampBrief(text: string, maxLen = 30, fallback = "执行主题任务"): string {
  const withoutMarkup = stripHtmlTagsRepeatedly(
    text.replace(CODE_FENCE_BLOCK_RE, " ").replace(/```+/g, " ").replaceAll("\0", ""),
  );
  const firstMeaningful =
    withoutMarkup
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("【") && !line.startsWith("[")) ??
    withoutMarkup;
  const cleaned = firstMeaningful
    .replace(BRIEF_GREETING_RE, "")
    .replace(BRIEF_POLITE_RE, "")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const clause = cleaned.split(/[。！？；;\n]/u)[0]?.trim() || cleaned;
  const effective = clause.length > 0 ? clause : fallback;
  return clampCodepoints(effective, maxLen);
}

export const TextSanitizationPolicy = Object.freeze({
  sanitizePlainText,
  clampBrief,
});

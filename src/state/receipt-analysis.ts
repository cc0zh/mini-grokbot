import type {
  InspectReceiptInput,
  SessionStatsAnomaly,
  ToolReceiptReplayRow,
} from "../contracts/receipt-schemas.js";
import { FILE_TARGET_TOOL_SET, TREE_HASH_EXEC_TOOL_SET } from "../contracts/tool-catalog.js";

const MAX_ARGS_SUMMARY_CHARS = 120;
const SUMMARY_ARG_KEYS = ["path", "pattern", "query", "receipt_id", "receiptId", "goal"] as const;

function compactText(value: string, maxLen: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

export function summarizeToolArgs(args: Record<string, unknown>): string {
  if (typeof args.command === "string") {
    const argv = Array.isArray(args.args) ? args.args.map(String) : [];
    return compactText([args.command, ...argv].join(" "), MAX_ARGS_SUMMARY_CHARS);
  }
  for (const key of SUMMARY_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.length > 0) return compactText(val, MAX_ARGS_SUMMARY_CHARS);
  }
  const raw = JSON.stringify(args);
  return raw === "{}" ? "" : compactText(raw, MAX_ARGS_SUMMARY_CHARS);
}

export function extractInspectableText(rawOutput: string): string {
  const trimmed = rawOutput.trim();
  if (!trimmed.startsWith("{")) return rawOutput;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.content === "string") return parsed.content;
    const preview = parsed.preview;
    if (
      preview &&
      typeof preview === "object" &&
      typeof (preview as { content?: unknown }).content === "string"
    ) {
      return (preview as { content: string }).content;
    }
    const parts: string[] = [];
    if (typeof parsed.stdout === "string" && parsed.stdout.length > 0) parts.push(parsed.stdout);
    if (typeof parsed.stderr === "string" && parsed.stderr.length > 0) parts.push(parsed.stderr);
    if (parts.length > 0) return parts.join("\n");
    return rawOutput;
  } catch {
    return rawOutput;
  }
}

export function sliceLines(
  allLines: readonly string[],
  input: InspectReceiptInput,
): { startLine: number; endLine: number; truncated: boolean; content: string } {
  const total = allLines.length;
  if (total === 0) return { startLine: 0, endLine: 0, truncated: false, content: "" };
  if (input.tailLines !== undefined && input.tailLines > 0) {
    const count = Math.min(200, Math.max(1, Math.trunc(input.tailLines)));
    const startIdx = Math.max(0, total - count);
    const picked = allLines.slice(startIdx).map((line, i) => `L${startIdx + i + 1}: ${line}`);
    return {
      startLine: startIdx + 1,
      endLine: total,
      truncated: startIdx > 0,
      content: picked.join("\n"),
    };
  }
  const offset = Math.max(1, Math.trunc(input.offsetLine ?? 1));
  const limit = Math.min(200, Math.max(1, Math.trunc(input.limitLines ?? 80)));
  if (offset > total) return { startLine: offset, endLine: 0, truncated: false, content: "" };
  const endLine = Math.min(total, offset + limit - 1);
  const picked = allLines.slice(offset - 1, endLine).map((line, i) => `L${offset + i}: ${line}`);
  return {
    startLine: offset,
    endLine,
    truncated: endLine < total,
    content: picked.join("\n"),
  };
}

export function grepLines(
  allLines: readonly string[],
  pattern: string,
  limitLines: number,
): { startLine: number; endLine: number; truncated: boolean; content: string } {
  const limit = Math.min(200, Math.max(1, Math.trunc(limitLines)));
  let matcher: (line: string) => boolean;
  try {
    const regex = new RegExp(pattern, "i");
    matcher = (line) => regex.test(line);
  } catch {
    const lower = pattern.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(lower);
  }
  const matchedIndices = new Set<number>();
  for (let i = 0; i < allLines.length; i += 1) {
    if (!matcher(allLines[i] ?? "")) continue;
    if (i > 0) matchedIndices.add(i - 1);
    matchedIndices.add(i);
    if (i + 1 < allLines.length) matchedIndices.add(i + 1);
  }
  const sorted = [...matchedIndices].sort((a, b) => a - b);
  const truncated = sorted.length > limit;
  const shown = sorted.slice(0, limit);
  const content = shown.map((idx) => `L${idx + 1}: ${allLines[idx] ?? ""}`).join("\n");
  return {
    startLine: shown[0] !== undefined ? shown[0] + 1 : 0,
    endLine: shown.length > 0 ? (shown[shown.length - 1] ?? 0) + 1 : 0,
    truncated,
    content,
  };
}

function computeMaxFailureStreak(rows: readonly ToolReceiptReplayRow[]): number {
  let streak = 0;
  let maxStreak = 0;
  let hasMutatedWorkspace = false;
  let prevFailSig = "";
  for (const r of rows) {
    if (r.ok) {
      streak = 0;
      prevFailSig = "";
      hasMutatedWorkspace = FILE_TARGET_TOOL_SET.has(r.toolName)
        ? !r.isReadTool || hasMutatedWorkspace
        : hasMutatedWorkspace;
      continue;
    }
    const sig = `${r.toolName}:${r.argsSummary}`;
    const isDistinctBaselineProbe =
      !hasMutatedWorkspace && TREE_HASH_EXEC_TOOL_SET.has(r.toolName) && sig !== prevFailSig;
    streak = isDistinctBaselineProbe ? Math.max(1, streak) : streak + 1;
    prevFailSig = sig;
    maxStreak = Math.max(maxStreak, streak);
  }
  return maxStreak;
}

export function detectAnomalies(rows: readonly ToolReceiptReplayRow[]): SessionStatsAnomaly[] {
  const anomalies: SessionStatsAnomaly[] = [];
  if (computeMaxFailureStreak(rows) >= 3) anomalies.push("repeated_failure_streak");

  const recent = rows.slice(-8);
  const targetCounts = new Map<string, number>();
  for (const r of recent) {
    const key = r.targetPath || `${r.toolName}:${r.argsSummary}`;
    targetCounts.set(key, (targetCounts.get(key) ?? 0) + 1);
  }
  if ([...targetCounts.values()].some((c) => c >= 4)) {
    anomalies.push("same_target_loop");
  }

  const readStreakByPath = new Map<string, number>();
  let maxReadStreak = 0;
  for (const r of rows) {
    if (!r.targetPath) continue;
    const next = r.isReadTool ? (readStreakByPath.get(r.targetPath) ?? 0) + 1 : 0;
    readStreakByPath.set(r.targetPath, next);
    maxReadStreak = Math.max(maxReadStreak, next);
  }
  if (maxReadStreak >= 3) anomalies.push("high_reread_churn");
  return anomalies;
}

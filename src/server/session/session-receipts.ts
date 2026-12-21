import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DeskTurnToolReceipt } from "../../shared/http.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import {
  isFileReadTool,
  isFileTargetTool,
  isFileWriteTool,
  isMultiFileReadTool,
  isTreeHashExecTool,
} from "../infra/exec-argv.js";
import {
  decodeText,
  encodeText,
  nowIso,
  type SQLOutputValue,
  stmt,
} from "../infra/sql-primitives.js";
import type { SqliteDatabase } from "../infra/sqlite-executor.js";
import type { SnapshotReadSet, WorkspaceManifest } from "../infra/workspace-manifest.js";
import type { InspectReceiptInput } from "../tools/worker-session-tools.js";
import {
  createWorkspaceIgnoreMatcher,
  hashFileCached,
  isBoundWorkspaceDir,
  readWorkspaceFileRange,
  resolveSafeWorkspacePath,
} from "../workspace/workspace-fs.js";
import type {
  FileWriteFreshnessCheckResult,
  InheritedFileReadBaseline,
  InheritedReadSlice,
  StaleReadNotice,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
} from "./session-types.js";

type ToolReceiptRecord = {
  readonly receiptId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly seq: number;
  readonly toolName: string;
  readonly argsSummary: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly byteLen: number;
  readonly lineCount: number;
  readonly outputBlobId: string;
  readonly targetPath: string;
  readonly fileSha256: string;
  readonly isReadTool: boolean;
  readonly createdAt: string;
};

type SessionStatsAnomaly = "repeated_failure_streak" | "same_target_loop" | "high_reread_churn";

type CollectInheritedReadSlicesInput = {
  readonly threadId?: string;
  readonly threadIds?: readonly string[];
  readonly validRunIds: ReadonlySet<string>;
  readonly workspacePath: string | null;
  readonly childExecutionRootDir: string | null;
  readonly childHeadManifest?: Readonly<WorkspaceManifest> | null;
  readonly sourceManifestByThread?: ReadonlyMap<string, Readonly<WorkspaceManifest>>;
  readonly includeWrittenFiles?: boolean;
  readonly maxTotalChars?: number;
};

const DELETED_FILE_SENTINEL = "__deleted__";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_ARGS_SUMMARY_CHARS = 120;
const SUMMARY_ARG_KEYS = ["path", "pattern", "query", "receipt_id", "receiptId", "goal"] as const;
const SENSITIVE_INHERITED_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
  "secrets.json",
]);
const SENSITIVE_INHERITED_EXTS = new Set([".pem", ".key", ".pfx", ".p12", ".kdbx"]);
const GREP_FULL_FILE_MAX_LINES = 120;
const GREP_WINDOW_LINES = 80;
const GREP_WINDOW_LEADING_LINES = 15;
const WRITTEN_FILE_SLICE_MAX_LINES = 160;
const MAX_DIRECT_RANGES_PER_FILE = 16;
const SUBSTANTIVE_SLICE_MIN_LINES = 25;
const SUBSTANTIVE_SLICE_MIN_CHARS = 500;
const MIN_BUDGET_EDGE_FALLBACK_CHARS = 2_000;
const SLICE_ENTRY_OVERHEAD_CHARS = 96;
const BUDGET_HEAD_SAFETY_CHARS = 128;
const BUDGET_TRUNCATION_MARKER = "\n... [truncated for handoff budget]";

/* -------------------------------------------------------------------------- */
/* 1. CAS Blob I/O & Receipt Payload Analysis                                 */
/* -------------------------------------------------------------------------- */

function resolveBlobDir(
  workspacePath: string | null | undefined,
  fallbackDir: string | null,
): string {
  if (isBoundWorkspaceDir(workspacePath)) {
    return path.join(workspacePath, ".desk", "blobs");
  }
  const base =
    fallbackDir && fallbackDir.length > 0 ? fallbackDir : path.join(tmpdir(), "mini-grokbot-blobs");
  return path.join(base, ".desk", "blobs");
}

function writeBlobText(blobDir: string, text: string): string {
  const buf = Buffer.from(text, "utf8");
  const hash = createHash("sha256").update(buf).digest("hex");
  mkdirSync(blobDir, { recursive: true });
  const target = path.join(blobDir, hash);
  if (!existsSync(target)) {
    writeFileSync(target, buf);
  }
  return hash;
}

function readBlobText(blobDir: string, blobId: string): string | null {
  if (!blobId) return "";
  const target = path.join(blobDir, blobId);
  return existsSync(target) ? readFileSync(target, "utf8") : null;
}

function compactText(value: string, maxLen: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

function summarizeToolArgs(args: Record<string, unknown>): string {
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

function extractInspectableText(rawOutput: string, includeStreams = true): string {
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
    if (includeStreams) {
      const parts: string[] = [];
      if (typeof parsed.stdout === "string" && parsed.stdout.length > 0) parts.push(parsed.stdout);
      if (typeof parsed.stderr === "string" && parsed.stderr.length > 0) parts.push(parsed.stderr);
      if (parts.length > 0) return parts.join("\n");
    }
    return rawOutput;
  } catch {
    return rawOutput;
  }
}

function sliceLines(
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

function grepLines(
  allLines: readonly string[],
  pattern: string,
  limitLines: number,
): { startLine: number; endLine: number; truncated: boolean; content: string } {
  const limit = Math.min(200, Math.max(1, Math.trunc(limitLines)));
  let matcher: (line: string) => boolean;
  try {
    const regex = new RegExp(pattern, "i");
    matcher = regex.test.bind(regex);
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
      hasMutatedWorkspace = isFileTargetTool(r.toolName)
        ? !r.isReadTool || hasMutatedWorkspace
        : hasMutatedWorkspace;
      continue;
    }
    const sig = `${r.toolName}:${r.argsSummary}`;
    const isDistinctBaselineProbe =
      !hasMutatedWorkspace && isTreeHashExecTool(r.toolName) && sig !== prevFailSig;
    streak = isDistinctBaselineProbe ? Math.max(1, streak) : streak + 1;
    prevFailSig = sig;
    maxStreak = Math.max(maxStreak, streak);
  }
  return maxStreak;
}

function detectAnomalies(rows: readonly ToolReceiptReplayRow[]): SessionStatsAnomaly[] {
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

/* -------------------------------------------------------------------------- */
/* 2. Freshness & Stale-Read Baseline Verification                            */
/* -------------------------------------------------------------------------- */

function isValidBaselineSha(sha: string): boolean {
  return sha === DELETED_FILE_SENTINEL || SHA256_HEX_RE.test(sha);
}

function checkSinglePathAgainstBaseline(
  effectiveRoot: string,
  relPath: string,
  info: { receiptId: string; fileSha256: string },
): StaleReadNotice | null {
  const resolved = resolveSafeWorkspacePath(effectiveRoot, relPath);
  if (!resolved.ok) return null;
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (info.fileSha256 === DELETED_FILE_SENTINEL) {
    return st?.isFile() ? { receiptId: info.receiptId, path: relPath, reason: "modified" } : null;
  }
  if (!st?.isFile()) {
    return { receiptId: info.receiptId, path: relPath, reason: "deleted" };
  }
  const currentSha = hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true });
  return currentSha !== info.fileSha256
    ? { receiptId: info.receiptId, path: relPath, reason: "modified" }
    : null;
}

/* -------------------------------------------------------------------------- */
/* 3. CAS Read-Set Candidate Evaluation & Interval Scheduling                 */
/* -------------------------------------------------------------------------- */

interface SliceCollectorState {
  readonly childExecutionRootDir: string;
  readonly ignoreMatcher: ReturnType<typeof createWorkspaceIgnoreMatcher>;
  readonly childHeadManifest: Readonly<WorkspaceManifest> | null | undefined;
  readonly sourceManifestByThread: ReadonlyMap<string, Readonly<WorkspaceManifest>> | undefined;
  readonly blobDir: string;
  readonly maxChars: number;
  readonly seenDirectPaths: Set<string>;
  readonly seenFullPaths: Set<string>;
  readonly seenSliceKeys: Set<string>;
  readonly slices: InheritedReadSlice[];
  usedChars: number;
}

interface DirectReadCandidate {
  readonly orderIndex: number;
  readonly receiptId: string;
  readonly relPath: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: readonly string[];
  readonly content: string;
  readonly substantiveLen: number;
  readonly sliceKey: string;
  readonly isFullRead: boolean;
}

type ScheduledExplicitItem =
  | {
      readonly kind: "direct";
      readonly tier: 0 | 1;
      readonly orderIndex: number;
      readonly candidate: DirectReadCandidate;
    }
  | {
      readonly kind: "written";
      readonly tier: 0;
      readonly orderIndex: number;
      readonly row: Record<string, unknown>;
    };

function isSensitiveInheritedRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  if (SENSITIVE_INHERITED_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 && SENSITIVE_INHERITED_EXTS.has(base.slice(dotIdx));
}

function evaluateDirectReadSlice(params: {
  argsJson: string;
  content: string;
  diskContent: string;
}): {
  startLine: number;
  endLine: number;
  lines: string[];
  isFullRead: boolean;
  sliceKeySuffix: string;
} {
  let hasExplicitRange = false;
  let startOffset = 1;
  try {
    const parsed = JSON.parse(params.argsJson) as { offset?: unknown; limit?: unknown };
    const hasOffset = typeof parsed.offset === "number" && Number.isFinite(parsed.offset);
    const hasLimit = typeof parsed.limit === "number" && Number.isFinite(parsed.limit);
    hasExplicitRange = hasOffset || hasLimit;
    if (hasOffset) startOffset = Math.max(1, Math.trunc(parsed.offset as number));
  } catch {
    // Default to implicit full-file start offset.
  }
  const normalizedContent = params.content.replaceAll("\r\n", "\n");
  const normalizedDisk = params.diskContent.replaceAll("\r\n", "\n");
  const lines = normalizedContent.split("\n");
  const startLine = startOffset;
  const endLine = startLine + lines.length - 1;
  const isFullRead =
    startLine === 1 &&
    (normalizedContent === normalizedDisk ||
      (!hasExplicitRange && `${normalizedContent}\n` === normalizedDisk));
  return {
    startLine,
    endLine,
    lines,
    isFullRead,
    sliceKeySuffix: isFullRead ? "all:all" : `${startLine}:${endLine}`,
  };
}

function readVerifiedDiskNormalizedText(
  childExecutionRootDir: string,
  relPath: string,
): string | null {
  const resolved = resolveSafeWorkspacePath(childExecutionRootDir, relPath);
  if (!resolved.ok) return null;
  try {
    return readFileSync(resolved.absPath, "utf8").replaceAll("\r\n", "\n");
  } catch {
    return null;
  }
}

function verifyInheritedCandidateOnDisk(params: {
  childExecutionRootDir: string;
  ignoreMatcher: ReturnType<typeof createWorkspaceIgnoreMatcher>;
  childHeadManifest: Readonly<WorkspaceManifest> | null | undefined;
  rawTargetPath: string;
  recordedSha: string;
}): string | null {
  if (!params.recordedSha) return null;
  const resolved = resolveSafeWorkspacePath(params.childExecutionRootDir, params.rawTargetPath);
  if (!resolved.ok) return null;
  if (
    isSensitiveInheritedRelPath(resolved.relPath) ||
    params.ignoreMatcher.isIgnored(resolved.relPath, false)
  ) {
    return null;
  }
  const manifestSha = params.childHeadManifest?.[resolved.relPath]?.sha256;
  if (manifestSha !== undefined && manifestSha !== params.recordedSha) return null;
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return null;
  const currentSha = hashFileCached(resolved.absPath, st.size, st.mtimeMs, {
    racySafe: true,
  });
  return currentSha === params.recordedSha ? resolved.relPath : null;
}

function parseGrepShaMap(rawShaField: string): Record<string, string> {
  if (!rawShaField.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(rawShaField) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function parseGrepMatchesByPath(rawBlob: string | null): Map<string, number[]> {
  const grouped = new Map<string, number[]>();
  if (!rawBlob) return grouped;
  try {
    const parsed = JSON.parse(rawBlob) as {
      matches?: Array<{ path?: unknown; line?: unknown }>;
    };
    if (!Array.isArray(parsed.matches)) return grouped;
    for (const m of parsed.matches) {
      if (typeof m?.path !== "string") continue;
      const norm = normalizeWorkspaceRelPath(m.path);
      if (!norm.ok) continue;
      const lineNo = typeof m.line === "number" && Number.isFinite(m.line) ? Math.trunc(m.line) : 1;
      const list = grouped.get(norm.relPath) ?? [];
      list.push(Math.max(1, lineNo));
      grouped.set(norm.relPath, list);
    }
  } catch {
    // Ignore non-JSON payloads.
  }
  return grouped;
}

function resolveRecordedExecutionFileSha(params: {
  exec: ToolExecutionCapture;
  execIdx: number;
  executions: readonly ToolExecutionCapture[];
  inspectable: string;
  execRoot: string | null | undefined;
  fallbackFileSha256: string;
}): string {
  const { exec, execIdx, executions, inspectable, execRoot, fallbackFileSha256 } = params;
  if (isTreeHashExecTool(exec.toolName) && exec.postExecTreeSha256) {
    return exec.postExecTreeSha256;
  }
  if (!exec.ok || !isMultiFileReadTool(exec.toolName) || !isBoundWorkspaceDir(execRoot)) {
    return fallbackFileSha256;
  }
  let rawPaths: string[] = [];
  if (inspectable) {
    try {
      const parsed = JSON.parse(inspectable) as { matches?: Array<{ path?: unknown }> };
      if (Array.isArray(parsed.matches)) {
        rawPaths = parsed.matches
          .map((entry) => entry?.path)
          .filter((p): p is string => typeof p === "string" && p.length > 0);
      }
    } catch {
      rawPaths = [];
    }
  }
  const uniquePaths = [...new Set(rawPaths)].slice(0, 32);
  if (uniquePaths.length === 0) return "";

  const mutatedLater = new Set<string>();
  for (let j = execIdx + 1; j < executions.length; j += 1) {
    const later = executions[j];
    if (!later?.ok || !isFileTargetTool(later.toolName)) continue;
    if (isFileReadTool(later.toolName) || typeof later.args.path !== "string") continue;
    const resolved = resolveSafeWorkspacePath(execRoot, later.args.path);
    if (resolved.ok) mutatedLater.add(resolved.relPath);
  }

  const shaMap: Record<string, string> = {};
  for (const rawPath of uniquePaths) {
    const resolved = resolveSafeWorkspacePath(execRoot, rawPath);
    if (!resolved.ok || mutatedLater.has(resolved.relPath)) continue;
    const st = statSync(resolved.absPath, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    shaMap[resolved.relPath] = hashFileCached(resolved.absPath, st.size, st.mtimeMs, {
      racySafe: true,
    });
  }
  return Object.keys(shaMap).length > 0 ? JSON.stringify(shaMap) : "";
}

function trimDirectSliceToBudget(
  normalized: string,
  relPath: string,
  startLine: number,
  remainingChars: number,
): { content: string; endLine: number } | null {
  if (remainingChars < MIN_BUDGET_EDGE_FALLBACK_CHARS) return null;
  const closeTagEscapes =
    normalized.split("</file>").length -
    1 +
    (normalized.split("</inherited-file-reads>").length - 1);
  const maxBodyChars = remainingChars - relPath.length - BUDGET_HEAD_SAFETY_CHARS - closeTagEscapes;
  const maxPrefixChars = maxBodyChars - BUDGET_TRUNCATION_MARKER.length;
  if (maxPrefixChars <= 0) return null;
  const windowText = normalized.slice(0, maxPrefixChars);
  const lastNewline = windowText.lastIndexOf("\n");
  if (lastNewline <= 0) return null;
  const headText = windowText.slice(0, lastNewline);
  const keptLineCount = headText.split("\n").length;
  return {
    content: `${headText}${BUDGET_TRUNCATION_MARKER}`,
    endLine: startLine + keptLineCount - 1,
  };
}

function tryAppendSlice(
  state: SliceCollectorState,
  candidate: {
    receiptId: string;
    relPath: string;
    sha256: string;
    startLine: number;
    endLine: number;
    content: string;
    sliceKey: string;
    isFullRead: boolean;
    allowBudgetHeadFallback?: boolean;
  },
): boolean {
  if (state.seenFullPaths.has(candidate.relPath) || state.seenSliceKeys.has(candidate.sliceKey)) {
    return false;
  }
  const normalized = candidate.content.replaceAll("\r\n", "\n");
  if (!normalized) return false;

  let finalContent = normalized;
  let finalEndLine = candidate.endLine;
  let finalIsFull = candidate.isFullRead;
  let entryCost = finalContent.length + candidate.relPath.length + SLICE_ENTRY_OVERHEAD_CHARS;

  if (state.usedChars + entryCost > state.maxChars) {
    if (!candidate.allowBudgetHeadFallback) return false;
    const trimmed = trimDirectSliceToBudget(
      normalized,
      candidate.relPath,
      candidate.startLine,
      state.maxChars - state.usedChars,
    );
    if (!trimmed) return false;
    finalContent = trimmed.content;
    finalEndLine = trimmed.endLine;
    finalIsFull = false;
    entryCost = finalContent.length + candidate.relPath.length + SLICE_ENTRY_OVERHEAD_CHARS;
  }

  state.slices.push({
    receiptId: candidate.receiptId,
    path: candidate.relPath,
    sha256: candidate.sha256,
    startLine: candidate.startLine,
    endLine: finalEndLine,
    content: finalContent,
  });
  state.usedChars += entryCost;
  state.seenSliceKeys.add(candidate.sliceKey);
  if (finalIsFull) state.seenFullPaths.add(candidate.relPath);
  return true;
}

function compareDirectCandidates(a: DirectReadCandidate, b: DirectReadCandidate): number {
  if (a.isFullRead !== b.isFullRead) return a.isFullRead ? -1 : 1;
  if (b.substantiveLen !== a.substantiveLen) return b.substantiveLen - a.substantiveLen;
  if (b.content.length !== a.content.length) return b.content.length - a.content.length;
  return a.orderIndex - b.orderIndex;
}

function buildTrimmedSubCandidate(
  base: DirectReadCandidate,
  segStart: number,
  segEnd: number,
): DirectReadCandidate | null {
  const segLines = base.lines.slice(segStart - base.startLine, segEnd - base.startLine + 1);
  if (segLines.length === 0) return null;
  const segContent = segLines.join("\n");
  if (segContent.length === 0) return null;
  return {
    orderIndex: base.orderIndex,
    receiptId: base.receiptId,
    relPath: base.relPath,
    sha256: base.sha256,
    startLine: segStart,
    endLine: segEnd,
    lines: segLines,
    content: segContent,
    substantiveLen: segContent.trim().length,
    sliceKey: `${base.relPath}::${segStart}:${segEnd}`,
    isFullRead: false,
  };
}

function subtractCoveredInterval(
  cand: DirectReadCandidate,
  covStart: number,
  covEnd: number,
): DirectReadCandidate[] {
  if (cand.endLine < covStart || cand.startLine > covEnd) return [cand];
  const out: DirectReadCandidate[] = [];
  if (cand.startLine < covStart) {
    const left = buildTrimmedSubCandidate(cand, cand.startLine, covStart - 1);
    if (left) out.push(left);
  }
  if (cand.endLine > covEnd) {
    const right = buildTrimmedSubCandidate(cand, covEnd + 1, cand.endLine);
    if (right) out.push(right);
  }
  return out;
}

function selectNonOverlappingDirectReads(
  candidates: readonly DirectReadCandidate[],
): DirectReadCandidate[] {
  let pool = [...candidates];
  const selected: DirectReadCandidate[] = [];
  while (pool.length > 0 && selected.length < MAX_DIRECT_RANGES_PER_FILE) {
    pool.sort(compareDirectCandidates);
    const chosen = pool[0];
    if (!chosen) break;
    selected.push(chosen);
    if (chosen.isFullRead) break;
    const nextPool: DirectReadCandidate[] = [];
    for (let i = 1; i < pool.length; i += 1) {
      const rem = pool[i];
      if (!rem) continue;
      nextPool.push(...subtractCoveredInterval(rem, chosen.startLine, chosen.endLine));
    }
    pool = nextPool;
  }
  return selected;
}

function isShortPartialSlice(cand: DirectReadCandidate): boolean {
  if (cand.isFullRead) return false;
  const lineCount = cand.endLine - cand.startLine + 1;
  return (
    lineCount < SUBSTANTIVE_SLICE_MIN_LINES || cand.substantiveLen < SUBSTANTIVE_SLICE_MIN_CHARS
  );
}

function indexDirectReadCandidates(
  state: SliceCollectorState,
  explicitFileRows: readonly Record<string, unknown>[],
): Map<string, DirectReadCandidate[]> {
  const byPath = new Map<string, DirectReadCandidate[]>();
  const diskTextByPath = new Map<string, string | null>();
  for (const [idx, row] of explicitFileRows.entries()) {
    if (!isFileReadTool(String(row.tool_name))) continue;
    const rawTargetPath = String(row.target_path);
    const recordedSha = String(row.file_sha256);
    if (!rawTargetPath || !recordedSha) continue;
    const relPath = verifyInheritedCandidateOnDisk({
      childExecutionRootDir: state.childExecutionRootDir,
      ignoreMatcher: state.ignoreMatcher,
      childHeadManifest: state.childHeadManifest,
      rawTargetPath,
      recordedSha,
    });
    if (!relPath) continue;
    let diskText = diskTextByPath.get(relPath);
    if (diskText === undefined) {
      diskText = readVerifiedDiskNormalizedText(state.childExecutionRootDir, relPath);
      diskTextByPath.set(relPath, diskText);
    }
    if (diskText === null) continue;
    const rawBlob = row.output_blob_id
      ? readBlobText(state.blobDir, String(row.output_blob_id))
      : decodeText(row.replay_text as SQLOutputValue | undefined);
    if (!rawBlob) continue;
    const content = extractInspectableText(rawBlob, false).replaceAll("\r\n", "\n");
    if (!content) continue;
    const evaluated = evaluateDirectReadSlice({
      argsJson: String(row.args_json),
      content,
      diskContent: diskText,
    });
    const candidate: DirectReadCandidate = {
      orderIndex: idx,
      receiptId: String(row.receipt_id),
      relPath,
      sha256: recordedSha,
      startLine: evaluated.startLine,
      endLine: evaluated.endLine,
      lines: evaluated.lines,
      content,
      substantiveLen: content.trim().length,
      sliceKey: `${relPath}::${evaluated.sliceKeySuffix}`,
      isFullRead: evaluated.isFullRead,
    };
    const list = byPath.get(relPath);
    if (list) list.push(candidate);
    else byPath.set(relPath, [candidate]);
  }
  return byPath;
}

function scheduleExplicitFileItems(
  explicitFileRows: readonly Record<string, unknown>[],
  byPath: ReadonlyMap<string, readonly DirectReadCandidate[]>,
): ScheduledExplicitItem[] {
  const scheduled: ScheduledExplicitItem[] = [];
  for (const candidates of byPath.values()) {
    for (const cand of selectNonOverlappingDirectReads(candidates)) {
      scheduled.push({
        kind: "direct",
        tier: isShortPartialSlice(cand) ? 1 : 0,
        orderIndex: cand.orderIndex,
        candidate: cand,
      });
    }
  }
  for (const [idx, row] of explicitFileRows.entries()) {
    if (!isFileReadTool(String(row.tool_name))) {
      scheduled.push({ kind: "written", tier: 0, orderIndex: idx, row });
    }
  }
  scheduled.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
    if (a.kind === "direct" && b.kind === "direct") {
      return compareDirectCandidates(a.candidate, b.candidate);
    }
    return 0;
  });
  return scheduled;
}

function collectGrepReadRow(state: SliceCollectorState, row: Record<string, unknown>): void {
  const rawBlob = row.output_blob_id
    ? readBlobText(state.blobDir, String(row.output_blob_id))
    : decodeText(row.replay_text as SQLOutputValue | undefined);
  const grouped = parseGrepMatchesByPath(rawBlob);
  if (grouped.size === 0) return;
  const recordedShaMap = parseGrepShaMap(String(row.file_sha256));
  const fallbackManifest = state.sourceManifestByThread?.get(String(row.thread_id));
  const receiptId = String(row.receipt_id);

  for (const [normPath, lines] of grouped.entries()) {
    const recordedSha = recordedShaMap[normPath] ?? fallbackManifest?.[normPath]?.sha256 ?? "";
    if (!recordedSha) continue;
    const relPath = verifyInheritedCandidateOnDisk({
      childExecutionRootDir: state.childExecutionRootDir,
      ignoreMatcher: state.ignoreMatcher,
      childHeadManifest: state.childHeadManifest,
      rawTargetPath: normPath,
      recordedSha,
    });
    if (!relPath || state.seenDirectPaths.has(relPath) || state.seenFullPaths.has(relPath)) {
      continue;
    }

    const probe = readWorkspaceFileRange(state.childExecutionRootDir, relPath, {
      offset: 1,
      limit: GREP_FULL_FILE_MAX_LINES,
    });
    if (!probe.ok || probe.endLine === 0) continue;

    const minLine = Math.min(...lines);
    const range = !probe.truncated
      ? probe
      : readWorkspaceFileRange(state.childExecutionRootDir, relPath, {
          offset: Math.max(1, minLine - GREP_WINDOW_LEADING_LINES),
          limit: GREP_WINDOW_LINES,
        });
    if (!range.ok || range.endLine === 0) continue;
    const isFull = range.startLine === 1 && !range.truncated;
    tryAppendSlice(state, {
      receiptId,
      relPath,
      sha256: recordedSha,
      startLine: range.startLine,
      endLine: range.endLine,
      content: range.content,
      sliceKey: `${relPath}::${isFull ? "all:all" : `${range.startLine}:${GREP_WINDOW_LINES}`}`,
      isFullRead: isFull,
    });
  }
}

function collectWrittenFileRow(state: SliceCollectorState, row: Record<string, unknown>): void {
  const rawTargetPath = String(row.target_path);
  const recordedSha = String(row.file_sha256);
  if (!rawTargetPath || !recordedSha) return;
  const relPath = verifyInheritedCandidateOnDisk({
    childExecutionRootDir: state.childExecutionRootDir,
    ignoreMatcher: state.ignoreMatcher,
    childHeadManifest: state.childHeadManifest,
    rawTargetPath,
    recordedSha,
  });
  if (!relPath || state.seenDirectPaths.has(relPath) || state.seenFullPaths.has(relPath)) return;
  const range = readWorkspaceFileRange(state.childExecutionRootDir, relPath, {
    offset: 1,
    limit: WRITTEN_FILE_SLICE_MAX_LINES,
  });
  if (!range.ok || range.endLine === 0) return;
  const isFull = range.startLine === 1 && !range.truncated;
  const appended = tryAppendSlice(state, {
    receiptId: String(row.receipt_id),
    relPath,
    sha256: recordedSha,
    startLine: range.startLine,
    endLine: range.endLine,
    content: range.content,
    sliceKey: `${relPath}::${isFull ? "all:all" : `1:${WRITTEN_FILE_SLICE_MAX_LINES}`}`,
    isFullRead: isFull,
    allowBudgetHeadFallback: true,
  });
  if (appended) state.seenDirectPaths.add(relPath);
}

function collectInheritedReadSlices(
  db: SqliteDatabase,
  fallbackBlobDir: string | null,
  input: CollectInheritedReadSlicesInput,
): InheritedReadSlice[] {
  const rawIds =
    input.threadIds && input.threadIds.length > 0
      ? input.threadIds
      : input.threadId
        ? [input.threadId]
        : [];
  const dedupedIds = new Set<string>();
  for (const id of rawIds) {
    if (id.length > 0) dedupedIds.add(id);
  }
  const threadIds = [...dedupedIds];
  if (
    !isBoundWorkspaceDir(input.childExecutionRootDir) ||
    threadIds.length === 0 ||
    input.validRunIds.size === 0
  ) {
    return [];
  }
  const state: SliceCollectorState = {
    childExecutionRootDir: input.childExecutionRootDir,
    ignoreMatcher: createWorkspaceIgnoreMatcher(input.childExecutionRootDir),
    childHeadManifest: input.childHeadManifest,
    sourceManifestByThread: input.sourceManifestByThread,
    blobDir: resolveBlobDir(input.workspacePath, fallbackBlobDir),
    maxChars: Math.max(0, Math.trunc(input.maxTotalChars ?? 20_000)),
    seenDirectPaths: new Set<string>(),
    seenFullPaths: new Set<string>(),
    seenSliceKeys: new Set<string>(),
    slices: [],
    usedChars: 140,
  };

  const includeWritten = Boolean(input.includeWrittenFiles);
  const selectByThread = stmt(
    db,
    `SELECT receipt_id, thread_id, run_id, tool_name, target_path, file_sha256, output_blob_id, args_json, replay_text
     FROM tool_receipts
     WHERE thread_id = ? AND ok = 1 AND folded = 0
     ORDER BY rowid DESC`,
  );
  const explicitFileRows: Array<Record<string, unknown>> = [];
  const multiFileRows: Array<Record<string, unknown>> = [];
  for (const tid of threadIds) {
    const rows = selectByThread.all(tid) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (!input.validRunIds.has(String(row.run_id))) continue;
      const toolName = String(row.tool_name);
      if (isFileReadTool(toolName) || (includeWritten && isFileWriteTool(toolName))) {
        explicitFileRows.push(row);
      } else if (isMultiFileReadTool(toolName)) {
        multiFileRows.push(row);
      }
    }
  }

  const byPath = indexDirectReadCandidates(state, explicitFileRows);
  const scheduled = scheduleExplicitFileItems(explicitFileRows, byPath);

  for (const item of scheduled) {
    if (item.kind === "written") {
      if (!byPath.has(String(item.row.target_path))) {
        collectWrittenFileRow(state, item.row);
      }
      continue;
    }
    const appended = tryAppendSlice(state, {
      ...item.candidate,
      allowBudgetHeadFallback: true,
    });
    if (appended) state.seenDirectPaths.add(item.candidate.relPath);
  }
  for (const row of multiFileRows) {
    collectGrepReadRow(state, row);
  }
  return state.slices;
}

/* -------------------------------------------------------------------------- */
/* 4. Receipt Persistence & Inspection Store                                  */
/* -------------------------------------------------------------------------- */

function resolveFileTargetInfo(
  toolName: string,
  args: Record<string, unknown>,
  workspacePath: string | null | undefined,
  rawOutput: string,
): { targetPath: string; fileSha256: string; isReadTool: boolean } {
  if (!isFileTargetTool(toolName) || typeof args.path !== "string") {
    return { targetPath: "", fileSha256: "", isReadTool: false };
  }
  if (typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0) {
    return { targetPath: "", fileSha256: "", isReadTool: false };
  }
  const isReadTool = isFileReadTool(toolName);
  const resolved = resolveSafeWorkspacePath(workspacePath, args.path);
  if (!resolved.ok) {
    return { targetPath: "", fileSha256: "", isReadTool };
  }
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (st?.isFile()) {
    return {
      targetPath: resolved.relPath,
      fileSha256: hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true }),
      isReadTool,
    };
  }
  const confirmedMissing = isReadTool && rawOutput.includes('"file_not_found"');
  return {
    targetPath: resolved.relPath,
    fileSha256: confirmedMissing ? DELETED_FILE_SENTINEL : "",
    isReadTool,
  };
}

function mapReceiptRow(row: Record<string, unknown>): ToolReceiptReplayRow {
  return {
    receiptId: String(row.receipt_id),
    threadId: String(row.thread_id),
    runId: String(row.run_id),
    inputMessageId: row.input_message_id as string | null | undefined,
    seq: Number(row.seq),
    llmTurnIndex: Number(row.llm_turn_index ?? 0),
    toolName: String(row.tool_name),
    argsSummary: decodeText(row.args_summary as SQLOutputValue | undefined),
    ok: Number(row.ok) === 1,
    durationMs: Number(row.duration_ms),
    byteLen: Number(row.byte_len),
    lineCount: Number(row.line_count),
    outputBlobId: String(row.output_blob_id),
    targetPath: String(row.target_path),
    fileSha256: String(row.file_sha256),
    isReadTool: Number(row.is_read_tool) === 1,
    toolCallId: String(row.tool_call_id),
    argsJson: String(row.args_json),
    replayText: decodeText(row.replay_text as SQLOutputValue | undefined),
    folded: Number(row.folded) === 1,
    createdAt: String(row.created_at),
  };
}

export function getReceiptById(db: SqliteDatabase, receiptId: string): ToolReceiptReplayRow | null {
  const row = stmt(db, "SELECT * FROM tool_receipts WHERE receipt_id = ?").get(receiptId);
  return row ? mapReceiptRow(row as Record<string, unknown>) : null;
}

export function createReceiptStore(
  db: SqliteDatabase,
  fallbackBlobDir: string | null,
  threadReads: {
    getInheritedFileReads(threadId: string): Record<string, InheritedFileReadBaseline>;
    mergeInheritedFileReads(
      threadId: string,
      incoming: Readonly<Record<string, InheritedFileReadBaseline>>,
    ): number;
  },
) {
  function collectSourceVerifiedReadBaselines(
    sourceThreadId: string,
    validRunIds?: ReadonlySet<string>,
  ): Record<string, InheritedFileReadBaseline> {
    const baselines: Record<string, InheritedFileReadBaseline> = {
      ...threadReads.getInheritedFileReads(sourceThreadId),
    };
    const rows = stmt(
      db,
      `SELECT receipt_id, run_id, tool_name, target_path, file_sha256, created_at
       FROM tool_receipts
       WHERE thread_id = ? AND ok = 1 AND folded = 0 AND file_sha256 <> ''
       ORDER BY rowid ASC`,
    ).all(sourceThreadId) as Array<Record<string, unknown>>;

    for (const row of rows) {
      if (validRunIds && !validRunIds.has(String(row.run_id))) continue;
      const toolName = String(row.tool_name);
      const receiptId = String(row.receipt_id);
      const updatedAt = String(row.created_at);
      const rawSha = String(row.file_sha256);
      if (isFileReadTool(toolName)) {
        const norm = normalizeWorkspaceRelPath(String(row.target_path));
        if (norm.ok && SHA256_HEX_RE.test(rawSha)) {
          baselines[norm.relPath] = {
            path: norm.relPath,
            sha256: rawSha,
            receiptId,
            sourceThreadId,
            updatedAt,
          };
        }
        continue;
      }
      if (isMultiFileReadTool(toolName) && rawSha.startsWith("{")) {
        try {
          const parsed = JSON.parse(rawSha) as Record<string, unknown>;
          for (const [k, v] of Object.entries(parsed)) {
            const norm = normalizeWorkspaceRelPath(k);
            if (norm.ok && typeof v === "string" && SHA256_HEX_RE.test(v)) {
              baselines[norm.relPath] = {
                path: norm.relPath,
                sha256: v,
                receiptId,
                sourceThreadId,
                updatedAt,
              };
            }
          }
        } catch {
          // Ignore malformed multi-file hash JSON.
        }
      }
    }
    return baselines;
  }

  return Object.freeze({
    collectInheritedReadSlices(input: {
      readonly threadId?: string;
      readonly threadIds?: readonly string[];
      readonly validRunIds: ReadonlySet<string>;
      readonly workspacePath: string | null;
      readonly childExecutionRootDir: string | null;
      readonly childHeadManifest?: Readonly<WorkspaceManifest> | null;
      readonly sourceManifestByThread?: ReadonlyMap<string, Readonly<WorkspaceManifest>>;
      readonly includeWrittenFiles?: boolean;
      readonly maxTotalChars?: number;
    }): InheritedReadSlice[] {
      return collectInheritedReadSlices(db, fallbackBlobDir, input);
    },

    recordTurnExecutions(input: {
      threadId: string;
      runId: string;
      workspacePath: string | null;
      executionRootDir?: string | null;
      persistWorkspaceFiles?: boolean;
      executions: readonly ToolExecutionCapture[];
    }): Array<{
      readonly receiptId: string;
      readonly threadId: string;
      readonly runId: string;
      readonly seq: number;
      readonly toolName: string;
      readonly argsSummary: string;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly byteLen: number;
      readonly lineCount: number;
      readonly outputBlobId: string;
      readonly targetPath: string;
      readonly fileSha256: string;
      readonly isReadTool: boolean;
      readonly createdAt: string;
    }> {
      if (input.executions.length === 0) return [];
      const blobDir =
        input.persistWorkspaceFiles === false
          ? null
          : resolveBlobDir(input.workspacePath, fallbackBlobDir);
      const execRoot = input.executionRootDir ?? input.workspacePath;
      const runShort = input.runId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) || "run";
      const insert = stmt(
        db,
        `INSERT OR IGNORE INTO tool_receipts (
         receipt_id, thread_id, run_id, seq, llm_turn_index, tool_name, args_summary, ok,
         duration_ms, byte_len, line_count, output_blob_id, target_path, file_sha256,
         is_read_tool, tool_call_id, args_json, replay_text, folded, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      );
      const records: ToolReceiptRecord[] = [];
      for (let execIdx = 0; execIdx < input.executions.length; execIdx += 1) {
        const exec = input.executions[execIdx] as ToolExecutionCapture;
        const receiptId = `r_${runShort}_${exec.seq}`;
        const argsSummary = summarizeToolArgs(exec.args);
        const inspectable = extractInspectableText(exec.rawOutput);
        const byteLen = Buffer.byteLength(exec.rawOutput, "utf8");
        const lineCount =
          inspectable.length === 0 ? 0 : inspectable.replace(/\r\n/g, "\n").split("\n").length;
        const outputBlobId = blobDir ? writeBlobText(blobDir, inspectable) : "";
        const fileInfo = resolveFileTargetInfo(exec.toolName, exec.args, execRoot, exec.rawOutput);
        const fileSha256 = resolveRecordedExecutionFileSha({
          exec,
          execIdx,
          executions: input.executions,
          inspectable,
          execRoot,
          fallbackFileSha256: fileInfo.fileSha256,
        });
        const ts = nowIso();
        const roundedDuration = Math.max(0, Math.round(exec.durationMs));
        insert.run(
          receiptId,
          input.threadId,
          input.runId,
          exec.seq,
          Math.max(0, Math.trunc(exec.llmTurnIndex ?? 0)),
          exec.toolName,
          encodeText(argsSummary),
          exec.ok ? 1 : 0,
          roundedDuration,
          byteLen,
          lineCount,
          outputBlobId,
          fileInfo.targetPath,
          fileSha256,
          fileInfo.isReadTool ? 1 : 0,
          exec.toolCallId,
          JSON.stringify(exec.args),
          encodeText(exec.rawOutput),
          ts,
        );
        records.push({
          receiptId,
          threadId: input.threadId,
          runId: input.runId,
          seq: exec.seq,
          toolName: exec.toolName,
          argsSummary,
          ok: exec.ok,
          durationMs: roundedDuration,
          byteLen,
          lineCount,
          outputBlobId,
          targetPath: fileInfo.targetPath,
          fileSha256,
          isReadTool: fileInfo.isReadTool,
          createdAt: ts,
        });
      }
      return records;
    },

    propagateVerifiedFileReads(input: {
      sourceThreadId: string;
      targetThreadId: string;
      validRunIds?: ReadonlySet<string>;
      workspacePath: string | null;
      executionRootDir?: string | null;
    }): { verifiedFiles: string[]; propagatedCount: number } {
      const baselines = collectSourceVerifiedReadBaselines(input.sourceThreadId, input.validRunIds);
      const propagatedCount = threadReads.mergeInheritedFileReads(input.targetThreadId, baselines);
      const effectiveRoot = input.executionRootDir ?? input.workspacePath;
      const verifiedFiles: string[] = [];
      for (const entry of Object.values(baselines)) {
        if (!isBoundWorkspaceDir(effectiveRoot)) {
          verifiedFiles.push(entry.path);
          continue;
        }
        const resolved = resolveSafeWorkspacePath(effectiveRoot, entry.path);
        if (!resolved.ok) continue;
        const st = statSync(resolved.absPath, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const diskSha = hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true });
        if (diskSha === entry.sha256) verifiedFiles.push(resolved.relPath);
      }
      verifiedFiles.sort();
      return { verifiedFiles, propagatedCount };
    },

    cloneForRunMap(input: {
      sourceThreadId: string;
      targetThreadId: string;
      runIdMap: ReadonlyMap<string, string>;
    }): number {
      if (input.runIdMap.size === 0) return 0;
      const selectByRun = stmt(
        db,
        "SELECT * FROM tool_receipts WHERE thread_id = ? AND run_id = ? ORDER BY seq ASC",
      );
      const insert = stmt(
        db,
        `INSERT INTO tool_receipts (
         receipt_id, thread_id, run_id, seq, llm_turn_index, tool_name, args_summary, ok,
         duration_ms, byte_len, line_count, output_blob_id, target_path, file_sha256,
         is_read_tool, tool_call_id, args_json, replay_text, folded, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let cloned = 0;
      for (const [oldRunId, newRunId] of input.runIdMap.entries()) {
        const runShort = newRunId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6);
        for (const rawRow of selectByRun.all(input.sourceThreadId, oldRunId)) {
          const rec = mapReceiptRow(rawRow as Record<string, unknown>);
          const newReceiptId = `r_${runShort}_${rec.seq}`;
          const nextReplay = rec.replayText
            .replaceAll(`#${rec.receiptId}`, `#${newReceiptId}`)
            .replaceAll(`"${rec.receiptId}"`, `"${newReceiptId}"`);
          insert.run(
            newReceiptId,
            input.targetThreadId,
            newRunId,
            rec.seq,
            rec.llmTurnIndex ?? 0,
            rec.toolName,
            encodeText(rec.argsSummary),
            rec.ok ? 1 : 0,
            rec.durationMs,
            rec.byteLen,
            rec.lineCount,
            rec.outputBlobId,
            rec.targetPath,
            rec.fileSha256,
            rec.isReadTool ? 1 : 0,
            rec.toolCallId,
            rec.argsJson,
            encodeText(nextReplay),
            rec.folded ? 1 : 0,
            rec.createdAt,
          );
          cloned += 1;
        }
      }
      return cloned;
    },

    listReplayReceipts(threadId: string): ToolReceiptReplayRow[] {
      const rows = stmt(
        db,
        `SELECT tr.*, r.input_message_id
       FROM tool_receipts tr
       LEFT JOIN runs r ON r.thread_id = tr.thread_id AND r.id = tr.run_id
       WHERE tr.thread_id = ? AND tr.folded = 0 AND (r.id IS NULL OR EXISTS(
         SELECT 1 FROM session_live_messages m WHERE m.thread_id=tr.thread_id AND m.id=r.input_message_id))
       ORDER BY tr.rowid ASC`,
      ).all(threadId);
      return rows.map((row) => mapReceiptRow(row as Record<string, unknown>));
    },

    getById: getReceiptById.bind(null, db),

    inspect(
      input: InspectReceiptInput,
      workspacePath: string | null,
    ):
      | {
          readonly ok: true;
          readonly receiptId: string;
          readonly toolName: string;
          readonly argsSummary: string;
          readonly totalLines: number;
          readonly byteLen: number;
          readonly startLine: number;
          readonly endLine: number;
          readonly truncated: boolean;
          readonly content: string;
        }
      | { ok: false; code: "receipt_not_found" | "blob_not_found" } {
      const rec = getReceiptById(db, input.receiptId);
      if (!rec) return { ok: false, code: "receipt_not_found" };
      const blobDir = resolveBlobDir(workspacePath, fallbackBlobDir);
      const raw = rec.outputBlobId ? readBlobText(blobDir, rec.outputBlobId) : rec.replayText;
      if (raw === null) return { ok: false, code: "blob_not_found" };
      const allLines = raw.length === 0 ? [] : raw.replace(/\r\n/g, "\n").split("\n");
      const sliced = input.grep
        ? grepLines(allLines, input.grep, input.limitLines ?? 80)
        : sliceLines(allLines, input);
      return {
        ok: true,
        receiptId: rec.receiptId,
        toolName: rec.toolName,
        argsSummary: rec.argsSummary,
        totalLines: allLines.length,
        byteLen: rec.byteLen,
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        truncated: sliced.truncated,
        content: sliced.content,
      };
    },

    detectStaleReads(
      threadId: string,
      workspacePath: string | null,
      executionRootDir?: string | null,
    ): StaleReadNotice[] {
      const effectiveRoot = executionRootDir ?? workspacePath;
      if (!isBoundWorkspaceDir(effectiveRoot)) return [];
      const latestByPath = new Map<string, { receiptId: string; fileSha256: string }>();
      for (const [relPath, inherited] of Object.entries(
        threadReads.getInheritedFileReads(threadId),
      )) {
        if (!isValidBaselineSha(inherited.sha256)) continue;
        latestByPath.set(relPath, {
          receiptId: inherited.receiptId,
          fileSha256: inherited.sha256,
        });
      }
      const rows = stmt(
        db,
        `SELECT receipt_id, target_path, file_sha256 FROM tool_receipts
         WHERE thread_id = ? AND folded = 0 AND target_path <> '' AND file_sha256 <> ''
           AND (ok = 1 OR (is_read_tool = 1 AND file_sha256 = ?))
         ORDER BY rowid ASC`,
      ).all(threadId, DELETED_FILE_SENTINEL);
      for (const row of rows) {
        const sha = String(row.file_sha256);
        if (!isValidBaselineSha(sha)) continue;
        latestByPath.set(String(row.target_path), {
          receiptId: String(row.receipt_id),
          fileSha256: sha,
        });
      }
      const notices: StaleReadNotice[] = [];
      for (const [relPath, info] of latestByPath.entries()) {
        const drift = checkSinglePathAgainstBaseline(effectiveRoot, relPath, info);
        if (drift) notices.push(drift);
      }
      return notices;
    },

    checkFileWriteFreshness(input: {
      threadId: string;
      workspacePath: string | null;
      executionRootDir?: string | null;
      rawRelPath: string;
    }): FileWriteFreshnessCheckResult {
      const effectiveRoot = input.executionRootDir ?? input.workspacePath;
      if (!isBoundWorkspaceDir(effectiveRoot)) return { ok: true };
      const resolved = resolveSafeWorkspacePath(effectiveRoot, input.rawRelPath);
      if (!resolved.ok) return { ok: true };
      const row = stmt(
        db,
        `SELECT receipt_id, file_sha256 FROM tool_receipts
         WHERE thread_id = ? AND folded = 0 AND target_path = ? AND file_sha256 <> ''
           AND (ok = 1 OR (is_read_tool = 1 AND file_sha256 = ?))
         ORDER BY rowid DESC LIMIT 1`,
      ).get(input.threadId, resolved.relPath, DELETED_FILE_SENTINEL);

      let baseline: { receiptId: string; fileSha256: string } | null = null;
      if (row) {
        baseline = {
          receiptId: String(row.receipt_id),
          fileSha256: String(row.file_sha256),
        };
      } else {
        const inherited = threadReads.getInheritedFileReads(input.threadId)[resolved.relPath];
        if (inherited) {
          baseline = {
            receiptId: inherited.receiptId,
            fileSha256: inherited.sha256,
          };
        }
      }
      if (!baseline || !isValidBaselineSha(baseline.fileSha256)) return { ok: true };
      const drift = checkSinglePathAgainstBaseline(effectiveRoot, resolved.relPath, baseline);
      if (!drift) return { ok: true };
      return {
        ok: false,
        code: "stale_file_write_blocked",
        path: drift.path,
        reason: drift.reason,
        receiptId: drift.receiptId,
        message: `File ${drift.path} changed or deleted on disk since receipt #${drift.receiptId}; re-read before modifying.`,
      };
    },

    snapshotVerifiedReadBaselines(input: {
      threadId: string;
      workspacePath: string | null;
      executionRootDir?: string | null;
    }): Record<
      string,
      {
        receiptId: string;
        baselineSha256: string;
        preExecDiskSha256: string;
      }
    > {
      const effectiveRoot = input.executionRootDir ?? input.workspacePath;
      if (!isBoundWorkspaceDir(effectiveRoot)) return {};
      const tracked = new Map<string, { receiptId: string; baselineSha256: string }>();
      for (const [relPath, inherited] of Object.entries(
        threadReads.getInheritedFileReads(input.threadId),
      )) {
        if (SHA256_HEX_RE.test(inherited.sha256)) {
          tracked.set(relPath, {
            receiptId: inherited.receiptId,
            baselineSha256: inherited.sha256,
          });
        }
      }
      const rows = stmt(
        db,
        `SELECT receipt_id, tool_name, target_path, file_sha256 FROM tool_receipts
       WHERE thread_id = ? AND folded = 0 AND ok = 1 AND file_sha256 <> ''
       ORDER BY rowid ASC`,
      ).all(input.threadId) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const receiptId = String(row.receipt_id);
        const toolName = String(row.tool_name);
        const rawSha = String(row.file_sha256);
        const targetPath = String(row.target_path);
        if (targetPath && SHA256_HEX_RE.test(rawSha)) {
          tracked.set(targetPath, { receiptId, baselineSha256: rawSha });
        } else if (isMultiFileReadTool(toolName) && rawSha.startsWith("{")) {
          try {
            const parsed = JSON.parse(rawSha) as Record<string, unknown>;
            for (const [k, v] of Object.entries(parsed)) {
              const norm = normalizeWorkspaceRelPath(k);
              if (norm.ok && typeof v === "string" && SHA256_HEX_RE.test(v)) {
                tracked.set(norm.relPath, { receiptId, baselineSha256: v });
              }
            }
          } catch {
            // Ignore malformed multi-file hash JSON.
          }
        }
      }
      const snapshot: Record<
        string,
        { receiptId: string; baselineSha256: string; preExecDiskSha256: string }
      > = {};
      for (const [relPath, info] of tracked.entries()) {
        const resolved = resolveSafeWorkspacePath(effectiveRoot, relPath);
        if (!resolved.ok) continue;
        const st = statSync(resolved.absPath, { throwIfNoEntry: false });
        const preExecDiskSha256 = st?.isFile()
          ? hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true })
          : DELETED_FILE_SENTINEL;
        snapshot[resolved.relPath] = {
          receiptId: info.receiptId,
          baselineSha256: info.baselineSha256,
          preExecDiskSha256,
        };
      }
      return snapshot;
    },

    advanceScriptMutatedReadBaselines(input: {
      threadId: string;
      workspacePath: string | null;
      executionRootDir?: string | null;
      preExecSnapshot: Readonly<
        Record<
          string,
          {
            readonly receiptId: string;
            readonly baselineSha256: string;
            readonly preExecDiskSha256: string;
          }
        >
      >;
    }): string[] {
      const effectiveRoot = input.executionRootDir ?? input.workspacePath;
      if (!isBoundWorkspaceDir(effectiveRoot)) return [];
      const advancedByPath = new Map<
        string,
        { oldSha: string; newSha: string; receiptId: string }
      >();
      for (const [relPath, entry] of Object.entries(input.preExecSnapshot)) {
        if (
          !SHA256_HEX_RE.test(entry.baselineSha256) ||
          entry.preExecDiskSha256 !== entry.baselineSha256
        ) {
          continue;
        }
        const resolved = resolveSafeWorkspacePath(effectiveRoot, relPath);
        if (!resolved.ok) continue;
        const st = statSync(resolved.absPath, { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const postSha = hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true });
        if (postSha !== entry.baselineSha256) {
          advancedByPath.set(resolved.relPath, {
            oldSha: entry.baselineSha256,
            newSha: postSha,
            receiptId: entry.receiptId,
          });
        }
      }
      if (advancedByPath.size === 0) return [];

      const updateDirectStmt = stmt(
        db,
        `UPDATE tool_receipts
       SET file_sha256 = ?
       WHERE thread_id = ? AND folded = 0 AND target_path = ? AND file_sha256 = ?`,
      );
      const inherited = threadReads.getInheritedFileReads(input.threadId);
      const nextInherited: Record<string, InheritedFileReadBaseline> = {};
      const ts = nowIso();
      for (const [relPath, change] of advancedByPath.entries()) {
        updateDirectStmt.run(change.newSha, input.threadId, relPath, change.oldSha);
        const priorInh = inherited[relPath];
        if (priorInh && priorInh.sha256 === change.oldSha) {
          nextInherited[relPath] = { ...priorInh, sha256: change.newSha, updatedAt: ts };
        } else {
          nextInherited[relPath] = {
            path: relPath,
            sha256: change.newSha,
            receiptId: change.receiptId,
            sourceThreadId: input.threadId,
            updatedAt: ts,
          };
        }
      }
      threadReads.mergeInheritedFileReads(input.threadId, nextInherited);
      return [...advancedByPath.keys()].sort();
    },

    rollbackFileBaselinesForRewind(input: {
      threadId: string;
      excludedMessageIds: readonly string[];
      checkpointCreatedAt?: string | undefined;
    }): number {
      const excludedSet = new Set(input.excludedMessageIds);
      const rows = stmt(
        db,
        `SELECT tr.receipt_id, tr.created_at, r.input_message_id, m.id AS assistant_msg_id
       FROM tool_receipts tr
       LEFT JOIN runs r ON r.thread_id = tr.thread_id AND r.id = tr.run_id
       LEFT JOIN messages m ON m.thread_id = tr.thread_id AND m.run_id = tr.run_id AND m.role = 'assistant'
       WHERE tr.thread_id = ? AND tr.folded = 0`,
      ).all(input.threadId);
      const foldStmt = stmt(db, "UPDATE tool_receipts SET folded = 1 WHERE receipt_id = ?");
      let foldedCount = 0;
      for (const row of rows) {
        const inId = row.input_message_id ? String(row.input_message_id) : "";
        const outId = row.assistant_msg_id ? String(row.assistant_msg_id) : "";
        const afterCut =
          excludedSet.has(inId) ||
          excludedSet.has(outId) ||
          (excludedSet.size === 0 &&
            Boolean(input.checkpointCreatedAt) &&
            String(row.created_at) > (input.checkpointCreatedAt ?? ""));
        if (!afterCut) continue;
        foldedCount += Number(foldStmt.run(String(row.receipt_id)).changes);
      }
      return foldedCount;
    },

    extractReadSetForThreads(input: {
      workspacePath: string | null;
      threadIds: readonly string[];
      baseManifest: Readonly<WorkspaceManifest>;
    }): SnapshotReadSet {
      if (input.threadIds.length === 0) return {};
      const readSet: Record<string, string> = {};
      for (const threadId of input.threadIds) {
        for (const [relPath, inherited] of Object.entries(
          threadReads.getInheritedFileReads(threadId),
        )) {
          if (!(relPath in readSet) && SHA256_HEX_RE.test(inherited.sha256)) {
            readSet[relPath] = inherited.sha256;
          }
        }
      }
      const query = stmt(
        db,
        `SELECT tr.rowid, tr.target_path, tr.file_sha256
       FROM tool_receipts tr
       LEFT JOIN runs r ON r.thread_id = tr.thread_id AND r.id = tr.run_id
       WHERE tr.thread_id = ? AND tr.ok = 1 AND tr.is_read_tool = 1 AND tr.target_path <> ''
         AND (r.submission_id IS NULL OR r.submission_id NOT LIKE '"fork-seed:%')
       ORDER BY tr.rowid ASC`,
      );
      const rows: Array<Record<string, SQLOutputValue>> = [];
      for (const threadId of input.threadIds) {
        rows.push(...query.all(threadId));
      }
      rows.sort((a, b) => Number(a.rowid) - Number(b.rowid));
      for (const row of rows) {
        const targetPath = String(row.target_path);
        if (!(targetPath in readSet)) {
          readSet[targetPath] =
            String(row.file_sha256) || (input.baseManifest[targetPath]?.sha256 ?? "");
        }
      }
      return readSet;
    },

    listTurnReceipts(input: {
      threadId: string;
      workspacePath: string | null;
      limit?: number;
    }): DeskTurnToolReceipt[] {
      const capped = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 120)));
      const blobDir = resolveBlobDir(input.workspacePath, fallbackBlobDir);
      const rows = stmt(
        db,
        `SELECT * FROM tool_receipts
       WHERE thread_id = ? AND NOT EXISTS (SELECT 1 FROM runs r
         WHERE r.thread_id=tool_receipts.thread_id AND r.id=tool_receipts.run_id
         AND NOT EXISTS(SELECT 1 FROM session_live_messages m WHERE m.thread_id=r.thread_id AND m.id=r.input_message_id))
       ORDER BY rowid DESC LIMIT ?`,
      ).all(input.threadId, capped);
      return rows.reverse().map((rawRow) => {
        const rec = mapReceiptRow(rawRow as Record<string, unknown>);
        const blobText = readBlobText(blobDir, rec.outputBlobId) ?? rec.replayText;
        const preview =
          blobText.length <= 1600
            ? blobText
            : `${blobText.slice(0, 1100)}\n… (${rec.lineCount} lines, ${rec.byteLen}B)\n${blobText.slice(-400)}`;
        return {
          receiptId: rec.receiptId,
          runId: rec.runId,
          seq: rec.seq,
          toolName: rec.toolName,
          argsSummary: rec.argsSummary,
          argsJson: rec.argsJson,
          ok: rec.ok,
          durationMs: rec.durationMs,
          byteLen: rec.byteLen,
          lineCount: rec.lineCount,
          targetPath: rec.targetPath,
          isReadTool: rec.isReadTool,
          outputPreview: preview,
          createdAt: rec.createdAt,
        };
      });
    },

    listActivity(
      threadId: string,
      limit = 20,
    ): {
      readonly ok: true;
      readonly threadId: string;
      readonly items: readonly {
        readonly receipt_id: string;
        readonly tool_name: string;
        readonly args_summary: string;
        readonly ok: boolean;
        readonly duration_ms: number;
        readonly byte_len: number;
        readonly at: string;
      }[];
      readonly total: number;
    } {
      const capped = Math.min(50, Math.max(1, Math.trunc(limit)));
      const totalRow = stmt(
        db,
        "SELECT count(*) AS cnt FROM tool_receipts WHERE thread_id = ?",
      ).get(threadId);
      const rows = stmt(
        db,
        `SELECT receipt_id, tool_name, args_summary, ok, duration_ms, byte_len, created_at
       FROM tool_receipts
       WHERE thread_id = ?
       ORDER BY rowid DESC LIMIT ?`,
      ).all(threadId, capped);
      const items = rows.reverse().map((row) => ({
        receipt_id: String(row.receipt_id),
        tool_name: String(row.tool_name),
        args_summary: decodeText(row.args_summary),
        ok: Number(row.ok) === 1,
        duration_ms: Number(row.duration_ms),
        byte_len: Number(row.byte_len),
        at: String(row.created_at),
      }));
      return {
        ok: true,
        threadId,
        items,
        total: Number(totalRow?.cnt ?? 0),
      };
    },

    computeSessionStats(
      threadId: string,
      nowMs = Date.now(),
    ): {
      readonly ok: true;
      readonly threadId: string;
      readonly sessionKind: string;
      readonly state: string;
      readonly durationMs: number;
      readonly totalTurns: number;
      readonly totalToolCalls: number;
      readonly failureCount: number;
      readonly topTools: readonly { readonly toolName: string; readonly count: number }[];
      readonly lastActiveAt: string | null;
      readonly idleMs: number;
      readonly anomalies: readonly SessionStatsAnomaly[];
    } | null {
      const threadRow = stmt(
        db,
        "SELECT session_kind, worker_state, created_at, updated_at, last_heartbeat_at FROM threads WHERE id = ?",
      ).get(threadId);
      if (!threadRow) return null;
      const runsRow = stmt(db, "SELECT count(*) AS cnt FROM runs WHERE thread_id = ?").get(
        threadId,
      );
      const allReceipts = stmt(
        db,
        "SELECT * FROM tool_receipts WHERE thread_id = ? ORDER BY rowid ASC",
      )
        .all(threadId)
        .map((r) => mapReceiptRow(r as Record<string, unknown>));
      const counts = new Map<string, number>();
      let failureCount = 0;
      for (const r of allReceipts) {
        counts.set(r.toolName, (counts.get(r.toolName) ?? 0) + 1);
        if (!r.ok) failureCount += 1;
      }
      const topTools = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([toolName, count]) => ({ toolName, count }));
      const createdMs = Date.parse(String(threadRow.created_at));
      const lastActiveAt =
        allReceipts.at(-1)?.createdAt ??
        (threadRow.last_heartbeat_at
          ? String(threadRow.last_heartbeat_at)
          : String(threadRow.updated_at));
      const lastActiveMs = Date.parse(lastActiveAt);
      return {
        ok: true,
        threadId,
        sessionKind: String(threadRow.session_kind),
        state: threadRow.worker_state ? String(threadRow.worker_state) : "active",
        durationMs: Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0,
        totalTurns: Number(runsRow?.cnt ?? 0),
        totalToolCalls: allReceipts.length,
        failureCount,
        topTools,
        lastActiveAt,
        idleMs: Number.isFinite(lastActiveMs) ? Math.max(0, nowMs - lastActiveMs) : 0,
        anomalies: detectAnomalies(allReceipts),
      };
    },

    listExecForThread(threadId: string, turnStartIso?: string) {
      const hasStart = Boolean(turnStartIso && turnStartIso.length > 0);
      const sql = `SELECT receipt_id, tool_name, ok, args_summary, args_json, file_sha256, output_blob_id, created_at
      FROM tool_receipts WHERE thread_id = ?${hasStart ? " AND created_at >= ?" : ""}
      ORDER BY created_at DESC, seq DESC`;
      const rows = hasStart
        ? stmt(db, sql).all(threadId, turnStartIso as string)
        : stmt(db, sql).all(threadId);
      return rows
        .filter((row) => isTreeHashExecTool(String(row.tool_name)))
        .map((row) => {
          const receiptId = String(row.receipt_id);
          return {
            id: receiptId,
            receiptId,
            toolName: String(row.tool_name),
            ok: Number(row.ok) === 1,
            commandSummary: decodeText(row.args_summary as SQLOutputValue | undefined),
            argsJson: String(row.args_json ?? "{}"),
            fileSha256: String(row.file_sha256 ?? ""),
            outputBlobId: String(row.output_blob_id ?? ""),
            createdAt: String(row.created_at),
          };
        });
    },
  });
}

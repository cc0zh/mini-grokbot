import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type DeskTurnToolReceipt,
  FILE_READ_TOOL_SET,
  FILE_TARGET_TOOL_SET,
  type InspectReceiptInput,
  type InspectReceiptResult,
  MULTI_FILE_READ_TOOL_SET,
  type SessionActivityItem,
  type SessionActivityResult,
  type SessionStatsAnomaly,
  type SessionStatsResult,
  type SnapshotReadSet,
  type StaleReadNotice,
  type ToolExecutionCapture,
  type ToolReceiptRecord,
  type ToolReceiptReplayRow,
  TREE_HASH_EXEC_TOOL_SET,
  type WorkspaceManifest,
} from "../contracts/index.js";
import { resolveRecordedExecutionFileSha } from "./receipt-read-seeding.js";
import { decodeText, encodeText, nowIso, stmt } from "./sql-primitives.js";
import { hashFileCached, isBoundWorkspaceDir, resolveSafeWorkspacePath } from "./workspace-fs.js";

const INLINE_RECEIPT_CHAR_LIMIT = 800;
const ERROR_TAIL_LINES = 15;
const ERROR_TAIL_CHAR_LIMIT = 1200;
const MAX_ARGS_SUMMARY_CHARS = 120;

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
  if (!existsSync(target)) return null;
  return readFileSync(target, "utf8");
}

function compactText(value: string, maxLen: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

const SUMMARY_ARG_KEYS = ["path", "pattern", "query", "receipt_id", "receiptId", "goal"] as const;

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

function resolveFileTargetInfo(
  toolName: string,
  args: Record<string, unknown>,
  workspacePath: string | null | undefined,
): { targetPath: string; fileSha256: string; isReadTool: boolean } {
  if (!FILE_TARGET_TOOL_SET.has(toolName) || typeof args.path !== "string") {
    return { targetPath: "", fileSha256: "", isReadTool: false };
  }
  const isReadTool = FILE_READ_TOOL_SET.has(toolName);
  const resolved = resolveSafeWorkspacePath(workspacePath, args.path);
  if (!resolved.ok) {
    return { targetPath: "", fileSha256: "", isReadTool };
  }
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  const fileSha256 = st?.isFile()
    ? hashFileCached(resolved.absPath, st.size, st.mtimeMs, { racySafe: true })
    : "";
  return {
    targetPath: resolved.relPath,
    fileSha256,
    isReadTool,
  };
}

function extractInspectableText(rawOutput: string): string {
  const trimmed = rawOutput.trim();
  if (!trimmed.startsWith("{")) return rawOutput;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.content === "string") return parsed.content;
    const parts: string[] = [];
    if (typeof parsed.stdout === "string" && parsed.stdout.length > 0) parts.push(parsed.stdout);
    if (typeof parsed.stderr === "string" && parsed.stderr.length > 0) parts.push(parsed.stderr);
    if (parts.length > 0) return parts.join("\n");
    return rawOutput;
  } catch {
    return rawOutput;
  }
}

function buildErrorTail(rawOutput: string): string {
  const inspectable = extractInspectableText(rawOutput);
  const lines = inspectable.replace(/\r\n/g, "\n").split("\n");
  return lines.slice(-ERROR_TAIL_LINES).join("\n").slice(-ERROR_TAIL_CHAR_LIMIT);
}

export function buildReceiptReplayText(input: {
  receiptId: string;
  toolName: string;
  argsSummary: string;
  ok: boolean;
  durationMs: number;
  lineCount: number;
  byteLen: number;
  outputBlobId: string;
  rawOutput: string;
}): string {
  if (input.rawOutput.length <= INLINE_RECEIPT_CHAR_LIMIT) {
    return input.rawOutput;
  }
  const summaryPart = input.argsSummary ? ` ${input.argsSummary}` : "";
  const header = `[receipt #${input.receiptId} | ${input.toolName}${summaryPart} | ok=${input.ok} | ${input.durationMs}ms | ${input.lineCount} lines (${input.byteLen}B) -> blob:${input.outputBlobId.slice(0, 12)}]`;
  if (!input.ok) {
    return `${header}\n${buildErrorTail(input.rawOutput)}`;
  }
  return `${header}\nUse inspect_receipt("${input.receiptId}") to read slices or grep.`;
}

function mapReceiptRow(row: Record<string, unknown>): ToolReceiptReplayRow {
  return {
    receiptId: String(row.receipt_id),
    threadId: String(row.thread_id),
    runId: String(row.run_id),
    inputMessageId: row.input_message_id as string | null | undefined,
    seq: Number(row.seq),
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

function extractMultiFileReadPaths(blobText: string | null): string[] {
  if (!blobText) return [];
  try {
    const parsed = JSON.parse(blobText) as {
      matches?: Array<{ path?: unknown }>;
    };
    if (!Array.isArray(parsed.matches)) return [];
    return parsed.matches
      .map((entry) => entry?.path)
      .filter((p): p is string => typeof p === "string" && p.length > 0);
  } catch {
    return [];
  }
}

/** Sole SQL writer for tool_receipts (Write Fan-in = 1). */
export const ReceiptStore = Object.freeze({
  recordTurnExecutions(
    db: DatabaseSync,
    input: {
      threadId: string;
      runId: string;
      workspacePath: string | null;
      executionRootDir?: string | null;
      fallbackBlobDir: string | null;
      executions: readonly ToolExecutionCapture[];
    },
  ): ToolReceiptRecord[] {
    if (input.executions.length === 0) return [];
    const blobDir = resolveBlobDir(input.workspacePath, input.fallbackBlobDir);
    const execRoot = input.executionRootDir ?? input.workspacePath;
    const runShort = input.runId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) || "run";
    const insert = stmt(
      db,
      `INSERT OR IGNORE INTO tool_receipts (
         receipt_id, thread_id, run_id, seq, tool_name, args_summary, ok,
         duration_ms, byte_len, line_count, output_blob_id, target_path, file_sha256,
         is_read_tool, tool_call_id, args_json, replay_text, folded, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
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
      const outputBlobId = writeBlobText(blobDir, inspectable);
      const fileInfo = resolveFileTargetInfo(exec.toolName, exec.args, execRoot);
      const fileSha256 = resolveRecordedExecutionFileSha({
        exec,
        execIdx,
        executions: input.executions,
        inspectable,
        execRoot,
        fallbackFileSha256: fileInfo.fileSha256,
      });
      const replayText = buildReceiptReplayText({
        receiptId,
        toolName: exec.toolName,
        argsSummary,
        ok: exec.ok,
        durationMs: exec.durationMs,
        lineCount,
        byteLen,
        outputBlobId,
        rawOutput: exec.rawOutput,
      });
      const ts = nowIso();
      insert.run(
        receiptId,
        input.threadId,
        input.runId,
        exec.seq,
        exec.toolName,
        encodeText(argsSummary),
        exec.ok ? 1 : 0,
        Math.max(0, Math.round(exec.durationMs)),
        byteLen,
        lineCount,
        outputBlobId,
        fileInfo.targetPath,
        fileSha256,
        fileInfo.isReadTool ? 1 : 0,
        exec.toolCallId,
        JSON.stringify(exec.args),
        encodeText(replayText),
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
        durationMs: Math.max(0, Math.round(exec.durationMs)),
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

  cloneReceiptsForRunMap(
    db: DatabaseSync,
    input: {
      sourceThreadId: string;
      targetThreadId: string;
      runIdMap: ReadonlyMap<string, string>;
    },
  ): number {
    if (input.runIdMap.size === 0) return 0;
    const selectByRun = stmt(
      db,
      "SELECT * FROM tool_receipts WHERE thread_id = ? AND run_id = ? ORDER BY seq ASC",
    );
    const insert = stmt(
      db,
      `INSERT INTO tool_receipts (
         receipt_id, thread_id, run_id, seq, tool_name, args_summary, ok,
         duration_ms, byte_len, line_count, output_blob_id, target_path, file_sha256,
         is_read_tool, tool_call_id, args_json, replay_text, folded, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

  listReplayReceipts(db: DatabaseSync, threadId: string): ToolReceiptReplayRow[] {
    const rows = stmt(
      db,
      `SELECT tr.*, r.input_message_id
       FROM tool_receipts tr
       LEFT JOIN runs r ON r.thread_id = tr.thread_id AND r.id = tr.run_id
       WHERE tr.thread_id = ? AND tr.folded = 0
       ORDER BY tr.rowid ASC`,
    ).all(threadId);
    return rows.map((row) => mapReceiptRow(row as Record<string, unknown>));
  },

  getReceiptById(db: DatabaseSync, receiptId: string): ToolReceiptReplayRow | null {
    const row = stmt(db, "SELECT * FROM tool_receipts WHERE receipt_id = ?").get(receiptId);
    return row ? mapReceiptRow(row as Record<string, unknown>) : null;
  },

  inspectReceipt(
    db: DatabaseSync,
    input: InspectReceiptInput,
    workspacePath: string | null,
    fallbackBlobDir: string | null,
  ): InspectReceiptResult | { ok: false; code: "receipt_not_found" | "blob_not_found" } {
    const rec = ReceiptStore.getReceiptById(db, input.receiptId);
    if (!rec) return { ok: false, code: "receipt_not_found" };
    const blobDir = resolveBlobDir(workspacePath, fallbackBlobDir);
    const raw = readBlobText(blobDir, rec.outputBlobId);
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
    db: DatabaseSync,
    threadId: string,
    workspacePath: string | null,
    executionRootDir?: string | null,
  ): StaleReadNotice[] {
    const effectiveRoot = executionRootDir ?? workspacePath;
    if (!isBoundWorkspaceDir(effectiveRoot)) return [];
    const rows = stmt(
      db,
      `SELECT receipt_id, target_path, file_sha256 FROM tool_receipts
       WHERE thread_id = ? AND is_read_tool = 1 AND target_path <> '' AND file_sha256 <> ''
       ORDER BY rowid ASC`,
    ).all(threadId);
    const latestByPath = new Map<string, { receiptId: string; fileSha256: string }>();
    for (const row of rows) {
      latestByPath.set(String(row.target_path), {
        receiptId: String(row.receipt_id),
        fileSha256: String(row.file_sha256),
      });
    }
    const notices: StaleReadNotice[] = [];
    for (const [relPath, info] of latestByPath.entries()) {
      const resolved = resolveSafeWorkspacePath(effectiveRoot, relPath);
      if (!resolved.ok) continue;
      const st = statSync(resolved.absPath, { throwIfNoEntry: false });
      if (!st?.isFile()) {
        notices.push({
          receiptId: info.receiptId,
          path: relPath,
          reason: "deleted",
        });
        continue;
      }
      const currentSha = hashFileCached(resolved.absPath, st.size, st.mtimeMs, {
        racySafe: true,
      });
      if (currentSha !== info.fileSha256) {
        notices.push({
          receiptId: info.receiptId,
          path: relPath,
          reason: "modified",
        });
      }
    }
    return notices;
  },

  extractReadSetForThreads(
    db: DatabaseSync,
    input: {
      workspacePath: string | null;
      fallbackBlobDir: string | null;
      threadIds: readonly string[];
      baseManifest: Readonly<WorkspaceManifest>;
    },
  ): SnapshotReadSet {
    if (input.threadIds.length === 0) return {};
    const blobDir = resolveBlobDir(input.workspacePath, input.fallbackBlobDir);
    const query = stmt(
      db,
      `SELECT tr.rowid, tr.tool_name, tr.is_read_tool, tr.target_path, tr.file_sha256, tr.output_blob_id
       FROM tool_receipts tr
       LEFT JOIN runs r ON r.thread_id = tr.thread_id AND r.id = tr.run_id
       WHERE tr.thread_id = ? AND tr.ok = 1
         AND (r.submission_id IS NULL OR r.submission_id NOT LIKE '"fork-seed:%')
       ORDER BY tr.rowid ASC`,
    );
    const rows = input.threadIds
      .flatMap((threadId) => query.all(threadId))
      .sort((a, b) => Number(a.rowid) - Number(b.rowid));
    const readSet: Record<string, string> = {};
    for (const row of rows) {
      const targetPath = String(row.target_path);
      if (Number(row.is_read_tool) === 1 && targetPath) {
        if (!(targetPath in readSet)) {
          readSet[targetPath] =
            String(row.file_sha256) || (input.baseManifest[targetPath]?.sha256 ?? "");
        }
        continue;
      }
      if (!MULTI_FILE_READ_TOOL_SET.has(String(row.tool_name))) continue;
      const blobText = readBlobText(blobDir, String(row.output_blob_id));
      for (const relPath of extractMultiFileReadPaths(blobText)) {
        if (!(relPath in readSet)) {
          readSet[relPath] = input.baseManifest[relPath]?.sha256 ?? "";
        }
      }
    }
    return readSet;
  },

  listTurnReceipts(
    db: DatabaseSync,
    input: {
      threadId: string;
      workspacePath: string | null;
      fallbackBlobDir: string | null;
      limit?: number;
    },
  ): DeskTurnToolReceipt[] {
    const capped = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 120)));
    const blobDir = resolveBlobDir(input.workspacePath, input.fallbackBlobDir);
    const rows = stmt(
      db,
      `SELECT * FROM tool_receipts
       WHERE thread_id = ?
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

  listActivity(db: DatabaseSync, threadId: string, limit = 20): SessionActivityResult {
    const capped = Math.min(50, Math.max(1, Math.trunc(limit)));
    const totalRow = stmt(db, "SELECT count(*) AS cnt FROM tool_receipts WHERE thread_id = ?").get(
      threadId,
    );
    const rows = stmt(
      db,
      `SELECT receipt_id, tool_name, args_summary, ok, duration_ms, byte_len, created_at
       FROM tool_receipts
       WHERE thread_id = ?
       ORDER BY rowid DESC LIMIT ?`,
    ).all(threadId, capped);
    const items: SessionActivityItem[] = rows.reverse().map((row) => ({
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
    db: DatabaseSync,
    threadId: string,
    nowMs = Date.now(),
  ): SessionStatsResult | null {
    const threadRow = stmt(
      db,
      "SELECT session_kind, worker_state, created_at, updated_at, last_heartbeat_at FROM threads WHERE id = ?",
    ).get(threadId);
    if (!threadRow) return null;
    const runsRow = stmt(db, "SELECT count(*) AS cnt FROM runs WHERE thread_id = ?").get(threadId);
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
});

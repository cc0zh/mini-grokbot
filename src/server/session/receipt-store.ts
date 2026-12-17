import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { DeskTurnToolReceipt } from "../../shared/http.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import { decodeText, encodeText, nowIso, stmt } from "../infra/sql-primitives.js";
import type { SnapshotReadSet, WorkspaceManifest } from "../infra/workspace-manifest.js";
import {
  isFileReadTool,
  isFileTargetTool,
  isMultiFileReadTool,
  isTreeHashExecTool,
} from "../tools/tool-spec.js";
import {
  hashFileCached,
  isBoundWorkspaceDir,
  resolveSafeWorkspacePath,
} from "../workspace/workspace-fs.js";
import {
  detectAnomalies,
  extractInspectableText,
  grepLines,
  sliceLines,
  summarizeToolArgs,
} from "./receipt-analysis.js";
import {
  checkFileWriteFreshnessFromDb,
  DELETED_FILE_SENTINEL,
  detectStaleReadsFromDb,
} from "./receipt-freshness.js";
import {
  type CollectInheritedReadSlicesInput,
  collectInheritedReadSlices,
  resolveRecordedExecutionFileSha,
} from "./receipt-read-seeding.js";
import type {
  InheritedFileReadBaseline,
  InspectReceiptInput,
  InspectReceiptResult,
  SessionActivityItem,
  SessionActivityResult,
  SessionStatsResult,
  ToolExecutionCapture,
  ToolReceiptRecord,
  ToolReceiptReplayRow,
} from "./receipt-schemas.js";
import {
  getThreadInheritedFileReads,
  mergeThreadInheritedFileReads,
} from "./standalone-sessions.js";

export { summarizeToolArgs };

const SHA256_EMPTY_PLACEHOLDER = DELETED_FILE_SENTINEL;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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
    fileSha256: confirmedMissing ? SHA256_EMPTY_PLACEHOLDER : "",
    isReadTool,
  };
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
  return input.rawOutput;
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

function collectSourceVerifiedReadBaselines(
  db: DatabaseSync,
  sourceThreadId: string,
  validRunIds?: ReadonlySet<string>,
): Record<string, InheritedFileReadBaseline> {
  const baselines: Record<string, InheritedFileReadBaseline> = {
    ...getThreadInheritedFileReads(db, sourceThreadId),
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

export function getReceiptById(db: DatabaseSync, receiptId: string): ToolReceiptReplayRow | null {
  const row = stmt(db, "SELECT * FROM tool_receipts WHERE receipt_id = ?").get(receiptId);
  return row ? mapReceiptRow(row as Record<string, unknown>) : null;
}

export function createReceiptStore(db: DatabaseSync, fallbackBlobDir: string | null) {
  return Object.freeze({
    collectInheritedReadSlices: (input: Omit<CollectInheritedReadSlicesInput, "fallbackBlobDir">) =>
      collectInheritedReadSlices(db, { ...input, fallbackBlobDir }),
    recordTurnExecutions(input: {
      threadId: string;
      runId: string;
      workspacePath: string | null;
      executionRootDir?: string | null;
      executions: readonly ToolExecutionCapture[];
    }): ToolReceiptRecord[] {
      if (input.executions.length === 0) return [];
      const blobDir = resolveBlobDir(input.workspacePath, fallbackBlobDir);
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
        const outputBlobId = writeBlobText(blobDir, inspectable);
        const fileInfo = resolveFileTargetInfo(exec.toolName, exec.args, execRoot, exec.rawOutput);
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
          Math.max(0, Math.trunc(exec.llmTurnIndex ?? 0)),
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

    propagateVerifiedFileReads(input: {
      sourceThreadId: string;
      targetThreadId: string;
      validRunIds?: ReadonlySet<string>;
      workspacePath: string | null;
      executionRootDir?: string | null;
    }): { verifiedFiles: string[]; propagatedCount: number } {
      const baselines = collectSourceVerifiedReadBaselines(
        db,
        input.sourceThreadId,
        input.validRunIds,
      );
      const propagatedCount = mergeThreadInheritedFileReads(db, input.targetThreadId, baselines);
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
       WHERE tr.thread_id = ? AND tr.folded = 0
       ORDER BY tr.rowid ASC`,
      ).all(threadId);
      return rows.map((row) => mapReceiptRow(row as Record<string, unknown>));
    },

    getById: getReceiptById.bind(null, db),

    inspect(
      input: InspectReceiptInput,
      workspacePath: string | null,
    ): InspectReceiptResult | { ok: false; code: "receipt_not_found" | "blob_not_found" } {
      const rec = getReceiptById(db, input.receiptId);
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

    detectStaleReads: detectStaleReadsFromDb.bind(null, db),
    checkFileWriteFreshness: checkFileWriteFreshnessFromDb.bind(null, db),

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
        getThreadInheritedFileReads(db, input.threadId),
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
          : SHA256_EMPTY_PLACEHOLDER;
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
      const inherited = getThreadInheritedFileReads(db, input.threadId);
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
      mergeThreadInheritedFileReads(db, input.threadId, nextInherited);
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
          getThreadInheritedFileReads(db, threadId),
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
      const rows = input.threadIds
        .flatMap((threadId) => query.all(threadId))
        .sort((a, b) => Number(a.rowid) - Number(b.rowid));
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

    listActivity(threadId: string, limit = 20): SessionActivityResult {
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

    computeSessionStats(threadId: string, nowMs = Date.now()): SessionStatsResult | null {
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

import type { DatabaseSync } from "node:sqlite";
import {
  FILE_READ_TOOL_SET,
  FILE_WRITE_TOOL_SET,
  MULTI_FILE_READ_TOOL_SET,
  type WorkspaceManifest,
} from "../contracts/index.js";
import {
  parseGrepMatchesByPath,
  parseGrepShaMap,
  parseReadSliceArgs,
  readCasBlobText,
  resolveCasBlobDir,
  resolveRecordedExecutionFileSha,
  unwrapDirectReadBlobContent,
  verifyInheritedCandidateOnDisk,
} from "./receipt-read-candidates.js";
import { stmt } from "./sql-primitives.js";
import { isBoundWorkspaceDir, readWorkspaceFileRange } from "./workspace-fs.js";
import { createWorkspaceIgnoreMatcher } from "./workspace-ignore.js";

export { resolveRecordedExecutionFileSha };

const GREP_FULL_FILE_MAX_LINES = 120;
const GREP_WINDOW_LINES = 80;
const GREP_WINDOW_LEADING_LINES = 15;
const WRITTEN_FILE_SLICE_MAX_LINES = 160;
const MAX_DIRECT_RANGES_PER_FILE = 2;
const MIN_BUDGET_EDGE_FALLBACK_CHARS = 2_000;
const SLICE_ENTRY_OVERHEAD_CHARS = 96;
const BUDGET_HEAD_SAFETY_CHARS = 128;
const BUDGET_TRUNCATION_MARKER = "\n... [truncated for handoff budget]";

export interface InheritedReadSlice {
  readonly receiptId: string;
  readonly path: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export interface CollectInheritedReadSlicesInput {
  readonly threadId?: string;
  readonly threadIds?: readonly string[];
  readonly validRunIds: ReadonlySet<string>;
  readonly workspacePath: string | null;
  readonly fallbackBlobDir: string | null;
  readonly childExecutionRootDir: string | null;
  readonly childHeadManifest?: Readonly<WorkspaceManifest> | null;
  readonly sourceManifestByThread?: ReadonlyMap<string, Readonly<WorkspaceManifest>>;
  readonly includeWrittenFiles?: boolean;
  readonly maxTotalChars?: number;
}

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
  readonly content: string;
  readonly substantiveLen: number;
  readonly sliceKey: string;
  readonly isFullRead: boolean;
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

function selectNonOverlappingDirectReads(
  candidates: readonly DirectReadCandidate[],
): DirectReadCandidate[] {
  const ranked = [...candidates].sort(compareDirectCandidates);
  const selected: DirectReadCandidate[] = [];
  for (const cand of ranked) {
    const overlaps = selected.some(
      (existing) => cand.startLine <= existing.endLine && existing.startLine <= cand.endLine,
    );
    if (overlaps) continue;
    selected.push(cand);
    if (cand.isFullRead || selected.length >= MAX_DIRECT_RANGES_PER_FILE) break;
  }
  return selected;
}

function indexDirectReadCandidates(
  state: SliceCollectorState,
  explicitFileRows: readonly Record<string, unknown>[],
): {
  byPath: Map<string, DirectReadCandidate[]>;
  relPathByRowIndex: Map<number, string>;
} {
  const byPath = new Map<string, DirectReadCandidate[]>();
  const relPathByRowIndex = new Map<number, string>();
  for (const [idx, row] of explicitFileRows.entries()) {
    if (!FILE_READ_TOOL_SET.has(String(row.tool_name))) continue;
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
    const rawBlob = readCasBlobText(state.blobDir, String(row.output_blob_id));
    if (!rawBlob) continue;
    const content = unwrapDirectReadBlobContent(rawBlob).replaceAll("\r\n", "\n");
    if (!content) continue;
    const sliceMeta = parseReadSliceArgs(String(row.args_json));
    const lineCount = content.split("\n").length;
    const candidate: DirectReadCandidate = {
      orderIndex: idx,
      receiptId: String(row.receipt_id),
      relPath,
      sha256: recordedSha,
      startLine: sliceMeta.startOffset,
      endLine: sliceMeta.startOffset + lineCount - 1,
      content,
      substantiveLen: content.trim().length,
      sliceKey: `${relPath}::${sliceMeta.sliceKeySuffix}`,
      isFullRead: sliceMeta.isFullRead,
    };
    relPathByRowIndex.set(idx, relPath);
    const list = byPath.get(relPath);
    if (list) list.push(candidate);
    else byPath.set(relPath, [candidate]);
  }
  return { byPath, relPathByRowIndex };
}

function collectGrepReadRow(state: SliceCollectorState, row: Record<string, unknown>): void {
  const rawBlob = readCasBlobText(state.blobDir, String(row.output_blob_id));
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

function resolveOrderedSourceThreadIds(input: CollectInheritedReadSlicesInput): string[] {
  const raw =
    input.threadIds && input.threadIds.length > 0
      ? input.threadIds
      : input.threadId
        ? [input.threadId]
        : [];
  return [...new Set(raw.filter((id): id is string => Boolean(id)))];
}

function collectSelectedRowsByThread(
  db: DatabaseSync,
  threadIds: readonly string[],
  validRunIds: ReadonlySet<string>,
  includeWrittenFiles: boolean,
): {
  explicitFileRows: Array<Record<string, unknown>>;
  multiFileRows: Array<Record<string, unknown>>;
} {
  const selectByThread = stmt(
    db,
    `SELECT receipt_id, thread_id, run_id, tool_name, target_path, file_sha256, output_blob_id, args_json
     FROM tool_receipts
     WHERE thread_id = ? AND ok = 1 AND folded = 0 AND output_blob_id <> ''
     ORDER BY rowid DESC`,
  );
  const explicitFileRows: Array<Record<string, unknown>> = [];
  const multiFileRows: Array<Record<string, unknown>> = [];
  for (const tid of threadIds) {
    const rows = selectByThread.all(tid) as Array<Record<string, unknown>>;
    for (const row of rows) {
      if (!validRunIds.has(String(row.run_id))) continue;
      const toolName = String(row.tool_name);
      if (
        FILE_READ_TOOL_SET.has(toolName) ||
        (includeWrittenFiles && FILE_WRITE_TOOL_SET.has(toolName))
      ) {
        explicitFileRows.push(row);
      } else if (MULTI_FILE_READ_TOOL_SET.has(toolName)) {
        multiFileRows.push(row);
      }
    }
  }
  return { explicitFileRows, multiFileRows };
}

export function collectInheritedReadSlices(
  db: DatabaseSync,
  input: CollectInheritedReadSlicesInput,
): InheritedReadSlice[] {
  const threadIds = resolveOrderedSourceThreadIds(input);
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
    blobDir: resolveCasBlobDir(input.workspacePath, input.fallbackBlobDir),
    maxChars: Math.max(0, Math.trunc(input.maxTotalChars ?? 20_000)),
    seenDirectPaths: new Set<string>(),
    seenFullPaths: new Set<string>(),
    seenSliceKeys: new Set<string>(),
    slices: [],
    usedChars: 140,
  };

  const { explicitFileRows, multiFileRows } = collectSelectedRowsByThread(
    db,
    threadIds,
    input.validRunIds,
    Boolean(input.includeWrittenFiles),
  );
  const { byPath, relPathByRowIndex } = indexDirectReadCandidates(state, explicitFileRows);
  const handledDirectPaths = new Set<string>();

  for (const [idx, row] of explicitFileRows.entries()) {
    if (!FILE_READ_TOOL_SET.has(String(row.tool_name))) {
      collectWrittenFileRow(state, row);
      continue;
    }
    const relPath = relPathByRowIndex.get(idx);
    if (!relPath || handledDirectPaths.has(relPath) || state.seenFullPaths.has(relPath)) continue;
    handledDirectPaths.add(relPath);
    const chosen = selectNonOverlappingDirectReads(byPath.get(relPath) ?? []);
    for (const cand of chosen) {
      const appended = tryAppendSlice(state, { ...cand, allowBudgetHeadFallback: true });
      if (appended) state.seenDirectPaths.add(relPath);
    }
  }
  for (const row of multiFileRows) {
    collectGrepReadRow(state, row);
  }
  return state.slices;
}

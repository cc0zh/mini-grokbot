import type { DatabaseSync } from "node:sqlite";
import {
  FILE_READ_TOOL_SET,
  FILE_WRITE_TOOL_SET,
  MULTI_FILE_READ_TOOL_SET,
} from "../contracts/tool-catalog.js";
import type { WorkspaceManifest } from "../contracts/workspace-schemas.js";
import {
  evaluateDirectReadSlice,
  parseGrepMatchesByPath,
  parseGrepShaMap,
  readCasBlobText,
  readVerifiedDiskNormalizedText,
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
const MAX_DIRECT_RANGES_PER_FILE = 16;
const SUBSTANTIVE_SLICE_MIN_LINES = 25;
const SUBSTANTIVE_SLICE_MIN_CHARS = 500;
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
    let diskText = diskTextByPath.get(relPath);
    if (diskText === undefined) {
      diskText = readVerifiedDiskNormalizedText(state.childExecutionRootDir, relPath);
      diskTextByPath.set(relPath, diskText);
    }
    if (diskText === null) continue;
    const rawBlob = readCasBlobText(state.blobDir, String(row.output_blob_id));
    if (!rawBlob) continue;
    const content = unwrapDirectReadBlobContent(rawBlob).replaceAll("\r\n", "\n");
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
    if (!FILE_READ_TOOL_SET.has(String(row.tool_name))) {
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

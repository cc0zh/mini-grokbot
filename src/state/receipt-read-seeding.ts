import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  FILE_READ_TOOL_SET,
  FILE_TARGET_TOOL_SET,
  FILE_WRITE_TOOL_SET,
  MULTI_FILE_READ_TOOL_SET,
  normalizeWorkspaceRelPath,
  type ToolExecutionCapture,
  TREE_HASH_EXEC_TOOL_SET,
  type WorkspaceManifest,
} from "../contracts/index.js";
import { stmt } from "./sql-primitives.js";
import {
  hashFileCached,
  isBoundWorkspaceDir,
  readWorkspaceFileRange,
  resolveSafeWorkspacePath,
} from "./workspace-fs.js";
import { createWorkspaceIgnoreMatcher } from "./workspace-ignore.js";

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

function resolveCasBlobDir(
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

function readCasBlobText(blobDir: string, blobId: string): string | null {
  if (!blobId) return "";
  const target = path.join(blobDir, blobId);
  return existsSync(target) ? readFileSync(target, "utf8") : null;
}

function isSensitiveInheritedRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  if (SENSITIVE_INHERITED_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 && SENSITIVE_INHERITED_EXTS.has(base.slice(dotIdx));
}

function parseReadSliceArgs(argsJson: string): {
  isFullRead: boolean;
  startOffset: number;
  sliceKeySuffix: string;
} {
  try {
    const parsed = JSON.parse(argsJson) as {
      offset?: unknown;
      limit?: unknown;
    };
    const hasOffset = typeof parsed.offset === "number" && Number.isFinite(parsed.offset);
    const hasLimit = typeof parsed.limit === "number" && Number.isFinite(parsed.limit);
    const startOffset = hasOffset ? Math.max(1, Math.trunc(parsed.offset as number)) : 1;
    const limitPart = hasLimit ? String(Math.max(1, Math.trunc(parsed.limit as number))) : "all";
    return {
      isFullRead: !hasOffset && !hasLimit,
      startOffset,
      sliceKeySuffix: `${hasOffset ? String(startOffset) : "all"}:${limitPart}`,
    };
  } catch {
    return { isFullRead: true, startOffset: 1, sliceKeySuffix: "all:all" };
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

function unwrapDirectReadBlobContent(rawBlob: string): string {
  const trimmed = rawBlob.trim();
  if (!trimmed.startsWith("{")) return rawBlob;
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
    return rawBlob;
  } catch {
    return rawBlob;
  }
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
  },
): boolean {
  if (state.seenFullPaths.has(candidate.relPath) || state.seenSliceKeys.has(candidate.sliceKey)) {
    return false;
  }
  const normalized = candidate.content.replaceAll("\r\n", "\n");
  if (!normalized) return false;
  const entryCost = normalized.length + candidate.relPath.length + 96;
  if (state.usedChars + entryCost > state.maxChars) return false;
  state.slices.push({
    receiptId: candidate.receiptId,
    path: candidate.relPath,
    sha256: candidate.sha256,
    startLine: candidate.startLine,
    endLine: candidate.endLine,
    content: normalized,
  });
  state.usedChars += entryCost;
  state.seenSliceKeys.add(candidate.sliceKey);
  if (candidate.isFullRead) state.seenFullPaths.add(candidate.relPath);
  return true;
}

function collectDirectReadRow(state: SliceCollectorState, row: Record<string, unknown>): void {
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
  const sliceMeta = parseReadSliceArgs(String(row.args_json));
  const rawBlob = readCasBlobText(state.blobDir, String(row.output_blob_id));
  if (!rawBlob) return;
  const content = unwrapDirectReadBlobContent(rawBlob).replaceAll("\r\n", "\n");
  const lineCount = content.split("\n").length;
  const appended = tryAppendSlice(state, {
    receiptId: String(row.receipt_id),
    relPath,
    sha256: recordedSha,
    startLine: sliceMeta.startOffset,
    endLine: sliceMeta.startOffset + lineCount - 1,
    content,
    sliceKey: `${relPath}::${sliceMeta.sliceKeySuffix}`,
    isFullRead: sliceMeta.isFullRead,
  });
  if (appended) state.seenDirectPaths.add(relPath);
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
      if (!input.validRunIds.has(String(row.run_id))) continue;
      const toolName = String(row.tool_name);
      if (
        FILE_READ_TOOL_SET.has(toolName) ||
        (input.includeWrittenFiles && FILE_WRITE_TOOL_SET.has(toolName))
      ) {
        explicitFileRows.push(row);
      } else if (MULTI_FILE_READ_TOOL_SET.has(toolName)) {
        multiFileRows.push(row);
      }
    }
  }
  for (const row of explicitFileRows) {
    if (FILE_READ_TOOL_SET.has(String(row.tool_name))) {
      collectDirectReadRow(state, row);
    } else {
      collectWrittenFileRow(state, row);
    }
  }
  for (const row of multiFileRows) {
    collectGrepReadRow(state, row);
  }
  return state.slices;
}

function extractGrepPathsFromJson(blobText: string): string[] {
  if (!blobText) return [];
  try {
    const parsed = JSON.parse(blobText) as { matches?: Array<{ path?: unknown }> };
    if (!Array.isArray(parsed.matches)) return [];
    return parsed.matches
      .map((entry) => entry?.path)
      .filter((p): p is string => typeof p === "string" && p.length > 0);
  } catch {
    return [];
  }
}

function collectLaterMutatedRelPaths(
  executions: readonly ToolExecutionCapture[],
  fromIdx: number,
  execRoot: string,
): Set<string> {
  const mutated = new Set<string>();
  for (let j = fromIdx + 1; j < executions.length; j += 1) {
    const later = executions[j];
    if (!later?.ok || !FILE_TARGET_TOOL_SET.has(later.toolName)) continue;
    if (FILE_READ_TOOL_SET.has(later.toolName) || typeof later.args.path !== "string") continue;
    const resolved = resolveSafeWorkspacePath(execRoot, later.args.path);
    if (resolved.ok) mutated.add(resolved.relPath);
  }
  return mutated;
}

export function resolveRecordedExecutionFileSha(params: {
  exec: ToolExecutionCapture;
  execIdx: number;
  executions: readonly ToolExecutionCapture[];
  inspectable: string;
  execRoot: string | null | undefined;
  fallbackFileSha256: string;
}): string {
  const { exec, execIdx, executions, inspectable, execRoot, fallbackFileSha256 } = params;
  if (TREE_HASH_EXEC_TOOL_SET.has(exec.toolName) && exec.postExecTreeSha256) {
    return exec.postExecTreeSha256;
  }
  if (!exec.ok || !MULTI_FILE_READ_TOOL_SET.has(exec.toolName) || !isBoundWorkspaceDir(execRoot)) {
    return fallbackFileSha256;
  }
  const uniquePaths = [...new Set(extractGrepPathsFromJson(inspectable))].slice(0, 32);
  if (uniquePaths.length === 0) return "";
  const mutatedLater = collectLaterMutatedRelPaths(executions, execIdx, execRoot);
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

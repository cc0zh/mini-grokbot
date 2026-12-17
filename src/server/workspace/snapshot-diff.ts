import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  normalizeWorkspaceRelPath,
  type SafeWorkspaceRelPath,
} from "../../shared/workspace-path.js";
import {
  type DeskSnapshotFileDiffResponse,
  deskSnapshotFileDiffResponseSchema,
  type SnapshotDiffChangeKind,
  type SnapshotVerifyReceiptExcerpt,
} from "../../shared/workspace-protocol.js";
import { decodeText, type Row, stmt } from "../infra/sql-primitives.js";
import { ReceiptStore } from "../session/receipt-store.js";
import { TOOL_OUTPUT_MAX_LINES } from "../tools/tool-output.js";
import { type SnapshotRecord, snapshotRecordSchema } from "./snapshot-types.js";
import { hashFileCached, resolveSafeWorkspacePath } from "./workspace-fs.js";

export const snapshotFromRow = (row: Row): SnapshotRecord =>
  snapshotRecordSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    parentSnapshotId: row.parent_snapshot_id ?? null,
    ownerThreadId: row.owner_thread_id ?? null,
    workflowRunId: row.workflow_run_id ?? null,
    branchKey: row.branch_key ?? "main",
    sandboxMode: row.sandbox_mode,
    status: row.status,
    sandboxRelDir: row.sandbox_rel_dir ?? null,
    baseManifest: JSON.parse(String(row.base_manifest_json ?? "{}")),
    headManifest: JSON.parse(String(row.head_manifest_json ?? "{}")),
    readSet: JSON.parse(String(row.read_set_json ?? "{}")),
    writeSet: JSON.parse(String(row.write_set_json ?? "[]")),
    verifyReceiptId: row.verify_receipt_id ?? null,
    verifySummary: decodeText(row.verify_summary),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

const MAX_ANCESTOR_HOPS = 64;

export function getSnapshotById(db: DatabaseSync, snapshotId: string): SnapshotRecord | null {
  const row = stmt(db, "SELECT * FROM snapshots WHERE id = ?").get(snapshotId);
  return row ? snapshotFromRow(row) : null;
}

export function listSnapshotAncestorChain(db: DatabaseSync, snapshotId: string): SnapshotRecord[] {
  const chain: SnapshotRecord[] = [];
  const seen = new Set<string>();
  let cursor: string | null = snapshotId;
  while (cursor && !seen.has(cursor) && chain.length < MAX_ANCESTOR_HOPS) {
    seen.add(cursor);
    const snap = getSnapshotById(db, cursor);
    if (!snap) break;
    chain.push(snap);
    cursor = snap.parentSnapshotId;
  }
  return chain;
}

export function resolveSnapshotLineageOrigin(
  db: DatabaseSync,
  snapshotId: string,
): { origin: SnapshotRecord | null; unpromotedChain: SnapshotRecord[] } {
  const chain = listSnapshotAncestorChain(db, snapshotId);
  if (chain.length === 0) return { origin: null, unpromotedChain: [] };
  const unpromotedNewestFirst: SnapshotRecord[] = [];
  for (let i = 0; i < chain.length; i += 1) {
    const node = chain[i] as SnapshotRecord;
    if (i > 0 && (node.parentSnapshotId === null || node.status === "promoted")) break;
    unpromotedNewestFirst.push(node);
  }
  const unpromotedChain = unpromotedNewestFirst.reverse();
  return { origin: unpromotedChain[0] ?? null, unpromotedChain };
}

const MAX_DIFF_TEXT_BYTES = 256 * 1024;
const MAX_RECEIPT_EXCERPT_BYTES = 8 * 1024;
const MAX_LCS_CELLS = 200_000;
const DIFF_CONTEXT_LINES = 3;

export interface ReadSnapshotFileDiffInput {
  readonly topicId: string;
  readonly workspacePath: string | null;
  readonly snapshotId: string;
  readonly relPath: string;
  readonly against?: "base" | "live";
  readonly fallbackBlobDir?: string | null;
}

export type ReadSnapshotFileDiffResult =
  | { readonly ok: true; readonly diff: DeskSnapshotFileDiffResponse }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404;
      readonly code:
        | "invalid_path"
        | "desk_meta_forbidden"
        | "cross_topic_denied"
        | "snapshot_not_found"
        | "workspace_not_bound";
    };

interface BoundedFileRead {
  readonly exists: boolean;
  readonly isBinary: boolean;
  readonly text: string | null;
}

type DiffOp = { readonly kind: "ctx" | "del" | "add"; readonly line: string };

function readBoundedFile(absPath: string): BoundedFileRead {
  const st = statSync(absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { exists: false, isBinary: false, text: null };
  const buf = readFileSync(absPath);
  const truncated = buf.length > MAX_DIFF_TEXT_BYTES;
  const slice = truncated ? buf.subarray(0, MAX_DIFF_TEXT_BYTES) : buf;
  if (slice.includes(0)) return { exists: true, isBinary: true, text: null };
  const raw = slice.toString("utf8").replaceAll("\0", "");
  const text = truncated ? `${raw}\n... (truncated at 256 KB)` : raw;
  return { exists: true, isBinary: false, text };
}

function splitLinesForDiff(text: string | null): string[] {
  if (!text) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const trimmed = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  return trimmed.length === 0 ? [] : trimmed.split("\n");
}

function buildLinearFallbackOps(
  baseLines: readonly string[],
  branchLines: readonly string[],
): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(baseLines.length, branchLines.length);
  while (prefix < minLen && baseLines[prefix] === branchLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    baseLines[baseLines.length - 1 - suffix] === branchLines[branchLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: "ctx", line: baseLines[i] as string });
  for (let i = prefix; i < baseLines.length - suffix; i += 1) {
    ops.push({ kind: "del", line: baseLines[i] as string });
  }
  for (let i = prefix; i < branchLines.length - suffix; i += 1) {
    ops.push({ kind: "add", line: branchLines[i] as string });
  }
  for (let i = baseLines.length - suffix; i < baseLines.length; i += 1) {
    ops.push({ kind: "ctx", line: baseLines[i] as string });
  }
  return ops;
}

function computeLineDiffOps(
  baseLines: readonly string[],
  branchLines: readonly string[],
): DiffOp[] {
  const m = baseLines.length;
  const n = branchLines.length;
  if (m === 0 && n === 0) return [];
  if (m * n > MAX_LCS_CELLS) return buildLinearFallbackOps(baseLines, branchLines);

  const dp = new Int32Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * stride + j] =
        baseLines[i] === branchLines[j]
          ? (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1
          : Math.max(dp[(i + 1) * stride + j] ?? 0, dp[i * stride + (j + 1)] ?? 0);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (baseLines[i] === branchLines[j]) {
      ops.push({ kind: "ctx", line: baseLines[i] as string });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
      ops.push({ kind: "del", line: baseLines[i] as string });
      i += 1;
    } else {
      ops.push({ kind: "add", line: branchLines[j] as string });
      j += 1;
    }
  }
  while (i < m) ops.push({ kind: "del", line: baseLines[i++] as string });
  while (j < n) ops.push({ kind: "add", line: branchLines[j++] as string });
  return ops;
}

function formatUnifiedDiff(
  relPath: string,
  ops: readonly DiffOp[],
): { unifiedDiff: string; linesAdded: number; linesDeleted: number } {
  let linesAdded = 0;
  let linesDeleted = 0;
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    const op = ops[idx] as DiffOp;
    if (op.kind === "add") {
      linesAdded += 1;
      changedIndices.push(idx);
    } else if (op.kind === "del") {
      linesDeleted += 1;
      changedIndices.push(idx);
    }
  }
  if (changedIndices.length === 0) return { unifiedDiff: "", linesAdded: 0, linesDeleted: 0 };

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else ranges.push({ start, end });
  }

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const range of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let k = 0; k < range.start; k += 1) {
      const op = ops[k] as DiffOp;
      if (op.kind !== "add") oldLine += 1;
      if (op.kind !== "del") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    for (let k = range.start; k <= range.end; k += 1) {
      const op = ops[k] as DiffOp;
      if (op.kind === "ctx") {
        oldCount += 1;
        newCount += 1;
        hunkBody.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkBody.push(`+${op.line}`);
      }
    }
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`, ...hunkBody);
  }
  return { unifiedDiff: out.join("\n"), linesAdded, linesDeleted };
}

function collectPathLeakTokens(dirPath: string | null): string[] {
  if (!dirPath) return [];
  const variants = new Set<string>([dirPath, dirPath.replaceAll("\\", "/")]);
  if (existsSync(dirPath)) {
    const real = realpathSync(dirPath);
    variants.add(real);
    variants.add(real.replaceAll("\\", "/"));
  }
  return [...variants].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
}

function sanitizePathLeaks(
  rawText: string,
  sandboxDir: string | null,
  workspacePath: string,
): string {
  let clean = rawText.replaceAll("\0", "");
  for (const token of collectPathLeakTokens(sandboxDir)) {
    clean = clean.replaceAll(token, "<sandbox>");
  }
  for (const token of collectPathLeakTokens(workspacePath)) {
    clean = clean.replaceAll(token, "<workspace>");
  }
  return clean;
}

function readBranchFile(
  db: DatabaseSync,
  snap: SnapshotRecord,
  blobsDir: string,
  relPath: SafeWorkspaceRelPath,
): { file: BoundedFileRead; resolvedSandboxDir: string | null } {
  const chain = listSnapshotAncestorChain(db, snap.id);
  const sandboxDir = chain.find((node) => Boolean(node.sandboxRelDir))?.sandboxRelDir ?? null;
  if (sandboxDir && existsSync(sandboxDir)) {
    const safe = resolveSafeWorkspacePath(sandboxDir, relPath);
    if (safe.ok) {
      return {
        file: readBoundedFile(safe.absPath),
        resolvedSandboxDir: sandboxDir,
      };
    }
  }
  const headEntry = snap.headManifest[relPath];
  if (headEntry) {
    return {
      file: readBoundedFile(path.join(blobsDir, headEntry.sha256)),
      resolvedSandboxDir: sandboxDir,
    };
  }
  return {
    file: { exists: false, isBinary: false, text: null },
    resolvedSandboxDir: sandboxDir,
  };
}

function readVerifyReceiptExcerpt(
  db: DatabaseSync,
  snap: SnapshotRecord,
  blobsDir: string,
  sandboxDir: string | null,
  workspacePath: string,
  fallbackBlobDir?: string | null,
): SnapshotVerifyReceiptExcerpt | null {
  if (!snap.verifyReceiptId) return null;
  const rec = ReceiptStore.getReceiptById(db, snap.verifyReceiptId);
  if (!rec) return null;
  const primaryBlob = path.join(blobsDir, rec.outputBlobId);
  const fallbackBlob = fallbackBlobDir ? path.join(fallbackBlobDir, rec.outputBlobId) : null;
  const blobPath = existsSync(primaryBlob)
    ? primaryBlob
    : fallbackBlob && existsSync(fallbackBlob)
      ? fallbackBlob
      : null;
  let content = "";
  if (blobPath) {
    const buf = readFileSync(blobPath);
    const truncated = buf.length > MAX_RECEIPT_EXCERPT_BYTES;
    const raw = (truncated ? buf.subarray(0, MAX_RECEIPT_EXCERPT_BYTES) : buf).toString("utf8");
    content = sanitizePathLeaks(
      truncated ? `${raw}\n... (truncated at 8 KB)` : raw,
      sandboxDir,
      workspacePath,
    );
  }
  return {
    receiptId: rec.receiptId,
    toolName: rec.toolName,
    ok: rec.ok,
    content,
  };
}

function resolveChangeKind(
  baseFile: BoundedFileRead,
  branchFile: BoundedFileRead,
  baseSha: string | undefined,
  headSha: string | undefined,
): SnapshotDiffChangeKind {
  if (!baseFile.exists && branchFile.exists) return "added";
  if (baseFile.exists && !branchFile.exists) return "deleted";
  if (!baseFile.exists && !branchFile.exists) return "unchanged";
  if (baseFile.isBinary || branchFile.isBinary) {
    return baseSha && headSha && baseSha === headSha ? "unchanged" : "modified";
  }
  return baseFile.text === branchFile.text ? "unchanged" : "modified";
}

export function readSnapshotFileDiff(
  db: DatabaseSync,
  input: ReadSnapshotFileDiffInput,
): ReadSnapshotFileDiffResult {
  const norm = normalizeWorkspaceRelPath(input.relPath);
  if (!norm.ok) {
    return norm.code === "desk_meta_forbidden"
      ? { ok: false, status: 403, code: "desk_meta_forbidden" }
      : { ok: false, status: 400, code: "invalid_path" };
  }
  const snap = getSnapshotById(db, input.snapshotId);
  if (!snap) return { ok: false, status: 404, code: "snapshot_not_found" };
  if (snap.topicId !== input.topicId) {
    return { ok: false, status: 403, code: "cross_topic_denied" };
  }
  if (!input.workspacePath) return { ok: false, status: 404, code: "workspace_not_bound" };

  const relPath = norm.relPath;
  const blobsDir = path.join(input.workspacePath, ".desk", "blobs");
  let baseFile: BoundedFileRead;
  let baseSha: string | undefined;
  if (input.against === "live") {
    const safeLive = resolveSafeWorkspacePath(input.workspacePath, relPath);
    baseFile = safeLive.ok
      ? readBoundedFile(safeLive.absPath)
      : { exists: false, isBinary: false, text: null };
    baseSha = safeLive.ok && baseFile.exists ? hashFileCached(safeLive.absPath) : undefined;
  } else {
    const { origin } = resolveSnapshotLineageOrigin(db, snap.id);
    const baseEntry = (origin ?? snap).baseManifest[relPath];
    baseFile = baseEntry
      ? readBoundedFile(path.join(blobsDir, baseEntry.sha256))
      : { exists: false, isBinary: false, text: null };
    baseSha = baseEntry?.sha256;
  }
  const { file: branchFile, resolvedSandboxDir } = readBranchFile(db, snap, blobsDir, relPath);

  const isBinary = baseFile.isBinary || branchFile.isBinary;
  const change = resolveChangeKind(
    baseFile,
    branchFile,
    baseSha,
    snap.headManifest[relPath]?.sha256,
  );
  const diffStats = isBinary
    ? { unifiedDiff: "", linesAdded: 0, linesDeleted: 0 }
    : formatUnifiedDiff(
        relPath,
        computeLineDiffOps(splitLinesForDiff(baseFile.text), splitLinesForDiff(branchFile.text)),
      );
  const verifyReceiptExcerpt = readVerifyReceiptExcerpt(
    db,
    snap,
    blobsDir,
    resolvedSandboxDir,
    input.workspacePath,
    input.fallbackBlobDir,
  );

  const diff = deskSnapshotFileDiffResponseSchema.parse({
    snapshotId: snap.id,
    branchKey: snap.branchKey,
    path: relPath,
    change,
    baseText: isBinary ? null : baseFile.text,
    branchText: isBinary ? null : branchFile.text,
    unifiedDiff: diffStats.unifiedDiff,
    linesAdded: diffStats.linesAdded,
    linesDeleted: diffStats.linesDeleted,
    isBinary,
    verifyReceiptExcerpt,
  });
  return { ok: true, diff };
}

export function listSnapshotFiles(
  db: DatabaseSync,
  input: {
    readonly topicId: string;
    readonly workspacePath: string | null;
    readonly snapshotId: string;
  },
) {
  const snap = getSnapshotById(db, input.snapshotId);
  if (!snap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (snap.topicId !== input.topicId) {
    return { ok: false as const, code: "cross_topic_denied" as const };
  }
  if (!input.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
  const entries = Object.entries(snap.headManifest)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([relPath, entry]) => ({
      path: relPath,
      name: path.posix.basename(relPath),
      kind: "file" as const,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      ext: path.posix.extname(relPath).toLowerCase(),
    }));
  return {
    ok: true as const,
    snapshotId: snap.id,
    branchKey: snap.branchKey,
    status: snap.status,
    entries,
  };
}

export function readSnapshotFileRange(
  db: DatabaseSync,
  input: {
    readonly topicId: string;
    readonly workspacePath: string | null;
    readonly snapshotId: string;
    readonly relPath: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  },
) {
  const norm = normalizeWorkspaceRelPath(input.relPath);
  if (!norm.ok) {
    return { ok: false as const, code: norm.code };
  }
  const snap = getSnapshotById(db, input.snapshotId);
  if (!snap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (snap.topicId !== input.topicId) {
    return { ok: false as const, code: "cross_topic_denied" as const };
  }
  if (!input.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };

  const blobsDir = path.join(input.workspacePath, ".desk", "blobs");
  const { file } = readBranchFile(db, snap, blobsDir, norm.relPath);
  if (!file.exists) return { ok: false as const, code: "file_not_found" as const };
  if (file.isBinary) return { ok: false as const, code: "binary_file" as const };

  const rawText = file.text ?? "";
  const allLines = rawText.length === 0 ? [] : rawText.replace(/\r\n/g, "\n").split("\n");
  const totalLines = allLines.length;
  const offset = Math.max(1, Math.trunc(input.offset ?? 1));
  const limit = Math.min(TOOL_OUTPUT_MAX_LINES, Math.max(1, Math.trunc(input.limit ?? 200)));
  const entryMeta = snap.headManifest[norm.relPath];
  const size = entryMeta?.size ?? Buffer.byteLength(rawText, "utf8");
  const mtimeMs = entryMeta?.mtimeMs ?? 0;

  if (totalLines === 0 || offset > totalLines) {
    return {
      ok: true as const,
      snapshotId: snap.id,
      branchKey: snap.branchKey,
      path: norm.relPath,
      content: "",
      startLine: totalLines === 0 ? 0 : offset,
      endLine: 0,
      totalLines,
      truncated: false,
      nextOffset: null,
      size,
      mtimeMs,
    };
  }

  const picked = allLines.slice(offset - 1, offset - 1 + limit);
  const endLine = offset + picked.length - 1;
  const truncated = endLine < totalLines;
  return {
    ok: true as const,
    snapshotId: snap.id,
    branchKey: snap.branchKey,
    path: norm.relPath,
    content: picked.join("\n"),
    startLine: offset,
    endLine,
    totalLines,
    truncated,
    nextOffset: truncated ? endLine + 1 : null,
    size,
    mtimeMs,
  };
}

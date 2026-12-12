import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { FILE_READ_TOOL_SET, type WorkspaceManifest } from "../contracts/index.js";
import { stmt } from "./sql-primitives.js";
import { hashFileCached, isBoundWorkspaceDir, resolveSafeWorkspacePath } from "./workspace-fs.js";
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

export interface InheritedReadSlice {
  readonly receiptId: string;
  readonly path: string;
  readonly sha256: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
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

export function collectInheritedReadSlices(
  db: DatabaseSync,
  input: {
    threadId: string;
    validRunIds: ReadonlySet<string>;
    workspacePath: string | null;
    fallbackBlobDir: string | null;
    childExecutionRootDir: string | null;
    childHeadManifest?: Readonly<WorkspaceManifest> | null;
    maxTotalChars?: number;
  },
): InheritedReadSlice[] {
  if (!isBoundWorkspaceDir(input.childExecutionRootDir) || input.validRunIds.size === 0) {
    return [];
  }
  const maxChars = Math.max(0, Math.trunc(input.maxTotalChars ?? 20_000));
  const blobDir = resolveCasBlobDir(input.workspacePath, input.fallbackBlobDir);
  const ignoreMatcher = createWorkspaceIgnoreMatcher(input.childExecutionRootDir);
  const rows = stmt(
    db,
    `SELECT receipt_id, run_id, tool_name, target_path, file_sha256, output_blob_id, args_json
     FROM tool_receipts
     WHERE thread_id = ? AND ok = 1 AND is_read_tool = 1 AND folded = 0
       AND target_path <> '' AND file_sha256 <> '' AND output_blob_id <> ''
     ORDER BY rowid DESC`,
  ).all(input.threadId);

  const seenFullPaths = new Set<string>();
  const seenSliceKeys = new Set<string>();
  const slices: InheritedReadSlice[] = [];
  let usedChars = 140;

  for (const row of rows) {
    const runId = String(row.run_id);
    const toolName = String(row.tool_name);
    if (!input.validRunIds.has(runId) || !FILE_READ_TOOL_SET.has(toolName)) continue;
    const recordedSha = String(row.file_sha256);
    const relPath = verifyInheritedCandidateOnDisk({
      childExecutionRootDir: input.childExecutionRootDir,
      ignoreMatcher,
      childHeadManifest: input.childHeadManifest,
      rawTargetPath: String(row.target_path),
      recordedSha,
    });
    if (!relPath || seenFullPaths.has(relPath)) continue;

    const sliceMeta = parseReadSliceArgs(String(row.args_json));
    const sliceKey = `${relPath}::${sliceMeta.sliceKeySuffix}`;
    if (seenSliceKeys.has(sliceKey)) continue;

    const rawBlob = readCasBlobText(blobDir, String(row.output_blob_id));
    if (!rawBlob) continue;
    const content = rawBlob.replaceAll("\r\n", "\n");
    const entryCost = content.length + relPath.length + 96;
    if (usedChars + entryCost > maxChars) continue;

    const lineCount = content.split("\n").length;
    slices.push({
      receiptId: String(row.receipt_id),
      path: relPath,
      sha256: recordedSha,
      startLine: sliceMeta.startOffset,
      endLine: sliceMeta.startOffset + lineCount - 1,
      content,
    });
    usedChars += entryCost;
    seenSliceKeys.add(sliceKey);
    if (sliceMeta.isFullRead) seenFullPaths.add(relPath);
  }
  return slices;
}

import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolExecutionCapture } from "../contracts/receipt-schemas.js";
import {
  FILE_READ_TOOL_SET,
  FILE_TARGET_TOOL_SET,
  MULTI_FILE_READ_TOOL_SET,
  TREE_HASH_EXEC_TOOL_SET,
} from "../contracts/tool-catalog.js";
import { normalizeWorkspaceRelPath } from "../contracts/workspace-path.js";
import type { WorkspaceManifest } from "../contracts/workspace-schemas.js";
import { hashFileCached, isBoundWorkspaceDir, resolveSafeWorkspacePath } from "./workspace-fs.js";
import type { createWorkspaceIgnoreMatcher } from "./workspace-ignore.js";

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

export function resolveCasBlobDir(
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

export function readCasBlobText(blobDir: string, blobId: string): string | null {
  if (!blobId) return "";
  const target = path.join(blobDir, blobId);
  return existsSync(target) ? readFileSync(target, "utf8") : null;
}

export function isSensitiveInheritedRelPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  if (SENSITIVE_INHERITED_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 && SENSITIVE_INHERITED_EXTS.has(base.slice(dotIdx));
}

export function parseReadSliceArgs(argsJson: string): {
  hasExplicitRange: boolean;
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
      hasExplicitRange: hasOffset || hasLimit,
      startOffset,
      sliceKeySuffix: `${hasOffset ? String(startOffset) : "all"}:${limitPart}`,
    };
  } catch {
    return { hasExplicitRange: false, startOffset: 1, sliceKeySuffix: "all:all" };
  }
}

export function evaluateDirectReadSlice(params: {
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
  const normalizedContent = params.content.replaceAll("\r\n", "\n");
  const normalizedDisk = params.diskContent.replaceAll("\r\n", "\n");
  const sliceMeta = parseReadSliceArgs(params.argsJson);
  const lines = normalizedContent.split("\n");
  const startLine = sliceMeta.startOffset;
  const endLine = startLine + lines.length - 1;
  const isFullRead =
    startLine === 1 &&
    (normalizedContent === normalizedDisk ||
      (!sliceMeta.hasExplicitRange && `${normalizedContent}\n` === normalizedDisk));
  return {
    startLine,
    endLine,
    lines,
    isFullRead,
    sliceKeySuffix: isFullRead ? "all:all" : `${startLine}:${endLine}`,
  };
}

export function readVerifiedDiskNormalizedText(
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

export function verifyInheritedCandidateOnDisk(params: {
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

export function unwrapDirectReadBlobContent(rawBlob: string): string {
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

export function parseGrepShaMap(rawShaField: string): Record<string, string> {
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

export function parseGrepMatchesByPath(rawBlob: string | null): Map<string, number[]> {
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

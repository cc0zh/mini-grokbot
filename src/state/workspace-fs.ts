import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  normalizeWorkspaceRelPath,
  type SafeWorkspaceRelPath,
  TOOL_OUTPUT_MAX_LINES,
  type WorkspaceEntry,
  type WorkspacePreview,
} from "../contracts/index.js";
import { parseDelimitedRows } from "./workspace-browse.js";
import { createWorkspaceIgnoreMatcher } from "./workspace-ignore.js";

const HASH_CACHE_MAX_ENTRIES = 4096;
const RACY_MTIME_WINDOW_MS = 1000;
const fileHashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 6;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_RANGE_BYTES = 48 * 1024;
const MAX_MANIFEST_FILE_BYTES = 10 * 1024 * 1024;

type WorkspacePathErrorCode = "invalid_path" | "desk_meta_forbidden" | "workspace_not_bound";

const mapResolveCode = (
  code: "workspace_not_bound" | "invalid_path" | "desk_meta_forbidden" | "path_outside_root",
): WorkspacePathErrorCode => (code === "path_outside_root" ? "invalid_path" : code);

export interface WorkspaceManifestEntry {
  sha256: string;
  size: number;
  mtimeMs: number;
}

export type ResolveWorkspacePathResult =
  | { ok: true; relPath: SafeWorkspaceRelPath; absPath: string; rootRealPath: string }
  | {
      ok: false;
      code: "workspace_not_bound" | "invalid_path" | "desk_meta_forbidden" | "path_outside_root";
    };

export function resolveBrandedWorkspaceAbsPath(
  rootRealPath: string,
  safeRelPath: SafeWorkspaceRelPath,
): string {
  return path.resolve(rootRealPath, ...safeRelPath.split("/"));
}

export function hashFileCached(
  absPath: string,
  size?: number,
  mtimeMs?: number,
  options?: { racySafe?: boolean },
): string {
  let resolvedSize = size;
  let resolvedMtime = mtimeMs;
  if (resolvedSize === undefined || resolvedMtime === undefined) {
    const st = statSync(absPath);
    resolvedSize = st.size;
    resolvedMtime = st.mtimeMs;
  }
  if (options?.racySafe) {
    const nowMs = Date.now();
    if (nowMs - resolvedMtime < RACY_MTIME_WINDOW_MS || resolvedMtime > nowMs) {
      fileHashCache.delete(absPath);
      return createHash("sha256").update(readFileSync(absPath)).digest("hex");
    }
  }
  const cached = fileHashCache.get(absPath);
  if (cached && cached.size === resolvedSize && cached.mtimeMs === resolvedMtime) {
    fileHashCache.delete(absPath);
    fileHashCache.set(absPath, cached);
    return cached.sha256;
  }
  const sha256 = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  if (fileHashCache.has(absPath)) {
    fileHashCache.delete(absPath);
  } else if (fileHashCache.size >= HASH_CACHE_MAX_ENTRIES) {
    const oldestKey = fileHashCache.keys().next().value;
    if (oldestKey !== undefined) fileHashCache.delete(oldestKey);
  }
  fileHashCache.set(absPath, { size: resolvedSize, mtimeMs: resolvedMtime, sha256 });
  return sha256;
}

export function computeManifestTreeSha256(
  manifest: Readonly<Record<string, WorkspaceManifestEntry>>,
): string {
  const hash = createHash("sha256");
  for (const relPath of Object.keys(manifest).sort()) {
    const entry = manifest[relPath];
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.sha256}\0${entry.size}\n`);
  }
  return hash.digest("hex");
}

function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveNearestExistingRealPath(targetAbs: string): string | null {
  let cursor = targetAbs;
  while (true) {
    if (existsSync(cursor)) return realpathSync(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

export function isBoundWorkspaceDir(rootDir: string | null | undefined): rootDir is string {
  return Boolean(rootDir && existsSync(rootDir) && statSync(rootDir).isDirectory());
}

export function provisionManagedWorkspaceDir(
  workspacesRoot: string,
  topicId: string,
  title: string,
): string {
  const safeBase = Array.from(title, (ch) => (ch.charCodeAt(0) < 32 ? "-" : ch))
    .join("")
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 32);
  const absDir = path.join(workspacesRoot, `${safeBase || "project"}-${topicId.slice(0, 8)}`);
  mkdirSync(absDir, { recursive: true });
  return absDir;
}

export function resolveSafeWorkspacePath(
  rootDir: string | null | undefined,
  rawRelPath: string,
): ResolveWorkspacePathResult {
  if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
  const normalized = normalizeWorkspaceRelPath(rawRelPath);
  if (!normalized.ok) return normalized;
  const rootRealPath = realpathSync(rootDir);
  const absPath = resolveBrandedWorkspaceAbsPath(rootRealPath, normalized.relPath);
  if (!isInsideRoot(rootRealPath, absPath)) return { ok: false, code: "path_outside_root" };
  const nearestReal = resolveNearestExistingRealPath(absPath);
  if (!nearestReal || !isInsideRoot(rootRealPath, nearestReal)) {
    return { ok: false, code: "path_outside_root" };
  }
  return { ok: true, relPath: normalized.relPath, absPath, rootRealPath };
}

export function listWorkspaceTree(rootDir: string): WorkspaceEntry[] {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return [];
  const rootReal = realpathSync(rootDir);
  const ignoreMatcher = createWorkspaceIgnoreMatcher(rootReal);
  const entries: WorkspaceEntry[] = [];

  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (depth > MAX_TREE_DEPTH || entries.length >= MAX_TREE_ENTRIES) return;
    const dirEntries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.isDirectory() !== b.isDirectory()
        ? a.isDirectory()
          ? -1
          : 1
        : a.name.localeCompare(b.name),
    );
    for (const dirent of dirEntries) {
      if (entries.length >= MAX_TREE_ENTRIES) break;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(rootReal, realpathSync(fullAbs))) continue;
      const isDir = st.isDirectory();
      if (ignoreMatcher.isIgnored(relPath, isDir)) continue;
      const kind = isDir ? "dir" : "file";
      entries.push({
        path: relPath,
        name: dirent.name,
        kind,
        size: kind === "file" ? st.size : 0,
        mtimeMs: Math.round(st.mtimeMs),
        ext: kind === "file" ? path.extname(dirent.name).toLowerCase() : "",
      });
      if (kind === "dir") walk(fullAbs, relPath, depth + 1);
    }
  };

  walk(rootReal, "", 0);
  return entries;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const TEXT_EXTS = new Set(
  ".txt,.log,.py,.ts,.tsx,.js,.mjs,.cjs,.sh,.ps1,.sql,.yml,.yaml,.toml,.ini,.env,.css".split(","),
);
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const isBinaryBuffer = (buf: Buffer, ext: string): boolean =>
  !TEXT_EXTS.has(ext) &&
  ext !== ".md" &&
  ext !== ".csv" &&
  ext !== ".tsv" &&
  ext !== ".json" &&
  buf.subarray(0, Math.min(buf.length, 8192)).includes(0);

const contentTypeForExt = (ext: string): string => CONTENT_TYPES[ext] ?? "application/octet-stream";

export function previewWorkspaceFile(
  rootDir: string,
  topicId: string,
  rawRelPath: string,
):
  | { ok: true; preview: WorkspacePreview }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  const mtimeMs = Math.round(st.mtimeMs);
  const ext = path.extname(resolved.relPath).toLowerCase();
  const rawUrl = `/api/v1/desk/projects/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(resolved.relPath)}&raw=1&v=${mtimeMs}`;

  if (IMAGE_EXTS.has(ext)) {
    return {
      ok: true,
      preview: { previewKind: "image", path: resolved.relPath, size: st.size, mtimeMs, rawUrl },
    };
  }
  if (ext === ".html" || ext === ".htm") {
    return {
      ok: true,
      preview: { previewKind: "html", path: resolved.relPath, size: st.size, mtimeMs, rawUrl },
    };
  }

  const buf = readFileSync(resolved.absPath);
  const truncated = buf.length > MAX_PREVIEW_BYTES;
  const slice = truncated ? buf.subarray(0, MAX_PREVIEW_BYTES) : buf;
  if (isBinaryBuffer(slice, ext)) {
    return {
      ok: true,
      preview: { previewKind: "binary", path: resolved.relPath, size: st.size, mtimeMs },
    };
  }
  const content = slice.toString("utf8");
  const base = { path: resolved.relPath, size: st.size, mtimeMs, content, truncated };
  if (ext === ".md") return { ok: true, preview: { previewKind: "markdown", ...base } };
  if (ext === ".csv" || ext === ".tsv") {
    return {
      ok: true,
      preview: {
        previewKind: "csv",
        ...base,
        rows: parseDelimitedRows(content, ext === ".tsv" ? "\t" : ","),
      },
    };
  }
  if (ext === ".json") return { ok: true, preview: { previewKind: "json", ...base } };
  return { ok: true, preview: { previewKind: "text", ...base } };
}

export function readWorkspaceFileRange(
  rootDir: string,
  rawRelPath: string,
  options?: { offset?: number; limit?: number },
):
  | {
      ok: true;
      path: string;
      content: string;
      startLine: number;
      endLine: number;
      totalLines: number;
      truncated: boolean;
      nextOffset: number | null;
      size: number;
      mtimeMs: number;
    }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" | "binary_file" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  const buf = readFileSync(resolved.absPath);
  const ext = path.extname(resolved.relPath).toLowerCase();
  if (isBinaryBuffer(buf, ext)) return { ok: false, code: "binary_file" };

  const text = buf.toString("utf8");
  const allLines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").split("\n");
  const totalLines = allLines.length;
  const offset = Math.max(1, Math.trunc(options?.offset ?? 1));
  const limit = Math.min(TOOL_OUTPUT_MAX_LINES, Math.max(1, Math.trunc(options?.limit ?? 200)));
  const mtimeMs = Math.round(st.mtimeMs);
  if (totalLines === 0 || offset > totalLines) {
    return {
      ok: true,
      path: resolved.relPath,
      content: "",
      startLine: totalLines === 0 ? 0 : offset,
      endLine: 0,
      totalLines,
      truncated: false,
      nextOffset: null,
      size: st.size,
      mtimeMs,
    };
  }

  const picked: string[] = [];
  let usedBytes = 0;
  let byteTruncated = false;
  for (let i = offset - 1; i < totalLines && picked.length < limit; i += 1) {
    const line = allLines[i] ?? "";
    const addBytes = Buffer.byteLength(line, "utf8") + (picked.length > 0 ? 1 : 0);
    if (usedBytes + addBytes > MAX_RANGE_BYTES) {
      if (picked.length === 0) {
        picked.push(Buffer.from(line, "utf8").subarray(0, MAX_RANGE_BYTES).toString("utf8"));
      }
      byteTruncated = true;
      break;
    }
    picked.push(line);
    usedBytes += addBytes;
  }
  const endLine = offset + picked.length - 1;
  return {
    ok: true,
    path: resolved.relPath,
    content: picked.join("\n"),
    startLine: offset,
    endLine,
    totalLines,
    truncated: endLine < totalLines || byteTruncated,
    nextOffset: endLine < totalLines ? endLine + 1 : null,
    size: st.size,
    mtimeMs,
  };
}

const MANAGED_ROOT_MEMORY_RE = /^(?:RULES|MEMORY)\.md$/i;
const MANAGED_MEMORY_MIRROR_MSG =
  "项目规则与经验由记忆库 memory_items 统一管理并自动镜像至 .desk/memory/RULES.md 与 MEMORY.md；写入项目规则请调用 memory_rule_write 工具，勿在工作区根目录直接创建 RULES.md 或 MEMORY.md。";

export function editWorkspaceFile(
  rootDir: string,
  rawRelPath: string,
  input: { oldText: string; newText: string; replaceAll?: boolean },
):
  | {
      ok: true;
      path: string;
      replacements: number;
      size: number;
      mtimeMs: number;
      diffPreview: string;
    }
  | {
      ok: false;
      code:
        | WorkspacePathErrorCode
        | "managed_memory_mirror"
        | "file_not_found"
        | "invalid_edit"
        | "not_found"
        | "ambiguous_match";
      matchCount?: number;
      message: string;
    } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) {
    const code = mapResolveCode(resolved.code);
    return { ok: false, code, message: `Invalid target path: ${code}` };
  }
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    if (MANAGED_ROOT_MEMORY_RE.test(resolved.relPath)) {
      return { ok: false, code: "managed_memory_mirror", message: MANAGED_MEMORY_MIRROR_MSG };
    }
    return { ok: false, code: "file_not_found", message: "File not found." };
  }
  if (!input.oldText) {
    return { ok: false, code: "invalid_edit", message: "oldText must be non-empty." };
  }

  const raw = readFileSync(resolved.absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const normalized = raw.replace(/\r\n/g, "\n");
  const normOld = input.oldText.replace(/\r\n/g, "\n");
  const normNew = input.newText.replace(/\r\n/g, "\n");

  let matchCount = 0;
  let cursor = 0;
  while (true) {
    const idx = normalized.indexOf(normOld, cursor);
    if (idx === -1) break;
    matchCount += 1;
    cursor = idx + normOld.length;
  }
  if (matchCount === 0) {
    return { ok: false, code: "not_found", matchCount: 0, message: "oldText not found in file." };
  }
  if (matchCount > 1 && input.replaceAll !== true) {
    return {
      ok: false,
      code: "ambiguous_match",
      matchCount,
      message: `oldText matched ${matchCount} locations; include more context or set replaceAll: true.`,
    };
  }

  const updatedNorm = input.replaceAll
    ? normalized.split(normOld).join(normNew)
    : normalized.replace(normOld, () => normNew);
  const finalContent = eol === "\r\n" ? updatedNorm.replace(/\n/g, "\r\n") : updatedNorm;
  writeFileSync(resolved.absPath, finalContent, "utf8");
  const nextSt = statSync(resolved.absPath);
  const diffLines = [
    ...normOld.split("\n").map((l) => `- ${l}`),
    ...normNew.split("\n").map((l) => `+ ${l}`),
  ].join("\n");
  const diffPreview = diffLines.length > 600 ? `${diffLines.slice(0, 599)}…` : diffLines;
  return {
    ok: true,
    path: resolved.relPath,
    replacements: input.replaceAll ? matchCount : 1,
    size: nextSt.size,
    mtimeMs: Math.round(nextSt.mtimeMs),
    diffPreview,
  };
}

export function readWorkspaceRawFile(
  rootDir: string,
  rawRelPath: string,
  options?: { maxBytes?: number },
):
  | {
      ok: true;
      path: SafeWorkspaceRelPath;
      ext: string;
      size: number;
      bytes: Buffer;
      contentType: string;
      mtimeMs: number;
    }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  const ext = path.extname(resolved.relPath).toLowerCase();
  let bytes: Buffer;
  if (options?.maxBytes !== undefined) {
    const cap = Math.min(st.size, Math.max(0, options.maxBytes));
    const buf = Buffer.allocUnsafe(cap);
    let readLen = 0;
    if (cap > 0) {
      const fd = openSync(resolved.absPath, "r");
      try {
        readLen = readSync(fd, buf, 0, cap, 0);
      } finally {
        closeSync(fd);
      }
    }
    bytes = readLen === cap ? buf : buf.subarray(0, readLen);
  } else {
    bytes = readFileSync(resolved.absPath);
  }
  return {
    ok: true,
    path: resolved.relPath,
    ext,
    size: st.size,
    bytes,
    contentType: contentTypeForExt(ext),
    mtimeMs: Math.round(st.mtimeMs),
  };
}

export function writeWorkspaceFile(
  rootDir: string,
  rawRelPath: string,
  content: string,
):
  | { ok: true; path: string; size: number; mtimeMs: number }
  | { ok: false; code: WorkspacePathErrorCode | "managed_memory_mirror"; message?: string } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  if (MANAGED_ROOT_MEMORY_RE.test(resolved.relPath) && !existsSync(resolved.absPath)) {
    return { ok: false, code: "managed_memory_mirror", message: MANAGED_MEMORY_MIRROR_MSG };
  }
  mkdirSync(path.dirname(resolved.absPath), { recursive: true });
  writeFileSync(resolved.absPath, content, "utf8");
  const st = statSync(resolved.absPath);
  return { ok: true, path: resolved.relPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

export function scanWorkspaceManifest(rootDir: string): Record<string, WorkspaceManifestEntry> {
  const manifest: Record<string, WorkspaceManifestEntry> = {};
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return manifest;
  const rootReal = realpathSync(rootDir);
  const ignoreMatcher = createWorkspaceIgnoreMatcher(rootReal);

  const walk = (dirAbs: string, relPrefix: string) => {
    for (const dirent of readdirSync(dirAbs, { withFileTypes: true })) {
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(rootReal, realpathSync(fullAbs))) continue;
      const isDir = st.isDirectory();
      if (ignoreMatcher.isIgnored(relPath, isDir)) continue;
      if (isDir) {
        walk(fullAbs, relPath);
      } else if (st.isFile() && st.size <= MAX_MANIFEST_FILE_BYTES) {
        const mtimeMs = Math.round(st.mtimeMs);
        const sha256 = hashFileCached(fullAbs, st.size, st.mtimeMs, { racySafe: true });
        manifest[relPath] = { sha256, size: st.size, mtimeMs };
      }
    }
  };

  walk(rootReal, "");
  return manifest;
}

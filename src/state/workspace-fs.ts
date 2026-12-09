import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  normalizeWorkspaceRelPath,
  type WorkspaceEntry,
  type WorkspacePreview,
} from "../contracts/index.js";
import { parseDelimitedRows } from "./workspace-browse.js";

export {
  browseLocalDirectories,
  isSafeWorkspaceRootPath,
  parseDelimitedRows,
} from "./workspace-browse.js";

const IGNORED_DIRS = new Set([".desk", ".git", "node_modules"]);
const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 6;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_RANGE_BYTES = 64 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_DEPTH = 12;
const MAX_MANIFEST_FILE_BYTES = 10 * 1024 * 1024;
const MAX_HASH_CACHE_ENTRIES = 10_000;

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
  | { ok: true; relPath: string; absPath: string; rootRealPath: string }
  | {
      ok: false;
      code: "workspace_not_bound" | "invalid_path" | "desk_meta_forbidden" | "path_outside_root";
    };

// Fast-path content hash cache keyed by absolute path -> (mtimeMs, size, sha256).
const fileHashCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

export function hashFileCached(absPath: string, size: number, mtimeMs: number): string {
  const cached = fileHashCache.get(absPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.sha256;
  }
  const sha256 = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  if (fileHashCache.size >= MAX_HASH_CACHE_ENTRIES) fileHashCache.clear();
  fileHashCache.set(absPath, { mtimeMs, size, sha256 });
  return sha256;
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
  const absPath = path.resolve(rootRealPath, ...normalized.relPath.split("/"));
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
      if (IGNORED_DIRS.has(dirent.name)) continue;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(rootReal, realpathSync(fullAbs))) continue;
      const kind = st.isDirectory() ? "dir" : "file";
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

export const contentTypeForExt = (ext: string): string =>
  CONTENT_TYPES[ext] ?? "application/octet-stream";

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
  const limit = Math.min(500, Math.max(1, Math.trunc(options?.limit ?? 200)));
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
  if (!st?.isFile()) return { ok: false, code: "file_not_found", message: "File not found." };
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
  fileHashCache.delete(resolved.absPath);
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

function globToRegExp(glob: string): RegExp {
  const norm = glob.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i] ?? "";
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`, "i");
}

function resolveSearchTarget(
  rootDir: string,
  subPath?: string,
):
  | { ok: true; rootReal: string; targetAbs: string; relPrefix: string; isFile: boolean }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
  const rootReal = realpathSync(rootDir);
  const trimmed = subPath?.trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return { ok: true, rootReal, targetAbs: rootReal, relPrefix: "", isFile: false };
  }
  const resolved = resolveSafeWorkspacePath(rootDir, trimmed);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st) return { ok: false, code: "file_not_found" };
  return {
    ok: true,
    rootReal: resolved.rootRealPath,
    targetAbs: resolved.absPath,
    relPrefix: resolved.relPath,
    isFile: st.isFile(),
  };
}

function walkWorkspaceFiles(
  target: { rootReal: string; targetAbs: string; relPrefix: string; isFile: boolean },
  visitFile: (absPath: string, relPath: string, size: number, mtimeMs: number) => boolean,
): void {
  if (target.isFile) {
    const st = statSync(target.targetAbs, { throwIfNoEntry: false });
    if (st?.isFile())
      visitFile(target.targetAbs, target.relPrefix, st.size, Math.round(st.mtimeMs));
    return;
  }
  let stopped = false;
  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (stopped || depth > MAX_SEARCH_DEPTH) return;
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const dirent of entries) {
      if (stopped) return;
      if (IGNORED_DIRS.has(dirent.name)) continue;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(target.rootReal, realpathSync(fullAbs))) {
        continue;
      }
      if (st.isDirectory()) walk(fullAbs, relPath, depth + 1);
      else if (st.isFile()) {
        if (!visitFile(fullAbs, relPath, st.size, Math.round(st.mtimeMs))) stopped = true;
      }
    }
  };
  walk(target.targetAbs, target.relPrefix, 0);
}

export function grepWorkspaceFiles(
  rootDir: string,
  input: {
    pattern: string;
    path?: string;
    glob?: string;
    caseSensitive?: boolean;
    maxResults?: number;
  },
):
  | { ok: true; matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }
  | {
      ok: false;
      code: WorkspacePathErrorCode | "file_not_found" | "invalid_pattern";
      message?: string;
    } {
  const target = resolveSearchTarget(rootDir, input.path);
  if (!target.ok) return target;
  let matcher: RegExp;
  try {
    matcher = new RegExp(input.pattern, input.caseSensitive ? "" : "i");
  } catch (err) {
    return {
      ok: false,
      code: "invalid_pattern",
      message: err instanceof Error ? err.message : "Invalid regular expression.",
    };
  }
  const globStr = input.glob?.trim();
  const globRe = globStr ? globToRegExp(globStr) : null;
  const globMatchBasename = Boolean(globStr && !globStr.replaceAll("\\", "/").includes("/"));
  const maxResults = Math.min(100, Math.max(1, Math.trunc(input.maxResults ?? 40)));
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let truncated = false;

  walkWorkspaceFiles(target, (absPath, relPath, size) => {
    if (size > MAX_SEARCH_FILE_BYTES) return true;
    if (
      globRe &&
      !globRe.test(relPath) &&
      (!globMatchBasename || !globRe.test(path.posix.basename(relPath)))
    ) {
      return true;
    }
    const buf = readFileSync(absPath);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) return true;
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!matcher.test(line)) continue;
      if (matches.length >= maxResults) {
        truncated = true;
        return false;
      }
      matches.push({
        path: relPath,
        line: i + 1,
        text: line.length > 300 ? `${line.slice(0, 299)}…` : line,
      });
    }
    return true;
  });
  return { ok: true, matches, truncated };
}

export function findWorkspaceFiles(
  rootDir: string,
  input: { pattern?: string; path?: string; maxResults?: number },
):
  | { ok: true; files: Array<{ path: string; size: number; mtimeMs: number }>; truncated: boolean }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  const target = resolveSearchTarget(rootDir, input.path);
  if (!target.ok) return target;
  const maxResults = Math.min(200, Math.max(1, Math.trunc(input.maxResults ?? 100)));
  const pat = input.pattern?.trim();
  const isGlob = Boolean(pat && /[*?]/.test(pat));
  const globRe = pat && isGlob ? globToRegExp(pat) : null;
  const globMatchBasename = Boolean(pat && isGlob && !pat.replaceAll("\\", "/").includes("/"));
  const needle = pat && !isGlob ? pat.toLowerCase() : null;
  const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
  let truncated = false;

  walkWorkspaceFiles(target, (_absPath, relPath, size, mtimeMs) => {
    if (globRe) {
      const base = path.posix.basename(relPath);
      if (!globRe.test(relPath) && (!globMatchBasename || !globRe.test(base))) return true;
    } else if (needle && !relPath.toLowerCase().includes(needle)) {
      return true;
    }
    if (files.length >= maxResults) {
      truncated = true;
      return false;
    }
    files.push({ path: relPath, size, mtimeMs });
    return true;
  });
  return { ok: true, files, truncated };
}

export function readWorkspaceRawFile(
  rootDir: string,
  rawRelPath: string,
):
  | { ok: true; bytes: Buffer; contentType: string; mtimeMs: number }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { ok: false, code: "file_not_found" };
  return {
    ok: true,
    bytes: readFileSync(resolved.absPath),
    contentType: contentTypeForExt(path.extname(resolved.relPath).toLowerCase()),
    mtimeMs: Math.round(st.mtimeMs),
  };
}

export function writeWorkspaceFile(
  rootDir: string,
  rawRelPath: string,
  content: string,
):
  | { ok: true; path: string; size: number; mtimeMs: number }
  | { ok: false; code: WorkspacePathErrorCode } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) return { ok: false, code: mapResolveCode(resolved.code) };
  mkdirSync(path.dirname(resolved.absPath), { recursive: true });
  writeFileSync(resolved.absPath, content, "utf8");
  const st = statSync(resolved.absPath);
  fileHashCache.delete(resolved.absPath);
  return { ok: true, path: resolved.relPath, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

export function scanWorkspaceManifest(rootDir: string): Record<string, WorkspaceManifestEntry> {
  const manifest: Record<string, WorkspaceManifestEntry> = {};
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return manifest;
  const rootReal = realpathSync(rootDir);

  const walk = (dirAbs: string, relPrefix: string) => {
    for (const dirent of readdirSync(dirAbs, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(dirent.name)) continue;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(rootReal, realpathSync(fullAbs))) continue;
      if (st.isDirectory()) {
        walk(fullAbs, relPath);
      } else if (st.isFile() && st.size <= MAX_MANIFEST_FILE_BYTES) {
        const mtimeMs = Math.round(st.mtimeMs);
        const sha256 = hashFileCached(fullAbs, st.size, mtimeMs);
        manifest[relPath] = { sha256, size: st.size, mtimeMs };
      }
    }
  };

  walk(rootReal, "");
  return manifest;
}

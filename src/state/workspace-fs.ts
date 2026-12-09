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
import os from "node:os";
import path from "node:path";
import {
  normalizeWorkspaceRelPath,
  type WorkspaceEntry,
  type WorkspacePreview,
} from "../contracts/index.js";

const IGNORED_DIRS = new Set([".desk", ".git", "node_modules"]);
const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 6;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_MANIFEST_FILE_BYTES = 10 * 1024 * 1024;
const MAX_HASH_CACHE_ENTRIES = 10_000;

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

export function parseDelimitedRows(text: string, delimiter: string, maxRows = 200): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') inQuotes = false;
      else cell += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= maxRows) return rows;
    } else cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const TEXT_EXTS = new Set([
  ".txt",
  ".log",
  ".py",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".sh",
  ".ps1",
  ".sql",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".env",
  ".css",
]);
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

export const contentTypeForExt = (ext: string): string =>
  CONTENT_TYPES[ext] ?? "application/octet-stream";

export function previewWorkspaceFile(
  rootDir: string,
  topicId: string,
  rawRelPath: string,
):
  | { ok: true; preview: WorkspacePreview }
  | {
      ok: false;
      code: "invalid_path" | "desk_meta_forbidden" | "workspace_not_bound" | "file_not_found";
    } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code === "path_outside_root" ? "invalid_path" : resolved.code,
    };
  }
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
  if (!TEXT_EXTS.has(ext) && ext !== ".md" && ext !== ".csv" && ext !== ".tsv" && ext !== ".json") {
    if (slice.includes(0)) {
      return {
        ok: true,
        preview: { previewKind: "binary", path: resolved.relPath, size: st.size, mtimeMs },
      };
    }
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

export function readWorkspaceRawFile(
  rootDir: string,
  rawRelPath: string,
):
  | { ok: true; bytes: Buffer; contentType: string; mtimeMs: number }
  | {
      ok: false;
      code: "invalid_path" | "desk_meta_forbidden" | "workspace_not_bound" | "file_not_found";
    } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code === "path_outside_root" ? "invalid_path" : resolved.code,
    };
  }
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
  | { ok: false; code: "invalid_path" | "desk_meta_forbidden" | "workspace_not_bound" } {
  const resolved = resolveSafeWorkspacePath(rootDir, rawRelPath);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code === "path_outside_root" ? "invalid_path" : resolved.code,
    };
  }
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

const WINDOWS_FORBIDDEN_ROOTS = new Set([
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
]);
const POSIX_FORBIDDEN_ROOTS = new Set([
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/system",
  "/library",
  "/var",
  "/proc",
  "/sys",
  "/dev",
]);

export function isSafeWorkspaceRootPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  const resolved = path.resolve(trimmed);
  if (path.dirname(resolved) === resolved) return false;
  const normalized = resolved.replace(/[\\/]+$/, "").toLowerCase();
  if (process.platform === "win32") {
    return !WINDOWS_FORBIDDEN_ROOTS.has(normalized);
  }
  return !POSIX_FORBIDDEN_ROOTS.has(normalized);
}

const BROWSE_IGNORED_DIRS = new Set([
  "$RECYCLE.BIN",
  "System Volume Information",
  "node_modules",
  ".git",
  ".desk",
]);
const MAX_BROWSE_ENTRIES = 300;

function normalizeRootCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function browseLocalDirectories(
  rawPath?: string,
  env?: NodeJS.ProcessEnv,
):
  | {
      ok: true;
      data: {
        currentPath: string;
        parentPath: string | null;
        roots: Array<{ label: string; path: string }>;
        entries: Array<{ name: string; path: string }>;
      };
    }
  | { ok: false; code: "file_not_found" } {
  const configuredRaw = env?.DESK_BROWSE_ROOTS?.trim();
  const configuredRoots = configuredRaw
    ? configuredRaw
        .split(process.platform === "win32" ? /[;,]/ : /[:,]/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => path.resolve(item))
    : [];

  const roots: Array<{ label: string; path: string }> = [];
  const seenRoots = new Set<string>();
  const addRoot = (label: string, dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (seenRoots.has(resolved)) return;
    const st = statSync(resolved, { throwIfNoEntry: false });
    if (!st?.isDirectory()) return;
    seenRoots.add(resolved);
    roots.push({ label, path: resolved });
  };

  if (configuredRoots.length > 0) {
    for (const rootDir of configuredRoots) {
      addRoot(path.basename(rootDir) || rootDir, rootDir);
    }
  } else {
    const home = os.homedir();
    addRoot("主目录", home);
    addRoot("桌面", path.join(home, "Desktop"));
    addRoot("文档", path.join(home, "Documents"));
    if (process.platform === "win32") {
      for (let code = 67; code <= 90; code += 1) {
        const letter = String.fromCharCode(code);
        const drive = `${letter}:\\`;
        if (existsSync(drive)) addRoot(`${letter}:`, drive);
      }
    } else {
      addRoot("根目录 /", "/");
    }
  }

  const allowedRoots = configuredRoots.length > 0 ? roots.map((r) => r.path) : null;
  const isAllowedPath = (candidate: string) =>
    !allowedRoots ||
    allowedRoots.some((rootDir) =>
      isInsideRoot(normalizeRootCompare(rootDir), normalizeRootCompare(candidate)),
    );

  const home = os.homedir();
  const trimmed = rawPath?.trim();
  const fallbackRoot = allowedRoots?.[0] ?? (existsSync(home) ? home : process.cwd());
  const currentPath = trimmed ? path.resolve(trimmed) : path.resolve(fallbackRoot);
  if (!isAllowedPath(currentPath)) {
    return { ok: false, code: "file_not_found" };
  }
  const targetStat = statSync(currentPath, { throwIfNoEntry: false });
  if (!targetStat?.isDirectory()) {
    return { ok: false, code: "file_not_found" };
  }

  const parent = path.dirname(currentPath);
  const parentPath = parent !== currentPath && isAllowedPath(parent) ? parent : null;

  const entries: Array<{ name: string; path: string }> = [];
  try {
    const dirents = readdirSync(currentPath, { withFileTypes: true });
    for (const dirent of dirents) {
      if (
        dirent.name.startsWith("$") ||
        dirent.name.startsWith(".") ||
        BROWSE_IGNORED_DIRS.has(dirent.name)
      ) {
        continue;
      }
      const fullPath = path.join(currentPath, dirent.name);
      const isDir =
        dirent.isDirectory() ||
        (dirent.isSymbolicLink() &&
          Boolean(statSync(fullPath, { throwIfNoEntry: false })?.isDirectory()));
      if (!isDir) continue;
      entries.push({ name: dirent.name, path: fullPath });
    }
  } catch {
    // Return empty entries when directory permissions deny listing.
  }

  entries.sort((a, b) => {
    const aDot = a.name.startsWith(".");
    const bDot = b.name.startsWith(".");
    if (aDot !== bDot) return aDot ? 1 : -1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return {
    ok: true,
    data: {
      currentPath,
      parentPath,
      roots,
      entries: entries.slice(0, MAX_BROWSE_ENTRIES),
    },
  };
}

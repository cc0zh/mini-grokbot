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

const IGNORED_DIRS = new Set([".desk", ".git", "node_modules"]);
const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 6;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_MANIFEST_FILE_BYTES = 10 * 1024 * 1024;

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
  const folderName = `${safeBase || "project"}-${topicId.slice(0, 8)}`;
  const absDir = path.join(workspacesRoot, folderName);
  mkdirSync(absDir, { recursive: true });
  return absDir;
}

export function resolveSafeWorkspacePath(
  rootDir: string | null | undefined,
  rawRelPath: string,
): ResolveWorkspacePathResult {
  if (!isBoundWorkspaceDir(rootDir)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const normalized = normalizeWorkspaceRelPath(rawRelPath);
  if (!normalized.ok) return normalized;

  const rootRealPath = realpathSync(rootDir);
  const absPath = path.resolve(rootRealPath, ...normalized.relPath.split("/"));
  if (!isInsideRoot(rootRealPath, absPath)) {
    return { ok: false, code: "path_outside_root" };
  }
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
    const dirEntries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const dirent of dirEntries) {
      if (entries.length >= MAX_TREE_ENTRIES) break;
      if (IGNORED_DIRS.has(dirent.name)) continue;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      const real = realpathSync(fullAbs);
      if (!isInsideRoot(rootReal, real)) continue;
      const kind = st.isDirectory() ? "dir" : "file";
      entries.push({
        path: relPath,
        name: dirent.name,
        kind,
        size: kind === "file" ? st.size : 0,
        mtimeMs: Math.round(st.mtimeMs),
        ext: kind === "file" ? path.extname(dirent.name).toLowerCase() : "",
      });
      if (kind === "dir") {
        walk(fullAbs, relPath, depth + 1);
      }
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
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= maxRows) return rows;
    } else {
      cell += ch;
    }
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

export function contentTypeForExt(ext: string): string {
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".json":
      return "application/json; charset=utf-8";
    case ".csv":
      return "text/csv; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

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
    if (resolved.code === "path_outside_root") return { ok: false, code: "invalid_path" };
    return { ok: false, code: resolved.code };
  }
  if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
    return { ok: false, code: "file_not_found" };
  }
  const st = statSync(resolved.absPath);
  const mtimeMs = Math.round(st.mtimeMs);
  const ext = path.extname(resolved.relPath).toLowerCase();
  const rawUrl = `/api/v1/desk/projects/${encodeURIComponent(topicId)}/workspace/file?path=${encodeURIComponent(resolved.relPath)}&raw=1&v=${mtimeMs}`;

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
  if (ext === ".md") {
    return {
      ok: true,
      preview: {
        previewKind: "markdown",
        path: resolved.relPath,
        size: st.size,
        mtimeMs,
        content,
        truncated,
      },
    };
  }
  if (ext === ".csv" || ext === ".tsv") {
    return {
      ok: true,
      preview: {
        previewKind: "csv",
        path: resolved.relPath,
        size: st.size,
        mtimeMs,
        content,
        rows: parseDelimitedRows(content, ext === ".tsv" ? "\t" : ","),
        truncated,
      },
    };
  }
  if (ext === ".json") {
    return {
      ok: true,
      preview: {
        previewKind: "json",
        path: resolved.relPath,
        size: st.size,
        mtimeMs,
        content,
        truncated,
      },
    };
  }
  return {
    ok: true,
    preview: {
      previewKind: "text",
      path: resolved.relPath,
      size: st.size,
      mtimeMs,
      content,
      truncated,
    },
  };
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
    if (resolved.code === "path_outside_root") return { ok: false, code: "invalid_path" };
    return { ok: false, code: resolved.code };
  }
  if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
    return { ok: false, code: "file_not_found" };
  }
  const st = statSync(resolved.absPath);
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
      if (!isInsideRoot(rootReal, realpathSync(fullAbs))) continue;
      if (st.isDirectory()) {
        walk(fullAbs, relPath);
      } else if (st.isFile() && st.size <= MAX_MANIFEST_FILE_BYTES) {
        const bytes = readFileSync(fullAbs);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        manifest[relPath] = { sha256, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      }
    }
  };

  walk(rootReal, "");
  return manifest;
}

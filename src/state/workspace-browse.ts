import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function isInsideRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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
const WINDOWS_LEGACY_JUNCTIONS = new Set([
  "application data",
  "cookies",
  "local settings",
  "my documents",
  "nethood",
  "printhood",
  "recent",
  "sendto",
  "start menu",
  "templates",
]);
const MAX_BROWSE_ENTRIES = 300;

function normalizeRootCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function collectBrowseRoots(env?: NodeJS.ProcessEnv): {
  roots: Array<{ label: string; path: string }>;
  allowedRoots: string[] | null;
} {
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
    for (const rootDir of configuredRoots) addRoot(path.basename(rootDir) || rootDir, rootDir);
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
  return { roots, allowedRoots: configuredRoots.length > 0 ? roots.map((r) => r.path) : null };
}

export function browseLocalDirectories(
  rawPath?: string,
  env?: NodeJS.ProcessEnv,
  options?: { showHidden?: boolean },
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
  const { roots, allowedRoots } = collectBrowseRoots(env);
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

  const showHidden = options?.showHidden === true;
  const entries: Array<{ name: string; path: string }> = [];
  try {
    const dirents = readdirSync(currentPath, { withFileTypes: true });
    for (const dirent of dirents) {
      if (
        dirent.name.startsWith("$") ||
        (!showHidden && dirent.name.startsWith(".")) ||
        BROWSE_IGNORED_DIRS.has(dirent.name) ||
        (process.platform === "win32" && WINDOWS_LEGACY_JUNCTIONS.has(dirent.name.toLowerCase()))
      ) {
        continue;
      }
      const fullPath = path.join(currentPath, dirent.name);
      let isDir = dirent.isDirectory();
      if (!isDir && dirent.isSymbolicLink()) {
        try {
          isDir = Boolean(statSync(fullPath, { throwIfNoEntry: false })?.isDirectory());
        } catch {
          isDir = false;
        }
      }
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

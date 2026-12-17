import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  TOOL_OUTPUT_SPILL_MAX_BYTES,
  TOOL_OUTPUT_SPILL_REL_DIR,
} from "../contracts/tool-output.js";
import { isBoundWorkspaceDir, resolveSafeWorkspacePath } from "./workspace-fs.js";
import { createWorkspaceIgnoreMatcher, isMandatoryWorkspaceIgnored } from "./workspace-ignore.js";

const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_DEPTH = 10;
const MAX_SKIPPED_OVERSIZE_PATHS = 8;

type WorkspacePathErrorCode =
  | "workspace_not_bound"
  | "invalid_path"
  | "path_outside_root"
  | "desk_meta_forbidden";

function isInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function mapResolveCode(code: WorkspacePathErrorCode): WorkspacePathErrorCode {
  return code;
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
  | {
      ok: true;
      rootReal: string;
      targetAbs: string;
      relPrefix: string;
      isFile: boolean;
    }
  | { ok: false; code: WorkspacePathErrorCode | "file_not_found" } {
  if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
  const rootReal = realpathSync(rootDir);
  const trimmed = subPath?.trim();
  if (!trimmed || trimmed === "." || trimmed === "./") {
    return {
      ok: true,
      rootReal,
      targetAbs: rootReal,
      relPrefix: "",
      isFile: false,
    };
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

function isExplicitToolOutputSpillTarget(relPrefix: string): boolean {
  return (
    relPrefix === TOOL_OUTPUT_SPILL_REL_DIR || relPrefix.startsWith(`${TOOL_OUTPUT_SPILL_REL_DIR}/`)
  );
}

function walkWorkspaceFiles(
  target: {
    rootReal: string;
    targetAbs: string;
    relPrefix: string;
    isFile: boolean;
  },
  visitFile: (absPath: string, relPath: string, size: number, mtimeMs: number) => boolean,
): void {
  if (target.isFile) {
    const st = statSync(target.targetAbs, { throwIfNoEntry: false });
    if (st?.isFile())
      visitFile(target.targetAbs, target.relPrefix, st.size, Math.round(st.mtimeMs));
    return;
  }
  const allowSpillDir = isExplicitToolOutputSpillTarget(target.relPrefix);
  const ignoreMatcher = allowSpillDir ? null : createWorkspaceIgnoreMatcher(target.rootReal);
  let stopped = false;
  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (stopped || depth > MAX_SEARCH_DEPTH) return;
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const dirent of entries) {
      if (stopped) return;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideRoot(target.rootReal, realpathSync(fullAbs))) {
        continue;
      }
      const isDir = st.isDirectory();
      const ignored = ignoreMatcher
        ? ignoreMatcher.isIgnored(relPath, isDir)
        : isMandatoryWorkspaceIgnored(dirent.name, isDir);
      if (ignored) continue;
      if (isDir) walk(fullAbs, relPath, depth + 1);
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
  | {
      ok: true;
      matches: Array<{ path: string; line: number; text: string }>;
      truncated: boolean;
      skippedOversizeCount?: number;
      skippedOversizePaths?: string[];
    }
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
  const skippedOversizePaths: string[] = [];
  let skippedOversizeCount = 0;
  let truncated = false;

  walkWorkspaceFiles(target, (absPath, relPath, size) => {
    if (
      globRe &&
      !globRe.test(relPath) &&
      (!globMatchBasename || !globRe.test(path.posix.basename(relPath)))
    ) {
      return true;
    }
    const maxFileBytes =
      target.isFile || isExplicitToolOutputSpillTarget(relPath)
        ? TOOL_OUTPUT_SPILL_MAX_BYTES
        : MAX_SEARCH_FILE_BYTES;
    if (size > maxFileBytes) {
      skippedOversizeCount += 1;
      if (skippedOversizePaths.length < MAX_SKIPPED_OVERSIZE_PATHS) {
        skippedOversizePaths.push(relPath);
      }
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
  return {
    ok: true,
    matches,
    truncated,
    ...(skippedOversizeCount > 0 ? { skippedOversizeCount, skippedOversizePaths } : {}),
  };
}

export function findWorkspaceFiles(
  rootDir: string,
  input: { pattern?: string; path?: string; maxResults?: number },
):
  | {
      ok: true;
      files: Array<{ path: string; size: number; mtimeMs: number }>;
      truncated: boolean;
    }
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

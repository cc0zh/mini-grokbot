import {
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { matchesWritableGlobs, normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import {
  createWorkspaceEntryFilter,
  isMandatoryWorkspaceIgnored,
  isSafeWorkspaceLink,
} from "../infra/workspace-ignore.js";
import { isRulesFilePath } from "../memory.js";
import type { ToolDefinition } from "./types.js";

const MAX_TREE_ENTRIES = 500;
const MAX_TREE_DEPTH = 6;
const MAX_SEARCH_DEPTH = 10;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SKIPPED_OVERSIZE_PATHS = 8;
const MAX_GREP_LINE_CHARS = 300;
const BINARY_PROBE_BYTES = 8192;

function resolveRealPathWithExistingAncestor(absCandidate: string): string {
  const missingSegments: string[] = [];
  let cursor = path.resolve(absCandidate);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return path.resolve(absCandidate);
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = realpathSync.native(cursor);
  return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
}

export function resolveSafeWorkspacePath(
  workspacePath: string,
  relPath: string,
  opts?: {
    allowSpillRead?: boolean;
    forWrite?: boolean;
    allowRoot?: boolean;
    writableGlobs?: readonly string[];
  },
): { ok: true; absPath: string; relPath: string } | { ok: false; code: string; reason: string } {
  const rootReal = existsSync(workspacePath)
    ? realpathSync.native(workspacePath)
    : path.resolve(workspacePath);
  const trimmed = relPath.trim();
  if (opts?.allowRoot && (trimmed === "" || trimmed === "." || trimmed === "./")) {
    return { ok: true, absPath: rootReal, relPath: "." };
  }
  if (opts?.forWrite && isRulesFilePath(relPath)) {
    return {
      ok: false,
      code: "rules_write_forbidden",
      reason: `Agents are forbidden from modifying RULES.md (${relPath}).`,
    };
  }
  const norm = normalizeWorkspaceRelPath(relPath);
  if (!norm.ok) {
    return { ok: false, code: norm.code, reason: `Invalid path "${relPath}": ${norm.code}` };
  }
  const cleanRel = norm.relPath;
  if (opts?.forWrite && isRulesFilePath(cleanRel)) {
    return {
      ok: false,
      code: "rules_write_forbidden",
      reason: `Agents are forbidden from modifying RULES.md (${cleanRel}).`,
    };
  }
  if (opts?.forWrite && opts.writableGlobs !== undefined) {
    if (!matchesWritableGlobs(cleanRel, opts.writableGlobs)) {
      return {
        ok: false,
        code: "write_scope_forbidden",
        reason: `Write path "${cleanRel}" is forbidden by RunPolicy.writableGlobs.`,
      };
    }
  }
  if (cleanRel.toLowerCase().startsWith(".desk/") || cleanRel.toLowerCase() === ".desk") {
    return {
      ok: false,
      code: "desk_meta_forbidden",
      reason: `Access to internal directory "${cleanRel}" is forbidden.`,
    };
  }
  if (!opts?.allowSpillRead && (cleanRel.startsWith(".mgb-tmp/") || cleanRel === ".mgb-tmp")) {
    return {
      ok: false,
      code: "tmp_forbidden",
      reason: `Writing to "${cleanRel}" is forbidden.`,
    };
  }
  const absPath = path.resolve(rootReal, cleanRel);
  const relCheck = path.relative(rootReal, absPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return { ok: false, code: "path_escape", reason: `Path "${relPath}" escapes workspace.` };
  }
  const targetReal = resolveRealPathWithExistingAncestor(absPath);
  const realRel = path.relative(rootReal, targetReal);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    return {
      ok: false,
      code: "symlink_escape",
      reason: `Symlink "${relPath}" escapes workspace.`,
    };
  }
  const realRelPosix = realRel.replaceAll("\\", "/");
  if (realRelPosix) {
    const segs = realRelPosix.split("/");
    if (segs.some((s) => s.toLowerCase() === ".git")) {
      return {
        ok: false,
        code: "git_meta_forbidden",
        reason: `Access to .git metadata via "${relPath}" is forbidden.`,
      };
    }
    if (segs[0]?.toLowerCase() === ".desk") {
      return {
        ok: false,
        code: "desk_meta_forbidden",
        reason: `Symlink "${relPath}" targets internal .desk metadata.`,
      };
    }
    if (opts?.forWrite && isRulesFilePath(realRelPosix)) {
      return {
        ok: false,
        code: "rules_write_forbidden",
        reason: `Symlink "${relPath}" targets protected RULES.md.`,
      };
    }
    if (opts?.forWrite && opts.writableGlobs !== undefined) {
      if (!matchesWritableGlobs(realRelPosix, opts.writableGlobs)) {
        return {
          ok: false,
          code: "write_scope_forbidden",
          reason: `Symlink "${relPath}" resolves to "${realRelPosix}", which is forbidden by RunPolicy.writableGlobs.`,
        };
      }
    }
  }
  return { ok: true, absPath: targetReal, relPath: cleanRel };
}

function globToCaseInsensitiveRegExp(rawGlob: string): RegExp {
  const cleaned = rawGlob
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.+\//, "");
  const body = cleaned.replace(/\*\*\/|\/\*\*|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (tok) => {
    if (tok === "**/") return "(?:.+/)?";
    if (tok === "/**") return "/.+";
    if (tok === "**") return ".*";
    if (tok === "*") return "[^/]*";
    if (tok === "?") return "[^/]";
    return `\\${tok}`;
  });
  return new RegExp(`^${body}$`, "i");
}

function walkWorkspaceFiles(
  workspacePath: string,
  startSubPath: string | undefined,
  maxDepth: number,
  onFile: (absPath: string, relPath: string, size: number, mtimeMs: number) => boolean,
): { ok: true } | { ok: false; code: string; reason: string } {
  if (!existsSync(workspacePath) || !statSync(workspacePath).isDirectory()) {
    return { ok: false, code: "workspace_not_found", reason: "Workspace directory not found." };
  }
  const rootReal = realpathSync.native(workspacePath);
  const resolved = resolveSafeWorkspacePath(rootReal, startSubPath ?? "", {
    allowRoot: true,
    forWrite: false,
  });
  if (!resolved.ok) return resolved;
  const st = statSync(resolved.absPath, { throwIfNoEntry: false });
  if (!st) {
    return { ok: false, code: "file_not_found", reason: `Path not found: ${resolved.relPath}` };
  }
  if (st.isFile()) {
    const fileRel =
      resolved.relPath === "."
        ? ""
        : path.relative(rootReal, resolved.absPath).replaceAll("\\", "/");
    if (fileRel && !fileRel.split("/").some(isMandatoryWorkspaceIgnored)) {
      onFile(resolved.absPath, fileRel, st.size, Math.round(st.mtimeMs));
    }
    return { ok: true };
  }

  const isIgnored = createWorkspaceEntryFilter(rootReal);
  const relPrefixStart =
    resolved.relPath === "." ? "" : path.relative(rootReal, resolved.absPath).replaceAll("\\", "/");

  let keepWalking = true;
  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (!keepWalking || depth > maxDepth) return;
    let dirEntries: Dirent[];
    try {
      dirEntries = readdirSync(dirAbs, { withFileTypes: true, encoding: "utf8" }).sort((a, b) =>
        a.isDirectory() !== b.isDirectory()
          ? a.isDirectory()
            ? -1
            : 1
          : a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const dirent of dirEntries) {
      if (!keepWalking) break;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (isMandatoryWorkspaceIgnored(dirent.name)) continue;
      if (dirent.isSymbolicLink() && !isSafeWorkspaceLink(rootReal, fullAbs)) continue;
      const entrySt = statSync(fullAbs, { throwIfNoEntry: false });
      if (!entrySt) continue;
      const isDir = entrySt.isDirectory();
      if (isIgnored(relPath, isDir)) continue;
      if (isDir) {
        walk(fullAbs, relPath, depth + 1);
      } else if (entrySt.isFile()) {
        keepWalking = onFile(fullAbs, relPath, entrySt.size, Math.round(entrySt.mtimeMs));
      }
    }
  };

  walk(resolved.absPath, relPrefixStart, 0);
  return { ok: true };
}

export interface WorkspaceTreeEntry {
  path: string;
  name: string;
  kind: "dir" | "file";
  size: number;
  mtimeMs: number;
  ext: string;
}

export const listProjectFilesTool: ToolDefinition = {
  declaration: {
    name: "list_project_files",
    description:
      "List directories and files in the workspace (respects .gitignore, skips .git/.desk/node_modules, blocks unsafe symlinks).",
    mutates: false,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional workspace-relative subdirectory." },
      },
    },
  },
  async execute(args, ctx, { fail }) {
    if (!existsSync(ctx.workspacePath) || !statSync(ctx.workspacePath).isDirectory()) {
      return fail("Workspace directory not found.", "workspace_not_found");
    }
    const rootReal = realpathSync.native(ctx.workspacePath);
    const subPath = typeof args.path === "string" ? args.path : "";
    const resolved = resolveSafeWorkspacePath(rootReal, subPath, {
      allowRoot: true,
      forWrite: false,
    });
    if (!resolved.ok) return fail(resolved.reason, resolved.code);
    const targetSt = statSync(resolved.absPath, { throwIfNoEntry: false });
    if (!targetSt || !targetSt.isDirectory()) {
      return fail(`Directory not found: ${resolved.relPath}`, "file_not_found");
    }

    const isIgnored = createWorkspaceEntryFilter(rootReal);
    const relPrefixStart =
      resolved.relPath === "."
        ? ""
        : path.relative(rootReal, resolved.absPath).replaceAll("\\", "/");
    const entries: WorkspaceTreeEntry[] = [];
    let truncated = false;

    const walk = (dirAbs: string, relPrefix: string, depth: number) => {
      if (depth > MAX_TREE_DEPTH) return;
      if (entries.length >= MAX_TREE_ENTRIES) {
        truncated = true;
        return;
      }
      let dirEntries: Dirent[];
      try {
        dirEntries = readdirSync(dirAbs, { withFileTypes: true, encoding: "utf8" }).sort((a, b) =>
          a.isDirectory() !== b.isDirectory()
            ? a.isDirectory()
              ? -1
              : 1
            : a.name.localeCompare(b.name),
        );
      } catch {
        return;
      }
      for (const dirent of dirEntries) {
        const fullAbs = path.join(dirAbs, dirent.name);
        const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
        if (isMandatoryWorkspaceIgnored(dirent.name)) continue;
        if (dirent.isSymbolicLink() && !isSafeWorkspaceLink(rootReal, fullAbs)) continue;
        const st = statSync(fullAbs, { throwIfNoEntry: false });
        if (!st) continue;
        const isDir = st.isDirectory();
        if (isIgnored(relPath, isDir)) continue;
        if (entries.length >= MAX_TREE_ENTRIES) {
          truncated = true;
          return;
        }
        const kind = isDir ? "dir" : "file";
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

    walk(resolved.absPath, relPrefixStart, 0);
    return {
      content: JSON.stringify({ ok: true, entries, ...(truncated ? { truncated: true } : {}) }),
      isError: false,
    };
  },
};

export const findProjectFilesTool: ToolDefinition = {
  declaration: {
    name: "find_project_files",
    description:
      "Find workspace files by glob pattern (*, ?) or case-insensitive substring (respects .gitignore and blocks unsafe symlinks).",
    mutates: false,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        maxResults: { type: "number" },
      },
    },
  },
  async execute(args, ctx, { fail }) {
    const rawPattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
    const subPath = typeof args.path === "string" ? args.path : undefined;
    const rawMax = typeof args.maxResults === "number" ? Math.trunc(args.maxResults) : 100;
    const maxResults = Math.min(200, Math.max(1, Number.isFinite(rawMax) ? rawMax : 100));

    const isGlob = Boolean(rawPattern && /[*?]/.test(rawPattern));
    const globRe = rawPattern && isGlob ? globToCaseInsensitiveRegExp(rawPattern) : null;
    const globMatchBasename = Boolean(
      rawPattern && isGlob && !rawPattern.replaceAll("\\", "/").includes("/"),
    );
    const needle = rawPattern && !isGlob ? rawPattern.toLowerCase() : null;

    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let truncated = false;

    const walked = walkWorkspaceFiles(
      ctx.workspacePath,
      subPath,
      MAX_SEARCH_DEPTH,
      (_absPath, relPath, size, mtimeMs) => {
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
      },
    );
    if (!walked.ok) return fail(walked.reason, walked.code);
    return {
      content: JSON.stringify({ ok: true, files, truncated }),
      isError: false,
    };
  },
};

export const grepProjectFilesTool: ToolDefinition = {
  declaration: {
    name: "grep_project_files",
    description:
      "Search workspace text files with a regex pattern (skips binaries, files > 512 KiB, .gitignore entries, and unsafe symlinks).",
    mutates: false,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        caseSensitive: { type: "boolean" },
        maxResults: { type: "number" },
      },
      required: ["pattern"],
    },
  },
  async execute(args, ctx, { fail }) {
    const pattern = String(args.pattern ?? "");
    let matcher: RegExp;
    try {
      matcher = new RegExp(pattern, args.caseSensitive === true ? "" : "i");
    } catch (err) {
      const error = err instanceof Error ? err.message : "Invalid regular expression.";
      return {
        content: JSON.stringify({ ok: false, code: "invalid_pattern", error }),
        isError: true,
        blockedCode: "invalid_pattern",
      };
    }

    const subPath = typeof args.path === "string" ? args.path : undefined;
    const globStr = typeof args.glob === "string" ? args.glob.trim() : "";
    const globRe = globStr ? globToCaseInsensitiveRegExp(globStr) : null;
    const globMatchBasename = Boolean(globStr && !globStr.replaceAll("\\", "/").includes("/"));
    const rawMax = typeof args.maxResults === "number" ? Math.trunc(args.maxResults) : 40;
    const maxResults = Math.min(100, Math.max(1, Number.isFinite(rawMax) ? rawMax : 40));

    const matches: Array<{ path: string; line: number; text: string }> = [];
    const skippedOversizePaths: string[] = [];
    let skippedOversizeCount = 0;
    let truncated = false;

    const walked = walkWorkspaceFiles(
      ctx.workspacePath,
      subPath,
      MAX_SEARCH_DEPTH,
      (absPath, relPath, size) => {
        if (
          globRe &&
          !globRe.test(relPath) &&
          (!globMatchBasename || !globRe.test(path.posix.basename(relPath)))
        ) {
          return true;
        }
        if (size > MAX_SEARCH_FILE_BYTES) {
          skippedOversizeCount += 1;
          if (skippedOversizePaths.length < MAX_SKIPPED_OVERSIZE_PATHS) {
            skippedOversizePaths.push(relPath);
          }
          return true;
        }
        let buf: Buffer;
        try {
          buf = readFileSync(absPath);
        } catch {
          return true;
        }
        if (buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES)).includes(0)) {
          return true;
        }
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
            text:
              line.length > MAX_GREP_LINE_CHARS
                ? `${line.slice(0, MAX_GREP_LINE_CHARS - 1)}…`
                : line,
          });
        }
        return true;
      },
    );
    if (!walked.ok) return fail(walked.reason, walked.code);

    return {
      content: JSON.stringify({
        ok: true,
        matches,
        truncated,
        ...(skippedOversizeCount > 0 ? { skippedOversizeCount, skippedOversizePaths } : {}),
      }),
      isError: false,
    };
  },
};

export const readProjectFileTool: ToolDefinition = {
  declaration: {
    name: "read_project_file",
    description: "Read a workspace file (supports optional 1-based line offset and limit).",
    mutates: false,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "number" },
        limit: { type: "number" },
      },
      required: ["path"],
    },
  },
  async execute(args, ctx, { fail }) {
    const target = String(args.path ?? "");
    const resolved = resolveSafeWorkspacePath(ctx.workspacePath, target, {
      allowSpillRead: true,
      forWrite: false,
    });
    if (!resolved.ok) return fail(resolved.reason, resolved.code);
    if (!existsSync(resolved.absPath)) {
      return fail(`File not found: ${resolved.relPath}`);
    }
    const raw = readFileSync(resolved.absPath, "utf8");
    const offset = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) : 1;
    const limit =
      typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : undefined;
    if (args.offset !== undefined || args.limit !== undefined) {
      const lines = raw.split(/\r?\n/);
      const slice = lines.slice(offset - 1, limit !== undefined ? offset - 1 + limit : undefined);
      return {
        content: slice.map((l, idx) => `${offset + idx}: ${l}`).join("\n"),
        isError: false,
      };
    }
    return { content: raw, isError: false };
  },
};

export const writeProjectFileTool: ToolDefinition = {
  declaration: {
    name: "write_project_file",
    description: "Create or overwrite a workspace file.",
    mutates: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  extractWritePaths(args) {
    return typeof args.path === "string" ? [args.path] : [];
  },
  async execute(args, ctx, { fail }) {
    const target = String(args.path ?? "");
    const content = String(args.content ?? "");
    const resolved = resolveSafeWorkspacePath(ctx.workspacePath, target, {
      forWrite: true,
      ...(ctx.policy.writableGlobs !== undefined
        ? { writableGlobs: ctx.policy.writableGlobs }
        : {}),
    });
    if (!resolved.ok) return fail(resolved.reason, resolved.code);
    mkdirSync(path.dirname(resolved.absPath), { recursive: true });
    writeFileSync(resolved.absPath, content, "utf8");
    ctx.onFileChanged?.(resolved.relPath);
    return {
      content: `Wrote ${resolved.relPath} (${Buffer.byteLength(content, "utf8")} bytes)`,
      isError: false,
    };
  },
};

export const editProjectFileTool: ToolDefinition = {
  declaration: {
    name: "edit_project_file",
    description: "Replace an exact substring in a workspace text file.",
    mutates: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
      },
      required: ["path", "oldText", "newText"],
    },
  },
  extractWritePaths(args) {
    return typeof args.path === "string" ? [args.path] : [];
  },
  async execute(args, ctx, { fail }) {
    const target = String(args.path ?? "");
    const oldText = String(args.oldText ?? "");
    const newText = String(args.newText ?? "");
    const resolved = resolveSafeWorkspacePath(ctx.workspacePath, target, {
      forWrite: true,
      ...(ctx.policy.writableGlobs !== undefined
        ? { writableGlobs: ctx.policy.writableGlobs }
        : {}),
    });
    if (!resolved.ok) return fail(resolved.reason, resolved.code);
    if (!existsSync(resolved.absPath)) {
      return fail(`File not found: ${resolved.relPath}`);
    }
    const current = readFileSync(resolved.absPath, "utf8");
    if (!current.includes(oldText)) {
      return fail(`oldText not found in ${resolved.relPath}`);
    }
    const updated = current.replace(oldText, newText);
    writeFileSync(resolved.absPath, updated, "utf8");
    ctx.onFileChanged?.(resolved.relPath);
    return { content: `Edited ${resolved.relPath}`, isError: false };
  },
};

export const workspaceTools: readonly ToolDefinition[] = [
  listProjectFilesTool,
  findProjectFilesTool,
  grepProjectFilesTool,
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
];

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import { isRulesFilePath } from "../memory.js";
import type { ToolDefinition } from "./types.js";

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
  opts?: { allowSpillRead?: boolean; forWrite?: boolean; allowRoot?: boolean },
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
  }
  return { ok: true, absPath: targetReal, relPath: cleanRel };
}

export const readProjectFileTool: ToolDefinition = {
  declaration: {
    name: "read_project_file",
    description: "Read a workspace file (supports optional 1-based line offset and limit).",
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
  async execute(args, ctx, { fail }) {
    const target = String(args.path ?? "");
    const content = String(args.content ?? "");
    const resolved = resolveSafeWorkspacePath(ctx.workspacePath, target, { forWrite: true });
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
  async execute(args, ctx, { fail }) {
    const target = String(args.path ?? "");
    const oldText = String(args.oldText ?? "");
    const newText = String(args.newText ?? "");
    const resolved = resolveSafeWorkspacePath(ctx.workspacePath, target, { forWrite: true });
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
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
];

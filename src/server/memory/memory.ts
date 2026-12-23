import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TurnLifecycleHook } from "../core/context.js";
import type { ApprovalEvaluator } from "../core/tools.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { resolveWorkspacePathChecked } from "../workspace.js";

const MEMORY_BLOCK_MAX_BYTES = 16 * 1024;
const TRUNCATION_NOTICE = "\n\n... [memory block truncated to 16 KiB limit]";

export class RulesWriteForbiddenError extends Error {
  readonly code = "rules_write_forbidden";
  constructor(targetPath: string) {
    super(
      `Agents are forbidden from modifying RULES.md (${targetPath}). Only human API endpoints may update owner rules.`,
    );
    this.name = "RulesWriteForbiddenError";
  }
}

export interface MemorySnapshot {
  readonly globalRules: string;
  readonly workspaceRules: string;
  readonly globalMemory: string;
  readonly workspaceMemory: string;
  readonly fingerprint: string;
}

export type MemoryScope = "workspace" | "global";

function resolveDeskDir(workspacePath: string): string {
  return path.join(path.resolve(workspacePath), ".desk");
}

function writeFileAtomicSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
}

export function getRulesFilePath(
  scope: MemoryScope,
  workspacePath: string,
  globalDataDir?: string,
): string {
  if (scope === "global") {
    if (!globalDataDir) throw new Error("globalDataDir is required for global RULES.md");
    return path.join(path.resolve(globalDataDir), "RULES.md");
  }
  return path.join(resolveDeskDir(workspacePath), "RULES.md");
}

export function getMemoryFilePath(
  scope: MemoryScope,
  workspacePath: string,
  globalDataDir?: string,
): string {
  if (scope === "global") {
    if (!globalDataDir) throw new Error("globalDataDir is required for global MEMORY.md");
    return path.join(path.resolve(globalDataDir), "MEMORY.md");
  }
  return path.join(resolveDeskDir(workspacePath), "MEMORY.md");
}

function safeReadUtf8(filePath: string): string {
  if (!existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

/**
 * Returns true if the given path (relative or absolute) resolves to a RULES.md file
 * that agents are strictly forbidden from modifying.
 */
export function isRulesFilePath(candidatePath: string): boolean {
  const normalized = candidatePath.replaceAll("\\", "/").trim();
  const base = path.posix.basename(normalized).toLowerCase();
  return base === "rules.md";
}

function extractCandidateWritePaths(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (typeof args.path === "string" && args.path.trim()) paths.push(args.path);
  if (typeof args.file === "string" && args.file.trim()) paths.push(args.file);
  return paths;
}

/**
 * Checks raw and symlink-resolved workspace targets against the `RULES.md` write ban.
 */
export function findForbiddenRulesWritePath(
  workspacePath: string,
  candidatePaths: readonly string[],
): string | null {
  for (const rawPath of candidatePaths) {
    if (!rawPath) continue;
    if (isRulesFilePath(rawPath)) return rawPath;
    const checked = resolveWorkspacePathChecked(workspacePath, rawPath, { forWrite: true });
    if (checked.ok && (isRulesFilePath(checked.relPath) || isRulesFilePath(checked.absPath))) {
      return rawPath;
    }
  }
  return null;
}

const RULES_GUARDED_WRITE_TOOLS = new Set([
  "write_project_file",
  "edit_project_file",
  "memory_write",
]);

/**
 * Memory-owned tool approval evaluator blocking mutating tools from overwriting `RULES.md`
 * (including via workspace symlinks).
 */
export function createMemoryRulesApprovalEvaluator(): ApprovalEvaluator<ToolExecutionContext> {
  return {
    evaluate({ tool, args, toolCtx }) {
      if (!tool.mutates) return null;
      const forbidden = findForbiddenRulesWritePath(
        toolCtx.workspacePath,
        extractCandidateWritePaths(args),
      );
      if (!forbidden) return null;
      return {
        action: "deny",
        code: "rules_write_forbidden",
        reason: `Agents are forbidden from modifying RULES.md (${forbidden}). Only human API endpoints may update owner rules.`,
      };
    },
  };
}

/**
 * Memory-owned lifecycle hook enforcing the `RULES.md` write ban even when approval is bypassed.
 */
export function createMemoryRulesLifecycleHook(): TurnLifecycleHook {
  return {
    beforeTool({ toolName, args, workspacePath }) {
      if (!RULES_GUARDED_WRITE_TOOLS.has(toolName)) return;
      const forbidden = findForbiddenRulesWritePath(
        workspacePath,
        extractCandidateWritePaths(args),
      );
      if (!forbidden) return;
      return {
        action: "block",
        code: "rules_write_forbidden",
        reason: `Agents are forbidden from modifying RULES.md (${forbidden}). Only human API endpoints may update owner rules.`,
      };
    },
  };
}

export function readMemorySnapshot(workspacePath: string, globalDataDir?: string): MemorySnapshot {
  const globalRules = globalDataDir ? safeReadUtf8(path.join(globalDataDir, "RULES.md")) : "";
  const workspaceRules = safeReadUtf8(path.join(resolveDeskDir(workspacePath), "RULES.md"));
  const globalMemory = globalDataDir ? safeReadUtf8(path.join(globalDataDir, "MEMORY.md")) : "";
  const workspaceMemory = safeReadUtf8(path.join(resolveDeskDir(workspacePath), "MEMORY.md"));

  const fingerprint = createHash("sha256")
    .update(globalRules)
    .update("\0")
    .update(workspaceRules)
    .update("\0")
    .update(globalMemory)
    .update("\0")
    .update(workspaceMemory)
    .digest("hex");

  return {
    globalRules,
    workspaceRules,
    globalMemory,
    workspaceMemory,
    fingerprint,
  };
}

/**
 * Formats rules and memory into a deterministic markdown block capped at 16 KiB
 * so oversized notes cannot blow up the byte-frozen system prompt prefix.
 */
export function formatMemoryBlock(snapshot: MemorySnapshot): string {
  const sections: string[] = [];
  if (snapshot.globalRules.trim()) {
    sections.push(`## Global Rules (Owner)\n${snapshot.globalRules.trim()}`);
  }
  if (snapshot.workspaceRules.trim()) {
    sections.push(`## Workspace Rules (Owner)\n${snapshot.workspaceRules.trim()}`);
  }
  if (snapshot.globalMemory.trim()) {
    sections.push(`## Global Memory\n${snapshot.globalMemory.trim()}`);
  }
  if (snapshot.workspaceMemory.trim()) {
    sections.push(`## Workspace Memory\n${snapshot.workspaceMemory.trim()}`);
  }
  const combined = sections.join("\n\n");
  if (Buffer.byteLength(combined, "utf8") <= MEMORY_BLOCK_MAX_BYTES) {
    return combined;
  }
  const budget = Math.max(0, MEMORY_BLOCK_MAX_BYTES - Buffer.byteLength(TRUNCATION_NOTICE, "utf8"));
  const sliced = Buffer.from(combined, "utf8").subarray(0, budget).toString("utf8");
  return `${sliced}${TRUNCATION_NOTICE}`;
}

/**
 * Human-only API helper for atomically updating RULES.md. Never exposed as an agent tool.
 */
export function writeRulesFileHumanOnly(params: {
  scope: MemoryScope;
  workspacePath: string;
  globalDataDir?: string;
  content: string;
}): string {
  const filePath = getRulesFilePath(params.scope, params.workspacePath, params.globalDataDir);
  writeFileAtomicSync(filePath, params.content);
  return filePath;
}

/**
 * Agent-safe helper for atomically updating MEMORY.md (`replace` or `append`).
 * Hard-blocks any attempt to touch RULES.md.
 */
export function writeMemoryFileForAgent(params: {
  scope: MemoryScope;
  workspacePath: string;
  globalDataDir?: string;
  content: string;
  mode?: "append" | "replace";
  targetFileName?: string;
}): string {
  if (params.targetFileName && isRulesFilePath(params.targetFileName)) {
    throw new RulesWriteForbiddenError(params.targetFileName);
  }
  const filePath = getMemoryFilePath(params.scope, params.workspacePath, params.globalDataDir);
  if (isRulesFilePath(filePath)) {
    throw new RulesWriteForbiddenError(filePath);
  }
  if (params.mode === "append" && existsSync(filePath)) {
    const existing = safeReadUtf8(filePath);
    const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    writeFileAtomicSync(filePath, `${existing}${sep}${params.content}`);
  } else {
    writeFileAtomicSync(filePath, params.content);
  }
  return filePath;
}

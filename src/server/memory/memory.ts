import { createHash } from "node:crypto";
import path from "node:path";
import type { TurnLifecycleHook } from "../core/context.js";
import type { ApprovalEvaluator } from "../core/tools.js";
import type { ToolExecutionContext } from "../tools/types.js";
import {
  type ConfinedFs,
  createConfinedRootFs,
  createHostWorkspaceFs,
  resolveWorkspacePathChecked,
  WorkspacePathConfinementError,
} from "../workspace.js";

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

function resolveMemoryTarget(
  scope: MemoryScope,
  fileName: "RULES.md" | "MEMORY.md",
  workspacePath: string,
  globalDataDir?: string,
): { readonly fs: ConfinedFs; readonly relPath: string } {
  if (scope === "global") {
    if (!globalDataDir) throw new Error(`globalDataDir is required for global ${fileName}`);
    return { fs: createConfinedRootFs(globalDataDir), relPath: fileName };
  }
  return {
    fs: createHostWorkspaceFs(workspacePath, { allowDeskMeta: true }),
    relPath: `.desk/${fileName}`,
  };
}

export function getRulesFilePath(
  scope: MemoryScope,
  workspacePath: string,
  globalDataDir?: string,
): string {
  const { fs, relPath } = resolveMemoryTarget(scope, "RULES.md", workspacePath, globalDataDir);
  const checked = fs.resolve(relPath, { forWrite: true });
  if (!checked.ok) {
    throw new WorkspacePathConfinementError(checked.code, checked.reason);
  }
  return checked.absPath;
}

export function getMemoryFilePath(
  scope: MemoryScope,
  workspacePath: string,
  globalDataDir?: string,
): string {
  const { fs, relPath } = resolveMemoryTarget(scope, "MEMORY.md", workspacePath, globalDataDir);
  const checked = fs.resolve(relPath, { forWrite: true });
  if (!checked.ok) {
    throw new WorkspacePathConfinementError(checked.code, checked.reason);
  }
  return checked.absPath;
}

function safeReadConfinedUtf8(fs: ConfinedFs, relPath: string): string {
  const res = fs.readText(relPath);
  return res.ok ? res.content : "";
}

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
  const wsFs = createHostWorkspaceFs(workspacePath, { allowDeskMeta: true });
  const globalFs = globalDataDir ? createConfinedRootFs(globalDataDir) : null;
  const globalRules = globalFs ? safeReadConfinedUtf8(globalFs, "RULES.md") : "";
  const workspaceRules = safeReadConfinedUtf8(wsFs, ".desk/RULES.md");
  const globalMemory = globalFs ? safeReadConfinedUtf8(globalFs, "MEMORY.md") : "";
  const workspaceMemory = safeReadConfinedUtf8(wsFs, ".desk/MEMORY.md");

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

export function writeRulesFileHumanOnly(params: {
  scope: MemoryScope;
  workspacePath: string;
  globalDataDir?: string;
  content: string;
}): string {
  const { fs, relPath } = resolveMemoryTarget(
    params.scope,
    "RULES.md",
    params.workspacePath,
    params.globalDataDir,
  );
  const writeRes = fs.writeTextAtomic(relPath, params.content);
  if (!writeRes.ok) {
    throw new WorkspacePathConfinementError(writeRes.code, writeRes.reason);
  }
  return writeRes.absPath;
}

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
  const { fs, relPath } = resolveMemoryTarget(
    params.scope,
    "MEMORY.md",
    params.workspacePath,
    params.globalDataDir,
  );
  const resolved = fs.resolve(relPath, { forWrite: true });
  if (!resolved.ok) {
    throw new WorkspacePathConfinementError(resolved.code, resolved.reason);
  }
  if (isRulesFilePath(resolved.absPath)) {
    throw new RulesWriteForbiddenError(resolved.absPath);
  }
  let nextContent = params.content;
  if (params.mode === "append") {
    const existingRes = fs.readText(relPath);
    if (!existingRes.ok && existingRes.code !== "not_found") {
      throw new WorkspacePathConfinementError(existingRes.code, existingRes.reason);
    }
    if (existingRes.ok) {
      const existing = existingRes.content;
      const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      nextContent = `${existing}${sep}${params.content}`;
    }
  }
  const writeRes = fs.writeTextAtomic(relPath, nextContent);
  if (!writeRes.ok) {
    throw new WorkspacePathConfinementError(writeRes.code, writeRes.reason);
  }
  return writeRes.absPath;
}

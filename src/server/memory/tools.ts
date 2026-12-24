import path from "node:path";
import type { ToolDefinition } from "../tools/types.js";
import { WorkspacePathConfinementError } from "../workspace.js";
import {
  isRulesFilePath,
  RulesWriteForbiddenError,
  readMemorySnapshot,
  writeMemoryFileForAgent,
} from "./memory.js";

export interface MemoryToolsDeps {
  readonly globalDataDir?: string | null;
}

export function createMemoryTools(deps?: MemoryToolsDeps): readonly ToolDefinition[] {
  const globalDataDir = deps?.globalDataDir ?? undefined;
  const readTool: ToolDefinition = {
    declaration: {
      name: "memory_read",
      description: "Read workspace and global RULES.md / MEMORY.md files.",
      parameters: { type: "object", properties: {} },
    },
    async execute(_args, ctx) {
      const snap = readMemorySnapshot(ctx.workspacePath, globalDataDir);
      return {
        content: JSON.stringify({
          globalRules: snap.globalRules,
          workspaceRules: snap.workspaceRules,
          globalMemory: snap.globalMemory,
          workspaceMemory: snap.workspaceMemory,
        }),
        isError: false,
      };
    },
  };

  const writeTool: ToolDefinition = {
    declaration: {
      name: "memory_write",
      description: "Update MEMORY.md (append or replace). Writing RULES.md is strictly forbidden.",
      mutates: true,
      parameters: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["workspace", "global"] },
          content: { type: "string" },
          mode: { type: "string", enum: ["append", "replace"] },
          file: { type: "string" },
        },
        required: ["content"],
      },
    },
    async execute(args, ctx, { fail }) {
      const targetFile = typeof args.file === "string" ? args.file : undefined;
      if (targetFile && isRulesFilePath(targetFile)) {
        return fail(
          `Agents are forbidden from modifying RULES.md (${targetFile}). Only human API endpoints may update owner rules.`,
          "rules_write_forbidden",
        );
      }
      const scope = args.scope === "global" ? "global" : "workspace";
      const mode = args.mode === "replace" ? "replace" : "append";
      const content = String(args.content ?? "");
      try {
        const writtenPath = writeMemoryFileForAgent({
          scope,
          workspacePath: ctx.workspacePath,
          ...(globalDataDir ? { globalDataDir } : {}),
          content,
          mode,
          ...(targetFile ? { targetFileName: targetFile } : {}),
        });
        return {
          content: `Updated ${path.basename(writtenPath)} (${scope}, ${mode})`,
          isError: false,
        };
      } catch (err) {
        const code =
          err instanceof RulesWriteForbiddenError
            ? err.code
            : err instanceof WorkspacePathConfinementError
              ? err.code
              : "rules_write_forbidden";
        return fail(err instanceof Error ? err.message : String(err), code);
      }
    },
  };

  return [readTool, writeTool];
}

const defaultMemoryTools = createMemoryTools();
export const memoryReadTool: ToolDefinition = defaultMemoryTools[0]!;
export const memoryWriteTool: ToolDefinition = defaultMemoryTools[1]!;
export const memoryTools: readonly ToolDefinition[] = defaultMemoryTools;

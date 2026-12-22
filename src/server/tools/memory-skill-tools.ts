import path from "node:path";
import { isRulesFilePath, readMemorySnapshot, writeMemoryFileForAgent } from "../memory.js";
import { activateSkill } from "../skills.js";
import type { ToolDefinition } from "./types.js";

export const memoryReadTool: ToolDefinition = {
  declaration: {
    name: "memory_read",
    description: "Read workspace and global RULES.md / MEMORY.md files.",
    parameters: { type: "object", properties: {} },
  },
  async execute(_args, ctx) {
    const snap = readMemorySnapshot(ctx.workspacePath, ctx.globalDataDir ?? undefined);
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

export const memoryWriteTool: ToolDefinition = {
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
        ...(ctx.globalDataDir ? { globalDataDir: ctx.globalDataDir } : {}),
        content,
        mode,
        ...(targetFile ? { targetFileName: targetFile } : {}),
      });
      return {
        content: `Updated ${path.basename(writtenPath)} (${scope}, ${mode})`,
        isError: false,
      };
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err), "rules_write_forbidden");
    }
  },
};

export const activateSkillTool: ToolDefinition = {
  declaration: {
    name: "activate_skill",
    description: "Load a SKILL.md instruction package by name (repo > global > builtin).",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  async execute(args, ctx, { fail }) {
    const skillName = String(args.name ?? "");
    const loaded = activateSkill(skillName, ctx.skills ?? { workspacePath: ctx.workspacePath });
    if (!loaded) {
      return fail(`Skill not found: ${skillName}`);
    }
    return { content: loaded.content, isError: false };
  },
};

export const conversationSearchTool: ToolDefinition = {
  declaration: {
    name: "conversation_search",
    description: "Full-text search non-rewound messages in the current thread via messages_fts.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  async execute(args, ctx) {
    const query = String(args.query ?? "");
    const limit = typeof args.limit === "number" ? Math.min(50, Math.max(1, args.limit)) : 10;
    const hits = ctx.db.searchMessages(query, { threadId: ctx.threadId, limit });
    return {
      content: JSON.stringify(
        hits.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt })),
      ),
      isError: false,
    };
  },
};

export const conversationReadTool: ToolDefinition = {
  declaration: {
    name: "conversation_read",
    description: "Read non-rewound messages from the current thread by optional id range.",
    parameters: {
      type: "object",
      properties: {
        afterId: { type: "number" },
        limit: { type: "number" },
      },
    },
  },
  async execute(args, ctx) {
    const afterId = typeof args.afterId === "number" ? args.afterId : 0;
    const limit = typeof args.limit === "number" ? Math.min(100, Math.max(1, args.limit)) : 30;
    const msgs = ctx.db.listActiveMessages(ctx.threadId, { afterId, limit });
    return {
      content: JSON.stringify(
        msgs.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt })),
      ),
      isError: false,
    };
  },
};

export const memorySkillTools: readonly ToolDefinition[] = [
  memoryReadTool,
  memoryWriteTool,
  activateSkillTool,
  conversationSearchTool,
  conversationReadTool,
];

import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const findProjectFilesTool = defineTool({
  descriptor: {
    id: "find_project_files",
    label: "查找项目文件",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查找项目文件",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  },
  description:
    "按路径子串或 glob 模式在项目文件夹内查找文件路径（自动跳过 .desk、.git、node_modules）。",
  schema: z.strictObject({
    pattern: z.string().trim().min(1).max(120).optional(),
    path: z.string().trim().min(1).optional(),
    maxResults: z.number().int().min(1).max(200).optional(),
  }),
  select: ({ findProjectFiles }) => findProjectFiles,
  execute(findProjectFiles, parsed) {
    return formatJsonToolResult(
      findProjectFiles
        ? findProjectFiles({
            ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
            ...(parsed.path !== undefined ? { path: parsed.path } : {}),
            ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
          })
        : { ok: false, code: "workspace_not_bound" },
    );
  },
});

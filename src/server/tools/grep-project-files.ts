import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const grepProjectFilesTool = defineTool({
  descriptor: {
    id: "grep_project_files",
    label: "搜索项目文件内容",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在搜索项目文件内容",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
    multiFileRead: true,
  },
  description:
    "在项目文件夹内按文本或正则检索匹配行（自动跳过 .desk、.git、node_modules 与二进制文件）。",
  schema: z.strictObject({
    pattern: z.string().min(1).max(200),
    path: z.string().trim().min(1).optional(),
    glob: z.string().trim().min(1).max(120).optional(),
    caseSensitive: z.boolean().optional(),
    maxResults: z.number().int().min(1).max(100).optional(),
  }),
  select: ({ grepProjectFiles }) => grepProjectFiles,
  execute(grepProjectFiles, parsed) {
    return formatJsonToolResult(
      grepProjectFiles
        ? grepProjectFiles({
            pattern: parsed.pattern,
            ...(parsed.path !== undefined ? { path: parsed.path } : {}),
            ...(parsed.glob !== undefined ? { glob: parsed.glob } : {}),
            ...(parsed.caseSensitive !== undefined ? { caseSensitive: parsed.caseSensitive } : {}),
            ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
          })
        : { ok: false, code: "workspace_not_bound" },
    );
  },
});

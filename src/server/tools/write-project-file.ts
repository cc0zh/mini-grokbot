import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const writeProjectFileTool = defineTool({
  descriptor: {
    id: "write_project_file",
    label: "写入项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在写入项目文件",
    detailField: "path",
    fileAccess: "write",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general", "worker", "tester"],
    writeScopeGatedForAgentTypes: ["tester"],
  },
  description: "写入或更新当前项目文件夹内的文件（受角色与 writeScope 物理门禁约束）。",
  schema: z.strictObject({
    path: z.string().trim().min(1),
    content: z.string(),
  }),
  select: ({ writeProjectFile }) => writeProjectFile,
  execute(writeProjectFile, { path, content }) {
    return formatJsonToolResult(
      writeProjectFile
        ? writeProjectFile(path, content)
        : { ok: false, code: "workspace_not_bound" },
    );
  },
});

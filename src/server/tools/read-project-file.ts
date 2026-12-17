import { z } from "zod";
import { defineTool, formatJsonToolResult, isDeskToolImageEnvelope } from "./define-tool.js";
import { TOOL_OUTPUT_MAX_LINES } from "./tool-output.js";

export const readProjectFileTool = defineTool({
  descriptor: {
    id: "read_project_file",
    label: "读取项目文件",
    risk: "read",
    progressPhrase: "正在读取项目文件",
    detailField: "path",
    fileAccess: "read",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  },
  description:
    "读取当前项目文件夹内的文本/Markdown/CSV/JSON 文件内容，支持可选 offset（1-based 起始行）、limit（行数上限）分页读取及可选 snapshotId（只读读取同项目候选分支快照中的文件）。",
  schema: z.strictObject({
    path: z.string().trim().min(1),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(TOOL_OUTPUT_MAX_LINES).optional(),
    snapshotId: z.string().trim().min(1).max(128).optional(),
  }),
  select: ({ readSnapshotFile, supportsVision, readProjectFile }) => ({
    readSnapshotFile,
    supportsVision,
    readProjectFile,
  }),
  execute(
    { readSnapshotFile, supportsVision, readProjectFile },
    { path, offset, limit, snapshotId },
  ) {
    if (snapshotId) {
      return formatJsonToolResult(
        readSnapshotFile
          ? readSnapshotFile({
              snapshotId,
              path,
              ...(offset !== undefined ? { offset } : {}),
              ...(limit !== undefined ? { limit } : {}),
            })
          : { ok: false, code: "snapshot_not_found" },
      );
    }
    const hasOpts = offset !== undefined || limit !== undefined || supportsVision !== undefined;
    const options = hasOpts
      ? {
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(supportsVision !== undefined ? { supportsVision } : {}),
        }
      : undefined;
    const result = readProjectFile
      ? readProjectFile(path, options)
      : { ok: false, code: "workspace_not_bound" };
    if (isDeskToolImageEnvelope(result)) {
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result.meta) },
          {
            type: "image" as const,
            mimeType: result.__deskToolImage.mimeType,
            data: result.__deskToolImage.data,
          },
        ],
        details: result.meta,
        isError: false,
      };
    }
    return formatJsonToolResult(result);
  },
});

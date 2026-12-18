import { z } from "zod";
import type { EditProjectFileInput } from "../workspace/workspace-edit-types.js";
import { defineTool, formatJsonToolResult, MAX_PROJECT_FILE_EDITS } from "./define-tool.js";

const editProjectFileHunkArgs = z.strictObject({
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export const editProjectFileBaseArgs = z.strictObject({
  path: z.string().trim().min(1),
  oldText: z.string().min(1).optional(),
  newText: z.string().optional(),
  replaceAll: z.boolean().optional(),
  edits: z
    .array(editProjectFileHunkArgs)
    .min(1)
    .max(MAX_PROJECT_FILE_EDITS)
    .describe(
      "同文件多处顺序原子替换块列表（与顶层 oldText/newText 二选一，最多 24 块；任一块失配整文件零落盘）",
    )
    .optional(),
});

const editProjectFileSchema = editProjectFileBaseArgs.superRefine((val, ctx) => {
  const hasSingle =
    val.oldText !== undefined || val.newText !== undefined || val.replaceAll !== undefined;
  const hasEdits = val.edits !== undefined;
  if (hasSingle && hasEdits) {
    ctx.addIssue({
      code: "custom",
      message: "Provide either top-level oldText/newText or edits[], not both.",
    });
  } else if (!hasEdits && (val.oldText === undefined || val.newText === undefined)) {
    ctx.addIssue({
      code: "custom",
      message: "Provide either top-level oldText + newText or a non-empty edits[] array.",
    });
  }
});

export const editProjectFileTool = defineTool({
  descriptor: {
    id: "edit_project_file",
    label: "局部编辑项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在局部编辑项目文件",
    detailField: "path",
    fileAccess: "write",
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
    allowedAgentTypes: ["general", "worker", "tester"],
    writeScopeGatedForAgentTypes: ["tester"],
  },
  description:
    "对项目文件执行精确局部文本替换：支持单处 { path, oldText, newText, replaceAll? } 或单文件多处一次性原子批量 { path, edits: [{ oldText, newText, replaceAll? }] }（最多 24 块，任一块失配则整文件零落盘回滚）；同文件多处修改请用 edits 一次性原子编辑以避免多轮串行往返。",
  schema: editProjectFileSchema,
  jsonSchemaSource: editProjectFileBaseArgs,
  select: ({ editProjectFile }) => editProjectFile,
  execute(editProjectFile, parsed) {
    const editInput: EditProjectFileInput = parsed.edits
      ? {
          path: parsed.path,
          edits: parsed.edits.map((h) => ({
            oldText: h.oldText,
            newText: h.newText,
            ...(h.replaceAll !== undefined ? { replaceAll: h.replaceAll } : {}),
          })),
        }
      : {
          path: parsed.path,
          oldText: parsed.oldText ?? "",
          newText: parsed.newText ?? "",
          ...(parsed.replaceAll !== undefined ? { replaceAll: parsed.replaceAll } : {}),
        };
    return formatJsonToolResult(
      editProjectFile ? editProjectFile(editInput) : { ok: false, code: "workspace_not_bound" },
    );
  },
});

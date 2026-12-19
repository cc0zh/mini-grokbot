import { z } from "zod";
import { TOOL_OUTPUT_MAX_LINES } from "../infra/exec-argv.js";
import {
  type EditProjectFileInput,
  editWorkspaceFile,
  findWorkspaceFiles,
  grepWorkspaceFiles,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  readWorkspaceProjectFile,
  writeWorkspaceFile,
} from "../workspace/workspace-fs.js";
import {
  type DefinedTool,
  defineTool,
  formatJsonToolResult,
  type ToolContext,
  type ToolDescriptor,
} from "./tool-core.js";

const MAX_PROJECT_FILE_EDITS = 24;
const WORKSPACE_NOT_BOUND = { ok: false, code: "workspace_not_bound" } as const;
const SNAPSHOT_NOT_FOUND = { ok: false, code: "snapshot_not_found" } as const;
const WRITABLE_FILE_AGENTS = ["general", "worker", "tester"] as const;
const TESTER_SCOPE_GATED = ["tester"] as const;

type DeskToolImageEnvelope = {
  readonly __deskToolImage: { readonly mimeType: string; readonly data: string };
  readonly meta: Record<string, unknown>;
};

function isDeskToolImageEnvelope(val: unknown): val is DeskToolImageEnvelope {
  if (!val || typeof val !== "object") return false;
  const rec = val as { __deskToolImage?: unknown; meta?: unknown };
  if (!rec.__deskToolImage || typeof rec.__deskToolImage !== "object") return false;
  if (!rec.meta || typeof rec.meta !== "object") return false;
  const img = rec.__deskToolImage as { mimeType?: unknown; data?: unknown };
  return typeof img.mimeType === "string" && typeof img.data === "string";
}

function resolveEffectiveRoot(
  ctx: Pick<ToolContext, "executionRootDir" | "workspacePath">,
): string | null {
  return ctx.executionRootDir && ctx.executionRootDir.length > 0
    ? ctx.executionRootDir
    : (ctx.workspacePath ?? null);
}

function projectFsDescriptor<Id extends string>(
  spec: Omit<ToolDescriptor, "id" | "capabilityPack" | "delegatedPolicy"> & { readonly id: Id },
): ToolDescriptor & { readonly id: Id } {
  return {
    ...spec,
    capabilityPack: "project_fs",
    delegatedPolicy: "allow",
  };
}

const listProjectFilesSchema = z.strictObject({
  snapshotId: z.string().trim().min(1).max(128).optional(),
});

const listProjectFilesTool = defineTool({
  descriptor: projectFsDescriptor({
    id: "list_project_files",
    executionMode: "parallel",
    label: "列出项目文件",
    risk: "read",
    progressPhrase: "正在扫描项目文件夹",
  }),
  description:
    "列出当前项目绑定文件夹下的目录与文件清单（自动屏蔽 .desk 元信息区；支持可选 snapshotId 查看同项目候选分支快照内的文件清单）。",
  schema: listProjectFilesSchema,
  prepareArguments: (args: unknown) => listProjectFilesSchema.parse(args ?? {}),
  select: (ctx) => ({
    listSnapshotFiles: ctx.listSnapshotFiles,
    rootDir: resolveEffectiveRoot(ctx),
  }),
  execute({ listSnapshotFiles, rootDir }, { snapshotId }) {
    if (snapshotId) {
      return formatJsonToolResult(
        listSnapshotFiles ? listSnapshotFiles(snapshotId) : SNAPSHOT_NOT_FOUND,
      );
    }
    return formatJsonToolResult(
      isBoundWorkspaceDir(rootDir)
        ? { ok: true, entries: listWorkspaceTree(rootDir) }
        : WORKSPACE_NOT_BOUND,
    );
  },
});

const readProjectFileTool = defineTool({
  descriptor: projectFsDescriptor({
    id: "read_project_file",
    executionMode: "parallel",
    label: "读取项目文件",
    risk: "read",
    progressPhrase: "正在读取项目文件",
    detailField: "path",
    fileAccess: "read",
  }),
  description:
    "读取当前项目文件夹内的文本/Markdown/CSV/JSON 文件内容，支持可选 offset（1-based 起始行）、limit（行数上限）分页读取及可选 snapshotId（只读读取同项目候选分支快照中的文件）。",
  schema: z.strictObject({
    path: z.string().trim().min(1),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(TOOL_OUTPUT_MAX_LINES).optional(),
    snapshotId: z.string().trim().min(1).max(128).optional(),
  }),
  select: (ctx) => ({
    readSnapshotFile: ctx.readSnapshotFile,
    supportsVision: ctx.supportsVision,
    attachmentCas: ctx.attachmentCas,
    env: ctx.env,
    topicId: ctx.topicId ?? "",
    rootDir: resolveEffectiveRoot(ctx),
  }),
  execute(
    { readSnapshotFile, supportsVision, attachmentCas, env, topicId, rootDir },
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
          : SNAPSHOT_NOT_FOUND,
      );
    }
    if (!rootDir) return formatJsonToolResult(WORKSPACE_NOT_BOUND);
    const hasOpts = offset !== undefined || limit !== undefined || supportsVision !== undefined;
    const options = hasOpts
      ? {
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(supportsVision !== undefined ? { supportsVision } : {}),
        }
      : undefined;
    const result = readWorkspaceProjectFile({
      topicId,
      workspacePath: rootDir,
      relPath: path,
      ...(env ? { env } : {}),
      ...(attachmentCas ? { attachmentCas } : {}),
      ...(options ? { options } : {}),
    });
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

const writeProjectFileTool = defineTool({
  descriptor: projectFsDescriptor({
    id: "write_project_file",
    label: "写入项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在写入项目文件",
    detailField: "path",
    fileAccess: "write",
    allowedAgentTypes: WRITABLE_FILE_AGENTS,
    writeScopeGatedForAgentTypes: TESTER_SCOPE_GATED,
  }),
  description: "写入或更新当前项目文件夹内的文件（受角色与 writeScope 物理门禁约束）。",
  schema: z.strictObject({
    path: z.string().trim().min(1),
    content: z.string(),
  }),
  select: (ctx) => ({
    rootDir: resolveEffectiveRoot(ctx),
    guardFileMutation: ctx.guardFileMutation,
    recordObservedFileChange: ctx.recordObservedFileChange,
  }),
  execute({ rootDir, guardFileMutation, recordObservedFileChange }, { path, content }) {
    const blocked = guardFileMutation?.(path);
    if (blocked) return formatJsonToolResult(blocked);
    const res = rootDir ? writeWorkspaceFile(rootDir, path, content) : WORKSPACE_NOT_BOUND;
    recordObservedFileChange?.(path, res);
    return formatJsonToolResult(res);
  },
});

const editProjectFileHunkArgs = z.strictObject({
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

const editProjectFileBaseArgs = z.strictObject({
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

const editProjectFileTool = defineTool({
  descriptor: projectFsDescriptor({
    id: "edit_project_file",
    label: "局部编辑项目文件",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在局部编辑项目文件",
    detailField: "path",
    fileAccess: "write",
    allowedAgentTypes: WRITABLE_FILE_AGENTS,
    writeScopeGatedForAgentTypes: TESTER_SCOPE_GATED,
  }),
  description:
    "对项目文件执行精确局部文本替换：支持单处 { path, oldText, newText, replaceAll? } 或单文件多处一次性原子批量 { path, edits: [{ oldText, newText, replaceAll? }] }（最多 24 块，任一块失配则整文件零落盘回滚）；同文件多处修改请用 edits 一次性原子编辑以避免多轮串行往返。",
  schema: editProjectFileSchema,
  jsonSchemaSource: editProjectFileBaseArgs,
  select: (ctx) => ({
    rootDir: resolveEffectiveRoot(ctx),
    guardFileMutation: ctx.guardFileMutation,
    recordObservedFileChange: ctx.recordObservedFileChange,
  }),
  execute({ rootDir, guardFileMutation, recordObservedFileChange }, parsed) {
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
    const blocked = guardFileMutation?.(editInput.path);
    if (blocked) return formatJsonToolResult(blocked);
    const res = rootDir
      ? editWorkspaceFile(rootDir, editInput.path, editInput)
      : WORKSPACE_NOT_BOUND;
    recordObservedFileChange?.(editInput.path, res);
    return formatJsonToolResult(res);
  },
});

const grepProjectFilesTool = defineTool({
  descriptor: projectFsDescriptor({
    id: "grep_project_files",
    label: "搜索项目文件内容",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在搜索项目文件内容",
    multiFileRead: true,
  }),
  description:
    "在项目文件夹内按文本或正则检索匹配行（自动跳过 .desk、.git、node_modules 与二进制文件）。",
  schema: z.strictObject({
    pattern: z.string().min(1).max(200),
    path: z.string().trim().min(1).optional(),
    glob: z.string().trim().min(1).max(120).optional(),
    caseSensitive: z.boolean().optional(),
    maxResults: z.number().int().min(1).max(100).optional(),
  }),
  select: (ctx) => resolveEffectiveRoot(ctx),
  execute(rootDir, parsed) {
    return formatJsonToolResult(
      rootDir
        ? grepWorkspaceFiles(rootDir, {
            pattern: parsed.pattern,
            ...(parsed.path !== undefined ? { path: parsed.path } : {}),
            ...(parsed.glob !== undefined ? { glob: parsed.glob } : {}),
            ...(parsed.caseSensitive !== undefined ? { caseSensitive: parsed.caseSensitive } : {}),
            ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
          })
        : WORKSPACE_NOT_BOUND,
    );
  },
});

const findProjectFilesTool = defineTool({
  descriptor: projectFsDescriptor({
    id: "find_project_files",
    label: "查找项目文件",
    risk: "read",
    executionMode: "parallel",
    progressPhrase: "正在查找项目文件",
  }),
  description:
    "按路径子串或 glob 模式在项目文件夹内查找文件路径（自动跳过 .desk、.git、node_modules）。",
  schema: z.strictObject({
    pattern: z.string().trim().min(1).max(120).optional(),
    path: z.string().trim().min(1).optional(),
    maxResults: z.number().int().min(1).max(200).optional(),
  }),
  select: (ctx) => resolveEffectiveRoot(ctx),
  execute(rootDir, parsed) {
    return formatJsonToolResult(
      rootDir
        ? findWorkspaceFiles(rootDir, {
            ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
            ...(parsed.path !== undefined ? { path: parsed.path } : {}),
            ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
          })
        : WORKSPACE_NOT_BOUND,
    );
  },
});

export const PROJECT_FILE_TOOLS: readonly DefinedTool[] = Object.freeze([
  listProjectFilesTool,
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
  grepProjectFilesTool,
  findProjectFilesTool,
]);

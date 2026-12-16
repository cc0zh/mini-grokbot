import { z } from "zod";
import {
  type CowReadonlyMount,
  type EditProjectFileInput,
  TOOL_OUTPUT_MAX_LINES,
  type ToolHandlerMap,
} from "../contracts/index.js";

export const MAX_PROJECT_FILE_EDITS = 24;

const listProjectFilesArgs = z.strictObject({
  snapshotId: z.string().trim().min(1).max(128).optional(),
});

const readProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(TOOL_OUTPUT_MAX_LINES).optional(),
  snapshotId: z.string().trim().min(1).max(128).optional(),
});

const writeProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
  content: z.string(),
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

const editProjectFileArgs = editProjectFileBaseArgs.superRefine((val, ctx) => {
  const hasSingle =
    val.oldText !== undefined || val.newText !== undefined || val.replaceAll !== undefined;
  const hasEdits = val.edits !== undefined;
  if (hasSingle && hasEdits) {
    ctx.addIssue({
      code: "custom",
      message: "Provide either top-level oldText/newText or edits[], not both.",
    });
    return;
  }
  if (!hasEdits && (val.oldText === undefined || val.newText === undefined)) {
    ctx.addIssue({
      code: "custom",
      message: "Provide either top-level oldText + newText or a non-empty edits[] array.",
    });
  }
});

const grepProjectFilesArgs = z.strictObject({
  pattern: z.string().min(1).max(200),
  path: z.string().trim().min(1).optional(),
  glob: z.string().trim().min(1).max(120).optional(),
  caseSensitive: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(100).optional(),
});

const findProjectFilesArgs = z.strictObject({
  pattern: z.string().trim().min(1).max(120).optional(),
  path: z.string().trim().min(1).optional(),
  maxResults: z.number().int().min(1).max(200).optional(),
});

const runProjectScriptArgs = z.strictObject({
  command: z.string().trim().min(1).max(500),
  args: z.array(z.string().max(4096)).max(24).optional(),
  cwd: z.string().trim().min(1).max(260).optional(),
  timeoutMs: z.number().int().min(1_000).max(180_000).optional(),
});

export const PROJECT_TOOL_SCHEMAS = {
  listProjectFiles: z.toJSONSchema(listProjectFilesArgs, { io: "input" }),
  readProjectFile: z.toJSONSchema(readProjectFileArgs, { io: "input" }),
  writeProjectFile: z.toJSONSchema(writeProjectFileArgs, { io: "input" }),
  editProjectFile: z.toJSONSchema(editProjectFileBaseArgs, { io: "input" }),
  grepProjectFiles: z.toJSONSchema(grepProjectFilesArgs, { io: "input" }),
  findProjectFiles: z.toJSONSchema(findProjectFilesArgs, { io: "input" }),
  runProjectScript: z.toJSONSchema(runProjectScriptArgs, { io: "input" }),
};

export const PROJECT_TOOL_PARSERS = {
  listProjectFiles: (args: unknown) => listProjectFilesArgs.parse(args),
  readProjectFile: (args: unknown) => readProjectFileArgs.parse(args),
  writeProjectFile: (args: unknown) => writeProjectFileArgs.parse(args),
  editProjectFile: (args: unknown) => editProjectFileArgs.parse(args),
  grepProjectFiles: (args: unknown) => grepProjectFilesArgs.parse(args),
  findProjectFiles: (args: unknown) => findProjectFilesArgs.parse(args),
  runProjectScript: (args: unknown) => runProjectScriptArgs.parse(args),
};

export interface DeskToolImageEnvelope {
  readonly __deskToolImage: {
    readonly mimeType: string;
    readonly data: string;
  };
  readonly meta: Record<string, unknown>;
}

function isDeskToolImageEnvelope(val: unknown): val is DeskToolImageEnvelope {
  if (!val || typeof val !== "object") return false;
  const rec = val as { __deskToolImage?: unknown; meta?: unknown };
  if (!rec.__deskToolImage || typeof rec.__deskToolImage !== "object") return false;
  if (!rec.meta || typeof rec.meta !== "object") return false;
  const img = rec.__deskToolImage as { mimeType?: unknown; data?: unknown };
  return typeof img.mimeType === "string" && typeof img.data === "string";
}

export interface ProjectToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  executionRootDir?: string | null;
  readonlyMounts?: readonly CowReadonlyMount[];
  supportsVision?: boolean;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  listProjectFiles?(): unknown;
  listSnapshotFiles?(snapshotId: string): unknown;
  readProjectFile?(
    path: string,
    options?: { offset?: number; limit?: number; supportsVision?: boolean },
  ): unknown;
  readSnapshotFile?(input: {
    readonly snapshotId: string;
    readonly path: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  }): unknown;
  writeProjectFile?(path: string, content: string): unknown;
  editProjectFile?(input: EditProjectFileInput): unknown;
  grepProjectFiles?(input: {
    pattern: string;
    path?: string;
    glob?: string;
    caseSensitive?: boolean;
    maxResults?: number;
  }): unknown;
  findProjectFiles?(input: { pattern?: string; path?: string; maxResults?: number }): unknown;
  runProjectScript?(input: {
    command: string;
    args?: string[];
    cwd?: string;
    timeoutMs?: number;
    executionRootDir?: string | null;
    readonlyMounts?: readonly CowReadonlyMount[];
    activatedGlobalSkillDirs?: readonly string[];
  }): Promise<unknown> | unknown;

  onExecStart?(): void;
  onExecEnd?(): void;
}

export async function runListProjectFilesTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("list_project_files");
  const { snapshotId } = listProjectFilesArgs.parse(args ?? {});
  const result = snapshotId
    ? context.listSnapshotFiles
      ? context.listSnapshotFiles(snapshotId)
      : { ok: false, code: "snapshot_not_found" }
    : context.listProjectFiles
      ? context.listProjectFiles()
      : { ok: false, code: "workspace_not_bound" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runReadProjectFileTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("read_project_file");
  const { path, offset, limit, snapshotId } = readProjectFileArgs.parse(args);
  if (snapshotId) {
    const snapRes = context.readSnapshotFile
      ? context.readSnapshotFile({
          snapshotId,
          path,
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
      : { ok: false, code: "snapshot_not_found" };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(snapRes) }],
      details: snapRes,
      isError: (snapRes as { ok?: boolean }).ok === false,
    };
  }
  const hasOpts =
    offset !== undefined || limit !== undefined || context.supportsVision !== undefined;
  const options = hasOpts
    ? {
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(context.supportsVision !== undefined ? { supportsVision: context.supportsVision } : {}),
      }
    : undefined;
  const result = context.readProjectFile
    ? context.readProjectFile(path, options)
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
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runWriteProjectFileTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("write_project_file");
  const { path, content } = writeProjectFileArgs.parse(args);
  const result = context.writeProjectFile
    ? context.writeProjectFile(path, content)
    : { ok: false, code: "workspace_not_bound" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runEditProjectFileTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("edit_project_file");
  const parsed = editProjectFileArgs.parse(args);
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
  const result = context.editProjectFile
    ? context.editProjectFile(editInput)
    : { ok: false, code: "workspace_not_bound" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runGrepProjectFilesTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("grep_project_files");
  const parsed = grepProjectFilesArgs.parse(args);
  const result = context.grepProjectFiles
    ? context.grepProjectFiles({
        pattern: parsed.pattern,
        ...(parsed.path !== undefined ? { path: parsed.path } : {}),
        ...(parsed.glob !== undefined ? { glob: parsed.glob } : {}),
        ...(parsed.caseSensitive !== undefined ? { caseSensitive: parsed.caseSensitive } : {}),
        ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
      })
    : { ok: false, code: "workspace_not_bound" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runFindProjectFilesTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("find_project_files");
  const parsed = findProjectFilesArgs.parse(args);
  const result = context.findProjectFiles
    ? context.findProjectFiles({
        ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
        ...(parsed.path !== undefined ? { path: parsed.path } : {}),
        ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
      })
    : { ok: false, code: "workspace_not_bound" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

export async function runProjectScriptTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("run_project_script");
  const parsed = runProjectScriptArgs.parse(args);
  if (!context.runProjectScript) {
    const result = { ok: false, code: "workspace_not_bound" };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result) }],
      details: result,
      isError: true,
    };
  }
  context.onExecStart?.();
  try {
    const result = await context.runProjectScript({
      command: parsed.command,
      ...(parsed.args ? { args: parsed.args } : {}),
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(context.executionRootDir ? { executionRootDir: context.executionRootDir } : {}),
      ...(context.readonlyMounts ? { readonlyMounts: context.readonlyMounts } : {}),
    });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result) }],
      details: result,
      isError: (result as { ok?: boolean }).ok === false,
    };
  } finally {
    context.onExecEnd?.();
  }
}

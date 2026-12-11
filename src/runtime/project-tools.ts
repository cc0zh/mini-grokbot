import { z } from "zod";
import {
  type ToolHandlerMap,
  taskLifecycleModeSchema,
  taskTodoSchema,
} from "../contracts/index.js";

const listProjectFilesArgs = z.strictObject({});

const readProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const writeProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
  content: z.string(),
});

const editProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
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
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
});

const updateTaskProgressArgs = z.strictObject({
  stage: z.string().trim().min(1).max(60).optional(),
  bounce: z.boolean().optional(),
  note: z.string().trim().min(1).max(300).optional(),
  todos: z.array(taskTodoSchema).max(32).optional(),
  lifecycleMode: taskLifecycleModeSchema.optional(),
});

export const PROJECT_TOOL_SCHEMAS = {
  listProjectFiles: z.toJSONSchema(listProjectFilesArgs, { io: "input" }),
  readProjectFile: z.toJSONSchema(readProjectFileArgs, { io: "input" }),
  writeProjectFile: z.toJSONSchema(writeProjectFileArgs, { io: "input" }),
  editProjectFile: z.toJSONSchema(editProjectFileArgs, { io: "input" }),
  grepProjectFiles: z.toJSONSchema(grepProjectFilesArgs, { io: "input" }),
  findProjectFiles: z.toJSONSchema(findProjectFilesArgs, { io: "input" }),
  runProjectScript: z.toJSONSchema(runProjectScriptArgs, { io: "input" }),
  updateTaskProgress: z.toJSONSchema(updateTaskProgressArgs, { io: "input" }),
};

export const PROJECT_TOOL_PARSERS = {
  listProjectFiles: (args: unknown) => listProjectFilesArgs.parse(args),
  readProjectFile: (args: unknown) => readProjectFileArgs.parse(args),
  writeProjectFile: (args: unknown) => writeProjectFileArgs.parse(args),
  editProjectFile: (args: unknown) => editProjectFileArgs.parse(args),
  grepProjectFiles: (args: unknown) => grepProjectFilesArgs.parse(args),
  findProjectFiles: (args: unknown) => findProjectFilesArgs.parse(args),
  runProjectScript: (args: unknown) => runProjectScriptArgs.parse(args),
  updateTaskProgress: (args: unknown) => updateTaskProgressArgs.parse(args),
};

export interface ProjectToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  executionRootDir?: string | null;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  listProjectFiles?(): unknown;
  readProjectFile?(path: string, options?: { offset?: number; limit?: number }): unknown;
  writeProjectFile?(path: string, content: string): unknown;
  editProjectFile?(input: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
  }): unknown;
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
    timeoutMs?: number;
    executionRootDir?: string | null;
  }): Promise<unknown> | unknown;
  updateTaskProgress?(input: z.infer<typeof updateTaskProgressArgs>): unknown;
  onExecStart?(): void;
  onExecEnd?(): void;
}

export async function runListProjectFilesTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("list_project_files");
  listProjectFilesArgs.parse(args);
  const result = context.listProjectFiles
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
  const { path, offset, limit } = readProjectFileArgs.parse(args);
  const options =
    offset !== undefined || limit !== undefined
      ? { ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) }
      : undefined;
  const result = context.readProjectFile
    ? context.readProjectFile(path, options)
    : { ok: false, code: "workspace_not_bound" };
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
  const result = context.editProjectFile
    ? context.editProjectFile({
        path: parsed.path,
        oldText: parsed.oldText,
        newText: parsed.newText,
        ...(parsed.replaceAll !== undefined ? { replaceAll: parsed.replaceAll } : {}),
      })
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
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(context.executionRootDir ? { executionRootDir: context.executionRootDir } : {}),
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

export async function runUpdateTaskProgressTool(context: ProjectToolRuntimeContext, args: unknown) {
  await context.beforeToolExecution?.("update_task_progress");
  const parsed = updateTaskProgressArgs.parse(args);
  const fn = context.toolHandlers?.update_task_progress ?? context.updateTaskProgress;
  const result = fn ? await fn(parsed) : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

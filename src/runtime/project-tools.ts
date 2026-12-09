import { z } from "zod";
import { taskLifecycleModeSchema, taskTodoSchema } from "../contracts/index.js";

export const listProjectFilesArgs = z.strictObject({});

export const readProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
});

export const writeProjectFileArgs = z.strictObject({
  path: z.string().trim().min(1),
  content: z.string(),
});

export const runProjectScriptArgs = z.strictObject({
  command: z.string().trim().min(1).max(500),
  args: z.array(z.string().max(500)).max(24).optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
});

export const updateTaskProgressArgs = z.strictObject({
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
  runProjectScript: z.toJSONSchema(runProjectScriptArgs, { io: "input" }),
  updateTaskProgress: z.toJSONSchema(updateTaskProgressArgs, { io: "input" }),
};

export interface ProjectToolRuntimeContext {
  beforeToolExecution?: (toolName: string) => Promise<void>;
  listProjectFiles?(): unknown;
  readProjectFile?(path: string): unknown;
  writeProjectFile?(path: string, content: string): unknown;
  runProjectScript?(input: {
    command: string;
    args?: string[];
    timeoutMs?: number;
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
  const { path } = readProjectFileArgs.parse(args);
  const result = context.readProjectFile
    ? context.readProjectFile(path)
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
  const result = context.updateTaskProgress
    ? context.updateTaskProgress(parsed)
    : { ok: false, code: "unavailable" };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: (result as { ok?: boolean }).ok === false,
  };
}

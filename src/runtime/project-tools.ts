import { MAX_PROJECT_FILE_EDITS, TOOL_PARAM_SCHEMAS } from "../contracts/tool-handler-ports.js";
import type { EditProjectFileInput } from "../contracts/workspace-edit-types.js";
import type { CowReadonlyMount } from "../contracts/workspace-schemas.js";

export { MAX_PROJECT_FILE_EDITS };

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
  const { snapshotId } = TOOL_PARAM_SCHEMAS.list_project_files.parse(args ?? {});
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
  const { path, offset, limit, snapshotId } = TOOL_PARAM_SCHEMAS.read_project_file.parse(args);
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
  const { path, content } = TOOL_PARAM_SCHEMAS.write_project_file.parse(args);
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
  const parsed = TOOL_PARAM_SCHEMAS.edit_project_file.parse(args);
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
  const parsed = TOOL_PARAM_SCHEMAS.grep_project_files.parse(args);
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
  const parsed = TOOL_PARAM_SCHEMAS.find_project_files.parse(args);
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
  const parsed = TOOL_PARAM_SCHEMAS.run_project_script.parse(args);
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

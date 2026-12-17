import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type WorkflowPresetId,
  type WorkflowPresetSource,
  workflowPresetIdSchema,
} from "../../shared/workflow-protocol.js";
import { workflowBuiltinPresetIdSchema } from "./workflow-types.js";

const WORKFLOW_FILE_EXTS = [".yaml", ".yml", ".json"] as const;

export type ExternalWorkflowPresetFile =
  | {
      readonly presetSource: "project" | "global";
      readonly filePath: string;
      readonly rawText: string;
    }
  | {
      readonly presetSource: "project" | "global";
      readonly filePath: string;
      readonly readError: string;
    };

export function resolveGlobalWorkflowsDir(
  overrideDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = overrideDir?.trim() || env.DESK_GLOBAL_WORKFLOWS_DIR?.trim();
  return custom || path.join(os.homedir(), ".grokbot", "workflows");
}

function findPresetFileInDir(dir: string | null, presetId: WorkflowPresetId): string | null {
  if (!dir || !existsSync(dir)) return null;
  for (const ext of WORKFLOW_FILE_EXTS) {
    const candidate = path.join(dir, `${presetId}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function readCandidatePresetFile(
  filePath: string,
  presetSource: "project" | "global",
): ExternalWorkflowPresetFile {
  try {
    return {
      presetSource,
      filePath,
      rawText: readFileSync(filePath, "utf8"),
    };
  } catch (error) {
    return {
      presetSource,
      filePath,
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

export function readExternalWorkflowPresetFile(options: {
  readonly presetId: string;
  readonly workspacePath?: string | null;
  readonly globalWorkflowsDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): ExternalWorkflowPresetFile | null {
  const idCheck = workflowPresetIdSchema.safeParse(options.presetId);
  if (!idCheck.success) return null;
  const presetId = idCheck.data;

  const projectDir = options.workspacePath
    ? path.join(options.workspacePath, ".grokbot", "workflows")
    : null;
  const projectFile = findPresetFileInDir(projectDir, presetId);
  if (projectFile) {
    return readCandidatePresetFile(projectFile, "project");
  }

  const globalDir = resolveGlobalWorkflowsDir(options.globalWorkflowsDir, options.env);
  const globalFile = findPresetFileInDir(globalDir, presetId);
  if (globalFile) {
    return readCandidatePresetFile(globalFile, "global");
  }

  return null;
}

export function listAvailableWorkflowPresetIds(options?: {
  readonly workspacePath?: string | null;
  readonly globalWorkflowsDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Array<{ presetId: WorkflowPresetId; presetSource: WorkflowPresetSource }> {
  const seen = new Map<WorkflowPresetId, WorkflowPresetSource>();
  const scanDir = (dir: string | null, source: "project" | "global") => {
    if (!dir || !existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      const ext = WORKFLOW_FILE_EXTS.find((e) => entry.endsWith(e));
      if (!ext) continue;
      const slug = entry.slice(0, -ext.length);
      const parsed = workflowPresetIdSchema.safeParse(slug);
      if (parsed.success && !seen.has(parsed.data)) {
        seen.set(parsed.data, source);
      }
    }
  };
  scanDir(
    options?.workspacePath ? path.join(options.workspacePath, ".grokbot", "workflows") : null,
    "project",
  );
  scanDir(resolveGlobalWorkflowsDir(options?.globalWorkflowsDir, options?.env), "global");
  for (const id of workflowBuiltinPresetIdSchema.options) {
    if (!seen.has(id)) seen.set(id, "builtin");
  }
  return [...seen.entries()].map(([presetId, presetSource]) => ({
    presetId,
    presetSource,
  }));
}

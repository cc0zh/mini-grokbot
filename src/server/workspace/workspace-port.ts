import type { CowReadonlyMount } from "../../shared/workspace-schemas.js";
import type { EditProjectFileInput } from "./workspace-edit-types.js";

export interface WorkspaceToolHooks {
  listProjectFiles(topicId: string, workspacePath: string | null): unknown;
  readProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    options?: { offset?: number; limit?: number; supportsVision?: boolean },
  ): unknown;
  writeProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    content: string,
  ): unknown;
  editProjectFile?(
    topicId: string,
    workspacePath: string | null,
    input: EditProjectFileInput,
  ): unknown;
  grepProjectFiles?(
    topicId: string,
    workspacePath: string | null,
    input: {
      pattern: string;
      path?: string;
      glob?: string;
      caseSensitive?: boolean;
      maxResults?: number;
    },
  ): unknown;
  findProjectFiles?(
    topicId: string,
    workspacePath: string | null,
    input: { pattern?: string; path?: string; maxResults?: number },
  ): unknown;
  runProjectScript(
    workspacePath: string | null,
    input: {
      command: string;
      args?: string[];
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      executionRootDir?: string | null;
      readonlyMounts?: readonly CowReadonlyMount[];
      maxConcurrentExecs?: number;
      activatedGlobalSkillDirs?: readonly string[];
    },
  ): Promise<unknown> | unknown;
}

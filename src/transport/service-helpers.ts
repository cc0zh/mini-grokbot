import { existsSync } from "node:fs";
import type { z } from "zod";
import type { AttachmentCasPort } from "../contracts/attachment-port.js";
import type { Topic } from "../contracts/domain.js";
import type { httpEndpoints } from "../contracts/http.js";
import type { ScheduleExternalProbePort } from "../contracts/schedule-probe-port.js";
import type { EditProjectFileInput } from "../contracts/workspace-edit-types.js";
import type { CowReadonlyMount } from "../contracts/workspace-schemas.js";
import { runProjectScript, spawnSafeChild } from "../runtime/project-exec.js";
import {
  createHttpScheduleExternalProbe,
  type HttpScheduleExternalProbeOptions,
} from "../runtime/schedule-external-probe.js";
import { browseLocalDirectories } from "../state/workspace-browse.js";
import { resolveVerifiedCowSandboxMounts } from "../state/workspace-cow-sandbox.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../state/workspace-query.js";
import { readProjectFileWithVision } from "./attachment-routes.js";

const canRoundTripText = (text: string | undefined): boolean =>
  text === undefined || (!text.includes("\0") && !/\p{Surrogate}/u.test(text));

export const canRoundTripJson = (value: unknown): boolean => {
  if (typeof value === "string") return canRoundTripText(value);
  if (Array.isArray(value)) return value.every(canRoundTripJson);
  if (value && typeof value === "object") return Object.values(value).every(canRoundTripJson);
  return true;
};

export type RoundTripJsonParseResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly reason: "invalid_request" | "precheck_rejected";
    };

export async function parseRoundTripJsonBody<S extends z.ZodTypeAny>(
  req: { json(): Promise<unknown> },
  schema: S,
  options?: {
    readonly fallbackOnMalformedJson?: unknown;
    readonly rejectRaw?: (rawJson: unknown) => boolean;
  },
): Promise<RoundTripJsonParseResult<z.output<S>>> {
  const rawJson = await req.json().catch(() => options?.fallbackOnMalformedJson);
  if (options?.rejectRaw?.(rawJson)) {
    return { ok: false, reason: "precheck_rejected" };
  }
  if (!canRoundTripJson(rawJson)) {
    return { ok: false, reason: "invalid_request" };
  }
  const parsed = schema.safeParse(rawJson);
  if (!parsed.success || parsed.data === null || !canRoundTripJson(parsed.data)) {
    return { ok: false, reason: "invalid_request" };
  }
  return { ok: true, data: parsed.data };
}

export type ParseRoundTripJsonBodyFn = typeof parseRoundTripJsonBody;

export function resolveConfiguredExternalProbe(
  env: NodeJS.ProcessEnv,
  externalProbe?: ScheduleExternalProbePort,
  externalProbeOptions?: HttpScheduleExternalProbeOptions,
): ScheduleExternalProbePort | undefined {
  if (externalProbe) return externalProbe;
  if (externalProbeOptions) return createHttpScheduleExternalProbe(externalProbeOptions);
  const rawUrls = env.DESK_SCHEDULE_PROBE_URLS?.trim() ?? "";
  const enabledByEnv = env.DESK_ENABLE_HTTP_EXTERNAL_PROBE?.trim() === "1";
  if (!rawUrls && !enabledByEnv) return undefined;
  const urls = rawUrls
    ? rawUrls
        .split(/[\s,]+/)
        .map((u) => u.trim())
        .filter(Boolean)
    : undefined;
  const parsedTimeout = Number.parseInt(env.DESK_SCHEDULE_PROBE_TIMEOUT_MS?.trim() ?? "", 10);
  return createHttpScheduleExternalProbe({
    ...(urls?.length ? { urls } : {}),
    ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? { timeoutMs: parsedTimeout } : {}),
  });
}

function openInOsApp(absPath: string): void {
  if (process.platform === "win32") {
    spawnSafeChild("cmd", ["/c", "start", "", absPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  spawnSafeChild(cmd, [absPath], { detached: true, stdio: "ignore" }).unref();
}

export function createWorkspaceHooks(env: NodeJS.ProcessEnv, attachmentCas?: AttachmentCasPort) {
  return {
    listProjectFiles: (_topicId: string, wp: string | null) =>
      isBoundWorkspaceDir(wp)
        ? { ok: true, entries: listWorkspaceTree(wp) }
        : { ok: false, code: "workspace_not_bound" },
    readProjectFile: (
      topicId: string,
      wp: string | null,
      relPath: string,
      options?: { offset?: number; limit?: number; supportsVision?: boolean },
    ) =>
      readProjectFileWithVision({
        topicId,
        wp,
        relPath,
        env,
        attachmentCas,
        options,
      }),
    writeProjectFile: (_topicId: string, wp: string | null, relPath: string, content: string) =>
      wp ? writeWorkspaceFile(wp, relPath, content) : { ok: false, code: "workspace_not_bound" },
    editProjectFile: (_topicId: string, wp: string | null, input: EditProjectFileInput) =>
      wp ? editWorkspaceFile(wp, input.path, input) : { ok: false, code: "workspace_not_bound" },
    grepProjectFiles: (
      _topicId: string,
      wp: string | null,
      input: {
        pattern: string;
        path?: string;
        glob?: string;
        caseSensitive?: boolean;
        maxResults?: number;
      },
    ) => (wp ? grepWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" }),
    findProjectFiles: (
      _topicId: string,
      wp: string | null,
      input: { pattern?: string; path?: string; maxResults?: number },
    ) => (wp ? findWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" }),
    runProjectScript: async (
      wp: string | null,
      input: {
        command: string;
        args?: string[];
        cwd?: string;
        timeoutMs?: number;
        signal?: AbortSignal;
        executionRootDir?: string | null;
        readonlyMounts?: readonly CowReadonlyMount[];
        activatedGlobalSkillDirs?: readonly string[];
      },
    ) => {
      const execRoot =
        input.executionRootDir && input.executionRootDir.length > 0 ? input.executionRootDir : wp;
      const readonlyMounts = input.readonlyMounts ?? resolveVerifiedCowSandboxMounts(execRoot, wp);
      const result = await runProjectScript({
        rootDir: execRoot,
        ...(readonlyMounts.length > 0 ? { readonlyMounts } : {}),
        command: input.command,
        ...(input.args ? { args: input.args } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.activatedGlobalSkillDirs
          ? { activatedGlobalSkillDirs: input.activatedGlobalSkillDirs }
          : {}),
        env,
      });
      if (execRoot && isBoundWorkspaceDir(execRoot) && result.code !== "workspace_not_bound") {
        const postExecTreeSha256 = computeManifestTreeSha256(scanWorkspaceManifest(execRoot));
        return { ...result, postExecTreeSha256 };
      }
      return result;
    },
  };
}

type DeskActionBody = z.infer<typeof httpEndpoints.deskAction.request.body>;
type ActionReply =
  | { status: 200; body: unknown }
  | { status: 400 | 403 | 404 | 409; body: { error: { code: string } } };

type StatusDataOrCode<
  S extends 400 | 403 | 404 | 409 = 400 | 403 | 404 | 409,
  C extends string = string,
> = { readonly status: 200; readonly data: unknown } | { readonly status: S; readonly code: C };

type ActionPayload<A extends DeskActionBody["action"]> = Omit<
  Extract<DeskActionBody, { action: A }>,
  "action"
>;

export interface DeskActionCoordinatorPort {
  getTopicById(topicId: string): Topic | null;
  updateTaskMeta(
    taskId: string,
    patch: Omit<ActionPayload<"update_task_meta">, "taskId">,
  ): StatusDataOrCode;
  rewindCheckpoint(
    checkpointId: string,
    options?: Omit<ActionPayload<"rewind_checkpoint">, "checkpointId">,
  ): StatusDataOrCode;
  listWorkflows(topicId: string): StatusDataOrCode<404, "topic_not_found">;
  getSnapshotFileDiff(input: {
    topicId: string;
    snapshotId: string;
    path: string;
    against?: "base" | "live";
  }):
    | { readonly ok: true; readonly diff: unknown }
    | { readonly ok: false; readonly status: 400 | 403 | 404; readonly code: string };
  forkCheckpoint(input: ActionPayload<"fork_checkpoint">): StatusDataOrCode;
  promoteFork(input: ActionPayload<"promote_fork">): StatusDataOrCode;
  discardFork(input: ActionPayload<"discard_fork">): StatusDataOrCode;
  dispatchWorkflow(input: ActionPayload<"dispatch_workflow">): StatusDataOrCode;
  promoteWorkflowBranch(input: ActionPayload<"promote_workflow_branch">): StatusDataOrCode;
  resumeWorkflow(input: ActionPayload<"resume_workflow">): StatusDataOrCode;
  cancelWorkflow(input: ActionPayload<"cancel_workflow">): StatusDataOrCode;
  stopWorker(
    workerId: string,
    options?: { allowPreemptHuman?: boolean },
  ):
    | { readonly status: 200; readonly workerSession: unknown }
    | { readonly status: 400 | 403 | 404 | 409; readonly code: string };
  dismissCoworker(
    workerId: string,
  ):
    | { readonly status: 200; readonly workerSession: unknown }
    | { readonly status: 400 | 403 | 404 | 409; readonly code: string };
  handoffSession(threadId: string, reason?: string): StatusDataOrCode;
  resolveAttentionItem(
    attentionId: string,
    decision: ActionPayload<"resolve_attention">["decision"],
    note?: string,
  ): StatusDataOrCode;
  openMemoryMirror(
    input: ActionPayload<"open_memory_mirror">,
  ):
    | { readonly status: 200; readonly absPath: string; readonly content: string }
    | { readonly status: 404; readonly code: string };
}

function handleOpenWorkspaceAction(
  desk: DeskActionCoordinatorPort,
  env: NodeJS.ProcessEnv,
  act: Extract<DeskActionBody, { action: "open_workspace" }>,
): ActionReply {
  const topic = desk.getTopicById(act.topicId);
  if (!topic) return { status: 404, body: { error: { code: "topic_not_found" } } };
  const safe = resolveSafeWorkspacePath(topic.workspacePath, act.path);
  if (!safe.ok) {
    const status =
      safe.code === "desk_meta_forbidden" ? 403 : safe.code === "workspace_not_bound" ? 404 : 400;
    const code = safe.code === "path_outside_root" ? "invalid_request" : safe.code;
    return { status, body: { error: { code } } };
  }
  if (!existsSync(safe.absPath)) {
    return { status: 404, body: { error: { code: "file_not_found" } } };
  }
  if (env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(safe.absPath);
  return { status: 200, body: { opened: true, path: safe.relPath } };
}

function handleDeskTaskAndRewindAction(
  desk: DeskActionCoordinatorPort,
  act: Extract<DeskActionBody, { action: "update_task_meta" | "rewind_checkpoint" }>,
): ActionReply {
  if (act.action === "update_task_meta") {
    const res = desk.updateTaskMeta(act.taskId, {
      ...(act.stage !== undefined ? { stage: act.stage } : {}),
      ...(act.bounce !== undefined ? { bounce: act.bounce } : {}),
      ...(act.todos !== undefined ? { todos: act.todos } : {}),
      ...(act.lifecycleMode !== undefined ? { lifecycleMode: act.lifecycleMode } : {}),
    });
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  const res = desk.rewindCheckpoint(act.checkpointId, {
    ...(act.note !== undefined ? { note: act.note } : {}),
    ...(act.mode !== undefined ? { mode: act.mode } : {}),
    ...(act.dryRun !== undefined ? { dryRun: act.dryRun } : {}),
    ...(act.revertMemoryIds !== undefined ? { revertMemoryIds: act.revertMemoryIds } : {}),
  });
  return res.status === 200
    ? { status: 200, body: res.data }
    : { status: res.status, body: { error: { code: res.code } } };
}

export function resolveWorkflowsProjectView(
  desk: DeskActionCoordinatorPort,
  topicId: string,
): { status: 200; body: unknown } | { status: 404; body: { error: { code: "topic_not_found" } } } {
  const res = desk.listWorkflows(topicId);
  return res.status === 200
    ? { status: 200, body: res.data }
    : { status: 404, body: { error: { code: res.code } } };
}

export function resolveSnapshotDiffProjectView(
  desk: DeskActionCoordinatorPort,
  topicId: string,
  snapshotId: string | undefined,
  relPath: string | undefined,
  against?: string | undefined,
): { status: 200; body: unknown } | { status: 400 | 403 | 404; body: { error: { code: string } } } {
  const trimmedSnap = (snapshotId ?? "").trim();
  if (!trimmedSnap) return { status: 400, body: { error: { code: "invalid_request" } } };
  if (against !== undefined && against !== "base" && against !== "live") {
    return { status: 400, body: { error: { code: "invalid_request" } } };
  }
  const res = desk.getSnapshotFileDiff({
    topicId,
    snapshotId: trimmedSnap,
    path: relPath ?? "",
    ...(against === "base" || against === "live" ? { against } : {}),
  });
  return res.ok
    ? { status: 200, body: res.diff }
    : { status: res.status, body: { error: { code: res.code } } };
}

function handleCheckpointForkAction(
  desk: DeskActionCoordinatorPort,
  act: Extract<DeskActionBody, { action: "fork_checkpoint" | "promote_fork" | "discard_fork" }>,
): ActionReply {
  if (act.action === "fork_checkpoint") {
    const res = desk.forkCheckpoint({
      checkpointId: act.checkpointId,
      ...(act.name !== undefined ? { name: act.name } : {}),
      ...(act.prompt !== undefined ? { prompt: act.prompt } : {}),
      ...(act.agentType !== undefined ? { agentType: act.agentType } : {}),
    });
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  if (act.action === "promote_fork") {
    const res = desk.promoteFork({
      workerId: act.workerId,
      ...(act.note !== undefined ? { note: act.note } : {}),
      ...(act.strategy !== undefined ? { strategy: act.strategy } : {}),
    });
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  const res = desk.discardFork({ workerId: act.workerId });
  return res.status === 200
    ? { status: 200, body: res.data }
    : { status: res.status, body: { error: { code: res.code } } };
}

function handleWorkflowAction(
  desk: DeskActionCoordinatorPort,
  act: Extract<
    DeskActionBody,
    {
      action:
        | "dispatch_workflow"
        | "promote_workflow_branch"
        | "cancel_workflow"
        | "resume_workflow";
    }
  >,
): ActionReply {
  if (act.action === "dispatch_workflow") {
    const res = desk.dispatchWorkflow({
      topicId: act.topicId,
      ...(act.baseSnapshotId !== undefined ? { baseSnapshotId: act.baseSnapshotId } : {}),
      ...(act.presetId !== undefined ? { presetId: act.presetId } : {}),
      ...(act.blueprint !== undefined ? { blueprint: act.blueprint } : {}),
      ...(act.title !== undefined ? { title: act.title } : {}),
      ...(act.prompt !== undefined ? { prompt: act.prompt } : {}),
      ...(act.verifyCommand !== undefined ? { verifyCommand: act.verifyCommand } : {}),
      ...(act.branches !== undefined ? { branches: act.branches } : {}),
      ...(act.maxBounces !== undefined ? { maxBounces: act.maxBounces } : {}),
      ...(act.args !== undefined ? { args: act.args } : {}),
    });
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  if (act.action === "promote_workflow_branch") {
    const res = desk.promoteWorkflowBranch({
      workflowRunId: act.workflowRunId,
      branchKey: act.branchKey,
      ...(act.strategy !== undefined ? { strategy: act.strategy } : {}),
    });
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  if (act.action === "resume_workflow") {
    const res = desk.resumeWorkflow({ workflowRunId: act.workflowRunId });
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  const res = desk.cancelWorkflow({ workflowRunId: act.workflowRunId });
  return res.status === 200
    ? { status: 200, body: res.data }
    : { status: res.status, body: { error: { code: res.code } } };
}

function handleWorkerSessionAction(
  desk: DeskActionCoordinatorPort,
  act: Extract<DeskActionBody, { action: "stop_worker" | "dismiss_coworker" | "handoff_session" }>,
): ActionReply {
  if (act.action === "stop_worker") {
    const res = desk.stopWorker(act.workerId, { allowPreemptHuman: true });
    return res.status === 200
      ? { status: 200, body: { workerSession: res.workerSession } }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  if (act.action === "dismiss_coworker") {
    const res = desk.dismissCoworker(act.workerId);
    return res.status === 200
      ? { status: 200, body: { workerSession: res.workerSession } }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  const res = desk.handoffSession(act.threadId, act.reason);
  return res.status === 200
    ? { status: 200, body: res.data }
    : { status: res.status, body: { error: { code: res.code } } };
}

function isWorkerSessionAction(
  act: DeskActionBody,
): act is Extract<
  DeskActionBody,
  { action: "stop_worker" | "dismiss_coworker" | "handoff_session" }
> {
  return (
    act.action === "stop_worker" ||
    act.action === "dismiss_coworker" ||
    act.action === "handoff_session"
  );
}

function isCheckpointForkAction(
  act: DeskActionBody,
): act is Extract<DeskActionBody, { action: "fork_checkpoint" | "promote_fork" | "discard_fork" }> {
  return (
    act.action === "fork_checkpoint" ||
    act.action === "promote_fork" ||
    act.action === "discard_fork"
  );
}

export function dispatchDeskAction(
  desk: DeskActionCoordinatorPort,
  env: NodeJS.ProcessEnv,
  act: DeskActionBody,
): ActionReply {
  if (act.action === "resolve_attention") {
    const res = desk.resolveAttentionItem(act.attentionId, act.decision, act.note);
    return res.status === 200
      ? { status: 200, body: res.data }
      : { status: res.status, body: { error: { code: res.code } } };
  }
  if (isWorkerSessionAction(act)) {
    return handleWorkerSessionAction(desk, act);
  }
  if (act.action === "update_task_meta" || act.action === "rewind_checkpoint") {
    return handleDeskTaskAndRewindAction(desk, act);
  }
  if (act.action === "open_workspace") {
    return handleOpenWorkspaceAction(desk, env, act);
  }
  if (act.action === "browse_directories") {
    const res = browseLocalDirectories(act.path, env, {
      ...(act.showHidden !== undefined ? { showHidden: act.showHidden } : {}),
    });
    return res.ok
      ? { status: 200, body: res.data }
      : { status: 404, body: { error: { code: res.code } } };
  }
  if (act.action === "open_memory_mirror") {
    const res = desk.openMemoryMirror({
      scope: act.scope,
      ...(act.topicId !== undefined ? { topicId: act.topicId } : {}),
      file: act.file,
      ...(act.openExternal !== undefined ? { openExternal: act.openExternal } : {}),
    });
    if (res.status === 404) return { status: 404, body: { error: { code: res.code } } };
    if (act.openExternal === true && env.DESK_OPEN_DRY_RUN !== "1") {
      openInOsApp(res.absPath);
    }
    return {
      status: 200,
      body: { opened: true, path: res.absPath, content: res.content },
    };
  }
  if (isCheckpointForkAction(act)) {
    return handleCheckpointForkAction(desk, act);
  }
  return handleWorkflowAction(desk, act);
}

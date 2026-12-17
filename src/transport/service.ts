import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  type DeskActionName,
  type DeskActionOf,
  deskActions,
  deskMemoryActions,
  deskProjectViews,
  deskScheduleActions,
  httpEndpoints,
} from "../contracts/http.js";
import type { MemoryKind, MemoryScope, MemoryStatus } from "../contracts/memory-schemas.js";
import type { ScheduleExternalProbePort } from "../contracts/schedule-probe-port.js";
import type { ExternalTapeResolver } from "../contracts/trace-schemas.js";
import {
  createTopicCapabilityRegistry,
  type TopicCapabilityRegistry,
} from "../governance/capabilities.js";
import { resolveAttentionItemOp } from "../orchestration/attention-resolution.js";
import {
  discardForkOp,
  forkCheckpointOp,
  promoteForkOp,
} from "../orchestration/checkpoint-fork-operations.js";
import { collectSessionContextData } from "../orchestration/context-snapshot.js";
import { dismissCoworkerOp, stopWorkerOp } from "../orchestration/desk-actions.js";
import { DeskCoordinator, parsePositiveIntEnv } from "../orchestration/desk-coordinator.js";
import { EventCursorResetError } from "../orchestration/desk-events.js";
import { MemoryCompactionRunner } from "../orchestration/memory-compaction-runner.js";
import {
  createMemoryOp,
  deleteMemoryOp,
  listMemoryOp,
  openMemoryMirrorOp,
  updateMemoryOp,
} from "../orchestration/memory-operations.js";
import {
  createCoworkerSessionOp,
  explainFileOp,
  getDeskSnapshotOp,
  getSessionSnapshotOp,
  getStageLoopViewOp,
  handoffSessionOp,
  listCheckpointsOp,
  rewindCheckpointOp,
  updateTaskMetaOp,
  updateTopicOp,
} from "../orchestration/project-operations.js";
import {
  createScheduleOp,
  deleteScheduleOp,
  runDueSchedulesOp,
  runScheduleWithContextOp,
  ScheduleRunner,
  updateScheduleOp,
} from "../orchestration/schedule-runner.js";
import { SkillSessionManager } from "../orchestration/skill-sessions.js";
import { getSnapshotFileDiffOp } from "../orchestration/snapshot-operations.js";
import {
  cancelWorkflowOp,
  dispatchWorkflowOp,
  listWorkflowsOp,
  promoteWorkflowBranchOp,
  resumeWorkflowOp,
} from "../orchestration/workflow-runner.js";
import { createAgentTurnDriver } from "../runtime/agent-turn-driver.js";
import { buildContextWindowTelemetry } from "../runtime/context-telemetry.js";
import {
  createHttpScheduleExternalProbe,
  type HttpScheduleExternalProbeOptions,
} from "../runtime/schedule-external-probe.js";
import { createSkillRuntime } from "../runtime/skill-loader.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "../runtime/tools/registry.js";
import type { WebCapabilityProviderOptions } from "../runtime/web-capabilities.js";
import { createAttachmentCasStore } from "../state/attachment-cas.js";
import { getMemoryStore } from "../state/memory.js";
import { getScheduleStore } from "../state/schedule-store.js";
import { getSnapshotStore } from "../state/snapshot-store.js";
import { openDatabase, type SqliteDatabase } from "../state/sqlite-executor.js";
import { resolveTraceDir } from "../state/trace-store.js";
import { getWorkflowStore } from "../state/workflow-store.js";
import { browseLocalDirectories, isSafeWorkspaceRootPath } from "../state/workspace-browse.js";
import {
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceRawFile,
  resolveSafeWorkspacePath,
} from "../state/workspace-fs.js";
import { registerAttachmentRoutes } from "./attachment-routes.js";
import { createWorkspaceHooks, openInOsApp, parseRoundTripJsonBody } from "./service-helpers.js";

export {
  createHttpScheduleExternalProbe,
  type HttpScheduleExternalProbeOptions,
  type WebCapabilityProviderOptions,
};

function resolveConfiguredExternalProbe(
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

const digest = (token: string) => createHash("sha256").update(token).digest();

type ActionReply =
  | { status: 200; body: unknown }
  | { status: 400 | 403 | 404 | 409; body: { error: { code: string } } };

const toReply = (
  res:
    | { readonly status: 200; readonly data: unknown }
    | { readonly status: 400 | 403 | 404 | 409; readonly code: string },
): ActionReply =>
  res.status === 200
    ? { status: 200, body: res.data }
    : { status: res.status, body: { error: { code: res.code } } };

export function createService({
  dbPath,
  accessToken,
  env = process.env,
  externalTape,
  traceDir,
  globalSkillsDir,
  builtinSkillsDir,
  externalProbe,
  externalProbeOptions,
  webCapabilityOptions,
  onSeedDatabase,
}: {
  dbPath: string;
  accessToken: string;
  env?: NodeJS.ProcessEnv;
  externalTape?: ExternalTapeResolver;
  traceDir?: string | null;
  globalSkillsDir?: string | null;
  builtinSkillsDir?: string | null;
  externalProbe?: ScheduleExternalProbePort;
  externalProbeOptions?: HttpScheduleExternalProbeOptions;
  webCapabilityOptions?: WebCapabilityProviderOptions;
  onSeedDatabase?: (db: SqliteDatabase) => void;
}) {
  const ep = httpEndpoints;
  if (
    !ep.deskSnapshot.request.headers.safeParse({ authorization: `Bearer ${accessToken}` }).success
  ) {
    throw new Error("ACCESS_TOKEN must be nonempty and contain no whitespace");
  }
  const key = digest(accessToken);
  const db = openDatabase(dbPath);
  if (onSeedDatabase) {
    try {
      onSeedDatabase(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }
  let desk: DeskCoordinator;
  let scheduleRunner: ScheduleRunner;
  let memoryCompactor: MemoryCompactionRunner;
  let effectiveExternalProbe: ScheduleExternalProbePort | undefined;
  let capabilityRegistry: TopicCapabilityRegistry;
  let attachments: ReturnType<typeof createAttachmentCasStore>;
  try {
    capabilityRegistry = createTopicCapabilityRegistry(
      (topicId) => desk.store.getTopicCapabilityPackIds(topicId),
      ALL_TOOL_POLICY_VIEW,
    );
    const attachmentCas = createAttachmentCasStore({ dbPath, env });
    attachments = attachmentCas;
    const workspaceHooks = createWorkspaceHooks(env, attachmentCas);
    const skillRuntime = createSkillRuntime({
      env,
      ...(globalSkillsDir !== undefined ? { globalSkillsDir } : {}),
      ...(builtinSkillsDir !== undefined ? { builtinSkillsDir } : {}),
    });
    const turnDriver = createAgentTurnDriver({
      env,
      capabilityRegistry,
      tools: ALL_DEFINED_TOOLS,
      workspaceHooks,
      attachmentCas,
      ...(externalTape ? { externalTape } : {}),
      ...(webCapabilityOptions ? { webCapabilityOptions } : {}),
    });
    const globalMemoryDir =
      env.DESK_GLOBAL_MEMORY_DIR?.trim() ||
      (dbPath === ":memory:" ? null : path.join(path.dirname(dbPath), "memory"));
    const defaultWorkspacesDir =
      env.DESK_WORKSPACES_DIR?.trim() ||
      (dbPath === ":memory:" ? null : path.join(path.dirname(dbPath), "workspaces"));
    const effectiveTraceDir = traceDir !== undefined ? traceDir : resolveTraceDir(dbPath, env);
    effectiveExternalProbe = resolveConfiguredExternalProbe(
      env,
      externalProbe,
      externalProbeOptions,
    );
    const snapshots = getSnapshotStore(db, effectiveTraceDir ?? defaultWorkspacesDir);
    const workflows = getWorkflowStore(db);
    const memory = getMemoryStore(db);
    const schedules = getScheduleStore(db);
    desk = new DeskCoordinator(
      db,
      turnDriver,
      env,
      globalMemoryDir,
      defaultWorkspacesDir,
      effectiveTraceDir,
      workspaceHooks,
      new SkillSessionManager(skillRuntime),
      attachmentCas,
      { snapshots, workflows, memory, schedules },
    );
    scheduleRunner = new ScheduleRunner({
      pollIntervalMs: parsePositiveIntEnv(env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      onTick: () => runDueSchedulesOp(desk.ctx, { externalProbe: effectiveExternalProbe }),
    });
    memoryCompactor = new MemoryCompactionRunner(
      { ...desk.ctx, workspaceHooks },
      {
        idleDebounceMs: parsePositiveIntEnv(env.DESK_MEMORY_COMPACTION_IDLE_MS) ?? 15_000,
        pollIntervalMs: parsePositiveIntEnv(env.DESK_MEMORY_COMPACTION_POLL_MS) ?? 30_000,
      },
    );
    if (env.DESK_DISABLE_SCHEDULE_RUNNER !== "1") scheduleRunner.start();
    if (env.DESK_DISABLE_MEMORY_COMPACTION !== "1") memoryCompactor.start();
  } catch (error) {
    db.close();
    throw error;
  }

  const getTopic = (topicId: string) =>
    desk.store.transaction(() => desk.store.getTopic(topicId), "BEGIN");

  const actionHandlers: { [K in DeskActionName]: (act: DeskActionOf<K>) => ActionReply } = {
    resolve_attention: (act) =>
      toReply(resolveAttentionItemOp(desk.ctx, act.attentionId, act.decision, act.note)),
    stop_worker: (act) => {
      const res = stopWorkerOp(desk.ctx, act.workerId, { allowPreemptHuman: true });
      return res.status === 200
        ? { status: 200, body: { workerSession: res.workerSession } }
        : { status: res.status, body: { error: { code: res.code } } };
    },
    dismiss_coworker: (act) => {
      const res = dismissCoworkerOp(desk.ctx, act.workerId);
      return res.status === 200
        ? { status: 200, body: { workerSession: res.workerSession } }
        : { status: res.status, body: { error: { code: res.code } } };
    },
    handoff_session: (act) => toReply(handoffSessionOp(desk.ctx, act.threadId, act.reason)),
    update_task_meta: ({ action: _, taskId, ...patch }) =>
      toReply(updateTaskMetaOp(desk.ctx, taskId, patch)),
    rewind_checkpoint: ({ action: _, checkpointId, ...opts }) =>
      toReply(rewindCheckpointOp(desk.ctx, checkpointId, opts)),
    open_workspace: (act) => {
      const topic = getTopic(act.topicId);
      if (!topic) return { status: 404, body: { error: { code: "topic_not_found" } } };
      const safe = resolveSafeWorkspacePath(topic.workspacePath, act.path);
      if (!safe.ok) {
        const status =
          safe.code === "desk_meta_forbidden"
            ? 403
            : safe.code === "workspace_not_bound"
              ? 404
              : 400;
        const code = safe.code === "path_outside_root" ? "invalid_request" : safe.code;
        return { status, body: { error: { code } } };
      }
      if (!existsSync(safe.absPath)) {
        return { status: 404, body: { error: { code: "file_not_found" } } };
      }
      if (env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(safe.absPath);
      return { status: 200, body: { opened: true, path: safe.relPath } };
    },
    browse_directories: (act) => {
      const res = browseLocalDirectories(
        act.path,
        env,
        act.showHidden !== undefined ? { showHidden: act.showHidden } : undefined,
      );
      return res.ok
        ? { status: 200, body: res.data }
        : { status: 404, body: { error: { code: res.code } } };
    },
    open_memory_mirror: ({ action: _, ...input }) => {
      const res = openMemoryMirrorOp(desk.ctx, input);
      if (res.status === 404) return { status: 404, body: { error: { code: res.code } } };
      if (input.openExternal === true && env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(res.absPath);
      return { status: 200, body: { opened: true, path: res.absPath, content: res.content } };
    },
    dispatch_workflow: ({ action: _, ...input }) => toReply(dispatchWorkflowOp(desk.ctx, input)),
    promote_workflow_branch: ({ action: _, ...input }) =>
      toReply(promoteWorkflowBranchOp(desk.ctx, input)),
    cancel_workflow: (act) =>
      toReply(cancelWorkflowOp(desk.ctx, { workflowRunId: act.workflowRunId })),
    resume_workflow: (act) =>
      toReply(resumeWorkflowOp(desk.ctx, { workflowRunId: act.workflowRunId })),
    fork_checkpoint: ({ action: _, ...input }) => toReply(forkCheckpointOp(desk.ctx, input)),
    promote_fork: ({ action: _, ...input }) => toReply(promoteForkOp(desk.ctx, input)),
    discard_fork: (act) => toReply(discardForkOp(desk.ctx, { workerId: act.workerId })),
  };

  const shutdown = new AbortController();
  const app = new Hono();
  app.onError((_error, c) =>
    c.json(ep.deskSnapshot.json[500].parse({ error: { code: "internal_error" } }), 500),
  );

  app.use("/api/v1/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const headers = ep.deskSnapshot.request.headers.safeParse(c.req.header());
    if (!headers.success || !timingSafeEqual(key, digest(headers.data.authorization.slice(7)))) {
      return c.json(ep.deskSnapshot.json[401].parse({ error: { code: "unauthorized" } }), 401);
    }
    await next();
  });

  app.get(ep.deskSnapshot.path, (c) =>
    c.json(
      ep.deskSnapshot.json[200].parse(
        getDeskSnapshotOp(
          desk.ctx,
          desk.store.transaction(() => getScheduleStore(desk.store).list(), "BEGIN"),
        ),
      ),
      200,
    ),
  );

  app.get(ep.deskEvents.path, (c) => {
    const headers = ep.deskEvents.request.headers.safeParse(c.req.header());
    if (!headers.success) {
      return c.json(
        ep.deskEvents.json[400].parse({ error: { code: "invalid_event_cursor" } }),
        400,
      );
    }
    const lastEventId = headers.data["last-event-id"];
    const match = lastEventId?.match(/^(?:([^:]+):)?(\d+)$/);
    if (lastEventId !== undefined && !match) {
      return c.json(
        ep.deskEvents.json[400].parse({ error: { code: "invalid_event_cursor" } }),
        400,
      );
    }
    const epoch = match?.[1];
    const cursor = match ? Number(match[2]) : 0;
    if (!Number.isSafeInteger(cursor) || !desk.events.accepts(epoch, cursor)) {
      return c.json(ep.deskEvents.json[409].parse({ error: { code: "event_cursor_reset" } }), 409);
    }
    const response = streamSSE(c, async (stream) => {
      const disconnected = new AbortController();
      stream.onAbort(() => disconnected.abort());
      const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
      await stream.write(": connected\n\n");
      try {
        for await (const frame of desk.events.follow(cursor, signal, {
          strictCursor: epoch !== undefined,
        })) {
          if (frame) {
            await stream.writeSSE({
              id: `${desk.events.eventEpoch}:${frame.id}`,
              event: frame.event,
              data: JSON.stringify(frame.data),
            });
          } else {
            await stream.write(": keepalive\n\n");
          }
        }
      } catch (err) {
        if (err instanceof EventCursorResetError) {
          await stream.write(": event_cursor_reset\n\n");
          return;
        }
        throw err;
      }
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  });

  app.post(ep.createTopic.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.createTopic.request.body);
    if (
      !body.ok ||
      (body.data.workspacePath?.trim() && !isSafeWorkspaceRootPath(body.data.workspacePath))
    ) {
      return c.json(ep.createTopic.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    return c.json(ep.createTopic.json[201].parse(desk.createTopic(body.data)), 201);
  });

  app.patch(ep.updateTopic.path, async (c) => {
    const params = ep.updateTopic.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(ep.updateTopic.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const body = await parseRoundTripJsonBody(c.req, ep.updateTopic.request.body);
    if (
      !body.ok ||
      (typeof body.data.workspacePath === "string" &&
        body.data.workspacePath.trim() &&
        !isSafeWorkspaceRootPath(body.data.workspacePath))
    ) {
      return c.json(ep.updateTopic.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const res = updateTopicOp(desk.ctx, params.data.topicId, body.data);
    return res.status === 200
      ? c.json(ep.updateTopic.json[200].parse(res.data), 200)
      : c.json(ep.updateTopic.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.get(ep.deskProjectView.path, (c) => {
    const params = ep.deskProjectView.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskProjectView.json[404].parse({ error: { code: "topic_not_found" } }),
        404,
      );
    }
    const topicId = params.data.topicId;
    const view = c.req.query("view") ?? "tree";
    if (view === "tree") {
      const topic = getTopic(topicId);
      if (!topic) {
        return c.json(
          ep.deskProjectView.json[404].parse({ error: { code: "topic_not_found" } }),
          404,
        );
      }
      const entries = topic.workspacePath ? listWorkspaceTree(topic.workspacePath) : [];
      return c.json(
        deskProjectViews.tree.parse({ workspacePath: topic.workspacePath, entries }),
        200,
      );
    }
    if (view === "checkpoints") {
      const res = listCheckpointsOp(desk.ctx, topicId);
      return res.status === 200
        ? c.json(deskProjectViews.checkpoints.parse(res.data), 200)
        : c.json(ep.deskProjectView.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (view === "stage-loop") {
      const res = getStageLoopViewOp(desk.ctx, topicId);
      return res.status === 200
        ? c.json(deskProjectViews["stage-loop"].parse(res.data), 200)
        : c.json(ep.deskProjectView.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (view === "explain") {
      const res = explainFileOp(desk.ctx, topicId, c.req.query("path") ?? "");
      return res.status === 200
        ? c.json(deskProjectViews.explain.parse(res.data), 200)
        : c.json(
            ep.deskProjectView.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    if (view === "workflows") {
      const res = listWorkflowsOp(desk.ctx, topicId);
      return res.status === 200
        ? c.json(deskProjectViews.workflows.parse(res.data), 200)
        : c.json(ep.deskProjectView.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (view === "snapshot-diff") {
      const snapshotId = (c.req.query("snapshotId") ?? "").trim();
      const against = c.req.query("against");
      if (!snapshotId || (against !== undefined && against !== "base" && against !== "live")) {
        return c.json(
          ep.deskProjectView.json[400].parse({ error: { code: "invalid_request" } }),
          400,
        );
      }
      const res = getSnapshotFileDiffOp(desk.ctx, {
        topicId,
        snapshotId,
        path: c.req.query("path") ?? "",
        ...(against ? { against } : {}),
      });
      return res.ok
        ? c.json(deskProjectViews["snapshot-diff"].parse(res.diff), 200)
        : c.json(
            ep.deskProjectView.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    return c.json(ep.deskProjectView.json[400].parse({ error: { code: "invalid_request" } }), 400);
  });

  app.get(ep.deskWorkspaceFile.path, (c) => {
    const params = ep.deskWorkspaceFile.request.params.safeParse(c.req.param());
    const topic = params.success ? getTopic(params.data.topicId) : null;
    if (!topic) {
      return c.json(
        ep.deskWorkspaceFile.json[404].parse({ error: { code: "topic_not_found" } }),
        404,
      );
    }
    if (!topic.workspacePath) {
      return c.json(
        ep.deskWorkspaceFile.json[404].parse({ error: { code: "workspace_not_bound" } }),
        404,
      );
    }
    const relPath = c.req.query("path") ?? "";
    if (c.req.query("raw") === "1") {
      const raw = readWorkspaceRawFile(topic.workspacePath, relPath);
      if (!raw.ok) {
        const st =
          raw.code === "desk_meta_forbidden" ? 403 : raw.code === "invalid_path" ? 400 : 404;
        return c.json(ep.deskWorkspaceFile.json[st].parse({ error: { code: raw.code } }), st);
      }
      return new Response(new Uint8Array(raw.bytes), {
        status: 200,
        headers: { "Content-Type": raw.contentType, "Cache-Control": "no-store" },
      });
    }
    const res = previewWorkspaceFile(topic.workspacePath, topic.id, relPath);
    if (!res.ok) {
      const st = res.code === "desk_meta_forbidden" ? 403 : res.code === "invalid_path" ? 400 : 404;
      return c.json(ep.deskWorkspaceFile.json[st].parse({ error: { code: res.code } }), st);
    }
    return c.json(
      ep.deskWorkspaceFile.json[200].parse({
        workspacePath: topic.workspacePath,
        preview: res.preview,
      }),
      200,
    );
  });

  app.post(ep.deskCreateSession.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskCreateSession.request.body, {
      fallbackOnMalformedJson: {},
    });
    if (!body.ok) {
      return c.json(
        ep.deskCreateSession.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = createCoworkerSessionOp(desk.ctx, body.data);
    if (res.status === 201) return c.json(ep.deskCreateSession.json[201].parse(res.data), 201);
    return res.status === 409
      ? c.json(ep.deskCreateSession.json[409].parse({ error: { code: res.code } }), 409)
      : c.json(ep.deskCreateSession.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.get(ep.deskSession.path, (c) => {
    const params = ep.deskSession.request.params.safeParse(c.req.param());
    const snap = params.success ? getSessionSnapshotOp(desk.ctx, params.data.threadId) : null;
    if (!snap || !params.success) {
      return c.json(ep.deskSession.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const preferredTopicId = c.req.query("topicId")?.trim() || undefined;
    const includePeers = c.req.query("peers") !== "0";
    const collected = collectSessionContextData(
      desk.store,
      env,
      params.data.threadId,
      preferredTopicId,
      { includePeers, memory: desk.ctx.memory },
    );
    const contextTelemetry = collected
      ? buildContextWindowTelemetry({
          collected,
          env,
          capabilityRegistry,
          tools: ALL_DEFINED_TOOLS,
        })
      : undefined;
    return c.json(
      ep.deskSession.json[200].parse({
        ...snap,
        ...(contextTelemetry ? { contextTelemetry } : {}),
      }),
      200,
    );
  });

  registerAttachmentRoutes(app, attachments, parseRoundTripJsonBody);

  app.post(ep.deskSendMessage.path, async (c) => {
    const params = ep.deskSendMessage.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskSendMessage.json[404].parse({ error: { code: "thread_not_found" } }),
        404,
      );
    }
    const body = await parseRoundTripJsonBody(c.req, ep.deskSendMessage.request.body);
    if (!body.ok) {
      return c.json(
        ep.deskSendMessage.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = await desk.sendMessage(params.data.threadId, body.data);
    return res.status === 200
      ? c.json(ep.deskSendMessage.json[200].parse(res.data), 200)
      : c.json(
          ep.deskSendMessage.json[res.status].parse({ error: { code: res.code } }),
          res.status,
        );
  });

  app.post(ep.deskAction.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskAction.request.body);
    if (!body.ok) {
      return c.json(ep.deskAction.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const act = body.data;
    const handler = actionHandlers[act.action] as (input: typeof act) => ActionReply;
    const reply = handler(act);
    return reply.status === 200
      ? c.json(deskActions[act.action].responseSchema.parse(reply.body), 200)
      : c.json(ep.deskAction.json[reply.status].parse(reply.body), reply.status);
  });

  app.get(ep.deskListMemory.path, (c) => {
    const scope = c.req.query("scope") as MemoryScope | "all" | undefined;
    const topicId = c.req.query("topicId")?.trim() || undefined;
    const kind = c.req.query("kind") as MemoryKind | "all" | undefined;
    const status = c.req.query("status") as MemoryStatus | "all" | undefined;
    const q = c.req.query("q")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : undefined;
    const data = listMemoryOp(desk.ctx, {
      ...(scope === "global" || scope === "topic" || scope === "all" ? { scope } : {}),
      ...(topicId ? { topicId } : {}),
      ...(kind === "rule" || kind === "experience" || kind === "all" ? { kind } : {}),
      ...(status === "active" || status === "superseded" || status === "all" ? { status } : {}),
      ...(q ? { q } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return c.json(ep.deskListMemory.json[200].parse(data), 200);
  });

  app.post(ep.deskMutateMemory.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskMutateMemory.request.body);
    if (!body.ok) {
      return c.json(
        ep.deskMutateMemory.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const act = body.data;
    if (act.action === "create") {
      const { action: _, ...rest } = act;
      const res = createMemoryOp(desk.ctx, rest);
      return res.status === 201
        ? c.json(deskMemoryActions.create.responseSchema.parse(res.data), 201)
        : c.json(ep.deskMutateMemory.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (act.action === "update") {
      const { action: _, memoryId, ...patch } = act;
      const res = updateMemoryOp(desk.ctx, memoryId, patch);
      return res.status === 200
        ? c.json(deskMemoryActions.update.responseSchema.parse(res.data), 200)
        : c.json(ep.deskMutateMemory.json[404].parse({ error: { code: res.code } }), 404);
    }
    const res = deleteMemoryOp(desk.ctx, act.memoryId);
    return res.status === 200
      ? c.json(deskMemoryActions.delete.responseSchema.parse(res.data), 200)
      : c.json(ep.deskMutateMemory.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.get(ep.deskListSchedules.path, (c) => {
    const topicId = c.req.query("topicId") || undefined;
    const schedules = desk.store.transaction(
      () => getScheduleStore(desk.store).list(topicId),
      "BEGIN",
    );
    return c.json(ep.deskListSchedules.json[200].parse({ schedules }), 200);
  });

  app.post(ep.deskMutateSchedule.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskMutateSchedule.request.body);
    if (!body.ok) {
      return c.json(
        ep.deskMutateSchedule.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const act = body.data;
    const emit = (
      reason: Parameters<typeof desk.ctx.emitUpdate>[0],
      refs: Parameters<typeof desk.ctx.emitUpdate>[1],
    ) => desk.ctx.emitUpdate(reason, refs);
    if (act.action === "create") {
      const { action: _, ...rest } = act;
      const res = createScheduleOp(desk.store, emit, rest);
      return res.status === 201
        ? c.json(deskScheduleActions.create.responseSchema.parse(res.data), 201)
        : c.json(
            ep.deskMutateSchedule.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    if (act.action === "pause" || act.action === "resume") {
      const res = updateScheduleOp(desk.store, emit, act.scheduleId, act.action);
      return res.status === 200
        ? c.json(deskScheduleActions[act.action].responseSchema.parse(res.data), 200)
        : c.json(
            ep.deskMutateSchedule.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    if (act.action === "delete") {
      const res = deleteScheduleOp(desk.store, emit, act.scheduleId);
      return res.status === 200
        ? c.json(deskScheduleActions.delete.responseSchema.parse(res.data), 200)
        : c.json(ep.deskMutateSchedule.json[404].parse({ error: { code: res.code } }), 404);
    }
    const res = await runScheduleWithContextOp(desk.ctx, act.scheduleId, {
      ...(act.digestInput !== undefined ? { digestInput: act.digestInput } : {}),
      externalProbe: effectiveExternalProbe,
    });
    return res.status === 200
      ? c.json(deskScheduleActions.run.responseSchema.parse(res.data), 200)
      : c.json(ep.deskMutateSchedule.json[404].parse({ error: { code: res.code } }), 404);
  });

  return {
    app,
    desk,
    close() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      try {
        scheduleRunner.stop();
        memoryCompactor.stop();
        desk.stop();
      } finally {
        db.close();
      }
    },
  };
}

import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { Hono } from "hono";
import {
  type DeskActionName,
  type DeskActionOf,
  deskActions,
  deskMemoryActions,
  httpEndpoints,
} from "../../shared/http.js";
import { createAttachmentCasStore } from "../infra/attachment-cas.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import { type ExternalTapeResolver, resolveTraceDir, TraceStore } from "../infra/trace-store.js";
import { getMemoryStore } from "../memory/memory.js";
import { MemoryCompactionRunner } from "../memory/memory-compaction-runner.js";
import {
  createMemoryOp,
  deleteMemoryOp,
  listMemoryOp,
  openMemoryMirrorOp,
  updateMemoryOp,
} from "../memory/memory-operations.js";
import {
  createHttpScheduleExternalProbe,
  type HttpScheduleExternalProbeOptions,
  type ScheduleExternalProbePort,
} from "../schedule/schedule-external-probe.js";
import {
  runDueSchedulesOp,
  runScheduleWithContextOp,
  ScheduleRunner,
} from "../schedule/schedule-runner.js";
import { getScheduleStore } from "../schedule/schedule-store.js";
import { createAgentTurnDriver, createWorkspaceHooks } from "../session/session-driver.js";
import { sessionEnvironment } from "../session/session-policies.js";
import { createSessionRuntime } from "../session/session-runtime.js";
import { SkillSessionManager } from "../session/session-skills.js";
import { createSessionStore } from "../session/session-store.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "../tools/registry.js";
import { createTopicCapabilityRegistry } from "../tools/tool-core.js";
import type { WebCapabilityProviderOptions } from "../tools/web-tools.js";
import {
  cancelWorkflowOp,
  dispatchWorkflowOp,
  promoteWorkflowBranchOp,
  resumeWorkflowOp,
} from "../workflow/workflow-runner.js";
import { getWorkflowStore } from "../workflow/workflow-store.js";
import {
  discardForkOp,
  forkCheckpointOp,
  promoteForkOp,
} from "../workspace/checkpoint-fork-operations.js";
import { browseLocalDirectories, isSafeWorkspaceRootPath } from "../workspace/workspace-browse.js";
import { getWorkspaceEngine, rewindCheckpointOp } from "../workspace/workspace-engine.js";
import {
  openInOsApp,
  openWorkspaceAction,
  parseRoundTripJsonBody,
  registerAttachmentRoutes,
  registerDeskEventStreamRoute,
  registerWorkspaceViewRoutes,
} from "./attachment-routes.js";
import { buildContextWindowTelemetry } from "./context-telemetry.js";

const digest = (s: string) => createHash("sha256").update(s).digest();
const errPayload = (code: string) => ({ error: { code } });
const isValidWsPath = (p?: string | null) => !p?.trim() || isSafeWorkspaceRootPath(p);
const pickAllowed = <T extends string>(v: string | undefined, list: readonly T[]): T | undefined =>
  v !== undefined && (list as readonly string[]).includes(v) ? (v as T) : undefined;

function resolveConfiguredExternalProbe(
  env: NodeJS.ProcessEnv,
  externalProbe?: ScheduleExternalProbePort,
  externalProbeOptions?: HttpScheduleExternalProbeOptions,
): ScheduleExternalProbePort | undefined {
  if (externalProbe) return externalProbe;
  if (externalProbeOptions) return createHttpScheduleExternalProbe(externalProbeOptions);
  const rawUrls = env.DESK_SCHEDULE_PROBE_URLS?.trim() ?? "";
  if (!rawUrls && env.DESK_ENABLE_HTTP_EXTERNAL_PROBE?.trim() !== "1") return undefined;
  const urls = rawUrls ? rawUrls.split(/[\s,]+/).filter(Boolean) : undefined;
  const timeoutMs = parsePositiveIntEnv(env.DESK_SCHEDULE_PROBE_TIMEOUT_MS);
  return createHttpScheduleExternalProbe({
    ...(urls?.length ? { urls } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

type ActionReply =
  | { status: 200; body: unknown }
  | { status: 400 | 403 | 404 | 409; body: { error: { code: string; errors?: unknown } } };

function toReply(
  res:
    | { status: 200; data: unknown }
    | { status: 400 | 403 | 404 | 409; code: string; errors?: unknown },
): ActionReply {
  if (res.status === 200) return { status: 200, body: res.data };
  const extra = "errors" in res && res.errors ? { errors: res.errors } : {};
  return { status: res.status, body: { error: { code: res.code, ...extra } } };
}

const workerReply = (
  res: { status: 200; workerSession: unknown } | { status: 404 | 409; code: string },
): ActionReply =>
  res.status === 200
    ? { status: 200, body: { workerSession: res.workerSession } }
    : { status: res.status, body: errPayload(res.code) };

type CreateServiceOptions = {
  dbPath: string;
  accessToken: string;
  env?: NodeJS.ProcessEnv;
  traceDir?: string | null;
  externalTape?: ExternalTapeResolver;
  globalSkillsDir?: string | null;
  builtinSkillsDir?: string | null;
  externalProbe?: ScheduleExternalProbePort;
  externalProbeOptions?: HttpScheduleExternalProbeOptions;
  webCapabilityOptions?: WebCapabilityProviderOptions;
  onSeedDatabase?: (db: SqliteDatabase) => void;
};

export function createService(opts: CreateServiceOptions) {
  const { dbPath, accessToken, env = process.env } = opts;
  const ep = httpEndpoints;
  if (
    !ep.deskSnapshot.request.headers.safeParse({ authorization: `Bearer ${accessToken}` }).success
  ) {
    throw new Error("ACCESS_TOKEN must be nonempty and contain no whitespace");
  }
  const key = digest(accessToken);
  const db = openDatabase(dbPath);
  const shutdown = new AbortController();

  try {
    opts.onSeedDatabase?.(db);
    const cleanEnv = sessionEnvironment(env);
    const events = new DeskEventBus();
    const { emitUpdate } = events;
    const liveHandles = new LiveHandleRegistry();
    const baseDir = dbPath === ":memory:" ? null : path.dirname(dbPath);
    const globalMemoryDir =
      env.DESK_GLOBAL_MEMORY_DIR?.trim() || (baseDir ? path.join(baseDir, "memory") : null);
    const defaultWorkspacesDir =
      env.DESK_WORKSPACES_DIR?.trim() || (baseDir ? path.join(baseDir, "workspaces") : null);
    const effectiveTraceDir =
      opts.traceDir !== undefined ? opts.traceDir : resolveTraceDir(dbPath, env);
    const effectiveExternalProbe = resolveConfiguredExternalProbe(
      env,
      opts.externalProbe,
      opts.externalProbeOptions,
    );

    const store = createSessionStore(db, effectiveTraceDir ?? null, env);
    const workspace = getWorkspaceEngine(db, effectiveTraceDir ?? defaultWorkspacesDir);
    const { snapshots } = workspace;
    const workflows = getWorkflowStore(db);
    const memory = getMemoryStore(db);
    const schedules = getScheduleStore(db);
    const skillSessions = new SkillSessionManager({
      env,
      ...(opts.globalSkillsDir !== undefined ? { globalSkillsDir: opts.globalSkillsDir } : {}),
      ...(opts.builtinSkillsDir !== undefined ? { builtinSkillsDir: opts.builtinSkillsDir } : {}),
    });
    const capabilityRegistry = createTopicCapabilityRegistry(
      store.getTopicCapabilityPackIds.bind(store),
      ALL_TOOL_POLICY_VIEW,
    );
    const attachments = createAttachmentCasStore({ dbPath, env });
    const workspaceHooks = createWorkspaceHooks(env, attachments);
    const turnDriver = createAgentTurnDriver({
      env,
      capabilityRegistry,
      tools: ALL_DEFINED_TOOLS,
      workspaceHooks,
      attachmentCas: attachments,
      ...(opts.externalTape ? { externalTape: opts.externalTape } : {}),
      ...(opts.webCapabilityOptions ? { webCapabilityOptions: opts.webCapabilityOptions } : {}),
    });

    const desk = createSessionRuntime({
      store,
      events,
      liveHandles,
      driver: turnDriver,
      env,
      globalMemoryDir,
      defaultWorkspacesDir,
      ...(effectiveTraceDir ? { traces: new TraceStore(effectiveTraceDir, env, accessToken) } : {}),
      workspace,
      snapshots,
      workflows,
      memory,
      schedules,
      skillSessions,
      hasAttachment: attachments.has.bind(attachments),
      workspaceHooks,
      isClosed: () => shutdown.signal.aborted,
    });

    const { drainMailbox, runGuarded, spawnDelegatedTurn, isClosed } = desk;
    const workflowExec = {
      store,
      workflows,
      snapshots,
      emitUpdate,
      drainMailbox,
      env: cleanEnv,
      runGuarded,
      spawnDelegatedTurn,
      isClosed,
      skillSessions,
      workspaceHooks,
    };
    const scheduleExec = { ...workflowExec, schedules, memory };
    const memWriter = { store, memory, globalMemoryDir, emitUpdate };
    const lifecycleDeps = { store, liveHandles, skillSessions, snapshots, emitUpdate };

    const scheduleRunner = new ScheduleRunner({
      pollIntervalMs: parsePositiveIntEnv(env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      onTick: () =>
        runDueSchedulesOp(scheduleExec, {
          externalProbe: effectiveExternalProbe,
          signal: shutdown.signal,
        }),
    });
    const memoryCompactor = new MemoryCompactionRunner(
      {
        store,
        events,
        workflows: { listSummariesByTopic: workflows.listSummariesByTopic.bind(workflows) },
        env: cleanEnv,
        globalMemoryDir,
        memory,
        readProjectFile: workspaceHooks.readProjectFile.bind(workspaceHooks),
        isClosed,
        emitUpdate,
        runGuarded,
        driver: turnDriver,
      },
      {
        idleDebounceMs: parsePositiveIntEnv(env.DESK_MEMORY_COMPACTION_IDLE_MS) ?? 15_000,
        pollIntervalMs: parsePositiveIntEnv(env.DESK_MEMORY_COMPACTION_POLL_MS) ?? 30_000,
      },
    );
    if (env.DESK_DISABLE_SCHEDULE_RUNNER !== "1") scheduleRunner.start();
    if (env.DESK_DISABLE_MEMORY_COMPACTION !== "1") memoryCompactor.start();

    const actionHandlers: { [K in DeskActionName]: (act: DeskActionOf<K>) => ActionReply } = {
      resolve_attention: ({ action: _, ...input }) => toReply(desk.resolveAttentionItem(input)),
      stop_worker: (act) =>
        workerReply(desk.stopWorker({ workerId: act.workerId, allowPreemptHuman: true })),
      dismiss_coworker: ({ action: _, ...input }) => workerReply(desk.dismissCoworker(input)),
      handoff_session: ({ action: _, ...input }) => toReply(desk.handoffSession(input)),
      update_task_meta: ({ action: _, taskId, ...patch }) =>
        toReply(desk.updateTaskMeta({ taskId, patch })),
      rewind_checkpoint: ({ action: _, checkpointId, ...rewindOpts }) =>
        toReply(
          rewindCheckpointOp(
            { ...lifecycleDeps, workflows, memory, globalMemoryDir, isClosed, drainMailbox },
            checkpointId,
            rewindOpts,
          ),
        ),
      open_workspace: (act) => openWorkspaceAction(store, env, act),
      browse_directories: ({ path: dirPath, showHidden }) => {
        const res = browseLocalDirectories(
          dirPath,
          env,
          showHidden !== undefined ? { showHidden } : undefined,
        );
        return res.ok
          ? { status: 200, body: res.data }
          : { status: 404, body: errPayload(res.code) };
      },
      open_memory_mirror: ({ action: _, ...input }) => {
        const res = openMemoryMirrorOp({ store, memory, globalMemoryDir }, input);
        if (res.status === 404) return { status: 404, body: errPayload(res.code) };
        if (input.openExternal === true && env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(res.absPath);
        return { status: 200, body: { opened: true, path: res.absPath, content: res.content } };
      },
      dispatch_workflow: ({ action: _, ...input }) =>
        toReply(dispatchWorkflowOp(workflowExec, input)),
      promote_workflow_branch: ({ action: _, ...input }) =>
        toReply(promoteWorkflowBranchOp(workflowExec, input)),
      cancel_workflow: ({ action: _, ...input }) =>
        toReply(cancelWorkflowOp({ ...lifecycleDeps, workflows }, input)),
      resume_workflow: ({ action: _, ...input }) => toReply(resumeWorkflowOp(workflowExec, input)),
      fork_checkpoint: ({ action: _, ...input }) =>
        toReply(
          forkCheckpointOp(
            { store, snapshots, env: cleanEnv, emitUpdate, runGuarded, spawnDelegatedTurn },
            input,
          ),
        ),
      promote_fork: ({ action: _, ...input }) =>
        toReply(promoteForkOp({ store, memory, snapshots, isClosed, emitUpdate }, input)),
      discard_fork: ({ action: _, ...input }) => toReply(discardForkOp(lifecycleDeps, input)),
    };

    const app = new Hono();
    app.onError((_error, c) =>
      c.json(ep.deskSnapshot.json[500].parse(errPayload("internal_error")), 500),
    );

    app.use("/api/v1/*", async (c, next) => {
      c.header("Cache-Control", "no-store");
      const headers = ep.deskSnapshot.request.headers.safeParse(c.req.header());
      if (!headers.success || !timingSafeEqual(key, digest(headers.data.authorization.slice(7)))) {
        return c.json(ep.deskSnapshot.json[401].parse(errPayload("unauthorized")), 401);
      }
      await next();
    });

    app.get(ep.deskSnapshot.path, (c) =>
      c.json(ep.deskSnapshot.json[200].parse(desk.getDeskSnapshot()), 200),
    );

    registerDeskEventStreamRoute(app, events, shutdown.signal);

    app.post(ep.createTopic.path, async (c) => {
      const body = await parseRoundTripJsonBody(c.req, ep.createTopic.request.body);
      if (!body.ok || !isValidWsPath(body.data.workspacePath)) {
        return c.json(ep.createTopic.json[400].parse(errPayload("invalid_request")), 400);
      }
      return c.json(ep.createTopic.json[201].parse(desk.createTopic(body.data)), 201);
    });

    app.patch(ep.updateTopic.path, async (c) => {
      const params = ep.updateTopic.request.params.safeParse(c.req.param());
      if (!params.success)
        return c.json(ep.updateTopic.json[404].parse(errPayload("topic_not_found")), 404);
      const body = await parseRoundTripJsonBody(c.req, ep.updateTopic.request.body);
      if (!body.ok || !isValidWsPath(body.data.workspacePath)) {
        return c.json(ep.updateTopic.json[400].parse(errPayload("invalid_request")), 400);
      }
      const res = desk.updateTopic({ topicId: params.data.topicId, patch: body.data });
      return res.status === 200
        ? c.json(ep.updateTopic.json[200].parse(res.data), 200)
        : c.json(ep.updateTopic.json[404].parse(errPayload(res.code)), 404);
    });

    registerWorkspaceViewRoutes(app, {
      store,
      workflows,
      snapshots,
      getStageLoopView: desk.getStageLoopView,
    });
    registerAttachmentRoutes(app, attachments, parseRoundTripJsonBody);

    app.post(ep.deskCreateSession.path, async (c) => {
      const body = await parseRoundTripJsonBody(c.req, ep.deskCreateSession.request.body, {
        fallbackOnMalformedJson: {},
      });
      if (!body.ok)
        return c.json(ep.deskCreateSession.json[400].parse(errPayload("invalid_request")), 400);
      const res = desk.createCoworkerSession(body.data);
      return res.status === 201
        ? c.json(ep.deskCreateSession.json[201].parse(res.data), 201)
        : c.json(ep.deskCreateSession.json[res.status].parse(errPayload(res.code)), res.status);
    });

    app.get(ep.deskSession.path, (c) => {
      const params = ep.deskSession.request.params.safeParse(c.req.param());
      const snap = params.success ? desk.getSessionSnapshot(params.data.threadId) : null;
      if (!snap || !params.success)
        return c.json(ep.deskSession.json[404].parse(errPayload("thread_not_found")), 404);
      const collected = desk.collectSessionContext({
        threadId: params.data.threadId,
        preferredTopicId: c.req.query("topicId")?.trim() || undefined,
        includePeers: c.req.query("peers") !== "0",
      });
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

    app.post(ep.deskSendMessage.path, async (c) => {
      const params = ep.deskSendMessage.request.params.safeParse(c.req.param());
      if (!params.success)
        return c.json(ep.deskSendMessage.json[404].parse(errPayload("thread_not_found")), 404);
      const body = await parseRoundTripJsonBody(c.req, ep.deskSendMessage.request.body);
      if (!body.ok)
        return c.json(ep.deskSendMessage.json[400].parse(errPayload("invalid_request")), 400);
      const res = await desk.sendMessage(params.data.threadId, body.data);
      return res.status === 200
        ? c.json(ep.deskSendMessage.json[200].parse(res.data), 200)
        : c.json(ep.deskSendMessage.json[res.status].parse(errPayload(res.code)), res.status);
    });

    app.post(ep.deskAction.path, async (c) => {
      const body = await parseRoundTripJsonBody(c.req, ep.deskAction.request.body);
      if (!body.ok)
        return c.json(ep.deskAction.json[400].parse(errPayload("invalid_request")), 400);
      const act = body.data;
      const reply = (actionHandlers[act.action] as (input: typeof act) => ActionReply)(act);
      return reply.status === 200
        ? c.json(deskActions[act.action].responseSchema.parse(reply.body), 200)
        : c.json(ep.deskAction.json[reply.status].parse(reply.body), reply.status);
    });

    app.get(ep.deskListMemory.path, (c) => {
      const scope = pickAllowed(c.req.query("scope"), ["global", "topic", "all"] as const);
      const kind = pickAllowed(c.req.query("kind"), ["rule", "experience", "all"] as const);
      const status = pickAllowed(c.req.query("status"), ["active", "superseded", "all"] as const);
      const topicId = c.req.query("topicId")?.trim() || undefined;
      const q = c.req.query("q")?.trim() || undefined;
      const limit = parsePositiveIntEnv(c.req.query("limit"));
      const data = listMemoryOp(
        { store, memory },
        {
          ...(scope ? { scope } : {}),
          ...(topicId ? { topicId } : {}),
          ...(kind ? { kind } : {}),
          ...(status ? { status } : {}),
          ...(q ? { q } : {}),
          ...(limit !== undefined ? { limit: Math.min(200, limit) } : {}),
        },
      );
      return c.json(ep.deskListMemory.json[200].parse(data), 200);
    });

    app.post(ep.deskMutateMemory.path, async (c) => {
      const body = await parseRoundTripJsonBody(c.req, ep.deskMutateMemory.request.body);
      if (!body.ok)
        return c.json(ep.deskMutateMemory.json[400].parse(errPayload("invalid_request")), 400);
      const act = body.data;
      if (act.action === "create") {
        const { action: _, ...rest } = act;
        const res = createMemoryOp(memWriter, rest);
        return res.status === 201
          ? c.json(deskMemoryActions.create.responseSchema.parse(res.data), 201)
          : c.json(ep.deskMutateMemory.json[404].parse(errPayload(res.code)), 404);
      }
      let res: ReturnType<typeof updateMemoryOp> | ReturnType<typeof deleteMemoryOp>;
      if (act.action === "update") {
        const { action: _, memoryId, ...patch } = act;
        res = updateMemoryOp(memWriter, memoryId, patch);
      } else {
        res = deleteMemoryOp(memWriter, act.memoryId);
      }
      return res.status === 200
        ? c.json(deskMemoryActions[act.action].responseSchema.parse(res.data), 200)
        : c.json(ep.deskMutateMemory.json[404].parse(errPayload(res.code)), 404);
    });

    app.get(ep.deskListSchedules.path, (c) =>
      c.json(
        ep.deskListSchedules.json[200].parse({
          schedules: schedules.list(c.req.query("topicId") || undefined),
        }),
        200,
      ),
    );

    app.post(ep.deskMutateSchedule.path, async (c) => {
      const body = await parseRoundTripJsonBody(c.req, ep.deskMutateSchedule.request.body);
      if (!body.ok)
        return c.json(ep.deskMutateSchedule.json[400].parse(errPayload("invalid_request")), 400);
      const act = body.data;
      if (act.action !== "run") {
        const res = schedules.change({ store, emitUpdate }, act);
        return "code" in res
          ? c.json(ep.deskMutateSchedule.json[res.status].parse(errPayload(res.code)), res.status)
          : c.json(
              ep.deskMutateSchedule.actions[act.action].responseSchema.parse(res.data),
              res.status,
            );
      }
      const res = await runScheduleWithContextOp(scheduleExec, act.scheduleId, {
        ...(act.digestInput !== undefined ? { digestInput: act.digestInput } : {}),
        externalProbe: effectiveExternalProbe,
        signal: shutdown.signal,
      });
      return res.status === 200
        ? c.json(ep.deskMutateSchedule.actions.run.responseSchema.parse(res.data), 200)
        : c.json(ep.deskMutateSchedule.json[404].parse(errPayload(res.code)), 404);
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
          desk.shutdown();
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

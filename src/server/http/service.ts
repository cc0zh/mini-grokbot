import { createHash, timingSafeEqual } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import {
  type ActionEndpoint,
  type ActionMap,
  type ActionRequest,
  type DeskViewName,
  type DeskViewParams,
  type DeskViewResult,
  deskGetRoutes,
  deskProjectViews,
  deskViews,
  hasKey,
  httpEndpoints,
  type ScheduleChange,
} from "../../shared/http.js";
import { createAttachmentCasStore } from "../infra/attachment-cas.js";
import { DeskEventBus } from "../infra/desk-events.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import type { Clock } from "../infra/timers.js";
import {
  type ExternalTapeResolver,
  resolveTraceDir,
  TraceStore,
  type TurnTraceBundle,
} from "../infra/trace-store.js";
import type { WebFetchFn } from "../infra/web-fetch-guard.js";
import { getMemoryStore } from "../memory/memory.js";
import { createMemoryCompactionRunner } from "../memory/memory-compaction.js";
import {
  type HttpScheduleProbeOptions,
  resolveConfiguredScheduleProbe,
  type ScheduleProbeFn,
} from "../schedule/schedule-probes.js";
import { getScheduleStore } from "../schedule/schedule-runner.js";
import { SessionCompaction } from "../session/session-compaction.js";
import { createAgentTurnDriver } from "../session/session-driver.js";
import { SkillSessionManager } from "../session/session-skills.js";
import { createSessionStore } from "../session/session-store.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "../tools/registry.js";
import { createTopicCapabilityRegistry } from "../tools/tool-core.js";
import type { WebCapabilityProviderOptions } from "../tools/web-tools.js";
import { getWorkflowStore } from "../workflow/workflow-store.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import {
  browseLocalDirectories,
  isSafeWorkspaceRootPath,
  listWorkspaceTree,
} from "../workspace/workspace-fs.js";
import {
  openInOsApp,
  openWorkspaceAction,
  parseRoundTripJsonBody,
  registerAttachmentRoutes,
  registerDeskEventStreamRoute,
  workspaceFile,
} from "./attachment-routes.js";
import { buildContextWindowTelemetry } from "./context-telemetry.js";
import { createDeskRuntime } from "./desk-runtime.js";

const serviceCreated = channel("mini-grokbot.service.created");
const digest = (s: string) => createHash("sha256").update(s).digest();
const errPayload = (code: string) => ({ error: { code } });
const ok = <T>(data: T) => ({ status: 200, data }) as const;
const isValidWsPath = (p?: string | null) => !p?.trim() || isSafeWorkspaceRootPath(p);

type ViewHandlers = {
  [V in DeskViewName]: (
    params: DeskViewParams[V],
    c: Context,
  ) =>
    | { status: 200; data: DeskViewResult[V] }
    | { status: 400 | 403 | 404; code: string }
    | (V extends "deskWorkspaceFile" ? Response : never);
};

function registerViews(app: Hono, handlers: ViewHandlers) {
  function send<V extends DeskViewName>(c: Context, name: V) {
    const endpoint = deskViews[name];
    const params = endpoint.request.params.safeParse({
      ...c.req.query(),
      ...c.req.param(),
    });
    if (!params.success) return c.json(errPayload("invalid_request"), 400);
    const result = handlers[name](params.data, c);
    if (result instanceof Response) return result;
    if (result.status === 200) return c.json(endpoint.json[200].parse(result.data), 200);
    const error = endpoint.json[result.status];
    if (!error) throw new Error("Unexpected view error");
    return c.json(error.parse(errPayload(result.code)), result.status);
  }
  for (const name in deskGetRoutes) {
    if (hasKey(deskGetRoutes, name)) app.get(deskGetRoutes[name].path, (c) => send(c, name));
  }
  app.get(deskProjectViews.tree.path, (c) => {
    const name = c.req.query("view") ?? "tree";
    return hasKey(deskProjectViews, name)
      ? send(c, name)
      : c.json(errPayload("invalid_request"), 400);
  });
}

type ActionErrors = typeof httpEndpoints.deskAction.json;
type ActionReply =
  | { status: 200 | 201; data: unknown }
  | {
      [S in 400 | 403 | 404 | 409]: { status: S; code: z.output<ActionErrors[S]>["error"]["code"] };
    }[400 | 403 | 404 | 409];

function registerActions<M extends ActionMap>(
  app: Hono,
  endpoint: ActionEndpoint<M>,
  handlers: {
    [A in keyof M]: (
      payload: Omit<ActionRequest<M, A>, "action">,
      command: ActionRequest<M, A>,
    ) => ActionReply | Promise<ActionReply>;
  },
) {
  app.post(endpoint.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, endpoint.request.body);
    if (!body.ok) return c.json(errPayload("invalid_request"), 400);
    const { action, ...payload } = body.data;
    const result = await handlers[action](payload, body.data);
    if ("code" in result) return c.json(errPayload(result.code), result.status);
    return c.json(endpoint.response(action).parse(result.data), result.status);
  });
}

const workerReply = (
  res: ReturnType<ReturnType<typeof createDeskRuntime>["desk"]["stopWorker"]>,
): ActionReply =>
  res.status === 200 ? { status: 200, data: { workerSession: res.workerSession } } : res;

type CreateServiceOptions = {
  clock?: Clock;
  llmFetch?: WebFetchFn;
  retryRandom?: () => number;
  dbPath: string;
  accessToken: string;
  env?: NodeJS.ProcessEnv;
  traceDir?: string | null;
  onTrace?: (bundle: TurnTraceBundle) => void;
  externalTape?: ExternalTapeResolver;
  globalSkillsDir?: string | null;
  builtinSkillsDir?: string | null;
  externalProbe?: ScheduleProbeFn;
  externalProbeOptions?: HttpScheduleProbeOptions;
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
    const events = new DeskEventBus();
    const { emitUpdate } = events;
    const baseDir = dbPath === ":memory:" ? null : path.dirname(dbPath);
    const globalMemoryDir =
      env.DESK_GLOBAL_MEMORY_DIR?.trim() || (baseDir ? path.join(baseDir, "memory") : null);
    const defaultWorkspacesDir =
      env.DESK_WORKSPACES_DIR?.trim() || (baseDir ? path.join(baseDir, "workspaces") : null);
    const effectiveTraceDir =
      opts.traceDir !== undefined ? opts.traceDir : resolveTraceDir(dbPath, env);
    const effectiveExternalProbe = resolveConfiguredScheduleProbe(
      env,
      opts.externalProbe,
      opts.externalProbeOptions,
    );

    const store = createSessionStore(db, effectiveTraceDir ?? null, env, opts.clock);
    const snapshots = getSnapshotStore(db, effectiveTraceDir ?? defaultWorkspacesDir);
    const workflows = getWorkflowStore(db);
    const memory = getMemoryStore(db);
    const schedules = getScheduleStore(db, opts.clock?.nowMs);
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
    const compaction = new SessionCompaction(store, emitUpdate, opts.clock);
    const turnDriver = createAgentTurnDriver({
      compaction,
      clock: opts.clock,
      llmFetch: opts.llmFetch,
      retryRandom: opts.retryRandom,
      env,
      capabilityRegistry,
      tools: ALL_DEFINED_TOOLS,
      attachmentCas: attachments,
      ...(opts.externalTape ? { externalTape: opts.externalTape } : {}),
      ...(opts.webCapabilityOptions ? { webCapabilityOptions: opts.webCapabilityOptions } : {}),
    });

    const { desk, workflowRunner, scheduleRunner } = createDeskRuntime({
      clock: opts.clock,
      store,
      events,
      driver: turnDriver,
      env,
      globalMemoryDir,
      defaultWorkspacesDir,
      traces:
        effectiveTraceDir || opts.onTrace
          ? new TraceStore(effectiveTraceDir, env, accessToken, opts.onTrace)
          : undefined,
      snapshots,
      workflows,
      externalProbe: effectiveExternalProbe,
      signal: shutdown.signal,
      memory,
      schedules,
      skillSessions,
      hasAttachment: attachments.has.bind(attachments),
      isClosed: () => shutdown.signal.aborted,
    });

    const { runGuarded, isClosed } = desk;
    const memDeps = { store, globalMemoryDir, emitUpdate };

    const memoryCompactor = createMemoryCompactionRunner(
      {
        store,
        events,
        otherInferenceRunning: () => compaction.generatingCheckpoint || workflows.hasRunning(),
        globalMemoryDir,
        memory,
        isClosed,
        runGuarded,
        driver: turnDriver,
      },
      {
        clock: opts.clock,
        idleMs: parsePositiveIntEnv(env.DESK_MEMORY_IDLE_MS),
      },
    );
    compaction.observeGeneration(memoryCompactor.notifyInferenceChange);
    if (env.DESK_DISABLE_SCHEDULE_RUNNER !== "1") scheduleRunner.start();
    if (env.DESK_DISABLE_MEMORY_COMPACTION !== "1") memoryCompactor.start();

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

    registerViews(app, {
      deskSnapshot: () => ok(desk.getDeskSnapshot()),
      deskSession: ({ threadId, topicId, peers }) => {
        const snap = desk.getSessionSnapshot(threadId);
        if (!snap) return { status: 404, code: "thread_not_found" };
        const collected = desk.collectSessionContext({
          threadId,
          preferredTopicId: topicId,
          includePeers: peers !== "0",
        });
        const contextTelemetry = collected
          ? buildContextWindowTelemetry({
              collected,
              compaction,
              attachmentCas: attachments,
              env,
              capabilityRegistry,
              tools: ALL_DEFINED_TOOLS,
            })
          : undefined;
        return ok(contextTelemetry ? { ...snap, contextTelemetry } : snap);
      },
      deskListMemory: ({ scope, topicId, kind, status, q, limit }) => {
        const count = parsePositiveIntEnv(limit);
        return ok(
          memory.queryDeskList({
            ...(scope ? { scope } : {}),
            ...(topicId ? { topicId } : {}),
            ...(kind ? { kind } : {}),
            ...(status ? { status } : {}),
            ...(q ? { q } : {}),
            ...(count !== undefined ? { limit: Math.min(200, count) } : {}),
          }),
        );
      },
      deskListSchedules: ({ topicId }) => ok({ schedules: schedules.list(topicId || undefined) }),
      deskWorkspaceFile: ({ topicId, path }, c) =>
        workspaceFile(store, topicId, path, c.req.query("raw") === "1"),
      tree: ({ topicId }) => {
        const topic = store.transaction(() => store.getTopic(topicId), "BEGIN");
        if (!topic) return { status: 404, code: "topic_not_found" };
        const { workspacePath } = topic;
        const entries = workspacePath ? listWorkspaceTree(workspacePath) : [];
        return ok({ workspacePath, entries });
      },
      checkpoints: ({ topicId }) => desk.listCheckpoints(topicId),
      "stage-loop": ({ topicId }) => desk.getStageLoopView(topicId),
      explain: ({ topicId, path }) => desk.explainFile(topicId, path),
      workflows: ({ topicId }) => workflows.queryTopicSummaries(topicId),
      "snapshot-diff": (input) => {
        const res = desk.getSnapshotFileDiff(input);
        return res.ok ? ok(res.diff) : res;
      },
    });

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

    registerActions(app, ep.deskAction, {
      consolidate_memory: async ({ force }) => {
        const result = await memoryCompactor.runConsolidationNow({ force });
        const batches = [...result.lint, ...result.afterLint];
        return {
          status: 200,
          data: {
            status: result.status,
            lint: result.lint.length,
            afterLint: result.afterLint.length,
            created: batches.reduce((n, b) => n + (b.executed ? b.createdItems.length : 0), 0),
            deadLetters: batches.filter(
              (b) => !b.executed && b.reason === "poison_pill_dead_lettered",
            ).length,
          },
        };
      },
      resolve_attention: desk.resolveAttentionItem,
      stop_worker: ({ workerId }) =>
        workerReply(desk.stopWorker({ workerId, allowPreemptHuman: true })),
      dismiss_coworker: (input) => workerReply(desk.dismissCoworker(input)),
      handoff_session: desk.handoffSession,
      reset_session_context: desk.resetSessionContext,
      rewind_session: desk.rewindSession,
      update_task_meta: ({ taskId, ...patch }) => desk.updateTaskMeta({ taskId, patch }),
      rewind_checkpoint: ({ checkpointId, ...rewindOpts }) =>
        desk.rewindCheckpoint(checkpointId, rewindOpts),
      open_workspace: (act) => openWorkspaceAction(store, env, act),
      browse_directories: ({ path: dirPath, showHidden }) => {
        const res = browseLocalDirectories(
          dirPath,
          env,
          showHidden !== undefined ? { showHidden } : undefined,
        );
        return res.ok ? { status: 200, data: res.data } : { status: 404, code: res.code };
      },
      open_memory_mirror: (input) => {
        const res = memory.openMirror({ store, globalMemoryDir }, input);
        if (res.status === 404) return res;
        if (input.openExternal === true && env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(res.absPath);
        return { status: 200, data: { opened: true, path: res.absPath, content: res.content } };
      },
      dispatch_workflow: workflowRunner.dispatch,
      promote_workflow_branch: workflowRunner.promoteBranch,
      cancel_workflow: workflowRunner.cancel,
      resume_workflow: workflowRunner.resume,
      fork_checkpoint: desk.forkCheckpoint,
      promote_fork: desk.promoteFork,
      discard_fork: desk.discardFork,
    });

    registerActions(app, ep.deskMutateMemory, {
      create: (body) => memory.createFromDesk(memDeps, body),
      update: ({ memoryId, ...patch }) => memory.updateFromDesk(memDeps, memoryId, patch),
      delete: ({ memoryId }) => memory.deleteFromDesk(memDeps, memoryId),
    });

    const change = (_: unknown, command: ScheduleChange) =>
      schedules.change({ store, emitUpdate }, command);
    registerActions(app, ep.deskMutateSchedule, {
      create: change,
      pause: change,
      resume: change,
      delete: change,
      run: ({ scheduleId, digestInput }) => scheduleRunner.runSchedule(scheduleId, digestInput),
    });

    const service = {
      app,
      desk,
      runConsolidationNow: memoryCompactor.runConsolidationNow,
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
    if (serviceCreated.hasSubscribers) {
      serviceCreated.publish({ close: service.close, signal: shutdown.signal });
    }
    return service;
  } catch (error) {
    db.close();
    throw error;
  }
}

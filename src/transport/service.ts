import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { httpEndpoints } from "../contracts/http.js";
import type { MemoryKind, MemoryScope, MemoryStatus } from "../contracts/memory-schemas.js";
import type { ScheduleExternalProbePort } from "../contracts/schedule-probe-port.js";
import type { ExternalTapeResolver } from "../contracts/trace-schemas.js";
import {
  createTopicCapabilityRegistry,
  type TopicCapabilityRegistry,
} from "../governance/capabilities.js";
import { collectSessionContextData } from "../orchestration/context-snapshot.js";
import { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { EventCursorResetError } from "../orchestration/desk-events.js";
import { SkillSessionManager } from "../orchestration/skill-sessions.js";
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
import { openDatabase, type SqliteDatabase } from "../state/db.js";
import { resolveTraceDir } from "../state/trace-store.js";
import { isSafeWorkspaceRootPath } from "../state/workspace-browse.js";
import {
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceRawFile,
} from "../state/workspace-fs.js";
import { registerAttachmentRoutes } from "./attachment-routes.js";
import {
  createWorkspaceHooks,
  dispatchDeskAction,
  parseRoundTripJsonBody,
  resolveConfiguredExternalProbe,
  resolveSnapshotDiffProjectView,
  resolveWorkflowsProjectView,
} from "./service-helpers.js";

export {
  createHttpScheduleExternalProbe,
  type HttpScheduleExternalProbeOptions,
  type WebCapabilityProviderOptions,
};

const digest = (token: string) => createHash("sha256").update(token).digest();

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
    !ep.deskSnapshot.request.headers.safeParse({
      authorization: `Bearer ${accessToken}`,
    }).success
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
    const effectiveExternalProbe = resolveConfiguredExternalProbe(
      env,
      externalProbe,
      externalProbeOptions,
    );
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
      effectiveExternalProbe,
    );
  } catch (error) {
    db.close();
    throw error;
  }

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

  // 1. GET /api/v1/desk
  app.get(ep.deskSnapshot.path, (c) =>
    c.json(ep.deskSnapshot.json[200].parse(desk.getDeskSnapshot()), 200),
  );

  // 2. GET /api/v1/desk/events (SSE)
  app.get(ep.deskEvents.path, (c) => {
    const headers = ep.deskEvents.request.headers.safeParse(c.req.header());
    if (!headers.success) {
      return c.json(
        ep.deskEvents.json[400].parse({
          error: { code: "invalid_event_cursor" },
        }),
        400,
      );
    }
    const lastEventId = headers.data["last-event-id"];
    const match = lastEventId?.match(/^(?:([^:]+):)?(\d+)$/);
    if (lastEventId !== undefined && !match) {
      return c.json(
        ep.deskEvents.json[400].parse({
          error: { code: "invalid_event_cursor" },
        }),
        400,
      );
    }
    const epoch = match?.[1];
    const cursor = match ? Number(match[2]) : 0;
    if (!Number.isSafeInteger(cursor) || !desk.events.accepts(epoch, cursor)) {
      return c.json(
        ep.deskEvents.json[409].parse({
          error: { code: "event_cursor_reset" },
        }),
        409,
      );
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

  // 3. POST /api/v1/desk/topics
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

  // 4. PATCH /api/v1/desk/topics/:topicId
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
    const res = desk.updateTopic(params.data.topicId, body.data);
    return res.status === 200
      ? c.json(ep.updateTopic.json[200].parse(res.data), 200)
      : c.json(ep.updateTopic.json[404].parse({ error: { code: res.code } }), 404);
  });

  // 5. GET /api/v1/desk/projects/:topicId (?view=tree|checkpoints|explain|stage-loop)
  app.get(ep.deskProjectView.path, (c) => {
    const params = ep.deskProjectView.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskProjectView.json[404].parse({
          error: { code: "topic_not_found" },
        }),
        404,
      );
    }
    const topicId = params.data.topicId;
    const view = c.req.query("view") ?? "tree";
    if (view === "tree") {
      const topic = desk.getTopicById(topicId);
      if (!topic) {
        return c.json(
          ep.deskProjectView.json[404].parse({
            error: { code: "topic_not_found" },
          }),
          404,
        );
      }
      const entries = topic.workspacePath ? listWorkspaceTree(topic.workspacePath) : [];
      return c.json(
        ep.deskProjectView.json[200].parse({
          workspacePath: topic.workspacePath,
          entries,
        }),
        200,
      );
    }
    if (view === "checkpoints") {
      const res = desk.listCheckpoints(topicId);
      return res.status === 200
        ? c.json(ep.deskProjectView.json[200].parse(res.data), 200)
        : c.json(ep.deskProjectView.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (view === "stage-loop") {
      const res = desk.getStageLoopView(topicId);
      return res.status === 200
        ? c.json(ep.deskProjectView.json[200].parse(res.data), 200)
        : c.json(ep.deskProjectView.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (view === "explain") {
      const res = desk.explainFile(topicId, c.req.query("path") ?? "");
      return res.status === 200
        ? c.json(ep.deskProjectView.json[200].parse(res.data), 200)
        : c.json(
            ep.deskProjectView.json[res.status].parse({
              error: { code: res.code },
            }),
            res.status,
          );
    }
    if (view === "workflows") {
      const res = resolveWorkflowsProjectView(desk, topicId);
      return res.status === 200
        ? c.json(ep.deskProjectView.json[200].parse(res.body), 200)
        : c.json(ep.deskProjectView.json[404].parse(res.body), 404);
    }
    if (view === "snapshot-diff") {
      const res = resolveSnapshotDiffProjectView(
        desk,
        topicId,
        c.req.query("snapshotId"),
        c.req.query("path"),
        c.req.query("against"),
      );
      return res.status === 200
        ? c.json(ep.deskProjectView.json[200].parse(res.body), 200)
        : c.json(ep.deskProjectView.json[res.status].parse(res.body), res.status);
    }
    return c.json(
      ep.deskProjectView.json[400].parse({
        error: { code: "invalid_request" },
      }),
      400,
    );
  });

  // 6. GET /api/v1/desk/projects/:topicId/file (?path=...&raw=1)
  app.get(ep.deskWorkspaceFile.path, (c) => {
    const params = ep.deskWorkspaceFile.request.params.safeParse(c.req.param());
    const topic = params.success ? desk.getTopicById(params.data.topicId) : null;
    if (!topic) {
      return c.json(
        ep.deskWorkspaceFile.json[404].parse({
          error: { code: "topic_not_found" },
        }),
        404,
      );
    }
    if (!topic.workspacePath) {
      return c.json(
        ep.deskWorkspaceFile.json[404].parse({
          error: { code: "workspace_not_bound" },
        }),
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
        headers: {
          "Content-Type": raw.contentType,
          "Cache-Control": "no-store",
        },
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

  // 7. POST /api/v1/desk/sessions
  app.post(ep.deskCreateSession.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskCreateSession.request.body, {
      fallbackOnMalformedJson: {},
    });
    if (!body.ok) {
      return c.json(
        ep.deskCreateSession.json[400].parse({
          error: { code: "invalid_request" },
        }),
        400,
      );
    }
    const res = desk.createCoworkerSession(body.data);
    if (res.status === 201) {
      return c.json(ep.deskCreateSession.json[201].parse(res.data), 201);
    }
    return res.status === 409
      ? c.json(ep.deskCreateSession.json[409].parse({ error: { code: res.code } }), 409)
      : c.json(ep.deskCreateSession.json[404].parse({ error: { code: res.code } }), 404);
  });

  // 8. GET /api/v1/desk/sessions/:threadId
  app.get(ep.deskSession.path, (c) => {
    const params = ep.deskSession.request.params.safeParse(c.req.param());
    const snap = params.success ? desk.getSessionSnapshot(params.data.threadId) : null;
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
      { includePeers },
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

  // 8b & 8c. POST /api/v1/desk/attachments & GET /api/v1/desk/attachments/:sha256
  registerAttachmentRoutes(app, attachments, parseRoundTripJsonBody);

  // 9. POST /api/v1/desk/sessions/:threadId/messages
  app.post(ep.deskSendMessage.path, async (c) => {
    const params = ep.deskSendMessage.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskSendMessage.json[404].parse({
          error: { code: "thread_not_found" },
        }),
        404,
      );
    }
    const body = await parseRoundTripJsonBody(c.req, ep.deskSendMessage.request.body);
    if (!body.ok) {
      return c.json(
        ep.deskSendMessage.json[400].parse({
          error: { code: "invalid_request" },
        }),
        400,
      );
    }
    const res = await desk.sendMessage(params.data.threadId, body.data);
    return res.status === 200
      ? c.json(ep.deskSendMessage.json[200].parse(res.data), 200)
      : c.json(
          ep.deskSendMessage.json[res.status].parse({
            error: { code: res.code },
          }),
          res.status,
        );
  });

  // 10. POST /api/v1/desk/actions
  app.post(ep.deskAction.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskAction.request.body);
    if (!body.ok) {
      return c.json(ep.deskAction.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const reply = dispatchDeskAction(desk, env, body.data);
    return c.json(ep.deskAction.json[reply.status].parse(reply.body), reply.status);
  });

  // 11. GET /api/v1/desk/memory
  app.get(ep.deskListMemory.path, (c) => {
    const scope = c.req.query("scope") as MemoryScope | "all" | undefined;
    const topicId = c.req.query("topicId")?.trim() || undefined;
    const kind = c.req.query("kind") as MemoryKind | "all" | undefined;
    const status = c.req.query("status") as MemoryStatus | "all" | undefined;
    const q = c.req.query("q")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : undefined;
    const data = desk.listMemory({
      ...(scope === "global" || scope === "topic" || scope === "all" ? { scope } : {}),
      ...(topicId ? { topicId } : {}),
      ...(kind === "rule" || kind === "experience" || kind === "all" ? { kind } : {}),
      ...(status === "active" || status === "superseded" || status === "all" ? { status } : {}),
      ...(q ? { q } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return c.json(ep.deskListMemory.json[200].parse(data), 200);
  });

  // 12. POST /api/v1/desk/memory (create / update / delete)
  app.post(ep.deskMutateMemory.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskMutateMemory.request.body);
    if (!body.ok) {
      return c.json(
        ep.deskMutateMemory.json[400].parse({
          error: { code: "invalid_request" },
        }),
        400,
      );
    }
    const act = body.data;
    if (act.action === "create") {
      const { action: _a, ...rest } = act;
      const res = desk.createMemory(rest);
      return res.status === 201
        ? c.json(ep.deskMutateMemory.json[201].parse(res.data), 201)
        : c.json(ep.deskMutateMemory.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (act.action === "update") {
      const { action: _a, memoryId, ...patch } = act;
      const res = desk.updateMemory(memoryId, patch);
      return res.status === 200
        ? c.json(ep.deskMutateMemory.json[200].parse(res.data), 200)
        : c.json(ep.deskMutateMemory.json[404].parse({ error: { code: res.code } }), 404);
    }
    const res = desk.deleteMemory(act.memoryId);
    return res.status === 200
      ? c.json(ep.deskMutateMemory.json[200].parse(res.data), 200)
      : c.json(ep.deskMutateMemory.json[404].parse({ error: { code: res.code } }), 404);
  });

  // 13. GET /api/v1/desk/schedules
  app.get(ep.deskListSchedules.path, (c) => {
    const topicId = c.req.query("topicId") || undefined;
    return c.json(
      ep.deskListSchedules.json[200].parse({
        schedules: desk.listSchedules(topicId),
      }),
      200,
    );
  });

  // 14. POST /api/v1/desk/schedules (create / pause / resume / delete / run)
  app.post(ep.deskMutateSchedule.path, async (c) => {
    const body = await parseRoundTripJsonBody(c.req, ep.deskMutateSchedule.request.body);
    if (!body.ok) {
      return c.json(
        ep.deskMutateSchedule.json[400].parse({
          error: { code: "invalid_request" },
        }),
        400,
      );
    }
    const act = body.data;
    if (act.action === "create") {
      const { action: _a, ...rest } = act;
      const res = desk.createSchedule(rest);
      return res.status === 201
        ? c.json(ep.deskMutateSchedule.json[201].parse(res.data), 201)
        : c.json(
            ep.deskMutateSchedule.json[res.status].parse({
              error: { code: res.code },
            }),
            res.status,
          );
    }
    if (act.action === "pause" || act.action === "resume") {
      const res = desk.updateSchedule(act.scheduleId, act.action);
      return res.status === 200
        ? c.json(ep.deskMutateSchedule.json[200].parse(res.data), 200)
        : c.json(
            ep.deskMutateSchedule.json[res.status].parse({
              error: { code: res.code },
            }),
            res.status,
          );
    }
    if (act.action === "delete") {
      const res = desk.deleteSchedule(act.scheduleId);
      return res.status === 200
        ? c.json(ep.deskMutateSchedule.json[200].parse(res.data), 200)
        : c.json(
            ep.deskMutateSchedule.json[404].parse({
              error: { code: res.code },
            }),
            404,
          );
    }
    const res = await desk.runScheduleNow(act.scheduleId, {
      ...(act.digestInput !== undefined ? { digestInput: act.digestInput } : {}),
    });
    return res.status === 200
      ? c.json(ep.deskMutateSchedule.json[200].parse(res.data), 200)
      : c.json(ep.deskMutateSchedule.json[404].parse({ error: { code: res.code } }), 404);
  });

  return {
    app,
    desk,
    close() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      try {
        desk.stop();
      } finally {
        db.close();
      }
    },
  };
}

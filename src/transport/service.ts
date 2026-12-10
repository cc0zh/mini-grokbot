import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  httpEndpoints,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
} from "../contracts/index.js";
import {
  createTopicCapabilityRegistry,
  type TopicCapabilityRegistry,
} from "../governance/capabilities.js";
import { collectSessionContextData } from "../orchestration/context-snapshot.js";
import { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { EventCursorResetError } from "../orchestration/desk-events.js";
import { createDeskAgentRunner } from "../runtime/command-desk-agent.js";
import { buildContextWindowTelemetry } from "../runtime/context-telemetry.js";
import { runProjectScript } from "../runtime/project-exec.js";
import { openDatabase } from "../state/db.js";
import {
  browseLocalDirectories,
  editWorkspaceFile,
  findWorkspaceFiles,
  grepWorkspaceFiles,
  isBoundWorkspaceDir,
  isSafeWorkspaceRootPath,
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceFileRange,
  readWorkspaceRawFile,
  resolveSafeWorkspacePath,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";

const digest = (token: string) => createHash("sha256").update(token).digest();

const canRoundTripText = (text: string | undefined) =>
  text === undefined || (!text.includes("\0") && !/\p{Surrogate}/u.test(text));

const canRoundTripJson = (value: unknown): boolean => {
  if (typeof value === "string") return canRoundTripText(value);
  if (Array.isArray(value)) return value.every(canRoundTripJson);
  if (value && typeof value === "object") return Object.values(value).every(canRoundTripJson);
  return true;
};

function openInOsApp(absPath: string): void {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", absPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  spawn(cmd, [absPath], { detached: true, stdio: "ignore" }).unref();
}

export function createService({
  dbPath,
  accessToken,
  env = process.env,
}: {
  dbPath: string;
  accessToken: string;
  env?: NodeJS.ProcessEnv;
}) {
  const ep = httpEndpoints;
  if (
    !ep.deskSnapshot.request.headers.safeParse({ authorization: `Bearer ${accessToken}` }).success
  ) {
    throw new Error("ACCESS_TOKEN must be nonempty and contain no whitespace");
  }
  const key = digest(accessToken);
  const db = openDatabase(dbPath);
  let desk: DeskCoordinator;
  let capabilityRegistry: TopicCapabilityRegistry;
  try {
    capabilityRegistry = createTopicCapabilityRegistry((topicId) =>
      desk.store.getTopicCapabilityPackIds(topicId),
    );
    const deskRunner = createDeskAgentRunner({
      env,
      capabilityRegistry,
      workspaceHooks: {
        listProjectFiles: (_topicId, wp) =>
          isBoundWorkspaceDir(wp)
            ? { ok: true, entries: listWorkspaceTree(wp) }
            : { ok: false, code: "workspace_not_bound" },
        readProjectFile: (topicId, wp, relPath, options) => {
          if (!wp) return { ok: false, code: "workspace_not_bound" };
          if (options?.offset !== undefined || options?.limit !== undefined) {
            return readWorkspaceFileRange(wp, relPath, options);
          }
          const res = previewWorkspaceFile(wp, topicId, relPath);
          if (res.ok && "content" in res.preview) {
            const c = res.preview.content;
            return { ...res, totalLines: c.length === 0 ? 0 : c.split(/\r?\n/).length };
          }
          return res;
        },
        writeProjectFile: (_topicId, wp, relPath, content) =>
          wp
            ? writeWorkspaceFile(wp, relPath, content)
            : { ok: false, code: "workspace_not_bound" },
        editProjectFile: (_topicId, wp, input) =>
          wp
            ? editWorkspaceFile(wp, input.path, input)
            : { ok: false, code: "workspace_not_bound" },
        grepProjectFiles: (_topicId, wp, input) =>
          wp ? grepWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" },
        findProjectFiles: (_topicId, wp, input) =>
          wp ? findWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" },
        runProjectScript: (wp, input) =>
          runProjectScript({
            rootDir: wp,
            command: input.command,
            ...(input.args ? { args: input.args } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
            env,
          }),
      },
    });
    const globalMemoryDir =
      env.DESK_GLOBAL_MEMORY_DIR?.trim() ||
      (dbPath === ":memory:" ? null : path.join(path.dirname(dbPath), "memory"));
    const defaultWorkspacesDir =
      env.DESK_WORKSPACES_DIR?.trim() ||
      (dbPath === ":memory:" ? null : path.join(path.dirname(dbPath), "workspaces"));
    desk = new DeskCoordinator(db, deskRunner, env, globalMemoryDir, defaultWorkspacesDir);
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

  // 3. POST /api/v1/desk/topics
  app.post(ep.createTopic.path, async (c) => {
    const body = ep.createTopic.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (
      !body.success ||
      !canRoundTripJson(body.data) ||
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
    const body = ep.updateTopic.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (
      !body.success ||
      !canRoundTripJson(body.data) ||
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
        ep.deskProjectView.json[404].parse({ error: { code: "topic_not_found" } }),
        404,
      );
    }
    const topicId = params.data.topicId;
    const view = c.req.query("view") ?? "tree";
    if (view === "tree") {
      const topic = desk.getTopicById(topicId);
      if (!topic) {
        return c.json(
          ep.deskProjectView.json[404].parse({ error: { code: "topic_not_found" } }),
          404,
        );
      }
      const entries = topic.workspacePath ? listWorkspaceTree(topic.workspacePath) : [];
      return c.json(
        ep.deskProjectView.json[200].parse({ workspacePath: topic.workspacePath, entries }),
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
            ep.deskProjectView.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    return c.json(ep.deskProjectView.json[400].parse({ error: { code: "invalid_request" } }), 400);
  });

  // 6. GET /api/v1/desk/projects/:topicId/file (?path=...&raw=1)
  app.get(ep.deskWorkspaceFile.path, (c) => {
    const params = ep.deskWorkspaceFile.request.params.safeParse(c.req.param());
    const topic = params.success ? desk.getTopicById(params.data.topicId) : null;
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

  // 7. POST /api/v1/desk/sessions
  app.post(ep.deskCreateSession.path, async (c) => {
    const body = ep.deskCreateSession.request.body.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        ep.deskCreateSession.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.createStandaloneSession(body.data);
    return res.status === 201
      ? c.json(ep.deskCreateSession.json[201].parse(res.data), 201)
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
      db,
      desk.store,
      env,
      params.data.threadId,
      preferredTopicId,
      { includePeers },
    );
    const contextTelemetry = collected
      ? buildContextWindowTelemetry({ collected, env, capabilityRegistry })
      : undefined;
    return c.json(
      ep.deskSession.json[200].parse({
        ...snap,
        ...(contextTelemetry ? { contextTelemetry } : {}),
      }),
      200,
    );
  });

  // 9. POST /api/v1/desk/sessions/:threadId/messages
  app.post(ep.deskSendMessage.path, async (c) => {
    const params = ep.deskSendMessage.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskSendMessage.json[404].parse({ error: { code: "thread_not_found" } }),
        404,
      );
    }
    const body = ep.deskSendMessage.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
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

  // 10. POST /api/v1/desk/actions
  app.post(ep.deskAction.path, async (c) => {
    const body = ep.deskAction.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(ep.deskAction.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const act = body.data;
    if (act.action === "resolve_attention") {
      const res = desk.resolveAttentionItem(act.attentionId, act.decision, act.note);
      return res.status === 200
        ? c.json(ep.deskAction.json[200].parse(res.data), 200)
        : c.json(ep.deskAction.json[res.status].parse({ error: { code: res.code } }), res.status);
    }
    if (act.action === "stop_worker") {
      const res = desk.stopWorker(act.workerId);
      return res.status === 200
        ? c.json(ep.deskAction.json[200].parse({ workerSession: res.workerSession }), 200)
        : c.json(ep.deskAction.json[res.status].parse({ error: { code: res.code } }), res.status);
    }
    if (act.action === "handoff_session") {
      const res = desk.handoffSession(act.threadId, act.reason);
      return res.status === 200
        ? c.json(ep.deskAction.json[200].parse(res.data), 200)
        : c.json(ep.deskAction.json[res.status].parse({ error: { code: res.code } }), res.status);
    }
    if (act.action === "update_task_meta") {
      const res = desk.updateTaskMeta(act.taskId, {
        ...(act.stage !== undefined ? { stage: act.stage } : {}),
        ...(act.bounce !== undefined ? { bounce: act.bounce } : {}),
        ...(act.todos !== undefined ? { todos: act.todos } : {}),
        ...(act.lifecycleMode !== undefined ? { lifecycleMode: act.lifecycleMode } : {}),
      });
      return res.status === 200
        ? c.json(ep.deskAction.json[200].parse(res.data), 200)
        : c.json(ep.deskAction.json[res.status].parse({ error: { code: res.code } }), res.status);
    }
    if (act.action === "rewind_checkpoint") {
      const res = desk.rewindCheckpoint(act.checkpointId, {
        ...(act.note !== undefined ? { note: act.note } : {}),
        ...(act.mode !== undefined ? { mode: act.mode } : {}),
        ...(act.dryRun !== undefined ? { dryRun: act.dryRun } : {}),
        ...(act.revertMemoryIds !== undefined ? { revertMemoryIds: act.revertMemoryIds } : {}),
      });
      return res.status === 200
        ? c.json(ep.deskAction.json[200].parse(res.data), 200)
        : c.json(ep.deskAction.json[res.status].parse({ error: { code: res.code } }), res.status);
    }
    if (act.action === "open_workspace") {
      const topic = desk.getTopicById(act.topicId);
      if (!topic) {
        return c.json(ep.deskAction.json[404].parse({ error: { code: "topic_not_found" } }), 404);
      }
      const safe = resolveSafeWorkspacePath(topic.workspacePath, act.path);
      if (!safe.ok) {
        const st =
          safe.code === "desk_meta_forbidden"
            ? 403
            : safe.code === "workspace_not_bound"
              ? 404
              : 400;
        const code = safe.code === "path_outside_root" ? "invalid_request" : safe.code;
        return c.json(ep.deskAction.json[st].parse({ error: { code } }), st);
      }
      if (!existsSync(safe.absPath)) {
        return c.json(ep.deskAction.json[404].parse({ error: { code: "file_not_found" } }), 404);
      }
      if (env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(safe.absPath);
      return c.json(ep.deskAction.json[200].parse({ opened: true, path: safe.relPath }), 200);
    }
    if (act.action === "browse_directories") {
      const res = browseLocalDirectories(act.path, env, {
        ...(act.showHidden !== undefined ? { showHidden: act.showHidden } : {}),
      });
      if (!res.ok) {
        return c.json(ep.deskAction.json[404].parse({ error: { code: res.code } }), 404);
      }
      return c.json(ep.deskAction.json[200].parse(res.data), 200);
    }
    const res = desk.openMemoryMirror({
      scope: act.scope,
      ...(act.topicId !== undefined ? { topicId: act.topicId } : {}),
      file: act.file,
    });
    if (res.status === 404) {
      return c.json(ep.deskAction.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(res.absPath);
    return c.json(ep.deskAction.json[200].parse({ opened: true, path: res.absPath }), 200);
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
    const body = ep.deskMutateMemory.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        ep.deskMutateMemory.json[400].parse({ error: { code: "invalid_request" } }),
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
      ep.deskListSchedules.json[200].parse({ schedules: desk.listSchedules(topicId) }),
      200,
    );
  });

  // 14. POST /api/v1/desk/schedules (create / pause / resume / delete / run)
  app.post(ep.deskMutateSchedule.path, async (c) => {
    const body = ep.deskMutateSchedule.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        ep.deskMutateSchedule.json[400].parse({ error: { code: "invalid_request" } }),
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
            ep.deskMutateSchedule.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    if (act.action === "pause" || act.action === "resume") {
      const res = desk.updateSchedule(act.scheduleId, act.action);
      return res.status === 200
        ? c.json(ep.deskMutateSchedule.json[200].parse(res.data), 200)
        : c.json(
            ep.deskMutateSchedule.json[res.status].parse({ error: { code: res.code } }),
            res.status,
          );
    }
    if (act.action === "delete") {
      const res = desk.deleteSchedule(act.scheduleId);
      return res.status === 200
        ? c.json(ep.deskMutateSchedule.json[200].parse(res.data), 200)
        : c.json(ep.deskMutateSchedule.json[404].parse({ error: { code: res.code } }), 404);
    }
    const res = desk.runScheduleNow(act.scheduleId, {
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

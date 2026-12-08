import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { httpEndpoints } from "../contracts/index.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { createDeskAgentRunner } from "../runtime/command-desk-agent.js";
import { runProjectScript } from "../runtime/project-exec.js";
import { openDatabase } from "../state/db.js";
import {
  isBoundWorkspaceDir,
  listWorkspaceTree,
  previewWorkspaceFile,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { registerMemoryRoutes } from "./memory-routes.js";
import { registerScheduleRoutes } from "./schedule-routes.js";
import { registerV2Routes } from "./v2-routes.js";

const digest = (token: string) => createHash("sha256").update(token).digest();

// P1 reads these columns as SQLite TEXT. Reject strings that would be changed on readback:
// UTF-8 replaces lone surrogates, and Node 22 truncates TEXT at NUL.
const canRoundTripText = (text: string | undefined) =>
  text === undefined || (!text.includes("\0") && !/\p{Surrogate}/u.test(text));

const canRoundTripJson = (value: unknown): boolean => {
  if (typeof value === "string") return canRoundTripText(value);
  if (Array.isArray(value)) return value.every(canRoundTripJson);
  if (value && typeof value === "object") return Object.values(value).every(canRoundTripJson);
  return true;
};

export function createService({
  dbPath,
  accessToken,
  env = process.env,
}: {
  dbPath: string;
  accessToken: string;
  env?: NodeJS.ProcessEnv;
}) {
  const {
    deskSnapshot,
    createTopic,
    updateTopic,
    deskSession,
    deskSendMessage,
    deskResolveAttention,
    deskHandBackWorker,
    deskStopWorker,
    deskEvents,
  } = httpEndpoints;
  if (!deskSnapshot.request.headers.safeParse({ authorization: `Bearer ${accessToken}` }).success) {
    throw new Error("ACCESS_TOKEN must be nonempty and contain no whitespace");
  }
  const key = digest(accessToken);
  const db = openDatabase(dbPath);
  let desk: DeskCoordinator;
  try {
    const capabilityRegistry = createTopicCapabilityRegistry((topicId) =>
      desk.store.getTopicCapabilityPackIds(topicId),
    );
    const deskRunner = createDeskAgentRunner({
      env,
      capabilityRegistry,
      workspaceHooks: {
        listProjectFiles: (_topicId, workspacePath) =>
          isBoundWorkspaceDir(workspacePath)
            ? { ok: true, entries: listWorkspaceTree(workspacePath) }
            : { ok: false, code: "workspace_not_bound" },
        readProjectFile: (topicId, workspacePath, relPath) =>
          workspacePath
            ? previewWorkspaceFile(workspacePath, topicId, relPath)
            : { ok: false, code: "workspace_not_bound" },
        writeProjectFile: (_topicId, workspacePath, relPath, content) =>
          workspacePath
            ? writeWorkspaceFile(workspacePath, relPath, content)
            : { ok: false, code: "workspace_not_bound" },
        runProjectScript: (workspacePath, input) =>
          runProjectScript({
            rootDir: workspacePath,
            command: input.command,
            ...(input.args ? { args: input.args } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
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
    c.json(deskSnapshot.json[500].parse({ error: { code: "internal_error" } }), 500),
  );

  app.use("/api/v1/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const headers = deskSnapshot.request.headers.safeParse(c.req.header());
    if (!headers.success || !timingSafeEqual(key, digest(headers.data.authorization.slice(7)))) {
      return c.json(deskSnapshot.json[401].parse({ error: { code: "unauthorized" } }), 401);
    }
    await next();
  });

  app.get(deskSnapshot.path, (c) =>
    c.json(deskSnapshot.json[200].parse(desk.getDeskSnapshot()), 200),
  );

  app.post(createTopic.path, async (c) => {
    const body = createTopic.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(createTopic.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const created = desk.createTopic(body.data);
    return c.json(createTopic.json[201].parse(created), 201);
  });

  app.patch(updateTopic.path, async (c) => {
    const params = updateTopic.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(updateTopic.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const body = updateTopic.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(updateTopic.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const res = desk.updateTopic(params.data.topicId, body.data);
    if (res.status === 200) return c.json(updateTopic.json[200].parse(res.data), 200);
    return c.json(updateTopic.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.get(deskSession.path, (c) => {
    const params = deskSession.request.params.safeParse(c.req.param());
    const snap = params.success ? desk.getSessionSnapshot(params.data.threadId) : null;
    return snap
      ? c.json(deskSession.json[200].parse(snap), 200)
      : c.json(deskSession.json[404].parse({ error: { code: "thread_not_found" } }), 404);
  });

  app.post(deskSendMessage.path, async (c) => {
    const params = deskSendMessage.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskSendMessage.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const body = deskSendMessage.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(deskSendMessage.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const res = await desk.sendMessage(params.data.threadId, body.data);
    if (res.status === 200) return c.json(deskSendMessage.json[200].parse(res.data), 200);
    return c.json(
      deskSendMessage.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskResolveAttention.path, async (c) => {
    const params = deskResolveAttention.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskResolveAttention.json[404].parse({ error: { code: "attention_not_found" } }),
        404,
      );
    }
    const body = deskResolveAttention.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskResolveAttention.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.resolveAttentionItem(
      params.data.attentionId,
      body.data.decision,
      body.data.note,
    );
    if (res.status === 200) return c.json(deskResolveAttention.json[200].parse(res.data), 200);
    return c.json(
      deskResolveAttention.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskHandBackWorker.path, (c) => {
    const params = deskHandBackWorker.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskHandBackWorker.json[404].parse({ error: { code: "worker_not_found" } }),
        404,
      );
    }
    const res = desk.handBackWorker(params.data.workerId);
    if (res.status === 200) {
      return c.json(deskHandBackWorker.json[200].parse({ workerSession: res.workerSession }), 200);
    }
    return c.json(
      deskHandBackWorker.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskStopWorker.path, (c) => {
    const params = deskStopWorker.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskStopWorker.json[404].parse({ error: { code: "worker_not_found" } }), 404);
    }
    const res = desk.stopWorker(params.data.workerId);
    if (res.status === 200) {
      return c.json(deskStopWorker.json[200].parse({ workerSession: res.workerSession }), 200);
    }
    return c.json(deskStopWorker.json[res.status].parse({ error: { code: res.code } }), res.status);
  });

  registerScheduleRoutes(app, desk, canRoundTripJson);
  registerV2Routes(app, desk, canRoundTripJson, env);
  registerMemoryRoutes(app, desk, canRoundTripJson, env);

  app.get(deskEvents.path, (c) => {
    const headers = deskEvents.request.headers.safeParse(c.req.header());
    if (!headers.success) {
      return c.json(deskEvents.json[400].parse({ error: { code: "invalid_event_cursor" } }), 400);
    }
    const lastEventId = headers.data["last-event-id"];
    const match = lastEventId?.match(/^(?:([^:]+):)?(\d+)$/);
    if (lastEventId !== undefined && !match) {
      return c.json(deskEvents.json[400].parse({ error: { code: "invalid_event_cursor" } }), 400);
    }
    const epoch = match?.[1];
    const cursor = match ? Number(match[2]) : 0;
    if (!Number.isSafeInteger(cursor) || !desk.events.accepts(epoch, cursor)) {
      return c.json(deskEvents.json[409].parse({ error: { code: "event_cursor_reset" } }), 409);
    }
    const response = streamSSE(c, async (stream) => {
      const disconnected = new AbortController();
      stream.onAbort(() => disconnected.abort());
      const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
      await stream.write(": connected\n\n");
      for await (const frame of desk.events.follow(cursor, signal)) {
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
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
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

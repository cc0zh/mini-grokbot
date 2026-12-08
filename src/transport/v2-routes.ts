import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Hono } from "hono";
import { httpEndpoints } from "../contracts/index.js";
import type { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import {
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceRawFile,
  resolveSafeWorkspacePath,
} from "../state/workspace-fs.js";

export function openInOsApp(absPath: string): void {
  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", absPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [absPath], { detached: true, stdio: "ignore" });
  child.unref();
}

export function registerV2Routes(
  app: Hono,
  desk: DeskCoordinator,
  canRoundTripJson: (value: unknown) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const {
    deskCreateSession,
    deskHandoffSession,
    deskWorkspaceTree,
    deskWorkspaceFile,
    deskWorkspaceOpen,
    deskListCheckpoints,
    deskExplainFile,
    deskRewindCheckpoint,
    deskStageLoopView,
    deskUpdateTaskMeta,
  } = httpEndpoints;

  app.post(deskCreateSession.path, async (c) => {
    const body = deskCreateSession.request.body.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(deskCreateSession.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const res = desk.createStandaloneSession(body.data);
    if (res.status === 201) {
      return c.json(deskCreateSession.json[201].parse(res.data), 201);
    }
    return c.json(deskCreateSession.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskHandoffSession.path, async (c) => {
    const params = deskHandoffSession.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskHandoffSession.json[404].parse({ error: { code: "thread_not_found" } }),
        404,
      );
    }
    const body = deskHandoffSession.request.body.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskHandoffSession.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.handoffSession(params.data.threadId, body.data.reason);
    if (res.status === 200) {
      return c.json(deskHandoffSession.json[200].parse(res.data), 200);
    }
    return c.json(
      deskHandoffSession.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.get(deskWorkspaceTree.path, (c) => {
    const params = deskWorkspaceTree.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskWorkspaceTree.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const topic = desk.getTopicById(params.data.topicId);
    if (!topic) {
      return c.json(deskWorkspaceTree.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const entries = topic.workspacePath ? listWorkspaceTree(topic.workspacePath) : [];
    return c.json(
      deskWorkspaceTree.json[200].parse({ workspacePath: topic.workspacePath, entries }),
      200,
    );
  });

  app.get(deskWorkspaceFile.path, (c) => {
    const params = deskWorkspaceFile.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskWorkspaceFile.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const topic = desk.getTopicById(params.data.topicId);
    if (!topic) {
      return c.json(deskWorkspaceFile.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    if (!topic.workspacePath) {
      return c.json(
        deskWorkspaceFile.json[404].parse({ error: { code: "workspace_not_bound" } }),
        404,
      );
    }
    const relPath = c.req.query("path") ?? "";
    if (c.req.query("raw") === "1") {
      const raw = readWorkspaceRawFile(topic.workspacePath, relPath);
      if (!raw.ok) {
        const status =
          raw.code === "desk_meta_forbidden" ? 403 : raw.code === "invalid_path" ? 400 : 404;
        return c.json(deskWorkspaceFile.json[status].parse({ error: { code: raw.code } }), status);
      }
      return new Response(new Uint8Array(raw.bytes), {
        status: 200,
        headers: { "Content-Type": raw.contentType, "Cache-Control": "no-store" },
      });
    }
    const res = previewWorkspaceFile(topic.workspacePath, topic.id, relPath);
    if (!res.ok) {
      const status =
        res.code === "desk_meta_forbidden" ? 403 : res.code === "invalid_path" ? 400 : 404;
      return c.json(deskWorkspaceFile.json[status].parse({ error: { code: res.code } }), status);
    }
    return c.json(
      deskWorkspaceFile.json[200].parse({
        workspacePath: topic.workspacePath,
        preview: res.preview,
      }),
      200,
    );
  });

  app.post(deskWorkspaceOpen.path, async (c) => {
    const params = deskWorkspaceOpen.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskWorkspaceOpen.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const body = deskWorkspaceOpen.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(deskWorkspaceOpen.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const topic = desk.getTopicById(params.data.topicId);
    if (!topic) {
      return c.json(deskWorkspaceOpen.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const safe = resolveSafeWorkspacePath(topic.workspacePath, body.data.path);
    if (!safe.ok) {
      const status =
        safe.code === "desk_meta_forbidden" ? 403 : safe.code === "workspace_not_bound" ? 404 : 400;
      const errCode = safe.code === "path_outside_root" ? "invalid_path" : safe.code;
      return c.json(deskWorkspaceOpen.json[status].parse({ error: { code: errCode } }), status);
    }
    if (!existsSync(safe.absPath)) {
      return c.json(deskWorkspaceOpen.json[404].parse({ error: { code: "file_not_found" } }), 404);
    }
    if (env.DESK_OPEN_DRY_RUN !== "1") {
      openInOsApp(safe.absPath);
    }
    return c.json(deskWorkspaceOpen.json[200].parse({ opened: true, path: safe.relPath }), 200);
  });

  app.get(deskListCheckpoints.path, (c) => {
    const params = deskListCheckpoints.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskListCheckpoints.json[404].parse({ error: { code: "topic_not_found" } }),
        404,
      );
    }
    const res = desk.listCheckpoints(params.data.topicId);
    if (res.status === 200) return c.json(deskListCheckpoints.json[200].parse(res.data), 200);
    return c.json(deskListCheckpoints.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.get(deskExplainFile.path, (c) => {
    const params = deskExplainFile.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskExplainFile.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const relPath = c.req.query("path") ?? "";
    const res = desk.explainFile(params.data.topicId, relPath);
    if (res.status === 200) return c.json(deskExplainFile.json[200].parse(res.data), 200);
    return c.json(
      deskExplainFile.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskRewindCheckpoint.path, async (c) => {
    const params = deskRewindCheckpoint.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskRewindCheckpoint.json[404].parse({ error: { code: "checkpoint_not_found" } }),
        404,
      );
    }
    const body = deskRewindCheckpoint.request.body.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskRewindCheckpoint.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.rewindCheckpoint(params.data.checkpointId, body.data.note);
    if (res.status === 200) return c.json(deskRewindCheckpoint.json[200].parse(res.data), 200);
    return c.json(deskRewindCheckpoint.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.get(deskStageLoopView.path, (c) => {
    const params = deskStageLoopView.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskStageLoopView.json[404].parse({ error: { code: "topic_not_found" } }), 404);
    }
    const res = desk.getStageLoopView(params.data.topicId);
    if (res.status === 200) return c.json(deskStageLoopView.json[200].parse(res.data), 200);
    return c.json(deskStageLoopView.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.patch(deskUpdateTaskMeta.path, async (c) => {
    const params = deskUpdateTaskMeta.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskUpdateTaskMeta.json[404].parse({ error: { code: "task_not_found" } }), 404);
    }
    const body = deskUpdateTaskMeta.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskUpdateTaskMeta.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.updateTaskMeta(params.data.taskId, body.data);
    if (res.status === 200) return c.json(deskUpdateTaskMeta.json[200].parse(res.data), 200);
    if (res.status === 400) {
      return c.json(deskUpdateTaskMeta.json[400].parse({ error: { code: res.code } }), 400);
    }
    return c.json(deskUpdateTaskMeta.json[404].parse({ error: { code: res.code } }), 404);
  });
}

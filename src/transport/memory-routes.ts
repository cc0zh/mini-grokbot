import type { Hono } from "hono";
import {
  httpEndpoints,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
} from "../contracts/index.js";
import type { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { openInOsApp } from "./v2-routes.js";

function parseMemoryScopeQuery(value: string | undefined): MemoryScope | "all" | undefined {
  if (value === "global" || value === "topic" || value === "all") return value;
  return undefined;
}

function parseMemoryKindQuery(value: string | undefined): MemoryKind | "all" | undefined {
  if (value === "rule" || value === "experience" || value === "all") return value;
  return undefined;
}

function parseMemoryStatusQuery(value: string | undefined): MemoryStatus | "all" | undefined {
  if (value === "active" || value === "superseded" || value === "all") return value;
  return undefined;
}

export function registerMemoryRoutes(
  app: Hono,
  desk: DeskCoordinator,
  canRoundTripJson: (value: unknown) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const {
    deskListMemory,
    deskCreateMemory,
    deskUpdateMemory,
    deskDeleteMemory,
    deskOpenMemoryMirror,
  } = httpEndpoints;

  app.get(deskListMemory.path, (c) => {
    const scope = parseMemoryScopeQuery(c.req.query("scope"));
    const topicId = c.req.query("topicId")?.trim() || undefined;
    const kind = parseMemoryKindQuery(c.req.query("kind"));
    const status = parseMemoryStatusQuery(c.req.query("status"));
    const q = c.req.query("q")?.trim() || undefined;
    const rawLimit = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : undefined;
    const data = desk.listMemory({
      ...(scope ? { scope } : {}),
      ...(topicId ? { topicId } : {}),
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(q ? { q } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return c.json(deskListMemory.json[200].parse(data), 200);
  });

  app.post(deskCreateMemory.path, async (c) => {
    const body = deskCreateMemory.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(deskCreateMemory.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const res = desk.createMemory(body.data);
    if (res.status === 201) {
      return c.json(deskCreateMemory.json[201].parse(res.data), 201);
    }
    return c.json(deskCreateMemory.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.patch(deskUpdateMemory.path, async (c) => {
    const params = deskUpdateMemory.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskUpdateMemory.json[404].parse({ error: { code: "memory_not_found" } }), 404);
    }
    const body = deskUpdateMemory.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(deskUpdateMemory.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const res = desk.updateMemory(params.data.memoryId, body.data);
    if (res.status === 200) {
      return c.json(deskUpdateMemory.json[200].parse(res.data), 200);
    }
    return c.json(deskUpdateMemory.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.delete(deskDeleteMemory.path, (c) => {
    const params = deskDeleteMemory.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskDeleteMemory.json[404].parse({ error: { code: "memory_not_found" } }), 404);
    }
    const res = desk.deleteMemory(params.data.memoryId);
    if (res.status === 200) {
      return c.json(deskDeleteMemory.json[200].parse(res.data), 200);
    }
    return c.json(deskDeleteMemory.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskOpenMemoryMirror.path, async (c) => {
    const body = deskOpenMemoryMirror.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskOpenMemoryMirror.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.openMemoryMirror(body.data);
    if (res.status === 404) {
      return c.json(deskOpenMemoryMirror.json[404].parse({ error: { code: res.code } }), 404);
    }
    if (env.DESK_OPEN_DRY_RUN !== "1") {
      openInOsApp(res.absPath);
    }
    return c.json(deskOpenMemoryMirror.json[200].parse({ opened: true, path: res.absPath }), 200);
  });
}

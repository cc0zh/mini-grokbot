import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import {
  canRoundTripJson,
  humanEditBodySchema,
  rewindBodySchema,
  submitBodySchema,
} from "../contracts/index.js";
import { LawCompiler, LawGate } from "../governance/laws.js";
import { GrokbotKernel } from "../orchestration/kernel.js";
import {
  DeterministicStageAdapter,
  OpenAiCompatStageAdapter,
  PrefixCacheEngine,
  type StageAdapter,
} from "../runtime/kernel-runtime.js";
import { KernelStore } from "../state/store.js";

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

export interface V3Service {
  app: Hono;
  kernel: GrokbotKernel;
  store: KernelStore;
  close(): void;
}

export function createV3Service(opts: {
  dbPath: string;
  accessToken: string;
  env?: Record<string, string | undefined>;
  adapter?: StageAdapter;
}): V3Service {
  const store = new KernelStore(opts.dbPath);
  const env = opts.env ?? process.env;
  const adapter =
    opts.adapter ??
    (env.OPENAI_BASE_URL && env.OPENAI_API_KEY && env.OPENAI_MODEL
      ? new OpenAiCompatStageAdapter(env.OPENAI_BASE_URL, env.OPENAI_API_KEY, env.OPENAI_MODEL)
      : new DeterministicStageAdapter());
  const kernel = new GrokbotKernel(store, {
    laws: new LawCompiler(store.db),
    gate: new LawGate(store.db),
    cache: new PrefixCacheEngine(),
    adapter,
  });
  const app = new Hono();

  app.use("/api/*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    if (auth !== `Bearer ${opts.accessToken}`) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  // Exactly 6 surgical v3 API routes
  app.get("/api/v3/projects", (c) => {
    const projects = store.listProjects().map((p) => ({
      ...p,
      latestCheckpoint: store.latestCheckpoint(p.id),
      activeLaws: kernel.laws.listActiveLaws(p.id),
    }));
    return c.json({ projects });
  });

  app.post("/api/v3/submit", async (c) => {
    const body = submitBodySchema.parse(await c.req.json());
    if (!canRoundTripJson(body)) return c.json({ error: "invalid_json" }, 400);
    const card = await kernel.executeSync(body.command, body.projectId);
    return c.json(card);
  });

  app.get("/api/v3/tasks/:id", (c) => {
    const task = store.getTask(c.req.param("id"));
    return task ? c.json(task) : c.json({ error: "not_found" }, 404);
  });

  app.get("/api/v3/explain", (c) => {
    const projectId = c.req.query("project") ?? "";
    const file = c.req.query("file") ?? "";
    return c.json({ lineage: store.explainFile(projectId, file) });
  });

  app.post("/api/v3/rewind", async (c) => {
    const body = rewindBodySchema.parse(await c.req.json());
    if (!canRoundTripJson(body)) return c.json({ error: "invalid_json" }, 400);
    const res = kernel.rewindAndCompileLaw(body.checkpointId, body.reason, body.file);
    return c.json(res, res.ok ? 200 : 400);
  });

  app.post("/api/v3/human-edit", async (c) => {
    const body = humanEditBodySchema.parse(await c.req.json());
    if (!canRoundTripJson(body)) return c.json({ error: "invalid_json" }, 400);
    const compiledLawIds = kernel.recordHumanEditAndCompileLaw(
      body.projectId,
      body.file,
      body.before,
      body.after,
      body.reason,
    );
    return c.json({ compiledLawIds });
  });

  const webRoot = fileURLToPath(new URL("../web-ui/", import.meta.url));
  app.get("*", (c) => {
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const candidate = path.join(webRoot, reqPath.replace(/^\/+/, ""));
    const target = existsSync(candidate) ? candidate : path.join(webRoot, "index.html");
    if (!existsSync(target)) return c.text("web-ui not built", 404);
    const ext = path.extname(target);
    return c.body(readFileSync(target), 200, {
      "Content-Type": MIME_MAP[ext] ?? "application/octet-stream",
    });
  });

  return {
    app,
    kernel,
    store,
    close() {
      store.close();
    },
  };
}

export function startV3Server(opts: {
  dbPath: string;
  accessToken: string;
  port?: number;
  host?: string;
}): { service: V3Service; server: Server } {
  const service = createV3Service(opts);
  const server = serve({
    fetch: service.app.fetch,
    hostname: opts.host ?? "127.0.0.1",
    port: opts.port ?? 3000,
  }) as unknown as Server;
  return { service, server };
}

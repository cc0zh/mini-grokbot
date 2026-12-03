import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { httpEndpoints } from "../contracts.js";
import { openDatabase } from "../db.js";
import { BOT_TEMPLATES } from "../roles.js";
import type { Relay } from "./relay.js";
import { RunService } from "./runs.js";

export type { Relay, RelayTurn } from "./relay.js";

const digest = (token: string) => createHash("sha256").update(token).digest();

export function createService({
  dbPath,
  accessToken,
  relay,
}: {
  dbPath: string;
  accessToken: string;
  relay: Relay;
}) {
  const { workspace, thread, submitRun, events } = httpEndpoints;
  if (!workspace.request.headers.safeParse({ authorization: `Bearer ${accessToken}` }).success) {
    throw new Error("ACCESS_TOKEN must be nonempty and contain no whitespace");
  }
  const key = digest(accessToken);
  const db = openDatabase(dbPath);
  let runs: RunService;
  try {
    runs = new RunService(db, relay);
  } catch (error) {
    db.close();
    throw error;
  }
  const shutdown = new AbortController();
  const app = new Hono();
  app.onError((_error, c) =>
    c.json(workspace.json[500].parse({ error: { code: "internal_error" } }), 500),
  );

  app.use("/api/v1/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const headers = workspace.request.headers.safeParse(c.req.header());
    if (!headers.success || !timingSafeEqual(key, digest(headers.data.authorization.slice(7)))) {
      return c.json(workspace.json[401].parse({ error: { code: "unauthorized" } }), 401);
    }
    await next();
  });

  app.get(workspace.path, (c) =>
    c.json(
      workspace.json[200].parse({
        defaultThreadId: runs.defaultThreadId,
        bots: BOT_TEMPLATES.map(({ id, name, mention }) => ({ id, name, mention })),
      }),
      200,
    ),
  );

  app.get(thread.path, (c) => {
    const params = thread.request.params.safeParse(c.req.param());
    const snapshot = params.success ? runs.snapshot(params.data.threadId) : null;
    return snapshot
      ? c.json(thread.json[200].parse(snapshot), 200)
      : c.json(thread.json[404].parse({ error: { code: "thread_not_found" } }), 404);
  });

  app.post(submitRun.path, async (c) => {
    const params = submitRun.request.params.safeParse(c.req.param());
    if (!params.success || !runs.hasThread(params.data.threadId)) {
      return c.json(submitRun.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const body = submitRun.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success)
      return c.json(submitRun.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = runs.submit(params.data.threadId, body.data);
    if ("receipt" in result)
      return c.json(submitRun.json[result.status].parse(result.receipt), result.status);
    return c.json(
      submitRun.json[result.status].parse({ error: { code: result.code } }),
      result.status,
    );
  });

  app.get(events.path, (c) => {
    const params = events.request.params.safeParse(c.req.param());
    if (!params.success || !runs.hasThread(params.data.threadId)) {
      return c.json(events.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const headers = events.request.headers.safeParse(c.req.header());
    if (!headers.success)
      return c.json(events.json[400].parse({ error: { code: "invalid_event_cursor" } }), 400);
    const cursor = headers.data["last-event-id"] ?? 0;
    const { threadId } = params.data;
    const response = streamSSE(c, async (stream) => {
      const disconnected = new AbortController();
      stream.onAbort(() => disconnected.abort());
      const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
      // Flush headers even when nothing has happened. Comments never move the cursor.
      await stream.write(": connected\n\n");
      for await (const frame of runs.events.follow(threadId, cursor, signal)) {
        if (frame)
          await stream.writeSSE({
            id: String(frame.id),
            event: frame.event,
            data: JSON.stringify(frame.data),
          });
        else await stream.write(": keepalive\n\n");
      }
    });
    // Hono's SSE helper sets no-cache; private events must not be stored at all.
    response.headers.set("Cache-Control", "no-store");
    return response;
  });

  return {
    app,
    close() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      try {
        runs.stop();
      } finally {
        db.close();
      }
    },
  };
}

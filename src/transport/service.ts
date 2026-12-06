import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { httpEndpoints } from "../contracts/index.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { eventEpoch } from "../orchestration/events.js";
import type { Relay } from "../orchestration/relay.js";
import { RunService } from "../orchestration/runs.js";
import { createDeskAgentRunner } from "../runtime/command-desk-agent.js";
import { BotGroups } from "../state/bots.js";
import { openDatabase } from "../state/db.js";

export type { Relay, RelayTurn } from "../orchestration/relay.js";

const digest = (token: string) => createHash("sha256").update(token).digest();

// P1 reads these columns as SQLite TEXT. Reject strings that would be changed on readback:
// UTF-8 replaces lone surrogates, and Node 22 truncates TEXT at NUL.
const canRoundTripText = (text: string | undefined) =>
  text === undefined || (!text.includes("\0") && !/\p{Surrogate}/u.test(text));

export function createService({
  dbPath,
  accessToken,
  relay,
  env = process.env,
}: {
  dbPath: string;
  accessToken: string;
  relay: Relay;
  env?: NodeJS.ProcessEnv;
}) {
  const {
    workspace,
    createBot,
    updateBot,
    deleteBot,
    getBotMemory,
    updateBotMemory,
    createGroup,
    updateGroup,
    thread,
    submitRun,
    cancelRun,
    steerRun,
    events,
    deskSnapshot,
    createTopic,
    deskSession,
    deskSendMessage,
    deskResolveAttention,
    deskHandBackWorker,
    deskStopWorker,
    deskGetPage,
    deskSetPageCheckState,
    deskCreatePageAnnotation,
    deskDeletePageAnnotation,
    deskSubmitPageAnnotations,
    deskApplyPageChange,
    deskEvents,
  } = httpEndpoints;
  if (!workspace.request.headers.safeParse({ authorization: `Bearer ${accessToken}` }).success) {
    throw new Error("ACCESS_TOKEN must be nonempty and contain no whitespace");
  }
  const key = digest(accessToken);
  const db = openDatabase(dbPath);
  let runs: RunService;
  let desk: DeskCoordinator;
  try {
    runs = new RunService(db, relay);
    const capabilityRegistry = createTopicCapabilityRegistry((topicId) =>
      desk.store.getTopicCapabilityPackIds(topicId),
    );
    const deskRunner = createDeskAgentRunner({ env, capabilityRegistry });
    desk = new DeskCoordinator(db, deskRunner, env);
  } catch (error) {
    db.close();
    throw error;
  }
  const botGroups = new BotGroups(db);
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

  app.get(workspace.path, (c) => c.json(workspace.json[200].parse(runs.workspace()), 200));

  app.post(createBot.path, async (c) => {
    const body = createBot.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (
      !body.success ||
      !canRoundTripText(body.data.instructions) ||
      !canRoundTripText(body.data.roleSummary)
    )
      return c.json(createBot.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = botGroups.createBot(body.data);
    return "bot" in result
      ? c.json(createBot.json[201].parse(result.bot), 201)
      : c.json(createBot.json[409].parse({ error: { code: result.code } }), 409);
  });

  app.patch(updateBot.path, async (c) => {
    const params = updateBot.request.params.safeParse(c.req.param());
    if (!params.success)
      return c.json(updateBot.json[404].parse({ error: { code: "bot_not_found" } }), 404);
    const body = updateBot.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (
      !body.success ||
      !canRoundTripText(body.data.instructions) ||
      !canRoundTripText(body.data.roleSummary)
    )
      return c.json(updateBot.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = botGroups.updateBot(params.data.botId, body.data);
    return "bot" in result
      ? c.json(updateBot.json[200].parse(result.bot), 200)
      : c.json(
          updateBot.json[result.status].parse({ error: { code: result.code } }),
          result.status,
        );
  });

  app.delete(deleteBot.path, (c) => {
    const params = deleteBot.request.params.safeParse(c.req.param());
    if (!params.success)
      return c.json(deleteBot.json[404].parse({ error: { code: "bot_not_found" } }), 404);
    const result = botGroups.deleteBot(params.data.botId);
    return "deleted" in result
      ? c.json(deleteBot.json[200].parse(result.deleted), 200)
      : c.json(
          deleteBot.json[result.status].parse({ error: { code: result.code } }),
          result.status,
        );
  });

  app.get(getBotMemory.path, (c) => {
    const params = getBotMemory.request.params.safeParse(c.req.param());
    if (!params.success)
      return c.json(getBotMemory.json[404].parse({ error: { code: "bot_not_found" } }), 404);
    const result = botGroups.getBotMemory(params.data.botId);
    return "memory" in result
      ? c.json(getBotMemory.json[200].parse(result.memory), 200)
      : c.json(
          getBotMemory.json[result.status].parse({ error: { code: result.code } }),
          result.status,
        );
  });

  app.put(updateBotMemory.path, async (c) => {
    const params = updateBotMemory.request.params.safeParse(c.req.param());
    if (!params.success)
      return c.json(updateBotMemory.json[404].parse({ error: { code: "bot_not_found" } }), 404);
    const body = updateBotMemory.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripText(body.data.content))
      return c.json(updateBotMemory.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = botGroups.updateBotMemory(params.data.botId, body.data.content);
    return "memory" in result
      ? c.json(updateBotMemory.json[200].parse(result.memory), 200)
      : c.json(
          updateBotMemory.json[result.status].parse({ error: { code: result.code } }),
          result.status,
        );
  });

  app.post(createGroup.path, async (c) => {
    const body = createGroup.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripText(body.data.name))
      return c.json(createGroup.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = botGroups.createGroup(body.data);
    return "group" in result
      ? c.json(createGroup.json[201].parse(result.group), 201)
      : c.json(createGroup.json[409].parse({ error: { code: result.code } }), 409);
  });

  app.patch(updateGroup.path, async (c) => {
    const params = updateGroup.request.params.safeParse(c.req.param());
    if (!params.success)
      return c.json(updateGroup.json[404].parse({ error: { code: "group_not_found" } }), 404);
    const body = updateGroup.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success || !canRoundTripText(body.data.name))
      return c.json(updateGroup.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = botGroups.updateGroup(params.data.groupId, body.data);
    return "group" in result
      ? c.json(updateGroup.json[200].parse(result.group), 200)
      : c.json(
          updateGroup.json[result.status].parse({ error: { code: result.code } }),
          result.status,
        );
  });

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

  app.post(cancelRun.path, (c) => {
    const params = cancelRun.request.params.safeParse(c.req.param());
    if (!params.success || !runs.hasThread(params.data.threadId)) {
      return c.json(cancelRun.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const { threadId, runId } = params.data;
    const result = runs.cancel(threadId, runId);
    return "run" in result
      ? c.json(cancelRun.json[200].parse(result.run), 200)
      : c.json(
          cancelRun.json[result.status].parse({ error: { code: result.code } }),
          result.status,
        );
  });

  app.post(steerRun.path, async (c) => {
    const params = steerRun.request.params.safeParse(c.req.param());
    if (!params.success || !runs.hasThread(params.data.threadId)) {
      return c.json(steerRun.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const body = steerRun.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success)
      return c.json(steerRun.json[400].parse({ error: { code: "invalid_request" } }), 400);
    const result = runs.steer(params.data.threadId, params.data.runId, body.data);
    return "receipt" in result
      ? c.json(steerRun.json[200].parse(result.receipt), 200)
      : c.json(steerRun.json[result.status].parse({ error: { code: result.code } }), result.status);
  });

  app.get(events.path, (c) => {
    const params = events.request.params.safeParse(c.req.param());
    if (!params.success || !runs.hasThread(params.data.threadId)) {
      return c.json(events.json[404].parse({ error: { code: "thread_not_found" } }), 404);
    }
    const headers = events.request.headers.safeParse(c.req.header());
    if (!headers.success)
      return c.json(events.json[400].parse({ error: { code: "invalid_event_cursor" } }), 400);
    const lastEventId = headers.data["last-event-id"];
    const match = lastEventId?.match(/^(?:([^:]+):)?(\d+)$/);
    if (lastEventId !== undefined && !match) {
      return c.json(events.json[400].parse({ error: { code: "invalid_event_cursor" } }), 400);
    }
    const epoch = match?.[1];
    const cursor = match ? Number(match[2]) : 0;
    const { threadId } = params.data;
    if (!Number.isSafeInteger(cursor) || !runs.events.accepts(threadId, epoch, cursor)) {
      return c.json(events.json[409].parse({ error: { code: "event_cursor_reset" } }), 409);
    }
    const response = streamSSE(c, async (stream) => {
      const disconnected = new AbortController();
      stream.onAbort(() => disconnected.abort());
      const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
      // Flush headers even when nothing has happened. Comments never move the cursor.
      await stream.write(": connected\n\n");
      for await (const frame of runs.events.follow(threadId, cursor, signal)) {
        if (frame)
          await stream.writeSSE({
            id: `${eventEpoch}:${frame.id}`,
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

  app.get(deskSnapshot.path, (c) =>
    c.json(deskSnapshot.json[200].parse(desk.getDeskSnapshot()), 200),
  );

  app.post(createTopic.path, async (c) => {
    const body = createTopic.request.body.safeParse(await c.req.json().catch(() => undefined));
    if (
      !body.success ||
      !canRoundTripText(body.data.title) ||
      !canRoundTripText(body.data.memoryDoc)
    ) {
      return c.json(createTopic.json[400].parse({ error: { code: "invalid_request" } }), 400);
    }
    const created = desk.createTopic(body.data);
    return c.json(createTopic.json[201].parse(created), 201);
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
    if (!body.success || !canRoundTripText(body.data.text)) {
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
    if (!body.success) {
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

  app.get(deskGetPage.path, (c) => {
    const params = deskGetPage.request.params.safeParse(c.req.param());
    const page = params.success ? desk.getPage(params.data.pageId) : null;
    return page
      ? c.json(deskGetPage.json[200].parse(page), 200)
      : c.json(deskGetPage.json[404].parse({ error: { code: "page_not_found" } }), 404);
  });

  app.put(deskSetPageCheckState.path, async (c) => {
    const params = deskSetPageCheckState.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskSetPageCheckState.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskSetPageCheckState.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success) {
      return c.json(
        deskSetPageCheckState.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.setPageCheckState(params.data.pageId, params.data.blockId, body.data.checked);
    if (res.status === 200) {
      return c.json(deskSetPageCheckState.json[200].parse(res.checkState), 200);
    }
    return c.json(deskSetPageCheckState.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskCreatePageAnnotation.path, async (c) => {
    const params = deskCreatePageAnnotation.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskCreatePageAnnotation.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskCreatePageAnnotation.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripText(body.data.body)) {
      return c.json(
        deskCreatePageAnnotation.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.createPageAnnotation(params.data.pageId, body.data.blockId, body.data.body);
    if (res.status === 201) {
      return c.json(deskCreatePageAnnotation.json[201].parse(res.annotation), 201);
    }
    return c.json(deskCreatePageAnnotation.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.delete(deskDeletePageAnnotation.path, (c) => {
    const params = deskDeletePageAnnotation.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskDeletePageAnnotation.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const res = desk.deletePageAnnotation(params.data.pageId, params.data.annotationId);
    if (res.status === 200) {
      return c.json(deskDeletePageAnnotation.json[200].parse({ id: res.id }), 200);
    }
    return c.json(deskDeletePageAnnotation.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskSubmitPageAnnotations.path, async (c) => {
    const params = deskSubmitPageAnnotations.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskSubmitPageAnnotations.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskSubmitPageAnnotations.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripText(body.data.submissionId)) {
      return c.json(
        deskSubmitPageAnnotations.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = await desk.submitPageAnnotations(params.data.pageId, body.data.submissionId);
    if (res.status === 200) {
      return c.json(deskSubmitPageAnnotations.json[200].parse(res.data), 200);
    }
    return c.json(
      deskSubmitPageAnnotations.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskApplyPageChange.path, async (c) => {
    const params = deskApplyPageChange.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskApplyPageChange.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskApplyPageChange.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripText(body.data.changeSummary)) {
      return c.json(
        deskApplyPageChange.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.applyPageChange(params.data.pageId, body.data);
    if (res.status === 200) {
      return c.json(deskApplyPageChange.json[200].parse(res.page), 200);
    }
    return c.json(
      deskApplyPageChange.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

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
        runs.stop();
      } finally {
        db.close();
      }
    },
  };
}

import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { httpEndpoints } from "../contracts/index.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { createDeskAgentRunner } from "../runtime/command-desk-agent.js";
import { openDatabase } from "../state/db.js";
import { registerScheduleRoutes } from "./schedule-routes.js";
import { registerTopicSurfaceRoutes } from "./topic-surface-routes.js";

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
    deskGetPage,
    deskDeletePage,
    deskExportPageMarkdown,
    deskSetPageCheckState,
    deskCreatePageAnnotation,
    deskDeletePageAnnotation,
    deskSubmitPageAnnotations,
    deskApplyPageChange,
    deskCreateTopicPage,
    deskUpdatePageMeta,
    deskUserEditPageBlock,
    deskUserMutatePageBlocks,
    deskRevertPageBlock,
    deskResolvePageSuggestion,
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
    const deskRunner = createDeskAgentRunner({ env, capabilityRegistry });
    desk = new DeskCoordinator(db, deskRunner, env);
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

  app.get(deskGetPage.path, (c) => {
    const params = deskGetPage.request.params.safeParse(c.req.param());
    const page = params.success ? desk.getPage(params.data.pageId) : null;
    return page
      ? c.json(deskGetPage.json[200].parse(page), 200)
      : c.json(deskGetPage.json[404].parse({ error: { code: "page_not_found" } }), 404);
  });

  app.delete(deskDeletePage.path, (c) => {
    const params = deskDeletePage.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskDeletePage.json[404].parse({ error: { code: "page_not_found" } }), 404);
    }
    const res = desk.deletePage(params.data.pageId);
    if (res.status === 200) return c.json(deskDeletePage.json[200].parse(res.data), 200);
    return c.json(deskDeletePage.json[res.status].parse({ error: { code: res.code } }), res.status);
  });

  app.get(deskExportPageMarkdown.path, (c) => {
    const params = deskExportPageMarkdown.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskExportPageMarkdown.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const res = desk.exportPageMarkdown(params.data.pageId);
    if (res.status === 200) return c.json(deskExportPageMarkdown.json[200].parse(res.data), 200);
    return c.json(deskExportPageMarkdown.json[404].parse({ error: { code: res.code } }), 404);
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
    if (!body.success || !canRoundTripJson(body.data)) {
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
    if (!body.success || !canRoundTripJson(body.data)) {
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
    if (!body.success || !canRoundTripJson(body.data)) {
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
    if (!body.success || !canRoundTripJson(body.data)) {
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

  app.post(deskCreateTopicPage.path, async (c) => {
    const params = deskCreateTopicPage.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskCreateTopicPage.json[404].parse({ error: { code: "topic_not_found" } }),
        404,
      );
    }
    const body = deskCreateTopicPage.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskCreateTopicPage.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.createTopicPage(params.data.topicId, body.data);
    if (res.status === 201) {
      return c.json(deskCreateTopicPage.json[201].parse(res.page), 201);
    }
    return c.json(
      deskCreateTopicPage.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.patch(deskUpdatePageMeta.path, async (c) => {
    const params = deskUpdatePageMeta.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(deskUpdatePageMeta.json[404].parse({ error: { code: "page_not_found" } }), 404);
    }
    const body = deskUpdatePageMeta.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskUpdatePageMeta.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.updatePageMeta(params.data.pageId, body.data);
    if (res.status === 200) {
      return c.json(deskUpdatePageMeta.json[200].parse(res.page), 200);
    }
    return c.json(deskUpdatePageMeta.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.patch(deskUserEditPageBlock.path, async (c) => {
    const params = deskUserEditPageBlock.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskUserEditPageBlock.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskUserEditPageBlock.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskUserEditPageBlock.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.editPageBlockByUser(params.data.pageId, params.data.blockId, body.data);
    if (res.status === 200) {
      return c.json(deskUserEditPageBlock.json[200].parse(res.page), 200);
    }
    return c.json(
      deskUserEditPageBlock.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskUserMutatePageBlocks.path, async (c) => {
    const params = deskUserMutatePageBlocks.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskUserMutatePageBlocks.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskUserMutatePageBlocks.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskUserMutatePageBlocks.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.mutatePageBlocksByUser(params.data.pageId, body.data);
    if (res.status === 200) {
      return c.json(deskUserMutatePageBlocks.json[200].parse(res.page), 200);
    }
    return c.json(
      deskUserMutatePageBlocks.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskRevertPageBlock.path, async (c) => {
    const params = deskRevertPageBlock.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskRevertPageBlock.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskRevertPageBlock.request.body.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskRevertPageBlock.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.revertPageBlock(params.data.pageId, params.data.blockId, body.data);
    if (res.status === 200) {
      return c.json(deskRevertPageBlock.json[200].parse(res.page), 200);
    }
    return c.json(deskRevertPageBlock.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskResolvePageSuggestion.path, async (c) => {
    const params = deskResolvePageSuggestion.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskResolvePageSuggestion.json[404].parse({ error: { code: "page_not_found" } }),
        404,
      );
    }
    const body = deskResolvePageSuggestion.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskResolvePageSuggestion.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.resolvePageSuggestion(params.data.pageId, params.data.suggestionId, body.data);
    if (res.status === 200) {
      return c.json(deskResolvePageSuggestion.json[200].parse(res.page), 200);
    }
    return c.json(
      deskResolvePageSuggestion.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  registerScheduleRoutes(app, desk, canRoundTripJson);
  registerTopicSurfaceRoutes(app, desk, canRoundTripJson);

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

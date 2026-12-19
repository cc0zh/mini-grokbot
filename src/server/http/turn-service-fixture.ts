import { randomUUID } from "node:crypto";
import type { DatabaseSync, Session } from "node:sqlite";
import type { z } from "zod";
import {
  type CreateTopicBody,
  type DeskActionName,
  type DeskActionOf,
  type DeskActionResult,
  type DeskCreateSessionBody,
  type DeskSendMessageBody,
  deskActions,
  deskProjectViews,
  httpEndpoints,
} from "../../shared/http.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { createService } from "./service.js";

export async function waitForDesk(events: DeskEventBus, ready: () => boolean): Promise<void> {
  if (ready()) return;
  for await (const _ of events.follow(events.cursor(), AbortSignal.timeout(10_000))) {
    if (ready()) return;
  }
  throw new Error("Desk did not reach the expected state");
}

type Options = Parameters<typeof createService>[0];

/** Replay committed rows into a fresh in-memory database before startup recovery runs. */
export function captureDatabase() {
  let journal: Session;
  return {
    record(db: DatabaseSync) {
      journal = db.createSession();
    },
    checkpoint() {
      const changes = journal.changeset();
      journal.close();
      return (db: DatabaseSync) => {
        if (!db.applyChangeset(changes)) throw new Error("Failed to restore committed rows");
      };
    },
  };
}

export function createTurnService(
  llmFetch: typeof fetch,
  options: Partial<Omit<Options, "llmFetch" | "accessToken" | "dbPath">> = {},
) {
  const accessToken = "turn-test";
  const service = createService({
    dbPath: ":memory:",
    builtinSkillsDir: null,
    globalSkillsDir: null,
    traceDir: null,
    ...options,
    accessToken,
    llmFetch,
    env: {
      OPENAI_MODEL: "turn-model",
      OPENAI_BASE_URL: "https://model.invalid/v1",
      OPENAI_API_KEY: "offline-turn-key",
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      ...options.env,
    },
  });
  const { desk, app } = service;
  const headers = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
  const post = (path: string, data: unknown) =>
    app.request(path, { method: "POST", headers, body: JSON.stringify(data) });
  const send = (
    threadId: string,
    body: Omit<DeskSendMessageBody, "submissionId"> & { submissionId?: string },
  ) =>
    post(httpEndpoints.deskSendMessage.path.replace(":threadId", encodeURIComponent(threadId)), {
      submissionId: randomUUID(),
      ...body,
    });
  return {
    ...service,
    store: desk.store,
    events: desk.events,
    post,
    async createTopic(body: CreateTopicBody) {
      const ep = httpEndpoints.createTopic;
      const response = await post(ep.path, body);
      if (!response.ok) throw new Error(await response.text());
      return ep.json[201].parse(await response.json());
    },
    async createWorker(body: DeskCreateSessionBody) {
      const ep = httpEndpoints.deskCreateSession;
      const response = await post(ep.path, body);
      if (!response.ok) throw new Error(await response.text());
      return ep.json[201].parse(await response.json());
    },
    async projectView<V extends keyof typeof deskProjectViews>(
      topicId: string,
      view: V,
      query: Record<string, string> = {},
    ): Promise<z.output<(typeof deskProjectViews)[V]>> {
      const route = httpEndpoints.deskProjectView.path.replace(
        ":topicId",
        encodeURIComponent(topicId),
      );
      const response = await app.request(`${route}?${new URLSearchParams({ ...query, view })}`, {
        headers,
      });
      if (!response.ok) throw new Error(await response.text());
      return deskProjectViews[view].parse(await response.json()) as z.output<
        (typeof deskProjectViews)[V]
      >;
    },
    async session(threadId: string) {
      const endpoint = httpEndpoints.deskSession;
      const response = await app.request(
        endpoint.path.replace(":threadId", encodeURIComponent(threadId)),
        { headers },
      );
      if (!response.ok) throw new Error(`Cannot load Desk session ${threadId}`);
      return endpoint.json[200].parse(await response.json());
    },
    send,
    async sendAndWait(threadId: string, text: string) {
      const res = await send(threadId, { text });
      if (!res.ok) throw new Error(await res.text());
      await waitForDesk(desk.events, () => desk.store.getActiveRunId(threadId) === null);
      return desk.store.getLatestRun(threadId);
    },
    async perform<A extends DeskActionName>(
      action: A,
      args: Omit<DeskActionOf<A>, "action">,
    ): Promise<DeskActionResult<A>> {
      const res = await post(httpEndpoints.deskAction.path, { action, ...args });
      if (!res.ok) throw new Error(await res.text());
      return deskActions[action].responseSchema.parse(await res.json()) as DeskActionResult<A>;
    },
    action: (body: unknown) => post(httpEndpoints.deskAction.path, body),
    wait: (ready: () => boolean) => waitForDesk(desk.events, ready),
  };
}

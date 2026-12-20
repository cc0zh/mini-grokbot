import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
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
import type { SqliteDatabase } from "../infra/sqlite-executor.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import type { Clock } from "../infra/timers.js";
import { createAgentTurnDriver } from "../session/session-driver.js";
import { createSessionStore } from "../session/session-store.js";
import type { ToolExecutionCapture } from "../session/session-types.js";
import { createTopicCapabilityRegistry } from "../tools/tool-core.js";
import { createService } from "./service.js";

export type { ToolExecutionCapture };

export function createStoreFixture(db: SqliteDatabase, workspacePath?: string) {
  return createSessionStore(db, workspacePath);
}

export function createMaintenanceDriver(
  env: NodeJS.ProcessEnv,
  clock: Clock,
  llmFetch: typeof fetch,
) {
  const driver = createAgentTurnDriver({
    env,
    clock,
    llmFetch,
    capabilityRegistry: createTopicCapabilityRegistry(() => []),
  });
  if (!driver.distillTopicMemory) throw new Error("Missing memory maintenance driver");
  return { distillTopicMemory: driver.distillTopicMemory };
}

export async function waitForDesk(events: DeskEventBus, ready: () => boolean): Promise<void> {
  if (ready()) return;
  for await (const _ of events.follow(events.cursor(), AbortSignal.timeout(10_000))) {
    if (ready()) return;
  }
  throw new Error("Desk did not reach the expected state");
}

type Options = Partial<Omit<Parameters<typeof createService>[0], "llmFetch" | "accessToken">>;

export function createTurnTempDir() {
  const root = mkdtempSync(join(tmpdir(), "mgb-turn-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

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
        // INSERT on messages rebuilds FTS from the restored rowids. Replaying the
        // source database's shadow pages as well corrupts the destination index.
        const filter = (table: string) => !table.startsWith("messages_fts_");
        if (!db.applyChangeset(changes, { filter }))
          throw new Error("Failed to restore committed rows");
      };
    },
  };
}

export function createTurnService(llmFetch: typeof fetch, options: Options = {}) {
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
  onTestFinished(async () => {
    await service.close();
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
    async sendAndWait(threadId: string, text: string, attachments?: string[]) {
      const res = await send(threadId, { text, attachments });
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

type ProjectOptions = Options &
  Pick<CreateTopicBody, "capabilityPackIds" | "autoDispatch"> & {
    topicTitle?: string;
    files?: Readonly<Record<string, string | Uint8Array>>;
  };

/** Seed files before creating the topic over HTTP. LIFO cleanup closes SQLite before rm. */
export async function createTurnProject(llmFetch: typeof fetch, options: ProjectOptions = {}) {
  const { files, topicTitle, capabilityPackIds, autoDispatch, ...serviceOptions } = options;
  const root = createTurnTempDir();
  const workspace = join(root, "workspace");
  const sandboxRoot = join(root, "sandboxes");
  const skills = join(root, "skills");
  for (const dir of [workspace, sandboxRoot, skills]) mkdirSync(dir);
  for (const [name, body] of Object.entries(files ?? {})) {
    const path = resolve(workspace, name);
    if (!path.startsWith(workspace + sep)) throw new Error(`Invalid fixture path: ${name}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  const env = {
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_GLOBAL_WORKFLOWS_DIR: join(root, "workflows"),
    ...serviceOptions.env,
  };
  const fx = createTurnService(llmFetch, { globalSkillsDir: skills, ...serviceOptions, env });
  const topic = await fx.createTopic({
    title: topicTitle ?? "Turn project",
    workspacePath: workspace,
    capabilityPackIds,
    autoDispatch,
  });
  const topicId = topic.id;
  const coworker = async (name = "同事") => (await fx.createWorker({ topicId, name })).id;
  const cards = () => fx.store.listAttentionItems({ topicId, status: "open" });
  return { ...fx, root, workspace, sandboxRoot, skills, env, topic, topicId, coworker, cards };
}

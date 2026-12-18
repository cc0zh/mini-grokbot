import type { RunOwnerKind } from "../../shared/session-protocol.js";
import { openDatabase, type SqliteDatabase } from "../infra/sqlite-executor.js";
import { TraceStore } from "../infra/trace-store.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import { createDeskRuntime } from "./desk-runtime.js";
import { createInertTurnDriver } from "./driver-test-fixture.js";
import { sessionEnvironment } from "./session-policies.js";
import { createSessionStore } from "./session-store.js";

type NarrowRuntimeFixtureOptions = Partial<
  Pick<
    Parameters<typeof createDeskRuntime>[0],
    | "driver"
    | "env"
    | "globalMemoryDir"
    | "defaultWorkspacesDir"
    | "skillSessions"
    | "snapshots"
    | "workflows"
    | "memory"
    | "schedules"
    | "onTurnSettled"
  >
> & {
  readonly dbPath?: string;
  readonly db?: SqliteDatabase;
  readonly ownsDb?: boolean;
  readonly traceDir?: string | null;
  readonly attachments?: { has(sha256: string): boolean };
};

export function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  const env = options.env ?? {};
  const store = createSessionStore(db, options.traceDir ?? null, env);
  const snapshots = options.snapshots ?? getSnapshotStore(db);
  const traces = options.traceDir ? new TraceStore(options.traceDir, env) : undefined;
  const driver = options.driver ?? createInertTurnDriver();
  const background: Promise<unknown>[] = [];
  const { desk, workflowRunner, scheduleRunner, liveHandles, skillSessions } = createDeskRuntime({
    store,
    env,
    driver,
    traces,
    globalMemoryDir: options.globalMemoryDir,
    defaultWorkspacesDir: options.defaultWorkspacesDir,
    snapshots,
    workflows: options.workflows,
    memory: options.memory,
    schedules: options.schedules,
    skillSessions: options.skillSessions,
    hasAttachment: options.attachments?.has.bind(options.attachments),
    skipStartupReconcile: true,
    onTurnSettled: options.onTurnSettled,
    runGuarded(_label, fn) {
      const task = fn();
      background.push(task);
      void task.catch(() => {});
    },
  });

  const { events } = desk;
  const delegatedSpawns: Array<{ workerSessionId: string; task: string; ownerKind: RunOwnerKind }> =
    [];
  const unsubscribe = events.subscribe(({ event, data }) => {
    if (event !== "desk.run_started" || data.role === "secretary") return;
    const run = store.getLatestRun(data.threadId);
    if (!run || run.id !== data.runId || run.ownerKind === "human") return;
    const message = store.listMessages(data.threadId).find((m) => m.id === run.inputMessageId);
    if (message)
      delegatedSpawns.push({
        workerSessionId: data.threadId,
        task: message.text,
        ownerKind: run.ownerKind,
      });
  });

  const ctx = {
    ...desk,
    env: sessionEnvironment(env),
    traces,
    liveHandles,
    skillSessions,
    workflowRunner,
    snapshots,
    memory: options.memory,
    emitUpdate: events.emitUpdate,
  };
  return {
    db,
    store,
    events,
    liveHandles,
    driver,
    workflowRunner,
    scheduleRunner,
    ctx,
    delegatedSpawns,
    buildTopicView(topicId: string) {
      const view = desk.getDeskSnapshot().topics.find((t) => t.id === topicId);
      if (!view) throw new Error(`Topic not found: ${topicId}`);
      return view;
    },
    async flushBackground() {
      while (background.length > 0) await Promise.all(background.splice(0));
    },
    close() {
      unsubscribe();
      scheduleRunner.stop();
      desk.shutdown();
      if (ownsDb) db.close();
    },
  };
}

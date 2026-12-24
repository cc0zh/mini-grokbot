import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createKernelApp, type ModuleRegistration } from "./app.js";
import { createAttachmentsModule } from "./attachments/module.js";
import { createCollaborationModule } from "./collaboration/module.js";
import {
  deriveCapability,
  getCapabilityBadge,
  grant,
  grantModuleStorage,
  type ModuleStorageCapability,
} from "./core/capabilities.js";
import { createScopedDecisionGatePort, openPendingDecision } from "./core/decisions.js";
import { createSpawnTurn, type SpawnTurnCapability } from "./core/execution.js";
import { createScopedJobPort } from "./core/jobs.js";
import { type BusinessModule, collectJobHandlers } from "./core/module.js";
import { createKernelRuntime, type KernelRuntime } from "./core/runtime.js";
import { IncompatibleDatabaseError } from "./db.js";
import { sseText, sseToolCall } from "./http/openai-stream-fixture.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { createMemoryModule } from "./memory/module.js";
import { openAppDb } from "./module-storage.js";
import { createSchedulesModule } from "./schedules/module.js";
import { SCHEDULE_TABLES, scheduleData } from "./schedules/store.js";
import { createSecretaryModule } from "./secretary/module.js";
import { SessionEngine } from "./session.js";
import { createSkillsModule } from "./skills/module.js";
import { createWorkflowModule } from "./workflow/module.js";
import { WORKFLOW_TABLES, workflowData } from "./workflow/store.js";
import { rmSafeSync } from "./workspace.js";

function workspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fitness-"));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}
const declarations = readdirSync(import.meta.dirname).flatMap((id) => {
  const file = path.join(import.meta.dirname, id, "module.manifest.json");
  return existsSync(file)
    ? [JSON.parse(readFileSync(file, "utf8")) as { id: string; tables: string[] }]
    : [];
});

// Exercise real module factories with a one-at-a-time omission in the session
// registry. HTTP routing and attachment loader wiring are separate in app.ts.
it.each(declarations)(
  "ordinary session works with $id absent from the registry",
  async ({ id }) => {
    const ws = workspace();
    const file = path.join(ws, "data.sqlite");
    const host = {
      dbPath: file,
      accessToken: "test",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async () => sseText("ok"),
    };
    const original = createKernelApp(host);
    let scheduleId: string;
    try {
      original.db.upsertTopic({ id: "p", title: "p", workspacePath: ws });
      original.db.upsertThread({ id: "t", topicId: "p", title: "t" });
      const createRes = await original.app.request("/api/schedules", {
        method: "POST",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({
          kind: "once",
          topicId: "p",
          prompt: "later",
          title: "retained",
        }),
      });
      expect(createRes.status).toBe(201);
      scheduleId = ((await createRes.json()) as { schedule: { id: string } }).schedule.id;
      const patchRes = await original.app.request(`/api/schedules/${scheduleId}`, {
        method: "PATCH",
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(patchRes.status).toBe(200);
    } finally {
      await original.close();
    }
    const db = openAppDb(file, {});
    let runtime: KernelRuntime | undefined;
    const getJobs = () => {
      if (!runtime) throw Error("Unexpected early lookup");
      return runtime.jobs;
    };
    const lookup = grant(db, "lookup", "getTopic");
    const emit = () => {};
    const wfCap = () =>
      workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, reason) => runtime?.cancelDecision(id, reason),
        },
      );
    const schedCap = () =>
      scheduleData(
        grantModuleStorage(
          db,
          "schedules",
          SCHEDULE_TABLES,
          "transaction",
          "afterCommit",
          "getTopic",
          "getThread",
          "upsertThread",
        ),
      );
    const factories: Record<string, () => BusinessModule> = {
      memory: () => createMemoryModule({ db: lookup, globalDataDir: ws, defaultWorkspacePath: ws }),
      skills: () =>
        createSkillsModule({
          db: lookup,
          defaultWorkspacePath: ws,
          builtinSkillsDir: ws,
          globalSkillsDir: ws,
        }),
      attachments: () => createAttachmentsModule({ db: lookup }),
      workflow: () =>
        createWorkflowModule({
          db: wfCap(),
          defaultWorkspacePath: ws,
          spawnTurn: createSpawnTurn({ badge: "workflow", getJobs, db }),
          emit,
          trackInFlight: (p) => p,
        }),
      secretary: () =>
        createSecretaryModule({
          db: grant(
            db,
            "secretary",
            "getTopic",
            "upsertThread",
            "getThread",
            "listTopics",
            "listThreads",
            "getActiveRunForThread",
            "listPendingDecisions",
            "getDecision",
          ),
          spawnTurn: createSpawnTurn({ badge: "secretary", getJobs, db }),
          settleDecision: (q) => runtime!.decisionService.settle(q),
          emit,
        }),
      collaboration: () =>
        createCollaborationModule({
          db: deriveCapability(
            grant(db, "collaboration", "clock", "getThread", "upsertThread", "updateThreadRefs"),
            { trace: Object.freeze({ record: db.trace.record }) },
          ),
          spawnTurn: createSpawnTurn({ badge: "collaboration", getJobs, db }),
          emit,
        }),
      schedules: () =>
        createSchedulesModule({
          db: schedCap(),
          spawnTurn: createSpawnTurn({ badge: "schedules", getJobs, db }),
          emit,
          trackInFlight: (p) => p,
          autoStart: false,
        }),
    };
    const modules: BusinessModule[] = [];
    try {
      expect(Object.keys(factories).sort()).toEqual(declarations.map((m) => m.id).sort());
      for (const [name, create] of Object.entries(factories)) {
        if (name === id) continue;
        const mod = create();
        modules.push(mod);
        expect(mod.id).toBe(name);
        mod.initDb?.();
      }
      const engine = new SessionEngine({
        db,
        modules,
        baseUrl: "https://model.invalid",
        apiKey: "test",
        model: "fixture",
        llmFetch: host.llmFetch,
      });
      runtime = createKernelRuntime({
        db,
        engine,
        defaultWorkspacePath: ws,
        canContinueTurn: true,
        commandHandlers: collectJobHandlers(modules),
        continuationHandlers: modules.flatMap(
          (m) => m.createDecisionContinuationHandlers?.() ?? [],
        ),
      });
      runtime.recover();
      for (const mod of modules) mod.start?.();
      expect(
        (await runtime.execute({ threadId: "t", workspacePath: ws, inputText: "hello" })).replyText,
      ).toBe("ok");
    } finally {
      for (const mod of modules.reverse()) await mod.close?.();
      await runtime?.close();
      db.close();
    }
    const restored = createKernelApp(host);
    try {
      const listRes = await restored.app.request("/api/schedules", {
        headers: { authorization: "Bearer test" },
      });
      expect(listRes.status).toBe(200);
      const { schedules } = (await listRes.json()) as {
        schedules: Array<{ id: string; title: string }>;
      };
      expect(schedules.find((s) => s.id === scheduleId)?.title).toBe("retained");
    } finally {
      await restored.close();
    }
  },
);

it("scoped job and decision-gate ports enforce module prefix and owner isolation", () => {
  const db = openAppDb(":memory:", {});
  onTestFinished(() => db.close());

  const submitted: string[] = [];
  const jobPort = createScopedJobPort("workflow", () => ({
    submit(req) {
      submitted.push(req.kind);
      return { job: { id: "job_1" } as never, deduplicated: false };
    },
    async waitForJob() {
      return null;
    },
  }));
  expect(Object.isFrozen(jobPort)).toBe(true);
  expect(() => jobPort.submit({ kind: "turn", payload: {} })).toThrow(
    /must start with "workflow\."/,
  );
  expect(() => jobPort.submit({ kind: "schedules.run", payload: {} })).toThrow(
    /must start with "workflow\."/,
  );
  jobPort.submit({ kind: "workflow.advance", payload: {} });
  expect(submitted).toEqual(["workflow.advance"]);

  const canceled: string[] = [];
  const gatePort = createScopedDecisionGatePort({
    ownerKind: "workflow",
    db,
    cancelDecision: (id) => canceled.push(id),
  });
  expect(Object.isFrozen(gatePort)).toBe(true);
  const baseDecision = {
    id: "dec_wf_1",
    topicId: null,
    runId: null,
    threadId: null,
    status: "pending" as const,
    title: "Approve?",
    blocks: [],
    options: [{ id: "ok", label: "OK" }],
    expiresAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
  expect(() =>
    gatePort.requestGate({ ...baseDecision, owner: { kind: "other", id: "o1" } }),
  ).toThrow(/cannot open decision gate/);
  const opened = gatePort.requestGate({
    ...baseDecision,
    owner: { kind: "workflow", id: "wf_1" },
  });
  expect(opened.id).toBe("dec_wf_1");

  openPendingDecision(db, {
    ...baseDecision,
    id: "dec_other_1",
    owner: { kind: "other", id: "o1" },
  });
  expect(() => gatePort.cancelDecision("dec_other_1", "nope")).toThrow(/cannot cancel decision/);
  gatePort.cancelDecision("dec_wf_1", "done");
  expect(canceled).toEqual(["dec_wf_1"]);
});

it("bound storage capabilities match their declared surface at runtime", () => {
  const db = openAppDb(":memory:", {});
  onTestFinished(() => db.close());
  const lookup = grant(db, "lookup", "getTopic");
  const surfaces: Record<string, { db: object; ports: readonly string[]; badge: string }> = {
    attachments: { db: lookup, ports: [], badge: "lookup" },
    collaboration: {
      db: deriveCapability(
        grant(db, "collaboration", "clock", "getThread", "upsertThread", "updateThreadRefs"),
        { trace: Object.freeze({ record: db.trace.record }) },
      ),
      ports: ["runVerifySandbox", "spawnTurn"],
      badge: "collaboration",
    },
    memory: { db: lookup, ports: [], badge: "lookup" },
    schedules: {
      db: scheduleData(
        grantModuleStorage(
          db,
          "schedules",
          SCHEDULE_TABLES,
          "transaction",
          "afterCommit",
          "getTopic",
          "getThread",
          "upsertThread",
        ),
      ),
      ports: ["spawnTurn"],
      badge: "schedules",
    },
    secretary: {
      db: grant(
        db,
        "secretary",
        "getThread",
        "upsertThread",
        "getTopic",
        "listTopics",
        "listThreads",
        "getActiveRunForThread",
        "listPendingDecisions",
        "getDecision",
      ),
      ports: ["settleDecision", "spawnTurn"],
      badge: "secretary",
    },
    skills: { db: lookup, ports: [], badge: "lookup" },
    workflow: {
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "transaction",
          "afterCommit",
        ),
        { requestGate: (input) => openPendingDecision(db, input), cancelDecision: () => {} },
      ),
      ports: ["createJobHandlers", "runAdvanceJob", "runVerifySandbox", "spawnTurn"],
      badge: "workflow",
    },
  };
  expect(Object.keys(surfaces).sort()).toEqual(declarations.map((d) => d.id).sort());
  expect(surfaces.workflow?.ports).toContain("runAdvanceJob");
  for (const [id, surface] of Object.entries(surfaces)) {
    const declaration = JSON.parse(
      readFileSync(path.join(import.meta.dirname, id, "module.manifest.json"), "utf8"),
    ) as { db: string[]; ports: string[] };
    expect(Object.keys(surface.db).sort(), `${id}.db`).toEqual([...declaration.db].sort());
    expect([...surface.ports].sort(), `${id}.ports`).toEqual([...declaration.ports].sort());
    expect(getCapabilityBadge(surface.db), `${id}.badge`).toBe(surface.badge);
    expect(Object.isFrozen(surface.db), `${id}.frozen`).toBe(true);
    expect(surface.db).not.toHaveProperty("raw");
    expect(surface.db).not.toHaveProperty("close");
  }
});

it("third-party extensions receive badged, frozen storage scoped strictly to owned tables", async () => {
  const ws = workspace();
  let capturedDb!: ModuleStorageCapability<
    "getTopic" | "getThread" | "transaction" | "afterCommit"
  >;
  const extension: ModuleRegistration = {
    id: "auditext",
    tables: ["audit_notes"],
    threadId: "t",
    policy: { readOnly: true },
    bind(modDb) {
      capturedDb = modDb;
      return {
        id: "auditext",
        initDb() {
          modDb.applyModuleSchema(
            "CREATE TABLE IF NOT EXISTS audit_notes (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;",
            ["audit_notes"],
          );
        },
      };
    },
  };
  const app = createKernelApp({
    dbPath: ":memory:",
    defaultWorkspacePath: ws,
    accessToken: "test",
    disableScheduleRunner: true,
    extensions: [extension],
  });
  onTestFinished(() => app.close());

  expect(getCapabilityBadge(capturedDb)).toBe("auditext");
  expect(Object.isFrozen(capturedDb)).toBe(true);
  expect(Object.isFrozen(capturedDb.sql)).toBe(true);

  // Owned table works normally
  capturedDb.sql.prepare("INSERT INTO audit_notes (id, body) VALUES (?, ?)").run("n1", "ok");
  expect(capturedDb.sql.prepare("SELECT id, body FROM audit_notes").all()).toEqual([
    { id: "n1", body: "ok" },
  ]);

  // Kernel tables, sibling module tables, ATTACH, disallowed PRAGMA, and unowned DDL fail closed
  expect(() => capturedDb.sql.prepare("SELECT * FROM topics")).toThrow(/SQL guard rejected/);
  expect(() => capturedDb.sql.prepare("SELECT * FROM schedules")).toThrow(/SQL guard rejected/);
  expect(() => capturedDb.sql.prepare("SELECT * FROM workflow_runs")).toThrow(/SQL guard rejected/);
  expect(() => capturedDb.sql.exec("ATTACH DATABASE ':memory:' AS leak")).toThrow(
    /SQL guard rejected/,
  );
  expect(() => capturedDb.sql.exec("PRAGMA foreign_keys = OFF")).toThrow(/SQL guard rejected/);
  expect(() =>
    capturedDb.applyModuleSchema(
      "CREATE TABLE IF NOT EXISTS audit_notes (id TEXT PRIMARY KEY) STRICT; DROP TABLE topics;",
      ["audit_notes"],
    ),
  ).toThrow(/SQL guard rejected/);
});

it("storage declarations agree with the trusted adapters and schedule writes stay local", () => {
  const schema = Object.fromEntries(
    declarations.filter((d) => d.tables.length).map((d) => [d.id, [...d.tables].sort()]),
  );
  expect(schema).toEqual({ schedules: SCHEDULE_TABLES, workflow: [...WORKFLOW_TABLES].sort() });
  const db = openAppDb(":memory:", {});
  onTestFinished(() => db.close());
  const store = scheduleData(
    grantModuleStorage(
      db,
      "schedules",
      SCHEDULE_TABLES,
      "transaction",
      "afterCommit",
      "getTopic",
      "getThread",
      "upsertThread",
    ),
  );
  workflowData(
    grantModuleStorage(
      db,
      "workflow",
      WORKFLOW_TABLES,
      "getTopic",
      "getThread",
      "upsertThread",
      "getDecision",
      "transaction",
      "afterCommit",
    ),
    { requestGate: (input) => openPendingDecision(db, input), cancelDecision: () => {} },
  ).store.init();
  db.upsertTopic({ id: "p", title: "p", workspacePath: workspace() });
  db.raw.exec("CREATE TEMP TABLE writes_log (target TEXT)");
  for (const table of [
    "topics",
    "threads",
    "messages",
    "decisions",
    "runs",
    "workflow_runs",
    "execution_jobs",
    "execution_events",
    "schedules",
  ]) {
    for (const action of ["INSERT", "UPDATE", "DELETE"])
      db.raw.exec(
        `CREATE TEMP TRIGGER observe_${table}_${action} AFTER ${action} ON ${table} BEGIN INSERT INTO writes_log VALUES ('${table}'); END`,
      );
  }
  const manager = createSchedulesModule({
    db: store,
    emit: () => {},
    trackInFlight: (p) => p,
    spawnTurn: createSpawnTurn({
      badge: "schedules",
      getJobs: () => {
        throw Error("Unexpected execution");
      },
    }),
    autoStart: false,
  }).manager;
  try {
    const s = manager.create({ kind: "once", title: "x", prompt: "x", topicId: "p" });
    manager.update(s.id, { enabled: false });
    store.deleteSchedule(s.id);
    expect(db.raw.prepare("SELECT DISTINCT target FROM writes_log").all()).toEqual([
      { target: "schedules" },
    ]);
  } finally {
    manager.close();
  }
});

it.each([
  ["write_project_file", { path: "forbidden.txt", content: "no" }, "read_only_policy"],
  ["web_search", { query: "test" }, "network_denied_by_policy"],
  ["delegate_task", { title: "escape", prompt: "go" }, "delegation_denied_by_policy"],
] as const)(
  "a scoped producer cannot widen its authority to invoke %s",
  async (tool, args, expected) => {
    const ws = workspace();
    let spawnTurn!: SpawnTurnCapability,
      calls = 0,
      network = 0;
    const extension: ModuleRegistration = {
      id: "limited",
      tables: [],
      threadId: "only",
      policy: { readOnly: true, network: false, allowDelegation: false },
      bind(_db, port) {
        spawnTurn = port;
        return { id: "limited" };
      },
    };
    const app = createKernelApp({
      dbPath: ":memory:",
      defaultWorkspacePath: ws,
      accessToken: "test",
      disableScheduleRunner: true,
      extensions: [extension],
      llmFetch: async () => (++calls === 1 ? sseToolCall(tool, args) : sseText("ok")),
      webSearch: async () => {
        network++;
        return { ok: true, results: [] };
      },
    });
    onTestFinished(() => app.close());
    app.db.upsertTopic({ id: "p", title: "P", workspacePath: ws });
    app.db.upsertThread({ id: "only", topicId: "p", title: "Only" });
    const { jobId } = spawnTurn({
      mode: "durable",
      idempotencyKey: "escape",
      threadId: "only",
      inputText: "try",
      policy: { readOnly: false, network: true, allowDelegation: true, orchestrator: true },
    });
    expect(jobId).toBeTruthy();
    await spawnTurn.wait(jobId!);
    expect(app.db.trace.listEvents().map((e) => e.errorCode)).toContain(expected);
    expect(network).toBe(0);
    expect(existsSync(path.join(ws, "forbidden.txt"))).toBe(false);
    expect(app.db.listThreads({ topicId: "p" })).toHaveLength(1);
  },
);

it("a removed extension must retain a schema declaration to reopen its data", async () => {
  const ws = workspace();
  const host = {
    dbPath: path.join(ws, "db.sqlite"),
    defaultWorkspacePath: ws,
    accessToken: "test",
    disableScheduleRunner: true,
  };
  const meta = {
    id: "archprobe",
    tables: ["probe_records"],
    threadId: "only",
    policy: { readOnly: true },
  };
  const first = createKernelApp({
    ...host,
    extensions: [{ ...meta, bind: () => ({ id: meta.id }) }],
  });
  first.db.applyModuleSchema(
    "CREATE TABLE probe_records (id TEXT PRIMARY KEY) STRICT",
    meta.tables,
  );
  first.db.raw.exec("INSERT INTO probe_records VALUES ('preserved')");
  await first.close();
  expect(() => createKernelApp(host)).toThrow(IncompatibleDatabaseError);
  const retained = createKernelApp({
    ...host,
    extensions: [{ ...meta, bind: () => ({ id: meta.id }) }],
  });
  try {
    expect(retained.db.raw.prepare("SELECT id FROM probe_records").get()?.id).toBe("preserved");
  } finally {
    await retained.close();
  }
});
// Characterize actual recovery rather than assuming module removal revokes
// previously granted authority. Require explicit review if this policy changes.
it("after removal, queued module commands fail but already committed generic turns still run", async () => {
  const dir = workspace();
  let calls = 0;
  let spawnTurn!: SpawnTurnCapability;
  const host = {
    dbPath: path.join(dir, "queue.sqlite"),
    defaultWorkspacePath: dir,
    accessToken: "test",
    disableScheduleRunner: true,
    llmFetch: async () => {
      calls++;
      return sseText("replayed");
    },
  };
  const first = createKernelApp({
    ...host,
    extensions: [
      {
        id: "optional",
        tables: [],
        policy: { readOnly: true },
        threadId: "t",
        bind(_db, port) {
          spawnTurn = port;
          return {
            id: "optional",
            createJobHandlers: () => ({ "optional.run": () => ({ status: "completed" }) }),
          };
        },
      },
    ],
  });
  const snapshot = path.join(dir, "committed.sqlite");
  let task: string, command: string;
  try {
    first.db.upsertTopic({ id: "p", title: "p", workspacePath: dir });
    first.db.upsertThread({ id: "t", topicId: "p", title: "t" });
    command = first.jobs.submit({ kind: "optional.run", deferSchedule: true }).job.id;
    task = spawnTurn({
      mode: "durable",
      idempotencyKey: "once",
      threadId: "t",
      inputText: "read only",
    }).jobId!;
    first.db.raw.prepare("VACUUM INTO ?").run(snapshot);
  } finally {
    await first.close();
  }
  calls = 0;
  const second = createKernelApp({ ...host, dbPath: snapshot });
  try {
    await second.jobs.waitForIdle();
    expect(second.jobs.inspect(command)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("No handler"),
    });
    expect(second.jobs.inspect(task)?.status).toBe("completed");
    expect(calls).toBe(1);
  } finally {
    await second.close();
  }
});

import { createHash, timingSafeEqual } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { Hono } from "hono";
import type { SseEvent } from "../shared/protocol.js";
import {
  createAttachmentsModule,
  loadAttachmentDataUrl,
  validateStoredAttachments,
} from "./attachments/module.js";
import { createCollaborationModule } from "./collaboration/module.js";
import { grant } from "./core/capabilities.js";
import type { DecisionService } from "./core/decisions.js";
import { bindDispatch } from "./core/dispatch.js";
import { type DurableTurns, durableTurns } from "./core/durable-turns.js";
import type { JobRunner } from "./core/jobs.js";
import { type BusinessModule, collectJobHandlers } from "./core/module.js";
import { createCoreRoutes } from "./core/routes.js";
import { createCoreRuntimeTracker, createKernelRuntime } from "./core/runtime.js";
import type { KernelDb } from "./db.js";
import { createStaticWebUiHandler } from "./http/static-ui.js";
import { readModelInfo } from "./infra/http-json.js";
import { type Clock, systemClock } from "./infra/timers.js";
import type { WebFetchDnsLookup, WebFetchFn } from "./infra/web-fetch-guard.js";
import { createMemoryModule } from "./memory/module.js";
import { openAppDb } from "./module-storage.js";
import { createSchedulesModule } from "./schedules/module.js";
import type { ScheduleManager } from "./schedules/schedules.js";
import { scheduleData } from "./schedules/store.js";
import { createSecretaryModule } from "./secretary/module.js";
import { SessionEngine } from "./session.js";
import { createSkillsModule } from "./skills/module.js";
import type { WebSearchImpl } from "./tools.js";
import { createWorkflowModule } from "./workflow/module.js";
import { workflowData } from "./workflow/store.js";

/** Trusted host adapter. Bind repositories here, never pass db to a module. */
export interface ModuleRegistration {
  readonly id: string;
  readonly tables: readonly string[];
  readonly threadId: string;
  readonly policy: import("../shared/protocol.js").RunPolicy;
  bind(db: KernelDb, turns: DurableTurns): BusinessModule;
}
export interface CreateKernelAppOptions {
  readonly extensions?: readonly ModuleRegistration[];
  readonly dbPath: string;
  readonly accessToken: string;
  readonly defaultWorkspacePath: string;
  readonly globalDataDir?: string;
  readonly builtinSkillsDir?: string;
  readonly webUiDir?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly clock?: Clock;
  readonly llmFetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly webSearch?: WebSearchImpl;
  readonly webFetchImpl?: WebFetchFn;
  readonly webLookupImpl?: WebFetchDnsLookup;
  readonly disableScheduleRunner?: boolean;
}

export interface KernelAppInstance {
  readonly app: Hono;
  readonly db: KernelDb;
  readonly engine: SessionEngine;
  readonly jobs: JobRunner;
  readonly schedules: ScheduleManager;
  emit(event: SseEvent): void;
  close(): Promise<void>;
}

const serviceCreatedChannel = channel("mini-grokbot.service.created");

/**
 * Thin HTTP composition root: wires the minimal execution kernel with vertically closed
 * business modules via the uniform `BusinessModule` self-registration contract.
 */
export function createKernelApp(opts: CreateKernelAppOptions): KernelAppInstance {
  const clock = opts.clock ?? systemClock;
  const extensions = opts.extensions ?? [];
  const tables: Record<string, readonly string[]> = Object.create(null);
  for (const mod of extensions) {
    if (
      !/^[a-z][a-z0-9_-]*$/.test(mod.id) ||
      [
        "decision_continue",
        "memory",
        "skills",
        "attachments",
        "collaboration",
        "secretary",
        "schedules",
        "workflow",
      ].includes(mod.id) ||
      Object.hasOwn(tables, mod.id)
    )
      throw Error("Invalid or duplicate module: " + mod.id);
    tables[mod.id] = mod.tables;
  }
  const db = openAppDb(opts.dbPath, { clock, trackLifecycle: false }, tables);
  try {
    return composeApp(opts, extensions, clock, db);
  } catch (err) {
    db.close();
    throw err;
  }
}

function composeApp(
  opts: CreateKernelAppOptions,
  extensions: readonly ModuleRegistration[],
  clock: Clock,
  db: KernelDb,
): KernelAppInstance {
  const defaultWs = path.resolve(opts.defaultWorkspacePath);
  const globalDataDir = opts.globalDataDir
    ? path.resolve(opts.globalDataDir)
    : path.join(defaultWs, ".desk");
  const builtinSkillsDir = opts.builtinSkillsDir ?? path.resolve("skills");
  const globalSkillsDir = path.join(globalDataDir, "skills");
  const webUiDir = opts.webUiDir ? path.resolve(opts.webUiDir) : path.resolve("dist/web-ui");

  const runtime = createCoreRuntimeTracker();
  const { emit, trackInFlight } = runtime;

  const modelInfo = readModelInfo(opts.model);
  let engine!: SessionEngine;
  let decisionService!: DecisionService;
  const getEngine = () => kernelRuntime.execute;

  const schedulesModule = createSchedulesModule({
    turns: durableTurns("schedules", () => kernelRuntime.jobs),
    db: scheduleData(db),
    clock,
    emit,
    autoStart: !opts.disableScheduleRunner,
    trackInFlight,
  });

  const lookup = grant(db, "getTopic");
  const modules: readonly BusinessModule[] = [
    ...extensions.map((adapter) => {
      const module = adapter.bind(
        db,
        durableTurns(adapter.id, () => kernelRuntime.jobs, {
          threadId: adapter.threadId,
          policy: structuredClone(adapter.policy),
        }),
      );
      if (module.id !== adapter.id) throw Error("Module identity mismatch");
      return module;
    }),
    createMemoryModule({ db: lookup, defaultWorkspacePath: defaultWs, globalDataDir }),
    createSkillsModule({
      db: lookup,
      defaultWorkspacePath: defaultWs,
      globalSkillsDir,
      builtinSkillsDir,
    }),
    createAttachmentsModule({ db: lookup }),
    createCollaborationModule({
      db: {
        ...grant(db, "clock", "getThread", "upsertThread", "updateThreadRefs"),
        trace: { record: db.trace.record },
      },
      getEngine,
      emit,
    }),
    createSecretaryModule({
      db: grant(
        db,
        "getThread",
        "upsertThread",
        "getTopic",
        "listTopics",
        "listThreads",
        "getActiveRunForThread",
        "listPendingDecisions",
        "getDecision",
      ),
      dispatch: bindDispatch(() => kernelRuntime.jobs),
      settleDecision: (req) => decisionService.settle(req),
      clock,
      emit,
    }),
    schedulesModule,
    createWorkflowModule({
      queuedAdvances: () =>
        new Set(
          kernelRuntime.jobs
            .list({ status: "queued", kind: "workflow.advance" })
            .map((j) => String(j.payload.workflowRunId)),
        ),
      db: workflowData(db, (id, reason) => kernelRuntime.cancelDecision(id, reason), emit),
      defaultWorkspacePath: defaultWs,
      getEngine,
      clock,
      emit,
      trackInFlight,
    }),
  ];

  for (const mod of modules) mod.initDb?.();

  engine = new SessionEngine({
    db,
    baseUrl: opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    apiKey: opts.apiKey ?? process.env.OPENAI_API_KEY ?? "",
    model: modelInfo.model,
    maxTokens: modelInfo.maxTokens,
    contextWindow: modelInfo.contextWindow,
    ...(modelInfo.reasoningEffort ? { reasoningEffort: modelInfo.reasoningEffort } : {}),
    globalDataDir,
    skills: { workspacePath: defaultWs, globalSkillsDir, builtinSkillsDir },
    modules,
    loadAttachmentDataUrl,
    clock,
    ...(opts.llmFetch ? { llmFetch: opts.llmFetch } : {}),
    ...(opts.webSearch ? { webSearch: opts.webSearch } : {}),
    ...(opts.webFetchImpl ? { webFetchImpl: opts.webFetchImpl } : {}),
    ...(opts.webLookupImpl ? { webLookupImpl: opts.webLookupImpl } : {}),
    onEvent: emit,
  });

  const kernelRuntime = createKernelRuntime({
    db,
    clock,
    defaultWorkspacePath: defaultWs,
    engine,
    tracker: runtime,
    commandHandlers: collectJobHandlers(modules),
    canContinueTurn: Boolean(
      opts.llmFetch ||
        opts.apiKey ||
        opts.baseUrl ||
        process.env.OPENAI_API_KEY ||
        process.env.OPENAI_BASE_URL,
    ),
    continuationHandlers: modules.flatMap(
      (mod) => mod.createDecisionContinuationHandlers?.() ?? [],
    ),
  });
  decisionService = kernelRuntime.decisionService;

  kernelRuntime.recover(clock.nowMs());
  for (const mod of modules) mod.start?.();

  const app = new Hono();
  const expectedTokenHash = opts.accessToken
    ? createHash("sha256").update(opts.accessToken).digest()
    : null;

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const authHeader = c.req.header("authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryToken = c.req.path === "/api/events" ? (c.req.query("token") ?? "") : "";
    const provided = bearer || queryToken;
    if (!expectedTokenHash || !provided) return c.json({ error: "unauthorized" }, 401);
    const providedHash = createHash("sha256").update(provided).digest();
    if (!timingSafeEqual(expectedTokenHash, providedHash)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  app.route(
    "/api",
    createCoreRoutes({
      db,
      engine,
      clock,
      defaultWorkspacePath: defaultWs,
      protectedThreadIds: modules.flatMap((mod) => mod.protectedThreadIds ?? []),
      listeners: runtime.listeners,
      emit,

      registerThreadAbort: runtime.registerThreadAbort,
      unregisterThreadAbort: runtime.unregisterThreadAbort,
      abortThreadRuns: runtime.abortThreadRuns,
      trackInFlight,

      decisionService,
      jobs: kernelRuntime.jobs,
      validateAttachments: ({ workspacePath, rawAttachments }) =>
        validateStoredAttachments({
          workspacePath,
          rawAttachments,
          supportsVision: modelInfo.supportsVision,
          modelName: modelInfo.model,
        }),
      getExtraState: () =>
        Object.assign({ modelInfo }, ...modules.map((mod) => mod.getExtraState?.() ?? {})),
    }),
  );

  for (const mod of modules) {
    const modRoutes = mod.createRoutes?.();
    if (modRoutes) app.route("/api", modRoutes);
  }
  app.get("*", createStaticWebUiHandler(webUiDir));

  const closedController = new AbortController();
  let closePromise: Promise<void> | null = null;
  const instance: KernelAppInstance = {
    app,
    db,
    engine,
    jobs: kernelRuntime.jobs,
    schedules: schedulesModule.manager,
    emit,
    close() {
      closePromise ??= (async () => {
        try {
          runtime.abortAll("server_shutdown");
          for (const mod of modules) await mod.close?.();
          await kernelRuntime.close();
          db.close();
        } finally {
          closedController.abort();
        }
      })();
      return closePromise;
    },
  };
  if (serviceCreatedChannel.hasSubscribers) {
    serviceCreatedChannel.publish({
      close: () => instance.close(),
      signal: closedController.signal,
      label: `KernelApp(${opts.dbPath})`,
    });
  }
  return instance;
}

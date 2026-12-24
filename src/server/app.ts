import { createHash, timingSafeEqual } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { Hono } from "hono";
import type { RunPolicy, SseEvent } from "../shared/protocol.js";
import { createAttachmentsModule } from "./attachments/module.js";
import { createCollaborationModule } from "./collaboration/module.js";
import {
  deriveCapability,
  grant,
  grantModuleStorage,
  type ModuleStorageCapability,
} from "./core/capabilities.js";
import { createScopedDecisionGatePort, type DecisionService } from "./core/decisions.js";
import { createSpawnTurn, type SpawnTurnCapability } from "./core/execution.js";
import { createScopedJobPort, type JobRunner } from "./core/jobs.js";
import { type BusinessModule, collectJobHandlers } from "./core/module.js";
import { createCoreRoutes } from "./core/routes.js";
import {
  createCoreRuntimeTracker,
  createKernelRuntime,
  type ExecuteApprovedToolWrapper,
} from "./core/runtime.js";
import type { KernelDb, KernelDbTestHooks } from "./db.js";
import { createStaticWebUiHandler } from "./http/static-ui.js";
import { readModelInfo } from "./infra/http-json.js";
import { type Clock, systemClock } from "./infra/timers.js";
import type { WebFetchDnsLookup, WebFetchFn } from "./infra/web-fetch-guard.js";
import { createMemoryModule } from "./memory/module.js";
import { openAppDb } from "./module-storage.js";
import { createSchedulesModule, SCHEDULE_TABLES } from "./schedules/module.js";
import { createSecretaryModule } from "./secretary/module.js";
import { SessionEngine } from "./session.js";
import { createSkillsModule } from "./skills/module.js";
import type { WebSearchImpl } from "./tools/types.js";
import { createWorkflowModule, WORKFLOW_TABLES } from "./workflow/module.js";

/** Trusted host adapter. Receives only a badged narrow capability and scoped spawnTurn. */
export interface ModuleRegistration {
  readonly id: string;
  readonly tables: readonly string[];
  readonly threadId: string;
  readonly policy: RunPolicy;
  bind(
    db: ModuleStorageCapability<"getTopic" | "getThread" | "transaction" | "afterCommit">,
    spawnTurn: SpawnTurnCapability,
  ): BusinessModule;
}

export type BuiltinModuleId =
  | "memory"
  | "skills"
  | "attachments"
  | "collaboration"
  | "secretary"
  | "schedules"
  | "workflow";

export interface KernelAppTestHooks extends KernelDbTestHooks {
  readonly wrapExecuteApprovedTool?: ExecuteApprovedToolWrapper;
}

export interface CreateKernelAppOptions {
  readonly extensions?: readonly ModuleRegistration[];
  readonly omitModules?: readonly BuiltinModuleId[];
  readonly testHooks?: KernelAppTestHooks;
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
  emit(event: SseEvent): void;
  close(): Promise<void>;
}

const serviceCreatedChannel = channel("mini-grokbot.service.created");
const RESERVED_MODULE_IDS = new Set([
  "decision_continue",
  "memory",
  "skills",
  "attachments",
  "collaboration",
  "secretary",
  "schedules",
  "workflow",
]);

/**
 * Thin HTTP composition root: wires the minimal execution kernel with vertically closed
 * business modules via badged narrow capabilities and the single `spawnTurn` waist.
 */
export function createKernelApp(opts: CreateKernelAppOptions): KernelAppInstance {
  const clock = opts.clock ?? systemClock;
  const extensions = opts.extensions ?? [];
  const tables: Record<string, readonly string[]> = Object.create(null);
  for (const mod of extensions) {
    if (
      !/^[a-z][a-z0-9_-]*$/.test(mod.id) ||
      RESERVED_MODULE_IDS.has(mod.id) ||
      Object.hasOwn(tables, mod.id)
    ) {
      throw Error(`Invalid or duplicate module: ${mod.id}`);
    }
    tables[mod.id] = mod.tables;
  }
  const db = openAppDb(
    opts.dbPath,
    {
      clock,
      trackLifecycle: false,
      ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
    },
    tables,
  );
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

  const runtime = createCoreRuntimeTracker<SseEvent>();
  const { emit, trackInFlight } = runtime;
  const modelInfo = readModelInfo(opts.model);
  let engine!: SessionEngine;
  let decisionService!: DecisionService;
  let kernelRuntime!: ReturnType<typeof createKernelRuntime<SseEvent>>;

  const moduleSpawn = (
    badge: string,
    extra?: { scopeThreadId?: string; callerPolicy?: RunPolicy },
  ) =>
    createSpawnTurn({
      badge,
      db,
      getJobs: () => kernelRuntime.jobs,
      ...(extra?.scopeThreadId ? { scopeThreadId: extra.scopeThreadId } : {}),
      ...(extra?.callerPolicy ? { callerPolicy: extra.callerPolicy } : {}),
    });

  const omitted = new Set<string>(opts.omitModules ?? []);

  const lookup = grant(db, "lookup", "getTopic");
  const builtinModules: BusinessModule[] = [];
  if (!omitted.has("memory")) {
    builtinModules.push(
      createMemoryModule({ db: lookup, defaultWorkspacePath: defaultWs, globalDataDir }),
    );
  }
  if (!omitted.has("skills")) {
    builtinModules.push(
      createSkillsModule({
        db: lookup,
        defaultWorkspacePath: defaultWs,
        globalSkillsDir,
        builtinSkillsDir,
      }),
    );
  }
  if (!omitted.has("attachments")) {
    builtinModules.push(createAttachmentsModule({ db: lookup }));
  }
  if (!omitted.has("collaboration")) {
    builtinModules.push(
      createCollaborationModule({
        db: deriveCapability(
          grant(db, "collaboration", "clock", "getThread", "upsertThread", "updateThreadRefs"),
          { trace: Object.freeze({ record: db.trace.record }) },
        ),
        spawnTurn: moduleSpawn("collaboration"),
        emit,
      }),
    );
  }
  if (!omitted.has("secretary")) {
    builtinModules.push(
      createSecretaryModule({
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
        spawnTurn: moduleSpawn("secretary", { callerPolicy: {} }),
        settleDecision: (req) => decisionService.settle(req),
        clock,
        emit,
      }),
    );
  }
  if (!omitted.has("schedules")) {
    builtinModules.push(
      createSchedulesModule({
        spawnTurn: moduleSpawn("schedules"),
        db: grantModuleStorage(
          db,
          "schedules",
          SCHEDULE_TABLES,
          "transaction",
          "afterCommit",
          "getTopic",
          "getThread",
          "upsertThread",
        ),
        clock,
        emit,
        autoStart: !opts.disableScheduleRunner,
        trackInFlight,
      }),
    );
  }
  if (!omitted.has("workflow")) {
    builtinModules.push(
      createWorkflowModule({
        db: grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "transaction",
          "afterCommit",
        ),
        decisionGate: createScopedDecisionGatePort({
          ownerKind: "workflow",
          db,
          cancelDecision: (id, reason) => kernelRuntime.cancelDecision(id, reason),
        }),
        jobPort: createScopedJobPort("workflow", () => kernelRuntime.jobs),
        defaultWorkspacePath: defaultWs,
        spawnTurn: moduleSpawn("workflow"),
        clock,
        emit,
        trackInFlight,
      }),
    );
  }

  const modules: readonly BusinessModule[] = [
    ...extensions.map((adapter) => {
      const module = adapter.bind(
        grantModuleStorage(
          db,
          adapter.id,
          adapter.tables,
          "getTopic",
          "getThread",
          "transaction",
          "afterCommit",
        ),
        moduleSpawn(adapter.id, {
          scopeThreadId: adapter.threadId,
          callerPolicy: structuredClone(adapter.policy),
        }),
      );
      if (module.id !== adapter.id) throw Error("Module identity mismatch");
      return module;
    }),
    ...builtinModules,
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
    modules,
    mintSpawnTurn: (turnOpts) => kernelRuntime.mintSpawnTurn({ badge: "subtask", ...turnOpts }),
    clock,
    ...(opts.llmFetch ? { llmFetch: opts.llmFetch } : {}),
    ...(opts.webSearch ? { webSearch: opts.webSearch } : {}),
    ...(opts.webFetchImpl ? { webFetchImpl: opts.webFetchImpl } : {}),
    ...(opts.webLookupImpl ? { webLookupImpl: opts.webLookupImpl } : {}),
    onEvent: emit,
  });

  kernelRuntime = createKernelRuntime({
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
    ...(opts.testHooks?.wrapExecuteApprovedTool
      ? { wrapExecuteApprovedTool: opts.testHooks.wrapExecuteApprovedTool }
      : {}),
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

  const attachmentValidator = modules.find((mod) => mod.validateAttachments)?.validateAttachments;
  const attachmentUrlResolver = modules.find(
    (mod) => mod.resolveAttachmentUrl,
  )?.resolveAttachmentUrl;
  const defaultThreadId = modules.find((mod) => mod.defaultThreadId)?.defaultThreadId;

  app.route(
    "/api",
    createCoreRoutes({
      db,
      engine,
      clock,
      defaultWorkspacePath: defaultWs,
      ...(defaultThreadId ? { defaultThreadId } : {}),
      protectedThreadIds: modules.flatMap((mod) => mod.protectedThreadIds ?? []),
      listeners: runtime.listeners,
      emit,
      registerThreadAbort: runtime.registerThreadAbort,
      unregisterThreadAbort: runtime.unregisterThreadAbort,
      abortThreadRuns: runtime.abortThreadRuns,
      trackInFlight,
      decisionService,
      cancelThreadPendingDecisions: kernelRuntime.cancelThreadPendingDecisions,
      jobs: kernelRuntime.jobs,
      ...(attachmentValidator
        ? {
            validateAttachments: ({ workspacePath, rawAttachments, topicId }) =>
              attachmentValidator({
                workspacePath,
                rawAttachments,
                supportsVision: modelInfo.supportsVision,
                modelName: modelInfo.model,
                ...(topicId ? { topicId } : {}),
              }),
          }
        : {}),
      ...(attachmentUrlResolver ? { resolveAttachmentUrl: attachmentUrlResolver } : {}),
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

import { createHash, timingSafeEqual } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { Hono } from "hono";
import type { RunPolicy, SseEvent } from "../shared/protocol.js";
import { BUILTIN_MODULE_REGISTRATIONS, getBuiltinModuleIds } from "./builtin-modules.js";
import {
  type DirectGrantableDbKey,
  deriveCapability,
  grant,
  grantModuleStorage,
  type ModuleStorageCapability,
} from "./core/capabilities.js";
import {
  createScopedDecisionGatePort,
  type DecisionService,
  type ScopedDecisionGatePort,
  type SettleDecisionRequest,
  type SettleDecisionResult,
} from "./core/decisions.js";
import { createSpawnTurn, type SpawnTurnCapability } from "./core/execution.js";
import { createScopedJobPort, type JobRunner, type ScopedJobSubmissionPort } from "./core/jobs.js";
import {
  type BuiltinModuleHostEnv,
  type BuiltinModulePorts,
  type BuiltinModuleRegistration,
  type BusinessModule,
  collectJobHandlers,
} from "./core/module.js";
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
import { openAppDb } from "./module-storage.js";
import { SessionEngine } from "./session.js";
import type { WebSearchImpl } from "./tools/types.js";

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

export type BuiltinModuleId = string;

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
const KERNEL_RESERVED_MODULE_IDS = new Set(["decision_continue"]);

function grantBuiltinDb(
  db: KernelDb,
  reg: BuiltinModuleRegistration,
): Readonly<Record<string, unknown>> {
  const badge = reg.dbBadge ?? reg.id;
  const keys = reg.db.filter((k): k is DirectGrantableDbKey => k !== "trace");
  if (reg.tables.length > 0) {
    return grantModuleStorage(db, badge, reg.tables, ...keys);
  }
  const base = grant(db, badge, ...keys);
  return reg.db.includes("trace")
    ? deriveCapability(base, { trace: Object.freeze({ record: db.trace.record }) })
    : base;
}

function grantBuiltinPorts(
  reg: BuiltinModuleRegistration,
  db: KernelDb,
  moduleSpawn: (
    badge: string,
    extra?: { scopeThreadId?: string; callerPolicy?: RunPolicy },
  ) => SpawnTurnCapability,
  getKernelRuntime: () => ReturnType<typeof createKernelRuntime<SseEvent>>,
  getDecisionService: () => DecisionService,
): BuiltinModulePorts {
  const requested = new Set(reg.ports);
  const granted: {
    spawnTurn?: SpawnTurnCapability;
    settleDecision?: (req: SettleDecisionRequest) => Promise<SettleDecisionResult>;
    decisionGate?: ScopedDecisionGatePort;
    jobPort?: ScopedJobSubmissionPort;
  } = {};
  if (requested.has("spawnTurn")) {
    granted.spawnTurn = moduleSpawn(
      reg.id,
      reg.spawnPolicy !== undefined
        ? { callerPolicy: structuredClone(reg.spawnPolicy) }
        : undefined,
    );
  }
  if (requested.has("settleDecision")) {
    granted.settleDecision = (req) => getDecisionService().settle(req);
  }
  if (requested.has("decisionGate")) {
    granted.decisionGate = createScopedDecisionGatePort({
      ownerKind: reg.id,
      db,
      cancelDecision: (id, reason) => getKernelRuntime().cancelDecision(id, reason),
    });
  }
  if (requested.has("jobPort")) {
    granted.jobPort = createScopedJobPort(reg.id, () => getKernelRuntime().jobs);
  }
  return Object.freeze(granted);
}

/**
 * Thin HTTP composition root: wires the minimal execution kernel with vertically closed
 * business modules via badged narrow capabilities and the single `spawnTurn` waist.
 */
export function createKernelApp(opts: CreateKernelAppOptions): KernelAppInstance {
  const clock = opts.clock ?? systemClock;
  const extensions = opts.extensions ?? [];
  const reservedModuleIds = new Set([...KERNEL_RESERVED_MODULE_IDS, ...getBuiltinModuleIds()]);
  const tables: Record<string, readonly string[]> = Object.create(null);
  for (const mod of extensions) {
    if (
      !/^[a-z][a-z0-9_-]*$/.test(mod.id) ||
      reservedModuleIds.has(mod.id) ||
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
  const env: BuiltinModuleHostEnv<SseEvent> = Object.freeze({
    defaultWorkspacePath: defaultWs,
    globalDataDir,
    ...(opts.builtinSkillsDir ? { builtinAssetsDir: opts.builtinSkillsDir } : {}),
    autoStartRunners: !opts.disableScheduleRunner,
    clock,
    emit,
    trackInFlight,
  });

  const builtinModules: BusinessModule[] = BUILTIN_MODULE_REGISTRATIONS.filter(
    (reg) => !omitted.has(reg.id),
  ).map((reg) => {
    const mod = reg.bind({
      db: grantBuiltinDb(db, reg),
      ports: grantBuiltinPorts(
        reg,
        db,
        moduleSpawn,
        () => kernelRuntime,
        () => decisionService,
      ),
      env,
    });
    if (mod.id !== reg.id) throw Error("Module identity mismatch");
    return mod;
  });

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

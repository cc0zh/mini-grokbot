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
import type { BusinessModule } from "./core/module.js";
import { createCoreRoutes } from "./core/routes.js";
import { type KernelDb, openKernelDb } from "./db.js";
import { createStaticWebUiHandler } from "./http/static-ui.js";
import { readModelInfo } from "./infra/http-json.js";
import { type Clock, systemClock } from "./infra/timers.js";
import type { WebFetchDnsLookup, WebFetchFn } from "./infra/web-fetch-guard.js";
import { createMemoryModule } from "./memory/module.js";
import { createSchedulesModule } from "./schedules/module.js";
import type { ScheduleManager } from "./schedules/schedules.js";
import { createSecretaryModule } from "./secretary/module.js";
import { SessionEngine } from "./session.js";
import { createSkillsModule } from "./skills/module.js";
import type { WebSearchImpl } from "./tools.js";
import { createWorkflowModule } from "./workflow/module.js";

export interface CreateKernelAppOptions {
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
  const db = openKernelDb(opts.dbPath, { clock, trackLifecycle: false });
  db.recoverOrphanRuns(clock.nowMs());

  const defaultWs = path.resolve(opts.defaultWorkspacePath);
  const globalDataDir = opts.globalDataDir
    ? path.resolve(opts.globalDataDir)
    : path.join(defaultWs, ".desk");
  const builtinSkillsDir = opts.builtinSkillsDir ?? path.resolve("skills");
  const globalSkillsDir = path.join(globalDataDir, "skills");
  const webUiDir = opts.webUiDir ? path.resolve(opts.webUiDir) : path.resolve("dist/web-ui");

  const listeners = new Set<(event: SseEvent) => void>();
  const activeThreadAborts = new Map<string, Set<AbortController>>();
  const inFlightRuns = new Set<Promise<unknown>>();

  const registerThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId) ?? new Set<AbortController>();
    set.add(controller);
    activeThreadAborts.set(threadId, set);
  };
  const unregisterThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) activeThreadAborts.delete(threadId);
  };
  const abortThreadRuns = (threadId: string, reason: string): number => {
    const set = activeThreadAborts.get(threadId);
    if (!set || set.size === 0) return 0;
    for (const controller of [...set]) controller.abort(new Error(reason));
    return set.size;
  };
  const trackInFlight = <T>(promise: Promise<T>): Promise<T> => {
    inFlightRuns.add(promise);
    void promise.finally(() => inFlightRuns.delete(promise));
    return promise;
  };
  const emit = (event: SseEvent) => {
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // ignore broken listener
      }
    }
  };

  const modelInfo = readModelInfo(opts.model);
  let engine!: SessionEngine;
  const getEngine = () => engine;
  const schedulesModule = createSchedulesModule({
    db,
    getEngine,
    clock,
    emit,
    autoStart: !opts.disableScheduleRunner,
    trackInFlight,
  });

  const modules: readonly BusinessModule[] = [
    createMemoryModule({ db, defaultWorkspacePath: defaultWs, globalDataDir }),
    createSkillsModule({ db, defaultWorkspacePath: defaultWs, globalSkillsDir, builtinSkillsDir }),
    createAttachmentsModule({ db }),
    createCollaborationModule({ db, getEngine, emit }),
    createSecretaryModule({
      db,
      getEngine,
      resolveDecision: (ctx) => engine.resolveDecision(ctx),
      defaultWorkspacePath: defaultWs,
      clock,
      canContinueTurn: Boolean(opts.llmFetch),
      emit,
    }),
    schedulesModule,
    createWorkflowModule({
      db,
      defaultWorkspacePath: defaultWs,
      getEngine,
      clock,
      emit,
      trackInFlight,
    }),
  ];

  for (const mod of modules) mod.initDb?.(db);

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
      listeners,
      emit,
      canContinueTurn: Boolean(opts.llmFetch),
      registerThreadAbort,
      unregisterThreadAbort,
      abortThreadRuns,
      trackInFlight,
      resolveDecision: (ctx) => engine.resolveDecision(ctx),
      decisionResolvers: engine.decisionResolvers,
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
    schedules: schedulesModule.manager,
    emit,
    close() {
      closePromise ??= (async () => {
        try {
          for (const set of activeThreadAborts.values()) {
            for (const controller of set) controller.abort(new Error("server_shutdown"));
          }
          activeThreadAborts.clear();
          for (const mod of modules) await mod.close?.();
          if (inFlightRuns.size > 0) await Promise.allSettled([...inFlightRuns]);
          listeners.clear();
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

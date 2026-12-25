import type { Hono } from "hono";
import type { CoreSseEvent, MessageAttachmentRef, RunPolicy } from "../../shared/core.js";
import type { Clock } from "../infra/timers.js";
import type {
  BadgedDbCapability,
  GrantableDbKey,
  ModuleStorageCapability,
  TraceRecorderCapability,
} from "./capabilities.js";
import type {
  CompactionStrategy,
  ContextContributor,
  EphemeralReminderProvider,
  TurnInputAugmenter,
  TurnLifecycleHook,
  TurnToolObserver,
} from "./context.js";
import type {
  DecisionContinuationHandler,
  ScopedDecisionGatePort,
  SettleDecisionRequest,
  SettleDecisionResult,
} from "./decisions.js";
import type { SpawnTurnCapability } from "./execution.js";
import type { JobHandler, ScopedJobSubmissionPort } from "./jobs.js";
import type { AttachmentDataUrlLoader } from "./session.js";
import type {
  ApprovalEvaluator,
  DecisionResolver,
  DynamicToolProvider,
  KernelToolContext,
  KernelToolDefinition,
} from "./tools.js";

export type { AttachmentDataUrlLoader, DecisionContinuationHandler, DecisionResolver };

export type HostPortName = "spawnTurn" | "settleDecision" | "decisionGate" | "jobPort";

export interface BuiltinModulePortMap {
  readonly spawnTurn: SpawnTurnCapability;
  readonly settleDecision: (req: SettleDecisionRequest) => Promise<SettleDecisionResult>;
  readonly decisionGate: ScopedDecisionGatePort;
  readonly jobPort: ScopedJobSubmissionPort;
}

export type BuiltinModulePorts = Partial<BuiltinModulePortMap>;

export type GrantedBuiltinPorts<TPorts extends readonly HostPortName[]> = Readonly<
  Pick<BuiltinModulePortMap, TPorts[number]>
>;

export type GrantedBuiltinDb<
  TKeys extends readonly GrantableDbKey[],
  TTables extends readonly string[],
> = TTables extends readonly []
  ? "trace" extends TKeys[number]
    ? BadgedDbCapability<Exclude<TKeys[number], "trace">> & {
        readonly trace: TraceRecorderCapability;
      }
    : BadgedDbCapability<TKeys[number]>
  : ModuleStorageCapability<Exclude<TKeys[number], "trace">>;

export interface BuiltinModuleHostEnv<TEvent = CoreSseEvent> {
  readonly defaultWorkspacePath: string;
  readonly globalDataDir: string;
  readonly builtinAssetsDir?: string;
  readonly autoStartRunners: boolean;
  readonly clock: Clock;
  readonly emit: (event: TEvent) => void;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
}

export interface BuiltinModuleBindContext<
  TDb extends object = Readonly<Record<string, unknown>>,
  TPorts extends BuiltinModulePorts = BuiltinModulePorts,
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous module event types are composed by the root
  TEvent = any,
> {
  readonly db: TDb;
  readonly ports: TPorts;
  readonly env: BuiltinModuleHostEnv<TEvent>;
}

/**
 * Self-describing registration contract for built-in vertical business modules.
 * Declares identity, owned tables, required DB capabilities, and host ports so
 * the composition root can wire all enabled modules uniformly.
 */
export interface BuiltinModuleRegistration {
  readonly id: string;
  readonly tables: readonly string[];
  readonly db: readonly GrantableDbKey[];
  readonly dbBadge?: string;
  readonly ports: readonly HostPortName[];
  readonly spawnPolicy?: RunPolicy;
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous capability surfaces are erased at the registry boundary
  bind(ctx: BuiltinModuleBindContext<any, any, any>): BusinessModule;
}

export function defineBuiltinModule<
  const TKeys extends readonly GrantableDbKey[],
  const TTables extends readonly string[],
  const TPorts extends readonly HostPortName[],
  // biome-ignore lint/suspicious/noExplicitAny: modules emit domain-specific SSE events composed by the root
  TEvent = any,
>(spec: {
  readonly id: string;
  readonly tables: TTables;
  readonly db: TKeys;
  readonly dbBadge?: string;
  readonly ports: TPorts;
  readonly spawnPolicy?: RunPolicy;
  bind(
    ctx: BuiltinModuleBindContext<
      GrantedBuiltinDb<TKeys, TTables>,
      GrantedBuiltinPorts<TPorts>,
      TEvent
    >,
  ): BusinessModule;
}): BuiltinModuleRegistration {
  return Object.freeze({
    id: spec.id,
    tables: Object.freeze([...spec.tables]),
    db: Object.freeze([...spec.db]),
    ...(spec.dbBadge !== undefined ? { dbBadge: spec.dbBadge } : {}),
    ports: Object.freeze([...spec.ports]),
    ...(spec.spawnPolicy !== undefined ? { spawnPolicy: spec.spawnPolicy } : {}),
    bind: spec.bind as BuiltinModuleRegistration["bind"],
  });
}

export interface AttachmentValidationParams {
  readonly workspacePath: string;
  readonly rawAttachments: readonly unknown[];
  readonly supportsVision: boolean;
  readonly modelName: string;
  readonly topicId?: string;
}

export type AttachmentUrlResolver = (params: {
  readonly topicId: string;
  readonly attachment: MessageAttachmentRef;
}) => string | undefined;

export type AttachmentValidationResult =
  | { readonly ok: true; readonly attachments: MessageAttachmentRef[] }
  | {
      readonly ok: false;
      readonly status: 400 | 403;
      readonly error: string;
      readonly message?: string;
    };

export type AttachmentValidator = (
  params: AttachmentValidationParams,
) => AttachmentValidationResult;

/**
 * Standard self-registration contract for vertically closed business modules.
 * Business modules compose ONLY the minimal execution kernel (Thread, Run, Message,
 * Decision, Policy, Workspace) and never require kernel edits to register.
 */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous module tool contexts are composed by the root
export interface BusinessModule<TContext extends KernelToolContext = any> {
  readonly id: string;
  readonly defaultThreadId?: string;
  readonly protectedThreadIds?: readonly string[];
  initDb?(): void;
  start?(): void;
  createJobHandlers?(): Readonly<Record<string, JobHandler>>;
  createTools?(): readonly KernelToolDefinition<TContext>[];
  createToolProviders?(): readonly DynamicToolProvider<TContext>[];
  createDecisionResolvers?(): readonly DecisionResolver[];
  createDecisionContinuationHandlers?(): readonly DecisionContinuationHandler[];
  createContextContributors?(): readonly ContextContributor[];
  createInputAugmenters?(): readonly TurnInputAugmenter[];
  createToolObservers?(): readonly TurnToolObserver[];
  createLifecycleHooks?(): readonly TurnLifecycleHook[];
  createApprovalEvaluators?(): readonly ApprovalEvaluator<TContext>[];
  createReminderProviders?(): readonly EphemeralReminderProvider[];
  createCompactionStrategy?(): CompactionStrategy | null;
  validateAttachments?: AttachmentValidator;
  loadAttachmentDataUrl?: AttachmentDataUrlLoader;
  resolveAttachmentUrl?: AttachmentUrlResolver;
  createRoutes?(): Hono;
  getExtraState?(): Record<string, unknown>;
  close?(): Promise<void> | void;
}
export function collectJobHandlers(modules: readonly BusinessModule[]) {
  const handlers: Record<string, JobHandler> = Object.create(null);
  for (const mod of modules) {
    for (const [kind, handler] of Object.entries(mod.createJobHandlers?.() ?? {})) {
      if (!kind.startsWith(mod.id + ".") || Object.hasOwn(handlers, kind))
        throw Error("Invalid or duplicate command: " + kind);
      handlers[kind] = handler;
    }
  }
  return handlers;
}

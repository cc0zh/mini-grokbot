import type { SseEvent } from "../../shared/protocol.js";
import type { BusinessModule } from "../core/module.js";
import type { KernelDb } from "../db.js";
import { type Clock, systemClock } from "../infra/timers.js";
import { ADVANCE_COMMAND, WorkflowEngine, type WorkflowTurnExecutor } from "./engine.js";
import { createWorkflowRoutes } from "./routes.js";
import { bindWorkflowData, type WorkflowData, type WorkflowStore } from "./store.js";
import type { VerifyCommandRunner } from "./verify-runner.js";

export interface CreateWorkflowModuleDeps {
  readonly db: KernelDb | WorkflowData;
  readonly defaultWorkspacePath: string;
  readonly queuedAdvances?: () => ReadonlySet<string>;

  readonly engine?: WorkflowTurnExecutor;
  readonly getEngine?: () => WorkflowTurnExecutor;
  readonly clock?: Clock;
  readonly emit?: (event: SseEvent) => void;
  readonly trackInFlight?: <T>(promise: Promise<T>) => Promise<T>;
  readonly verifyRunner?: VerifyCommandRunner;
}

export interface WorkflowBusinessModule extends BusinessModule {
  readonly store: WorkflowStore;
  readonly workflowEngine: WorkflowEngine;
}

/**
 * Vertically closed Workflow BusinessModule:
 * - Registers `workflow_runs` SQLite table via `initDb`
 * - Exposes `workflow_gate` `DecisionResolver` for human confirmation gates
 * - Mounts `/workflows/*` Hono routes
 */
export function createWorkflowModule(deps: CreateWorkflowModuleDeps): WorkflowBusinessModule {
  const db = bindWorkflowData(deps.db, deps.emit);
  const store = db.store;
  const workflowEngine = new WorkflowEngine({
    db,
    store,
    ...(deps.engine ? { executor: deps.engine } : {}),
    ...(deps.getEngine ? { getExecutor: deps.getEngine } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.emit ? { onEvent: deps.emit } : {}),
    ...(deps.trackInFlight ? { trackInFlight: deps.trackInFlight } : {}),
    ...(deps.verifyRunner ? { verifyRunner: deps.verifyRunner } : {}),
  });

  return {
    id: "workflow",
    store,
    workflowEngine,
    initDb() {
      store.init();
    },
    createJobHandlers() {
      return { [ADVANCE_COMMAND]: workflowEngine.resumeCommand };
    },
    start() {
      workflowEngine.recoverOrphanRuns(
        (deps.clock ?? systemClock).nowMs(),
        deps.queuedAdvances?.(),
      );
    },
    createDecisionResolvers() {
      return [workflowEngine.createDecisionResolver()];
    },
    createDecisionContinuationHandlers() {
      return [workflowEngine.createDecisionContinuationHandler()];
    },
    createRoutes() {
      return createWorkflowRoutes({
        db,
        engine: workflowEngine,
        defaultWorkspacePath: deps.defaultWorkspacePath,
        ...(deps.trackInFlight ? { trackInFlight: deps.trackInFlight } : {}),
      });
    },
    close() {
      workflowEngine.close();
    },
  };
}

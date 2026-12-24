import type { SseEvent } from "../../shared/protocol.js";
import type { WorkflowRun } from "../../shared/workflow.js";
import type { SpawnTurnCapability } from "../core/execution.js";
import type { BusinessModule } from "../core/module.js";

import type { Clock } from "../infra/timers.js";
import {
  ADVANCE_COMMAND,
  type VerifyCommandRunner,
  type WorkflowAdvanceRequest,
  WorkflowEngine,
  type WorkflowTurnExecutor,
} from "./engine.js";
import { createWorkflowRoutes } from "./routes.js";
import type { WorkflowData, WorkflowStore } from "./store.js";

export interface CreateWorkflowModuleDeps {
  readonly db: WorkflowData;
  readonly defaultWorkspacePath: string;

  readonly engine?: WorkflowTurnExecutor;
  readonly spawnTurn?: SpawnTurnCapability;
  readonly runAdvanceJob?: (req: WorkflowAdvanceRequest) => Promise<WorkflowRun | null>;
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
  const db = deps.db;
  const store = db.store;
  const workflowEngine = new WorkflowEngine({
    db,
    store,
    ...(deps.engine ? { executor: deps.engine } : {}),
    ...(deps.spawnTurn ? { spawnTurn: deps.spawnTurn } : {}),
    ...(deps.runAdvanceJob ? { runAdvanceJob: deps.runAdvanceJob } : {}),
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

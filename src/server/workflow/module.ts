import type { SseEvent } from "../../shared/protocol.js";
import type { WorkflowRun } from "../../shared/workflow.js";
import type { ScopedDecisionGatePort } from "../core/decisions.js";
import type { SpawnTurnCapability } from "../core/execution.js";
import type { ScopedJobSubmissionPort } from "../core/jobs.js";
import { type BusinessModule, defineBuiltinModule } from "../core/module.js";

import type { Clock } from "../infra/timers.js";
import {
  ADVANCE_COMMAND,
  type VerifyCommandRunner,
  type WorkflowAdvanceRequest,
  WorkflowEngine,
  type WorkflowTurnExecutor,
} from "./engine.js";
import { createWorkflowRoutes } from "./routes.js";
import {
  WORKFLOW_TABLES,
  type WorkflowData,
  type WorkflowStorageCap,
  type WorkflowStore,
  workflowData,
} from "./store.js";

export { WORKFLOW_TABLES };

export interface CreateWorkflowModuleDeps {
  readonly db: WorkflowStorageCap | WorkflowData;
  readonly defaultWorkspacePath: string;
  readonly decisionGate?: ScopedDecisionGatePort;
  readonly jobPort?: ScopedJobSubmissionPort;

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
  const db: WorkflowData =
    "store" in deps.db
      ? deps.db
      : (() => {
          if (!deps.decisionGate) {
            throw Error("createWorkflowModule requires decisionGate for raw storage capability");
          }
          return workflowData(deps.db, deps.decisionGate);
        })();
  const store = db.store;
  const runAdvanceJob =
    deps.runAdvanceJob ??
    (deps.jobPort
      ? async (req: WorkflowAdvanceRequest): Promise<WorkflowRun | null> => {
          const { job } = deps.jobPort!.submit({
            kind: ADVANCE_COMMAND,
            idempotencyKey: `workflow.start:${req.workflowRunId}`,
            ...(req.traceId ? { traceId: req.traceId } : {}),
            ...(req.targetThreadId ? { targetThreadId: req.targetThreadId } : {}),
            payload: {
              workflowRunId: req.workflowRunId,
              startIndex: req.startIndex,
              feedbackContext: req.feedbackContext,
              expectedStep: req.expectedStep,
              expectedAt: req.expectedAt,
            },
          });
          const settled = await deps.jobPort!.waitForJob(job.id);
          return (settled?.outcome?.workflowRun as WorkflowRun | undefined) ?? null;
        }
      : undefined);
  const workflowEngine = new WorkflowEngine({
    db,
    store,
    ...(deps.engine ? { executor: deps.engine } : {}),
    ...(deps.spawnTurn ? { spawnTurn: deps.spawnTurn } : {}),
    ...(runAdvanceJob ? { runAdvanceJob } : {}),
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

export const workflowModuleRegistration = defineBuiltinModule({
  id: "workflow",
  tables: WORKFLOW_TABLES,
  db: ["getTopic", "getThread", "upsertThread", "transaction", "afterCommit"],
  ports: ["spawnTurn", "decisionGate", "jobPort"],
  bind({ db, ports, env }) {
    return createWorkflowModule({
      db,
      decisionGate: ports.decisionGate,
      jobPort: ports.jobPort,
      defaultWorkspacePath: env.defaultWorkspacePath,
      spawnTurn: ports.spawnTurn,
      clock: env.clock,
      emit: env.emit,
      trackInFlight: env.trackInFlight,
    });
  },
});

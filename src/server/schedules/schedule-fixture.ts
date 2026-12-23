import { durableTurns } from "../core/durable-turns.js";
import type { TurnExecutor } from "../core/execution.js";
import { createKernelRuntime } from "../core/runtime.js";
import type { KernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { ScheduleManager, type ScheduleRunnerOptions } from "./schedules.js";
import { scheduleData } from "./store.js";

/** Only the model boundary is substituted. Queue, SQLite and completion are real. */
export function scheduleFixture(
  opts: Omit<ScheduleRunnerOptions, "db" | "turns"> & { db: KernelDb; engine: TurnExecutor },
) {
  const { db, engine, ...config } = opts;
  const runtime = createKernelRuntime({
    db,
    clock: opts.clock ?? db.clock,
    defaultWorkspacePath: "",
    canContinueTurn: true,
    engine: {
      runTurn: (req) => engine.runTurn(req),
      resolveDecision: async () => ({ kind: "settled", decisionStatus: "resolved" }),
    },
  });
  const manager = new ScheduleManager({
    ...config,
    db: scheduleData(db),
    turns: durableTurns("schedules", () => runtime.jobs),
  });
  manager.bindCompletions();
  onTestFinished(async () => {
    manager.close();
    await runtime.close();
  });
  return { manager, jobs: runtime.jobs };
}
export function testManager(opts: Parameters<typeof scheduleFixture>[0]) {
  return scheduleFixture(opts).manager;
}

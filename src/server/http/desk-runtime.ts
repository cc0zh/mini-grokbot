import type { DeskEventBus } from "../infra/desk-events.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type { ScheduleProbeFn } from "../schedule/schedule-probes.js";
import { createScheduleRunner, type ScheduleStore } from "../schedule/schedule-runner.js";
import { createSessionRuntime } from "../session/session-runtime.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";

type DeskRuntimeOptions = Parameters<typeof createSessionRuntime>[0] & {
  readonly env: NodeJS.ProcessEnv;
  readonly events: DeskEventBus;
  readonly workflows: WorkflowStore;
  readonly schedules: ScheduleStore;
  readonly externalProbe?: ScheduleProbeFn | undefined;
  readonly signal?: AbortSignal | undefined;
};

/** Bind the workflow and schedule runners to the same turn engine and lifecycle. */
export function createDeskRuntime(options: DeskRuntimeOptions) {
  const { store, schedules, memory, env, externalProbe, signal } = options;
  const desk = createSessionRuntime(options);
  const {
    workflowRunner,
    events: { emitUpdate },
  } = desk;
  const scheduleRunner = createScheduleRunner(
    {
      store,
      schedules,
      memory,
      emitUpdate,
      isClosed: desk.isClosed,
      externalProbe,
      dispatchWorkflow: workflowRunner.dispatch,
      spawnScheduledWorkerTurn: (wid, prompt) =>
        desk.runGuarded("schedule_worker_dispatch", () =>
          desk.spawnDelegatedTurn(wid, prompt, "schedule"),
        ),
    },
    {
      clock: options.clock,
      pollIntervalMs: parsePositiveIntEnv(env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      signal,
    },
  );
  return { desk, workflowRunner, scheduleRunner };
}

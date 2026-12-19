import type { DeskEventBus } from "../infra/desk-events.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type { ScheduleProbeFn } from "../schedule/schedule-probes.js";
import { createScheduleRunner, type ScheduleStore } from "../schedule/schedule-runner.js";
import { sessionEnvironment } from "../session/session-policies.js";
import { createSessionRuntime } from "../session/session-runtime.js";
import { createWorkflowRunner } from "../workflow/workflow-runner.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";

type DeskRuntimeOptions = Omit<
  Parameters<typeof createSessionRuntime>[0],
  "createWorkflowController" | "workflows" | "schedules" | "env" | "liveHandles" | "events"
> & {
  readonly env: NodeJS.ProcessEnv;
  readonly events: DeskEventBus;
  readonly workflows: WorkflowStore;
  readonly schedules: ScheduleStore;
  readonly externalProbe?: ScheduleProbeFn | undefined;
  readonly signal?: AbortSignal | undefined;
};

/** Bind the workflow and schedule runners to the same turn engine and lifecycle. */
export function createDeskRuntime(options: DeskRuntimeOptions) {
  const { workflows, schedules, externalProbe, signal, ...session } = options;
  const { store, memory, snapshots, env, skillSessions, events } = session;
  const liveHandles = new LiveHandleRegistry();
  const { emitUpdate } = events;
  let workflowRunner!: ReturnType<typeof createWorkflowRunner>;
  const desk = createSessionRuntime({
    ...session,
    workflows,
    schedules,
    liveHandles,
    createWorkflowController(hooks) {
      workflowRunner = createWorkflowRunner({
        store,
        workflows,
        snapshots,
        liveHandles,
        emitUpdate,
        env: sessionEnvironment(env),
        skillSessions,
        ...hooks,
      });
      return workflowRunner;
    },
  });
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

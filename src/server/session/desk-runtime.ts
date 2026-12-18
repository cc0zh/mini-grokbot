import { DeskEventBus } from "../infra/desk-events.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import type { ScheduleProbeFn } from "../schedule/schedule-probes.js";
import { createScheduleRunner, type ScheduleStore } from "../schedule/schedule-runner.js";
import { createWorkflowRunner } from "../workflow/workflow-runner.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import { sessionEnvironment } from "./session-policies.js";
import { createSessionRuntime } from "./session-runtime.js";
import { createInMemorySkillAssignmentTracker } from "./session-skills.js";
import type { SessionStore } from "./session-store.js";

type DeskRuntimeOptions = Omit<
  Parameters<typeof createSessionRuntime>[0],
  "db" | "createWorkflowController" | "workflows" | "schedules" | "emitUpdate" | "env"
> & {
  readonly store: SessionStore;
  readonly env: NodeJS.ProcessEnv;
  readonly workflows?: WorkflowStore | undefined;
  readonly schedules?: ScheduleStore | undefined;
  readonly externalProbe?: ScheduleProbeFn | undefined;
  readonly signal?: AbortSignal | undefined;
};

/** Bind the workflow and schedule runners to the same turn engine and lifecycle. */
export function createDeskRuntime(options: DeskRuntimeOptions) {
  const { store, workflows, schedules, memory, snapshots, env, externalProbe, signal } = options;
  const events = options.events ?? new DeskEventBus();
  const liveHandles = options.liveHandles ?? new LiveHandleRegistry();
  const skillSessions = options.skillSessions ?? createInMemorySkillAssignmentTracker();
  const { emitUpdate } = events;
  let workflowRunner!: ReturnType<typeof createWorkflowRunner>;
  const desk = createSessionRuntime({
    ...options,
    events,
    liveHandles,
    skillSessions,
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
      pollIntervalMs: parsePositiveIntEnv(env.DESK_SCHEDULE_POLL_MS) ?? 15_000,
      signal,
    },
  );
  return { desk, workflowRunner, scheduleRunner, liveHandles, skillSessions };
}

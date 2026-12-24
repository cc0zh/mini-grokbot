import type { SseEvent } from "../../shared/protocol.js";
import type { SpawnTurnCapability } from "../core/execution.js";
import type { BusinessModule } from "../core/module.js";

import type { Clock } from "../infra/timers.js";
import { createSchedulesRoutes } from "./routes.js";
import { ScheduleManager } from "./schedules.js";
import type { ScheduleData } from "./store.js";

export type SchedulesModuleDeps = (
  | { readonly spawnTurn: SpawnTurnCapability; schedules?: never }
  | { readonly schedules: ScheduleManager; spawnTurn?: never }
) & {
  readonly db: ScheduleData;
  readonly clock?: Clock;
  readonly emit?: (event: SseEvent) => void;
  readonly autoStart?: boolean;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
};

export interface SchedulesBusinessModule extends BusinessModule {
  readonly manager: ScheduleManager;
}

export function createSchedulesModule(deps: SchedulesModuleDeps): SchedulesBusinessModule {
  const manager =
    deps.schedules ??
    new ScheduleManager({
      db: deps.db,
      spawnTurn: deps.spawnTurn,
      trackInFlight: deps.trackInFlight,
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.emit ? { onEvent: deps.emit } : {}),
    });

  return {
    id: "schedules",
    manager,
    start() {
      manager.bindCompletions();
      if (deps.autoStart !== false) manager.start();
    },
    createRoutes() {
      return createSchedulesRoutes({
        db: deps.db,
        schedules: manager,
        trackInFlight: deps.trackInFlight,
      });
    },
    getExtraState() {
      return { schedules: deps.db.listSchedules() };
    },
    close() {
      manager.close();
    },
  };
}

import type { SseEvent } from "../../shared/protocol.js";
import type { SpawnTurnCapability } from "../core/execution.js";
import { type BusinessModule, defineBuiltinModule } from "../core/module.js";

import type { Clock } from "../infra/timers.js";
import { createSchedulesRoutes } from "./routes.js";
import { ScheduleManager } from "./schedules.js";
import {
  SCHEDULE_TABLES,
  type ScheduleData,
  type ScheduleStorageCap,
  scheduleData,
} from "./store.js";

export { SCHEDULE_TABLES };

export type SchedulesModuleDeps = (
  | { readonly spawnTurn: SpawnTurnCapability; schedules?: never }
  | { readonly schedules: ScheduleManager; spawnTurn?: never }
) & {
  readonly db: ScheduleStorageCap | ScheduleData;
  readonly clock?: Clock;
  readonly emit?: (event: SseEvent) => void;
  readonly autoStart?: boolean;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
};

export interface SchedulesBusinessModule extends BusinessModule {
  readonly manager: ScheduleManager;
}

export function createSchedulesModule(deps: SchedulesModuleDeps): SchedulesBusinessModule {
  const db: ScheduleData = "listSchedules" in deps.db ? deps.db : scheduleData(deps.db);
  const manager =
    deps.schedules ??
    new ScheduleManager({
      db,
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
        db,
        schedules: manager,
        trackInFlight: deps.trackInFlight,
      });
    },
    getExtraState() {
      return { schedules: db.listSchedules() };
    },
    close() {
      manager.close();
    },
  };
}

export const schedulesModuleRegistration = defineBuiltinModule({
  id: "schedules",
  tables: SCHEDULE_TABLES,
  db: ["transaction", "afterCommit", "getTopic", "getThread", "upsertThread"],
  ports: ["spawnTurn"],
  bind({ db, ports, env }) {
    return createSchedulesModule({
      db,
      spawnTurn: ports.spawnTurn,
      clock: env.clock,
      emit: env.emit,
      autoStart: env.autoStartRunners,
      trackInFlight: env.trackInFlight,
    });
  },
});

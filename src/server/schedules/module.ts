import type { SseEvent } from "../../shared/protocol.js";
import type { BusinessModule } from "../core/module.js";
import type { KernelDb } from "../db.js";
import type { Clock } from "../infra/timers.js";
import { createSchedulesRoutes } from "./routes.js";
import { ScheduleManager, type ScheduleTurnExecutor } from "./schedules.js";

export interface SchedulesModuleDeps {
  readonly db: KernelDb;
  readonly schedules?: ScheduleManager;
  readonly getEngine?: () => ScheduleTurnExecutor;
  readonly clock?: Clock;
  readonly emit?: (event: SseEvent) => void;
  readonly autoStart?: boolean;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
}

export interface SchedulesBusinessModule extends BusinessModule {
  readonly manager: ScheduleManager;
}

export function createSchedulesModule(deps: SchedulesModuleDeps): SchedulesBusinessModule {
  const manager =
    deps.schedules ??
    new ScheduleManager({
      db: deps.db,
      engine: {
        runTurn: (req) => {
          if (!deps.getEngine) throw new Error("Schedules module requires getEngine or schedules");
          return deps.getEngine().runTurn(req);
        },
      },
      ...(deps.clock ? { clock: deps.clock } : {}),
      ...(deps.emit ? { onEvent: deps.emit } : {}),
    });

  return {
    id: "schedules",
    manager,
    start() {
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

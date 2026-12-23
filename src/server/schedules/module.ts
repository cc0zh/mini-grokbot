import type { SseEvent } from "../../shared/protocol.js";
import type { DurableTurns } from "../core/durable-turns.js";
import { executeTurn, type TurnInput } from "../core/execution.js";
import type { BusinessModule } from "../core/module.js";

import type { Clock } from "../infra/timers.js";
import { createSchedulesRoutes } from "./routes.js";
import { type ScheduleData, ScheduleManager, type ScheduleTurnExecutor } from "./schedules.js";

export interface SchedulesModuleDeps {
  readonly db: ScheduleData;
  readonly turns?: DurableTurns;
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
  const getEngine = deps.getEngine;
  const manager =
    deps.schedules ??
    new ScheduleManager({
      db: deps.db,
      ...(deps.turns ? { turns: deps.turns } : {}),
      trackInFlight: deps.trackInFlight,
      ...(getEngine ? { engine: (req: TurnInput) => executeTurn(getEngine(), req) } : {}),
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

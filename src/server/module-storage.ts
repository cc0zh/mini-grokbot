import {
  createScheduleStore,
  initScheduleStore,
  SCHEDULE_TABLES,
  type ScheduleStore,
} from "./schedules/store.js";
import { WORKFLOW_TABLES } from "./workflow/store.js";
// Trusted storage adapters are composed before existing database validation.
export const moduleTables = [...SCHEDULE_TABLES, ...WORKFLOW_TABLES];
export const initModuleStorage = initScheduleStore;
export const bindModuleStorage = createScheduleStore;
export type ModuleStorage = ScheduleStore;

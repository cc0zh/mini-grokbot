/**
 * Schedule domain contract shared across server and browser.
 * Zero Node/runtime imports.
 */

import type { RunPolicy } from "./core.js";

export type ScheduleKind = "once" | "interval" | "cron";

export interface Schedule {
  id: string;
  topicId: string;
  threadId: string | null;
  title: string;
  prompt: string;
  policy: RunPolicy;
  kind: ScheduleKind;
  intervalMs: number | null;
  cronExpr?: string | null;
  timeZone?: string | null;
  nextRunAt: number;
  enabled: boolean;
  onlyOnWorkspaceChange?: boolean;
  probeType?: string | null;
  probeConfig?: Record<string, unknown> | null;
  lastWorkspaceDigest: string | null;
  lastRunAt: number | null;
  createdAt: number;
}

export type ScheduleSseEvent =
  | { type: "schedule.upsert"; schedule: Schedule }
  | { type: "schedule.deleted"; scheduleId: string };

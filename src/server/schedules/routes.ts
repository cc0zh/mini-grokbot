import { Hono } from "hono";
import { z } from "zod";
import { readValidatedJson, runPolicySchema } from "../infra/http-json.js";
import type { ScheduleManager } from "./schedules.js";
import type { ScheduleData } from "./store.js";

const createScheduleSchema = z.object({
  topicId: z.string().optional().default(""),
  threadId: z.string().nullable().optional(),
  title: z.string().optional().default("Scheduled Task"),
  prompt: z.string().optional().default(""),
  kind: z.enum(["once", "interval", "cron"]).optional().default("interval"),
  intervalMs: z.number().finite().nullable().optional(),
  cronExpr: z.string().nullable().optional(),
  timeZone: z.string().nullable().optional(),
  nextRunAt: z.number().finite().optional(),
  runAt: z.number().finite().optional(),
  onlyOnWorkspaceChange: z.boolean().optional(),
  probeType: z.string().trim().min(1).nullable().optional(),
  probeConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  policy: runPolicySchema.optional(),
});

const patchScheduleSchema = z.object({
  enabled: z.boolean().optional(),
  title: z.string().optional(),
  prompt: z.string().optional(),
  kind: z.enum(["once", "interval", "cron"]).optional(),
  intervalMs: z.number().finite().optional(),
  cronExpr: z.string().optional(),
  timeZone: z.string().nullable().optional(),
  nextRunAt: z.number().finite().optional(),
  onlyOnWorkspaceChange: z.boolean().optional(),
  probeType: z.string().trim().min(1).nullable().optional(),
  probeConfig: z.record(z.string(), z.unknown()).nullable().optional(),
});

export function createSchedulesRoutes(deps: {
  readonly db: Pick<ScheduleData, "getTopic" | "listSchedules">;
  readonly schedules: ScheduleManager;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
}) {
  const routes = new Hono();

  routes.get("/schedules", (c) => {
    const topicId = c.req.query("topicId");
    return c.json({ schedules: deps.db.listSchedules(topicId || undefined) });
  });

  routes.post("/schedules", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, createScheduleSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.data;
    if (!body.topicId || !deps.db.getTopic(body.topicId)) {
      return c.json({ error: "Topic not found" }, 404);
    }
    const nextRunAt = body.nextRunAt ?? body.runAt;
    try {
      const schedule = deps.schedules.create({
        topicId: body.topicId,
        threadId: body.threadId ?? null,
        title: body.title,
        prompt: body.prompt,
        kind: body.kind,
        intervalMs: body.intervalMs ?? null,
        cronExpr: body.cronExpr ?? null,
        ...(body.timeZone !== undefined ? { timeZone: body.timeZone } : {}),
        ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        ...(body.onlyOnWorkspaceChange !== undefined
          ? { onlyOnWorkspaceChange: body.onlyOnWorkspaceChange }
          : {}),
        ...(body.probeType !== undefined ? { probeType: body.probeType } : {}),
        ...(body.probeConfig !== undefined ? { probeConfig: body.probeConfig } : {}),
        policy: body.policy ?? {},
      });
      return c.json({ schedule }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  routes.patch("/schedules/:id", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, patchScheduleSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.data;
    try {
      const updated = deps.schedules.update(c.req.param("id"), {
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.intervalMs !== undefined ? { intervalMs: body.intervalMs } : {}),
        ...(body.cronExpr !== undefined ? { cronExpr: body.cronExpr } : {}),
        ...(body.timeZone !== undefined ? { timeZone: body.timeZone } : {}),
        ...(body.nextRunAt !== undefined ? { nextRunAt: body.nextRunAt } : {}),
        ...(body.onlyOnWorkspaceChange !== undefined
          ? { onlyOnWorkspaceChange: body.onlyOnWorkspaceChange }
          : {}),
        ...(body.probeType !== undefined ? { probeType: body.probeType } : {}),
        ...(body.probeConfig !== undefined ? { probeConfig: body.probeConfig } : {}),
      });
      if (!updated) return c.json({ error: "Schedule not found" }, 404);
      return c.json({ schedule: updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  routes.post("/schedules/:id/run", async (c) => {
    const res = await deps.trackInFlight(
      deps.schedules.runNow(c.req.param("id"), { dedupeByDigest: false }),
    );
    return c.json(res);
  });

  routes.delete("/schedules/:id", (c) => {
    deps.schedules.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  return routes;
}

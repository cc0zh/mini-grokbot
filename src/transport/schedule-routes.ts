import type { Hono } from "hono";
import { httpEndpoints } from "../contracts/index.js";
import type { DeskCoordinator } from "../orchestration/desk-coordinator.js";

export function registerScheduleRoutes(
  app: Hono,
  desk: DeskCoordinator,
  canRoundTripJson: (value: unknown) => boolean,
): void {
  const {
    deskListSchedules,
    deskCreateSchedule,
    deskUpdateSchedule,
    deskDeleteSchedule,
    deskRunScheduleNow,
  } = httpEndpoints;

  app.get(deskListSchedules.path, (c) => {
    const topicId = c.req.query("topicId") || undefined;
    const schedules = desk.listSchedules(topicId);
    return c.json(deskListSchedules.json[200].parse({ schedules }), 200);
  });

  app.post(deskCreateSchedule.path, async (c) => {
    const body = deskCreateSchedule.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskCreateSchedule.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.createSchedule(body.data);
    if (res.status === 201) {
      return c.json(deskCreateSchedule.json[201].parse(res.data), 201);
    }
    return c.json(
      deskCreateSchedule.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.patch(deskUpdateSchedule.path, async (c) => {
    const params = deskUpdateSchedule.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskUpdateSchedule.json[404].parse({ error: { code: "schedule_not_found" } }),
        404,
      );
    }
    const body = deskUpdateSchedule.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskUpdateSchedule.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.updateSchedule(params.data.scheduleId, body.data.action);
    if (res.status === 200) {
      return c.json(deskUpdateSchedule.json[200].parse(res.data), 200);
    }
    return c.json(
      deskUpdateSchedule.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.delete(deskDeleteSchedule.path, (c) => {
    const params = deskDeleteSchedule.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskDeleteSchedule.json[404].parse({ error: { code: "schedule_not_found" } }),
        404,
      );
    }
    const res = desk.deleteSchedule(params.data.scheduleId);
    if (res.status === 200) {
      return c.json(deskDeleteSchedule.json[200].parse(res.data), 200);
    }
    return c.json(deskDeleteSchedule.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskRunScheduleNow.path, async (c) => {
    const params = deskRunScheduleNow.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskRunScheduleNow.json[404].parse({ error: { code: "schedule_not_found" } }),
        404,
      );
    }
    const body = deskRunScheduleNow.request.body.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskRunScheduleNow.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.runScheduleNow(params.data.scheduleId, {
      ...(body.data.digestInput !== undefined ? { digestInput: body.data.digestInput } : {}),
    });
    if (res.status === 200) {
      return c.json(deskRunScheduleNow.json[200].parse(res.data), 200);
    }
    return c.json(deskRunScheduleNow.json[404].parse({ error: { code: res.code } }), 404);
  });
}

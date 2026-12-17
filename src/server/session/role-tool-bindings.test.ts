import { describe, expect, it } from "vitest";
import { openDatabase } from "../infra/sqlite-executor.js";
import { getScheduleStore } from "../schedule/schedule-store.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { manageScheduleTool } from "../tools/manage-schedule.js";
import { buildControlPlaneToolBindings } from "./role-tool-bindings.js";

describe("manage_schedule through the secretary fence", () => {
  it("rejects malformed cadence, rolls back notifications and rejects stale writes", async () => {
    const db = openDatabase(":memory:");
    const schedules = getScheduleStore(db);
    const fx = createNarrowRuntimeContextFixture({ db, ownsDb: true, schedules });
    try {
      const { store, ctx, events } = fx;
      const { id: topicId } = ctx.createTopic({ title: "schedule" });
      const turnFence = store.mailbox.bumpAndMintFence("secretary");
      const toolHandlers = buildControlPlaneToolBindings(
        ctx,
        {
          threadId: "secretary",
          runId: "test",
          inputText: "",
          inputMessageId: null,
          epoch: turnFence.expectedEpoch,
          turnFence,
        },
        "secretary",
        topicId,
        true,
        [],
      );
      const create = {
        action: "create" as const,
        topicId,
        kind: "recurring" as const,
        cronExpr: "every:1h",
        taskPrompt: "inspect",
      };
      const run = async (args: unknown) =>
        (await manageScheduleTool.execute({ toolHandlers }, args)).details;
      const before = events.cursor();
      expect(await run({ ...create, cronExpr: "nonsense" })).toMatchObject({
        ok: false,
        code: "invalid_schedule_cadence",
      });
      expect(() =>
        store.transaction(() => {
          expect(schedules.change(ctx, create).status).toBe(201);
          expect(events.cursor()).toBe(before);
          throw new Error("abort");
        }),
      ).toThrow("abort");
      expect(schedules.list()).toHaveLength(0);
      expect(events.cursor()).toBe(before);
      expect(await run(create)).toMatchObject({
        ok: true,
        schedule: { topicId, status: "active" },
      });
      expect(events.cursor()).toBe(before + 1);
      const [schedule] = schedules.list();
      if (!schedule) throw new Error("missing schedule");
      store.mailbox.bumpThreadEpoch("secretary");
      expect(await run({ action: "delete", scheduleId: schedule.id })).toEqual({
        ok: false,
        code: "stale_epoch",
      });
      expect(schedules.list()).toEqual([schedule]);
      expect(events.cursor()).toBe(before + 1);
    } finally {
      fx.close();
    }
  });
});

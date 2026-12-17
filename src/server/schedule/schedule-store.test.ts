import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SqliteExecutor } from "../infra/sqlite-executor.js";
import { getScheduleStore, ScheduleStore } from "./schedule-store.js";

describe("ScheduleStore standalone local DDL & SqliteExecutor savepoint/afterCommit semantics", () => {
  it("bootstraps local schedules STRICT DDL on a bare SqliteExecutor without DeskStore/openDatabase, enforces CHECK constraints, and rolls back nested SAVEPOINTs & afterCommit effects", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE topics (id TEXT PRIMARY KEY NOT NULL) STRICT;
        CREATE TABLE threads (id TEXT PRIMARY KEY NOT NULL) STRICT;
        INSERT INTO topics (id) VALUES ('topic-1');
      `);
      const executor = new SqliteExecutor(db);
      const schedules = new ScheduleStore(executor);

      const committedEvents: string[] = [];
      const created = executor.transaction(() => {
        executor.afterCommit(() => committedEvents.push("outer-create"));
        const s1 = schedules.create({
          topicId: "topic-1",
          kind: "recurring",
          cronExpr: "every:15m",
          taskPrompt: "定期检查构建状态",
          nextRunAt: "2026-12-17T00:00:00.000Z",
        });

        expect(() =>
          executor.transaction(() => {
            executor.afterCommit(() => committedEvents.push("inner-rolled-back"));
            schedules.create({
              topicId: "topic-1",
              kind: "once",
              runAt: "2026-12-17T01:00:00.000Z",
              taskPrompt: "将被回滚的子事务任务",
            });
            throw new Error("abort_inner_savepoint");
          }),
        ).toThrow("abort_inner_savepoint");

        return s1;
      });

      expect(committedEvents).toEqual(["outer-create"]);
      expect(schedules.list("topic-1").map((s) => s.id)).toEqual([created.id]);
      expect(schedules.listDue("2026-12-17T00:05:00.000Z").map((s) => s.id)).toEqual([created.id]);

      const paused = schedules.updateStatus(created.id, "paused");
      expect(paused?.status).toBe("paused");
      expect(schedules.listDue("2026-12-17T00:05:00.000Z")).toEqual([]);

      // SQLite STRICT & CHECK constraint enforcement on local SCHEDULE_SCHEMA_DDL
      expect(() =>
        db
          .prepare(
            `INSERT INTO schedules (
               id, topic_id, kind, cron_expr, run_at, task_prompt, status, created_at, updated_at
             ) VALUES ('bad-once', 'topic-1', 'once', 'every:1h', '2026-12-17T00:00:00.000Z', '"ok"', 'active', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/);

      expect(schedules.delete(created.id)).toBe(true);
      expect(schedules.getById(created.id)).toBeNull();
    } finally {
      db.close();
    }
  });
});

it("retries lazy schedule DDL after rollback of the outer transaction or a savepoint", () => {
  const db = new DatabaseSync(":memory:");
  const sql = new SqliteExecutor(db);
  const rollback = () => {
    expect(() =>
      sql.transaction(() => {
        expect(getScheduleStore(sql).list()).toEqual([]);
        throw new Error("cancel setup");
      }),
    ).toThrow("cancel setup");
  };
  try {
    rollback();
    sql.transaction(rollback);
    expect(getScheduleStore(sql).list()).toEqual([]);
  } finally {
    db.close();
  }
});

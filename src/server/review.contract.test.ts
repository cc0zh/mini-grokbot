import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createKernelApp } from "./app.js";
import type { ModuleStorageCapability } from "./core/capabilities.js";
import { sseText, sseToolCall } from "./http/openai-stream-fixture.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { moduleTableNames } from "./module-storage.js";
import { reviewModule } from "./review-fixture.js";
import { rmSafeSync } from "./workspace.js";

it("adds a review module with scoped work, approval, private storage, cancellation and recovery", async () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), "review-module-"));
  onTestFinished(() => rmSafeSync(ws, true));
  let calls = 0;
  let review!: ReturnType<typeof reviewModule>;
  let reviewDb!: ModuleStorageCapability<"getTopic" | "getThread" | "transaction" | "afterCommit">;
  const open = () => {
    const instance = createKernelApp({
      dbPath: path.join(ws, "test.sqlite"),
      defaultWorkspacePath: ws,
      accessToken: "t",
      disableScheduleRunner: true,
      llmFetch: async () =>
        ++calls === 1
          ? sseToolCall("ask_user", {
              title: "Review",
              markdown: "Proceed?",
              options: [{ id: "yes", label: "Yes" }],
            })
          : sseText("checked"),
      extensions: [
        {
          id: "review",
          tables: ["reviews"],
          threadId: "assigned",
          policy: { readOnly: true, network: false, allowDelegation: false },
          bind(db, spawnTurn) {
            reviewDb = db;
            review = reviewModule(spawnTurn, {
              atomic: (fn) => db.transaction(fn),
              add: (id, job) =>
                db.sql.prepare("INSERT INTO reviews VALUES(?,?,'pending','')").run(id, job),
              pending: () =>
                db.sql
                  .prepare("SELECT job FROM reviews WHERE status='pending'")
                  .all()
                  .map((r) => String(r.job)),
              finish: (job, status, summary) =>
                db.sql
                  .prepare("UPDATE reviews SET status=?,summary=? WHERE job=?")
                  .run(status, summary, job),
            });
            return {
              ...review,
              initDb() {
                db.applyModuleSchema(
                  `CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY,job TEXT UNIQUE,status TEXT,summary TEXT) STRICT`,
                  ["reviews"],
                );
              },
            };
          },
        },
      ],
    });
    onTestFinished(() => instance.close());
    return instance;
  };
  const first = open();
  first.db.upsertTopic({ id: "p", title: "P", workspacePath: ws });
  for (const id of ["assigned", "other"])
    first.db.upsertThread({ id, title: id, topicId: "p", defaultPolicy: {} });
  expect(() => review.request("other", "a")).toThrow(/scope/);
  const id = review.request("assigned", "a")!;
  await review.wait(id);
  const waiting = review.inspect(id)!;
  expect(waiting.status).toBe("waiting_decision");
  expect(first.db.getRun(waiting.runId!)?.policy).toMatchObject({
    readOnly: true,
    network: false,
    allowDelegation: false,
  });
  expect(review.request("assigned", "a")).toBeNull();
  await first.close();
  const second = open();
  expect(review.inspect(id)?.status).toBe("waiting_decision");
  const res = await second.app.request(`/api/decisions/${waiting.decisionId}/resolve`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ optionId: "yes" }),
  });
  expect(res.status).toBe(200);
  expect(
    reviewDb.sql.prepare("SELECT status,summary FROM reviews WHERE job=?").get(id),
  ).toMatchObject({ status: "completed", summary: "checked" });
  const other = second.jobs.submit({
    kind: "turn",
    targetThreadId: "assigned",
    deferSchedule: true,
  }).job;
  expect(review.inspect(other.id)).toBeNull();
  expect(review.cancel(other.id)).toBeNull();
  expect(second.jobs.inspect(other.id)?.status).toBe("queued");
  second.jobs.cancel(other.id);
  const cancel = review.request("assigned", "b")!;
  expect(review.cancel(cancel)?.status).toBe("canceled");
  await second.jobs.waitForIdle();
  expect(calls).toBe(2);
  expect(reviewDb.sql.prepare("SELECT status FROM reviews WHERE job=?").get(cancel)?.status).toBe(
    "canceled",
  );
  expect(() => moduleTableNames({ one: ["reviews"], two: ["REVIEWS"] })).toThrow(/overlapping/);
});

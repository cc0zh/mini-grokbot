import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createApi } from "../../../dist/web/api.js";
import { createWorkbench } from "../../../dist/web/workbench.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

const body = { submissionId: "storage-failure", text: "@简报整理 保存这份材料。\r\n📌" };

export default async function verifyRunTerminalWrite() {
  for (const permanent of [true, false]) {
    await withT2Service(async (api) => {
      let calls = 0;
      const execute = ({ startBot }) => {
        calls++;
        const turn = startBot("briefing-analyst");
        turn.appendText("已提交的回复。");
        assert.equal(
          turn.writePage({ operation: "create", blocks: ["未提交的简报"] }).accepted,
          true,
        );
        if (calls === 1) assert.equal(turn.handoffToBot("chief-of-staff").accepted, true);
        turn.commitMessage();
      };
      await api.start(execute);

      // Inject real SQL failures without modifying the service or stubbing its transaction.
      const db = new DatabaseSync(api.dbPath);
      try {
        db.exec(
          permanent
            ? `CREATE TRIGGER break_terminal BEFORE UPDATE OF status ON runs
               WHEN NEW.status <> 'running' BEGIN SELECT RAISE(ABORT, 'terminal-canary'); END;`
            : `CREATE TRIGGER break_terminal BEFORE UPDATE ON thread_events
               WHEN NEW.event_name = 'run.completed' BEGIN SELECT RAISE(ABORT, 'terminal-canary'); END;`,
        );

        const before = await api.snapshot();
        const { run, input } = await expectT2Json(await api.submit(body), 202);
        const { events, terminal } = await finishT2Run(
          api,
          before.eventCursor,
          run.id,
          "run.failed",
        );
        assert.equal(terminal.reason, "internal_error");
        assert(!JSON.stringify(terminal).includes("terminal-canary"));
        const after = await api.snapshot();
        assert.deepEqual(after.latestRun, terminal, "snapshot must not show a running Run");
        assert.equal(after.eventCursor, events.at(-1).id);
        assert.deepEqual(after.messages[0], input);
        assert.deepEqual(
          after.messages,
          [input],
          "current reply rolls back with failed terminal transaction",
        );
        assert.deepEqual(after.drafts, []);
        assert.equal(after.page, null, "failed finalization must not commit the staged Page");
        assert.equal(calls, 1, "terminal write failures never restart model execution");

        const workbench = createWorkbench(createApi(api.request));
        try {
          await workbench.open();
          const view = workbench.getSnapshot();
          assert.equal(view.notice.style, "failed");
          assert.equal(view.locked, false, "the workbench must exit the running state");
        } finally {
          workbench.close();
        }

        const same = await expectT2Json(await api.submit(body), 200);
        assert.deepEqual(same, { run: terminal, input });
        const stored = db.prepare("SELECT status, failure_code FROM runs WHERE id = ?").get(run.id);
        assert.equal(
          db.prepare("SELECT COUNT(*) AS count FROM runs WHERE handoff_chain_id = ?").get(run.id)
            .count,
          1,
        );
        assert.equal(stored.status, permanent ? "running" : "failed");
        assert.equal(stored.failure_code, permanent ? null : "internal_error");

        if (permanent) {
          await expectT2Json(
            await api.submit({ ...body, submissionId: "still-unwritable" }),
            500,
            "internal_error",
          );
          db.exec("DROP TRIGGER break_terminal");
          await api.stop();
          await api.start(execute);
          const recovered = await api.snapshot();
          assert.equal(
            recovered.latestRun.reason,
            "interrupted",
            "startup repairs the durable Run",
          );
          assert.deepEqual(recovered.messages, after.messages);
        } else {
          db.exec("DROP TRIGGER break_terminal");
        }

        const next = await api.snapshot();
        const { run: resumed } = await expectT2Json(
          await api.submit({ submissionId: "after-storage-failure", retryRunId: run.id }),
          202,
        );
        await finishT2Run(api, next.eventCursor, resumed.id);
        assert.equal(calls, 2);
      } finally {
        db.close();
      }
    });
  }
}

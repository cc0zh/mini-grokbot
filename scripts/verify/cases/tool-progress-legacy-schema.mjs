import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, withT2Service } from "../service.mjs";

const persistedV4Events = [
  "run.accepted",
  "run.bot_started",
  "run.text_delta",
  "message.committed",
  "run.completed",
  "run.failed",
];

export default async function verifyToolProgressLegacySchema() {
  await withT2Service(async (api) => {
    await api.start(({ startBot }) => {
      const turn = startBot("briefing-analyst");
      turn.appendText("seed");
      turn.commitMessage();
    });
    await api.stop();

    // Freeze the origin/main v4 CHECK (the six names present before tool-progress SSE).
    const legacy = new DatabaseSync(api.dbPath);
    try {
      legacy.exec(`
        ALTER TABLE thread_events RENAME TO thread_events_new;
        CREATE TABLE thread_events (
          thread_id TEXT NOT NULL REFERENCES threads(id),
          seq INTEGER NOT NULL CHECK (seq > 0),
          event_name TEXT NOT NULL CHECK (event_name IN (
            'run.accepted', 'run.bot_started', 'run.text_delta',
            'message.committed', 'run.completed', 'run.failed'
          )),
          payload_json TEXT NOT NULL CHECK (json_type(payload_json) = 'object'),
          PRIMARY KEY (thread_id, seq)
        ) STRICT;
        INSERT INTO thread_events SELECT * FROM thread_events_new;
        DROP TABLE thread_events_new;
        PRAGMA user_version = 4;
      `);
      assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 4);
    } finally {
      legacy.close();
    }

    await api.startRelay(
      await createRelay({
        mockScript: () => [
          fauxAssistantMessage(
            fauxToolCall("write_page", {
              change: { operation: "create", blocks: ["legacy-v4-write"] },
            }),
          ),
          fauxAssistantMessage("done"),
        ],
      }),
    );
    const before = await api.snapshot();
    await expectT2Json(
      await api.submit({ submissionId: "legacy-v4-tool-write", text: "@简报整理 更新 Page" }),
      202,
    );
    const stream = await api.openEvents(before.eventCursor);
    let terminal;
    try {
      const events = [];
      while (!terminal) {
        const event = await stream.next();
        events.push(event);
        if (event.event === "run.completed" || event.event === "run.failed") terminal = event;
      }
      assert.equal(
        terminal.event === "run.completed" ? terminal.data.run.status : terminal.data.status,
        "completed",
        "origin/main v4 database accepts tool event flow",
      );
      assert.deepEqual(
        terminal.data.page.blocks.map(({ text }) => text),
        ["legacy-v4-write"],
      );
    } finally {
      await stream.close();
    }
    const after = await api.snapshot();
    assert.equal(after.latestRun.status, "completed");
    const check = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      assert.equal(
        check.prepare("SELECT event_name FROM thread_events WHERE thread_id = ?").get("default")
          .event_name,
        "run.completed",
        "tool progress is never persisted to the legacy event envelope",
      );
    } finally {
      check.close();
    }
  });

  const { PERSISTED_SSE_EVENT_NAMES } = await import("../../../dist/db.js");
  assert.deepEqual(PERSISTED_SSE_EVENT_NAMES, persistedV4Events);
}

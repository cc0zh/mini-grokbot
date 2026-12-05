import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { ThreadEvents } from "../../../dist/orchestration/events.js";
import { createService } from "../../../dist/transport/service.js";
import { expectT2Json } from "../service.mjs";
import { readEvents } from "../shared.mjs";

const source = "briefing-analyst";
const target = "chief-of-staff";
const reply = "草稿已备好，交给统筹。";
const blocks = ["本轮简报 📌"];
const token = "handoff-crash-fixture";
const timeout = () => AbortSignal.timeout(10_000);

// Run this same case module as a child so both hooks are confined to the doomed process.
async function serveFixture(dbPath, phase) {
  assert.equal(process.env.AI_MODE, "mock");
  if (phase === "after") {
    const publish = ThreadEvents.prototype.publish;
    ThreadEvents.prototype.publish = function (thread, frame) {
      if (frame.event === "run.completed" && frame.data.run.hop === 0 && frame.data.nextRun) {
        // The terminal transaction has returned, but publish's caller hasn't launched hop 1.
        process.kill(process.pid, "SIGKILL");
      }
      return publish.call(this, thread, frame);
    };
  }
  const service = createService({
    dbPath,
    accessToken: token,
    relay: {
      resolveBotOrder: () => [source],
      async execute({ run, startBot }) {
        if (phase === "restart" || run.hop !== 0) {
          console.error("Unexpected automatic relay execution", phase, run.id);
          process.exit(42);
        }
        const turn = startBot(source);
        assert.equal(turn.writePage({ operation: "create", blocks }).accepted, true);
        assert.equal(turn.handoffToBot(target).accepted, true);
        turn.appendText(reply); // The parent observes this SSE frame only after both tools staged.
        turn.commitMessage();
        // Returning from execute would allow the real terminal transaction to run.
        const [command] = await once(process, "message");
        assert.equal(command, "finish");
      },
    },
  });
  serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => {
    process.send(port);
  });
}

if (process.send && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await serveFixture(process.argv[2], process.argv[3]);
}

async function withChild(dbPath, phase, verify) {
  const child = fork(new URL(import.meta.url), [dbPath, phase], {
    env: { SystemRoot: process.env.SystemRoot, AI_MODE: "mock" },
    execArgv: [], // In particular, never load .env or inherit a loader.
  });
  try {
    const [port] = await once(child, "message", { signal: timeout() });
    assert(Number.isInteger(port) && port > 0);
    const request = (suffix = "", options = {}) =>
      fetch(`http://127.0.0.1:${port}/api/v1/threads/default${suffix}`, {
        signal: timeout(),
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...options.headers },
      });
    await verify(child, request);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit", { signal: timeout() });
      child.kill("SIGKILL");
      await exited;
    }
  }
}

function dbState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const runs = db.prepare("SELECT * FROM runs ORDER BY hop").all();
    const frame = db.prepare("SELECT * FROM thread_events WHERE thread_id = 'default'").get();
    return { runs, frame };
  } finally {
    db.close();
  }
}

function subscribe(request, cursor, signal = timeout()) {
  return request("/events", {
    signal,
    headers: { Accept: "text/event-stream", "Last-Event-ID": cursor },
  });
}

async function crashAndRecover(dbPath, phase) {
  const committed = phase === "after";
  let root;
  let input;
  let epoch;
  let lastId;
  await withChild(dbPath, phase, async (child, request) => {
    const before = await expectT2Json(await request(), 200);
    assert.equal(before.latestRun, null);
    epoch = before.eventEpoch;
    ({ input, run: root } = await expectT2Json(
      await request("/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submissionId: "root", text: "@简报整理 准备交接" }),
      }),
      202,
    ));
    const controller = new AbortController();
    try {
      const stream = await subscribe(
        request,
        `${epoch}:${before.eventCursor}`,
        AbortSignal.any([controller.signal, timeout()]),
      );
      assert.equal(stream.status, 200);
      for await (const event of readEvents(stream.body)) {
        if (event.event === "run.text_delta") {
          assert.deepEqual(JSON.parse(event.data), { runId: root.id, botId: source, text: reply });
          lastId = event.id;
          break;
        }
        assert(!["run.failed", "run.completed"].includes(event.event), "fixture did not stage");
      }
      assert(lastId?.startsWith(`${epoch}:`));
    } finally {
      controller.abort();
    }
    const exited = once(child, "exit", { signal: timeout() });
    if (committed) child.send("finish");
    else assert(child.kill("SIGKILL"));
    const [code, signal] = await exited;
    // Windows reports TerminateProcess(self) as exit code 1, not a Unix signal.
    assert(
      signal === "SIGKILL" || (committed && process.platform === "win32" && code === 1),
      `unexpected exit ${code}/${signal}`,
    );
  });

  // Inspect the durable boundary before startup repairs the running row and clears active_bot_id.
  const { runs, frame } = dbState(dbPath);
  assert.deepEqual(
    runs.map((r) => [r.hop, r.status, r.active_bot_id]),
    committed
      ? [
          [0, "completed", null],
          [1, "running", null],
        ]
      : [[0, "running", source]],
  );
  assert.equal(runs[0].id, root.id);
  const interruptedId = runs.at(-1).id;
  assert.equal(frame.event_name, committed ? "run.completed" : "run.text_delta");
  const terminal = committed ? JSON.parse(frame.payload_json) : null;
  if (committed) {
    assert.equal(terminal.run.id, root.id);
    assert.equal(terminal.nextRun.id, interruptedId);
    assert.deepEqual(terminal.nextRun.botIds, [target]);
  }

  await withChild(dbPath, "restart", async (_child, request) => {
    await expectT2Json(await subscribe(request, lastId), 409, "event_cursor_reset");
    const after = await expectT2Json(await request(), 200);
    assert.notEqual(after.eventEpoch, epoch);
    assert.deepEqual(after.drafts, []);
    assert.equal(after.latestRun.id, interruptedId);
    assert.equal(after.latestRun.status, "failed");
    assert.equal(after.latestRun.reason, "interrupted");
    assert.equal(after.latestRun.handoffChainId, root.id);
    assert.equal(after.latestRun.inputMessageId, input.id);
    assert.deepEqual(after.latestRun.botIds, [committed ? target : source]);
    assert.deepEqual(after.messages[0], input);
    assert.equal(after.messages.length, committed ? 2 : 1);
    if (committed) {
      const message = after.messages[1];
      assert.deepEqual(
        [message.author, message.botId, message.runId, message.text],
        ["bot", source, root.id, reply],
      );
      assert.deepEqual(after.page, terminal.page);
      assert.equal(after.page.version, 1);
      assert.equal(after.page.updatedByRunId, root.id);
      assert.deepEqual(
        after.page.blocks.map((block) => block.text),
        blocks,
      );
    } else assert.equal(after.page, null);

    // Use the same in-window sequence with each epoch so a 409 cannot just mean "too old".
    await expectT2Json(
      await subscribe(request, `${epoch}:${after.eventCursor}`),
      409,
      "event_cursor_reset",
    );
    const stream = await subscribe(request, `${after.eventEpoch}:${after.eventCursor}`);
    try {
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream\b/);
    } finally {
      await stream.body.cancel();
    }
    const recovered = dbState(dbPath);
    assert.deepEqual(
      recovered.runs.map((r) => [r.id, r.status, r.failure_code]),
      [
        ...(committed ? [[root.id, "completed", null]] : []),
        [interruptedId, "failed", "interrupted"],
      ],
    );
    assert.equal(recovered.frame.event_name, "run.failed");
    assert.deepEqual(JSON.parse(recovered.frame.payload_json), after.latestRun);
  });
}

export default async function verifyHandoffCrash() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-handoff-crash-"));
  try {
    for (const phase of ["before", "after"])
      await crashAndRecover(join(dir, `${phase}.sqlite`), phase);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

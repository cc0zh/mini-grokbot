import assert from "node:assert/strict";
import { on, once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { mock } from "node:test";
import { format } from "node:util";
import { createRelay } from "../../../dist/runtime/relay.js";
import { expectT2Json, waitForT2Fixture, withT2Service } from "../service.mjs";
import { closeServer } from "../shared.mjs";
import { withWatchdogClock } from "../watchdog-clock.mjs";

const secret = "private-reasoning-canary-762";
const model = "watchdog-fixture";
const bounded = (promise, description) =>
  waitForT2Fixture(promise, AbortSignal.timeout(8_000)).catch((cause) => {
    throw new Error(`Waiting for ${description}`, { cause });
  });
const create = { operation: "create", blocks: ["staged"] };
const replace = {
  operation: "replace_block",
  expectedVersion: 1,
  blockId: "missing",
  text: "edited",
};
const call = (args) => ({
  tool_calls: [
    {
      index: 0,
      id: "page_call",
      type: "function",
      function: { name: "write_page", arguments: args },
    },
  ],
});

// The fixture owns only the upstream socket and clock: admission, Pi's delta/tool mapping,
// service SSE, terminal writes, abort and structured diagnostics are all the production path.
async function scenario(name, cause, exercise) {
  const upstream = createServer((req, res) => {
    req.resume();
    res.setHeader("Connection", "close");
    if (req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: model, context_window: 128_000 }] }));
      return;
    }
    if (req.url !== "/chat/completions" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
    upstream.emit("completion", res);
  });
  const completions = on(upstream, "completion");
  const nextResponse = async () =>
    (await bounded(completions.next(), `${name} upstream request`)).value[0];
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    await withT2Service(
      async (api) => {
        const gate = Promise.withResolvers();
        const entered = Promise.withResolvers();
        await api.startRelay(
          await createRelay({
            env: {
              AI_MODE: "live",
              OPENAI_MODEL: model,
              OPENAI_API_KEY: "loopback-only",
              OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
            },
            beforeToolExecution(toolName) {
              entered.resolve(toolName);
              return gate.promise;
            },
          }),
        );
        const { eventCursor } = await api.snapshot();
        const logs = [];
        const loggedTurn = Promise.withResolvers();
        const capture = (...args) => {
          const line = format(...args);
          logs.push(line);
          if (line.startsWith("{") && JSON.parse(line).type === "bot_turn") loggedTurn.resolve();
        };
        const spies = ["log", "warn", "error"].map((key) => mock.method(console, key, capture));
        try {
          await withWatchdogClock(async (at) => {
            const { run } = await expectT2Json(
              await api.submit({ submissionId: name, text: "@简报整理 等待" }),
              202,
            );
            const response = await nextResponse();
            const chunk = (delta, finish_reason = null) => {
              const choices = [{ index: 0, delta, finish_reason }];
              response.write(
                `data: ${JSON.stringify({ id: "chunk", object: "chat.completion.chunk", created: 1, model, choices })}\n\n`,
              );
            };
            const wire = [];
            const keepalive = Promise.withResolvers();
            const stream = await api.openEvents(eventCursor, (line) => {
              wire.push(line);
              if (line === ": keepalive") keepalive.resolve();
            });
            const event = async (type) => {
              const frame = await bounded(stream.next(), `${name} ${type}`);
              assert.equal(frame.event, type, name);
              return frame;
            };
            const text = async (content) => {
              chunk({ content });
              assert.equal(
                (await event("run.text_delta")).data.text,
                content,
                "exact forwarded text",
              );
            };
            const finishCall = (args) => {
              chunk(call(args));
              chunk({}, "tool_calls");
              response.end("data: [DONE]\n\n");
            };
            const tool = async (change) => {
              finishCall(JSON.stringify({ change }));
              assert.equal((await event("run.tool_started")).data.toolName, "write_page");
              assert.equal(await bounded(entered.promise, "tool gate"), "write_page");
            };
            try {
              await event("run.accepted");
              await event("run.bot_started");
              const deadline = await exercise({
                at,
                chunk,
                text,
                event,
                response,
                finishCall,
                keepalive,
                tool,
                gate,
                nextResponse,
              });
              at(deadline - 1);
              const before = await api.snapshot();
              assert.equal(before.latestRun.status, "running", `${name} at T-1`);
              assert(!JSON.stringify(before).includes(secret));
              assert(
                !(await readFile(api.dbPath)).includes(secret),
                "no reasoning persisted during Run",
              );
              at(deadline);
              const failed = await event("run.failed");
              assert.equal(failed.data.reason, "timeout", `${name} at T`);
              gate.resolve(); // Even a tool returning after timeout must not publish a late end/write.
              await bounded(loggedTurn.promise, `${name} bot_turn after timeout`);
              const after = await api.snapshot();
              assert.deepEqual(after.latestRun, failed.data);
              assert.equal(
                after.eventCursor,
                failed.id,
                "terminal is last, including after late callbacks",
              );
              assert.deepEqual(after.drafts, []);
              assert.equal(after.page, null);
              assert(!after.messages.some(({ author }) => author === "bot"));
              assert(!wire.join("\n").includes(secret), "no reasoning on the SSE wire");
              assert(!logs.join("\n").includes(secret), "no reasoning in diagnostics");
              assert(!(await readFile(api.dbPath)).includes(secret), "no reasoning in SQLite");
              const summaries = logs
                .filter((line) => line.startsWith("{"))
                .map((line) => JSON.parse(line))
                .filter((entry) => entry.type === "run_summary" && entry.runId === run.id);
              assert.deepEqual(
                summaries.map(({ result, timeoutCause }) => [result, timeoutCause]),
                [["timeout", cause]],
                name,
              );
            } finally {
              gate.resolve();
              await stream.close();
            }
          });
        } finally {
          gate.resolve();
          for (const spy of spies) spy.mock.restore();
        }
      },
      { freshConnections: true },
    );
  } finally {
    await completions.return();
    await closeServer(upstream);
  }
}

export default async function verifyRunWatchdog() {
  await scenario("model-noise", "idle_model", async ({ at, response, chunk, event, keepalive }) => {
    const pending = event("run.text_delta");
    at(15_000);
    await bounded(keepalive.promise, "service SSE keepalive"); // Actual comment, not synthesized.
    at(25_000);
    response.write(": upstream heartbeat\n\n");
    chunk({});
    chunk({ content: "", reasoning_content: " \n" });
    chunk(call('{"change":'));
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"operation":' } }] });
    // A harmless, observable barrier: all preceding chunks have traversed the real Pi stream.
    chunk({ content: " \t\n" });
    assert.equal((await pending).data.text, " \t\n");
    return 45_000;
  });

  for (const body of [false, true]) {
    await scenario(
      `reasoning-${body ? "after-body" : "alone"}`,
      body ? "idle_text" : "idle_model",
      async ({ at, text, chunk }) => {
        if (body) await text("正文");
        at(20_000);
        chunk({ reasoning_content: secret });
        await text("\t"); // ACK the invisible thinking delta at this instant.
        at(40_000);
        await text("\r\n"); // Forward whitespace unchanged but do not extend the deadline.
        return body ? 50_000 : 65_000;
      },
    );
  }

  await scenario("tool-blocked", "idle_tool", async ({ at, tool }) => {
    at(10_000);
    await tool(create);
    return 25_000;
  });

  await scenario("tool-invalid", "idle_text", async ({ at, text, finishCall, nextResponse }) => {
    await text("正文");
    at(29_000);
    finishCall("{}"); // Missing required `change`: Pi rejects this without entering execute().
    await nextResponse();
    return 30_000; // Next SSE frame must be run.failed, not a spurious tool start or finish.
  });

  for (const success of [true, false]) {
    await scenario(
      `tool-finished-${success}`,
      "idle_model",
      async ({ at, text, tool, event, gate, nextResponse }) => {
        await text("工具前的正文");
        at(5_000);
        await tool(success ? create : replace);
        at(17_000);
        gate.resolve();
        assert.equal((await event("run.tool_finished")).data.success, success);
        await nextResponse(); // No output after this real tool round-trip, even on a rejected edit.
        return 62_000;
      },
    );
  }

  for (const tie of [true, false]) {
    await scenario(`hard-${tie ? "tie" : "active"}`, "run_hard", async ({ at, text }) => {
      for (const time of [20_000, 40_000, 60_000, ...(tie ? [] : [89_999])]) {
        at(time);
        await text(String(time));
      }
      return 90_000;
    });
  }
}

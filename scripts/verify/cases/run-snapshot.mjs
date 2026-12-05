import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { serve } from "@hono/node-server";
import { httpEndpoints, sseEvents } from "../../../dist/contracts/index.js";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createService } from "../../../dist/transport/service.js";
import { closeServer, readEvents } from "../shared.mjs";

const order = ["chief-of-staff", "briefing-analyst"];
const newInstructions = "改版指令：只写一句话，禁止写 Page。标记=后置补丁";
const childArg = "--serve-run-snapshot-fixture";

if (process.argv[2] === childArg && process.send) {
  const gate = Promise.withResolvers();
  const service = createService({
    dbPath: process.env.CASE_DB_PATH,
    accessToken: process.env.CASE_ACCESS_TOKEN,
    relay: await createRelay({
      mockScript: (botId) =>
        botId === order[0]
          ? [
              async () => {
                await gate.promise;
                return fauxAssistantMessage(fauxToolCall("handoff_to_bot", { botId: order[1] }));
              },
              fauxAssistantMessage("第一位 Bot 已交棒"),
            ]
          : [
              ({ messages }) => {
                const prompt = getCurrentSystemPrompt(messages);
                assert(prompt, "second Bot has a system prompt");
                return fauxAssistantMessage(prompt);
              },
            ],
    }),
  });
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  process.once("message", (message) => {
    assert.equal(message, "release");
    gate.resolve();
  });
  process.once("disconnect", () => {
    service.close();
    gate.resolve();
    void closeServer(server);
  });
  await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
  process.send(server.address().port);
}

async function nextEvent(iterator, predicate, label) {
  while (true) {
    const { value, done } = await iterator.next();
    assert(!done, `SSE ended before ${label}`);
    assert(Object.hasOwn(sseEvents, value.event), `unexpected SSE event ${value.event}`);
    const frame = {
      event: value.event,
      data: sseEvents[value.event].parse(JSON.parse(value.data)),
    };
    if (predicate(frame)) return frame;
    assert.notEqual(frame.event, "run.failed", `unexpected run.failed before ${label}`);
  }
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  if (child.connected) child.disconnect();
  try {
    await exited;
  } catch (error) {
    const killed = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    child.kill("SIGKILL");
    await killed;
    throw error;
  }
}

export default async function verifyRunSnapshot() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-run-snapshot-"));
  const accessToken = randomUUID();
  let child;
  let stream;
  const connection = new AbortController();
  try {
    child = spawn(process.execPath, [fileURLToPath(import.meta.url), childArg], {
      env: {
        ...process.env,
        AI_MODE: "mock",
        CASE_DB_PATH: join(dir, "run-snapshot.sqlite"),
        CASE_ACCESS_TOKEN: accessToken,
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const [port] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(10_000) }),
      once(child, "exit").then(([code, signal]) => {
        throw new Error(`child service exited early (${code ?? signal})`);
      }),
    ]);
    assert(Number.isSafeInteger(port) && port > 0, "child reports a loopback port");
    const origin = `http://127.0.0.1:${port}`;
    const request = (path, init = {}) =>
      fetch(`${origin}${path}`, {
        signal: AbortSignal.timeout(10_000),
        ...init,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
      });
    const json = async (response, status, endpoint) => {
      const body = await response.json();
      assert.equal(response.status, status, `HTTP ${response.status}: ${JSON.stringify(body)}`);
      return endpoint.json[status].parse(body);
    };
    const modelReply = async (threadPath, runId) => {
      const snapshot = await json(await request(threadPath), 200, httpEndpoints.thread);
      const message = snapshot.messages.find(
        ({ botId, runId: replyRunId }) => botId === order[1] && replyRunId === runId,
      );
      assert(message, "second Bot committed a reply showing its prompt");
      return message.text;
    };

    const workspace = await json(
      await request(httpEndpoints.workspace.path),
      200,
      httpEndpoints.workspace,
    );
    const [group] = workspace.groups;
    assert.deepEqual(group.botIds, order, "preset roster order");
    const threadPath = httpEndpoints.thread.path.replace(":threadId", encodeURIComponent(group.id));
    const oldInstructions = workspace.bots.find(({ id }) => id === order[1]).instructions;
    assert(oldInstructions.length > 0 && oldInstructions !== newInstructions);
    const mentions = new Map(workspace.bots.map(({ id, name }) => [id, `@${name}`]));

    const before = await json(await request(threadPath), 200, httpEndpoints.thread);
    const events = await request(`${threadPath}/events`, {
      headers: {
        Accept: "text/event-stream",
        "Last-Event-ID": `${before.eventEpoch}:${before.eventCursor}`,
      },
      signal: AbortSignal.any([connection.signal, AbortSignal.timeout(30_000)]),
    });
    assert.equal(events.status, 200, "SSE status");
    stream = readEvents(events.body);

    const { run } = await json(
      await request(`${threadPath}/runs`, {
        method: httpEndpoints.submitRun.method,
        body: JSON.stringify({
          submissionId: randomUUID(),
          text: `${mentions.get(order[0])} 整理本周记录`,
        }),
      }),
      202,
      httpEndpoints.submitRun,
    );
    assert.deepEqual(
      run.botIds,
      [order[0]],
      "Run contains only the explicitly mentioned recipient",
    );
    await nextEvent(
      stream,
      ({ event, data }) => event === "run.bot_started" && data.botId === order[0],
      "the selected Bot start",
    );
    // B is still only a candidate when its saved instructions change.
    const patched = await json(
      await request(httpEndpoints.updateBot.path.replace(":botId", encodeURIComponent(order[1])), {
        method: httpEndpoints.updateBot.method,
        body: JSON.stringify({ instructions: newInstructions }),
      }),
      200,
      httpEndpoints.updateBot,
    );
    assert.equal(patched.instructions, newInstructions, "PATCH applies the new instructions");

    const busy = await json(
      await request(
        httpEndpoints.updateGroup.path.replace(":groupId", encodeURIComponent(group.id)),
        {
          method: httpEndpoints.updateGroup.method,
          body: JSON.stringify({ botIds: [...order].reverse() }),
        },
      ),
      409,
      httpEndpoints.updateGroup,
    );
    assert.deepEqual(busy, { error: { code: "thread_busy" } }, "roster change is refused mid-Run");

    child.send("release");
    const completed = await nextEvent(
      stream,
      ({ event }) => event === "run.completed",
      "completion",
    );
    assert.equal(completed.data.run.id, run.id);
    const next = completed.data.nextRun;
    assert.deepEqual(next.botIds, [order[1]]);
    await nextEvent(
      stream,
      ({ event, data }) => event === "run.completed" && data.run.id === next.id,
      "handoff completion",
    );
    const firstPrompt = await modelReply(threadPath, next.id);
    assert(
      firstPrompt.includes(oldInstructions),
      "the selected Bot keeps the instructions captured when the Run was admitted",
    );
    assert(
      !firstPrompt.includes(newInstructions),
      "the selected Bot must not see instructions patched after the Run started",
    );

    const follow = await json(
      await request(`${threadPath}/runs`, {
        method: httpEndpoints.submitRun.method,
        body: JSON.stringify({
          submissionId: randomUUID(),
          text: `${mentions.get(order[1])} 按新指令重写`,
        }),
      }),
      202,
      httpEndpoints.submitRun,
    );
    assert.deepEqual(follow.run.botIds, [order[1]]);
    await nextEvent(
      stream,
      ({ event, data }) => event === "run.completed" && data.run.id === follow.run.id,
      "follow-up completion",
    );
    const latestPrompt = await modelReply(threadPath, follow.run.id);
    assert(
      latestPrompt.includes(newInstructions),
      "a Run admitted after the PATCH sees the new instructions",
    );
    assert(
      !latestPrompt.includes(oldInstructions),
      "the follow-up Run does not reuse the old instructions",
    );

    const after = await json(await request(threadPath), 200, httpEndpoints.thread);
    assert.deepEqual(after.memberIds, order, "refused roster change left no trace");
    assert.equal(after.messages.filter(({ author }) => author === "bot").length, 3);
    console.log(
      `run-snapshot expected/got: mid-Run roster PATCH 409 thread_busy/${busy.error.code}; in-flight Run sees old instructions true/${firstPrompt.includes(oldInstructions)}; next Run sees new instructions true/${latestPrompt.includes(newInstructions)}`,
    );
  } finally {
    connection.abort();
    try {
      await stream?.return().catch(() => {});
      await stopChild(child);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

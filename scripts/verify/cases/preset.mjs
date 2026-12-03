import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { httpEndpoints } from "../../../dist/contracts.js";

const root = new URL("../../../", import.meta.url);
const presetName = "简报团队";
const presetMembers = ["chief-of-staff", "briefing-analyst"];

// Child process: the real built service, production relay and Hono node server; no stubs.
const harness = `
import { serve } from ${JSON.stringify(import.meta.resolve("@hono/node-server"))};
import { createRelay } from ${JSON.stringify(new URL("dist/runtime/relay.js", root).href)};
import { createService } from ${JSON.stringify(new URL("dist/service/index.js", root).href)};
const service = createService({
  dbPath: process.env.CASE_DB_PATH,
  accessToken: process.env.CASE_ACCESS_TOKEN,
  relay: createRelay(),
});
const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => {
  process.stdout.write(JSON.stringify({ port: info.port }) + "\\n");
});
process.once("SIGTERM", () => {
  server.close();
  service.close();
  process.exit(0);
});
`;

async function startChild(dbPath, accessToken) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", harness], {
    cwd: fileURLToPath(root),
    env: { ...process.env, AI_MODE: "mock", CASE_DB_PATH: dbPath, CASE_ACCESS_TOKEN: accessToken },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let stdout = "";
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("close", onClose);
        child.off("error", fail);
      };
      const fail = (error) => {
        cleanup();
        reject(error);
      };
      const onClose = (code, signal) =>
        fail(new Error(`child service exited early (${code ?? signal}): ${stderr}`));
      const onData = (chunk) => {
        stdout += chunk;
        const newline = stdout.indexOf("\n");
        if (newline === -1) return;
        try {
          const { port } = JSON.parse(stdout.slice(0, newline));
          cleanup();
          resolve(port);
        } catch (error) {
          fail(new Error("child service emitted an invalid readiness record", { cause: error }));
        }
      };
      const timer = setTimeout(
        () => fail(new Error("child service did not listen in 15 s")),
        15_000,
      );
      child.stdout.setEncoding("utf8").on("data", onData);
      child.once("close", onClose);
      child.once("error", fail);
    });
    assert(Number.isSafeInteger(port) && port > 0, "child reports a loopback port");
    return { child, origin: `http://127.0.0.1:${port}` };
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}

async function stopChild(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    try {
      await Promise.race([
        exited,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("child did not exit")), 10_000).unref(),
        ),
      ]);
    } catch (error) {
      child.kill("SIGKILL");
      await exited;
      throw error;
    }
  }
  return { code: child.exitCode, signal: child.signalCode };
}

async function readState(origin, accessToken) {
  const request = async (path, endpoint) => {
    const response = await fetch(`${origin}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200, `${path} status`);
    return endpoint.json[200].parse(await response.json());
  };
  const workspace = await request(httpEndpoints.workspace.path, httpEndpoints.workspace);
  const threadPath = httpEndpoints.thread.path.replace(
    ":threadId",
    encodeURIComponent(workspace.defaultThreadId),
  );
  const snapshot = await request(threadPath, httpEndpoints.thread);
  return { workspace, snapshot };
}

function assertPreset({ workspace, snapshot }, label) {
  assert.equal(workspace.groups.length, 1, `${label}: exactly one preset group`);
  const [group] = workspace.groups;
  assert.equal(group.name, presetName, `${label}: group name is the Simplified Chinese preset`);
  assert.deepEqual(
    [...group.name].map((c) => c.codePointAt(0)),
    [0x7b80, 0x62a5, 0x56e2, 0x961f],
  );
  assert.deepEqual(group.botIds, presetMembers, `${label}: preset members in order`);
  assert.equal(workspace.defaultThreadId, group.id, `${label}: default thread is the preset group`);
  assert.deepEqual(
    workspace.bots.map(({ id }) => id),
    presetMembers,
    `${label}: exactly the two preset Bots`,
  );
  assert.equal(snapshot.name, presetName, `${label}: thread name`);
  assert.deepEqual(snapshot.memberIds, presetMembers, `${label}: thread members`);
  assert.equal(snapshot.messages.length, 0, `${label}: no messages`);
  assert.equal(snapshot.latestRun, null, `${label}: no Runs`);
  assert.equal(snapshot.page, null, `${label}: no Page`);
}

const counts = ({ workspace, snapshot }) => ({
  groups: workspace.groups.length,
  bots: workspace.bots.length,
  members: workspace.groups.map(({ botIds }) => botIds.length),
  messages: snapshot.messages.length,
  eventCursor: snapshot.eventCursor,
});

export default async function verifyPreset() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-preset-"));
  const dbPath = join(dir, "preset.sqlite");
  const accessToken = randomUUID();
  let running;
  try {
    await assert.rejects(stat(dbPath), { code: "ENOENT" }, "starts from an absent DB file");
    running = await startChild(dbPath, accessToken);
    const first = await readState(running.origin, accessToken);
    assertPreset(first, "first process");
    const firstPid = running.child.pid;
    const firstOrigin = running.origin;
    const exit = await stopChild(running.child);
    running = undefined;
    assert(exit.code !== null || exit.signal !== null, "first child process has exited");
    await assert.rejects(
      fetch(`${firstOrigin}${httpEndpoints.workspace.path}`, {
        signal: AbortSignal.timeout(2_000),
      }),
      "stopped process no longer serves HTTP",
    );
    assert((await stat(dbPath)).size > 0, "DB file persists after the process stops");

    running = await startChild(dbPath, accessToken);
    assert.notEqual(running.child.pid, firstPid, "restart uses a new process");
    const second = await readState(running.origin, accessToken);
    assertPreset(second, "restarted process");
    assert.deepEqual(counts(second), counts(first), "restart does not reseed or duplicate");
    assert.deepEqual(second.workspace, first.workspace, "workspace identical after restart");
    assert.deepEqual(second.snapshot, first.snapshot, "thread identical after restart");
    console.log(
      `preset expected/got: group ${presetName}/${second.workspace.groups[0].name}; members ${presetMembers.join(",")}/${second.workspace.groups[0].botIds.join(",")}; counts across restart ${JSON.stringify(counts(first))}/${JSON.stringify(counts(second))}`,
    );
  } finally {
    try {
      if (running) await stopChild(running.child);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

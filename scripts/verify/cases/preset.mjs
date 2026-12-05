import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { httpEndpoints } from "../../../dist/contracts/index.js";
import { startChild, stopChild } from "../server-process.mjs";

const presetName = "简报团队";
const presetMembers = ["chief-of-staff", "briefing-analyst"];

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
    encodeURIComponent(workspace.groups[0].id),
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
  assert.equal(snapshot.thread.id, group.id, `${label}: default thread is the preset group`);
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
    assert.notEqual(
      second.snapshot.eventEpoch,
      first.snapshot.eventEpoch,
      "process epoch changes on restart",
    );
    const { eventEpoch: _oldEpoch, ...firstSnapshot } = first.snapshot;
    const { eventEpoch: _newEpoch, ...secondSnapshot } = second.snapshot;
    assert.deepEqual(secondSnapshot, firstSnapshot, "thread state identical after restart");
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

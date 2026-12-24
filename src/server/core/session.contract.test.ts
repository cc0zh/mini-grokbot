import { channel } from "node:diagnostics_channel";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernelApp } from "../app.js";
import { sseText } from "../http/openai-stream-fixture.js";
import { createDeterministicGate } from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("Session Contract: createKernelApp lifecycle reclamation", () => {
  it("reclaims in-flight turns, timers, and DB/app handles cleanly on app.close() under service.created", async () => {
    const tmp = makeTempDir("mgb-proto-reclaim-");
    const clock = createDeterministicVirtualClock(10_000, 1_761_000_000_000);
    const llmGate = createDeterministicGate<void>();

    const created = channel("mini-grokbot.service.created");
    const activeSignals = new Set<AbortSignal>();
    const onCreated = (msg: unknown) => {
      const { signal } = msg as { signal: AbortSignal };
      activeSignals.add(signal);
      signal.addEventListener("abort", () => activeSignals.delete(signal), { once: true });
    };
    created.subscribe(onCreated);
    onTestFinished(() => created.unsubscribe(onCreated));

    const inst = createKernelApp({
      dbPath: path.join(tmp, "reclaim.sqlite"),
      accessToken: "proto-tok",
      defaultWorkspacePath: tmp,
      clock,
      disableScheduleRunner: true,
      llmFetch: async (_url, init) => {
        await llmGate.wait();
        if (init.signal?.aborted) throw new Error("aborted");
        return sseText("never-reached");
      },
    });
    expect(activeSignals.size).toBe(1);

    // Start an HTTP-dispatched turn so createKernelApp tracks its AbortController + inFlightRuns
    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: {
        authorization: "Bearer proto-tok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Reclaim", workspacePath: tmp }),
    });
    expect(topicRes.status).toBe(201);
    const { thread } = (await topicRes.json()) as { thread: { id: string } };

    // POST /messages awaits the turn synchronously, so fire without awaiting yet
    const msgPromise = inst.app.request(`/api/threads/${thread.id}/messages`, {
      method: "POST",
      headers: {
        authorization: "Bearer proto-tok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "parked turn" }),
    });
    await llmGate.arrived;

    // Close app while turn is parked mid-stream -> must abort, drain, close DB, and clear timers
    const closePromise = inst.close();
    llmGate.resolve();
    await closePromise;
    const msgRes = await msgPromise;
    expect(msgRes.status).toBe(200);

    expect(activeSignals.size).toBe(0);
    expect(clock.pendingDelays()).toEqual([]);
  });
});

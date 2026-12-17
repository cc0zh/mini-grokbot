import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { getSnapshotStore } from "./snapshot-store.js";
import { evaluateAndRunVerifyGate } from "./verify-gate-runner.js";

it("discards a late host result without touching closed SQLite or the dropped workspace", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mgb-verify-close-"));
  let finish!: () => void;
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const fx = createNarrowRuntimeContextFixture();
  let closed = false;
  try {
    const topic = fx.ctx.createTopic({
      title: "late verify",
      workspacePath: root,
      autoDispatch: false,
      capabilityPackIds: ["project_fs"],
    });
    const snapshots = getSnapshotStore(fx.db);
    const snapshot = snapshots.ensureRootSnapshot({ topicId: topic.id, baseManifest: {} });
    const controller = new AbortController();
    let started = false;
    const gate = evaluateAndRunVerifyGate({
      ctx: {
        store: fx.store,
        snapshots,
        workspaceHooks: {
          async runProjectScript(_path, input) {
            expect(input.signal).toBe(controller.signal);
            started = true;
            await completed;
            return { ok: true, exitCode: 0, stdout: "late" };
          },
        },
      },
      workspacePath: root,
      threadId: "secretary",
      runId: "already-finished",
      workerReceipt: null,
      gate: { kind: "script_exit_zero", command: "node", args: ["--version"] },
      snapshot,
      signal: controller.signal,
    });
    expect(started).toBe(true);
    controller.abort();
    fx.close();
    closed = true;
    finish();
    expect(await gate).toMatchObject({
      status: "failed",
      receiptId: null,
      spawnedReceiptId: null,
      stdout: "",
    });
  } finally {
    finish();
    if (!closed) fx.close();
    rmSync(root, { recursive: true, force: true });
  }
});

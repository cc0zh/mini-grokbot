import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { createAgentTurnDriver } from "../runtime/agent-turn-driver.js";
import { openDatabase } from "../state/db.js";
import { DeskCoordinator } from "./desk-coordinator.js";

it.each([1, 2])(
  "promotes %i isolated branches with concurrent parent files and restores the entire checkpoint",
  (count) => {
    const root = mkdtempSync(join(tmpdir(), "promotion-"));
    const ws = join(root, "ws");
    mkdirSync(ws);
    const db = openDatabase(":memory:");
    const env = {
      DESK_SANDBOX_ROOT: join(root, "sandboxes"),
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
    };
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(() => ["project_fs"]),
    });
    const desk = new DeskCoordinator(db, driver, env);
    try {
      const topic = desk.createTopic({
        title: "Concurrent promotion",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
      });
      writeFileSync(join(ws, "modified.txt"), "original");
      const expected = new Map([
        ["modified.txt", "parent edit"],
        ["new.txt", "parent addition"],
      ]);
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const fork = desk.forkSnapshot({
          topicId: topic.id,
          sandboxMode: "cow_isolated",
          branchKey: `branch-${i}`,
        });
        if (!fork.ok || !fork.sandboxDir) throw new Error(JSON.stringify(fork));
        ids.push(fork.snapshot.id);
        const name = `output-${i}.txt`;
        writeFileSync(join(fork.sandboxDir, name), `verified ${i}`);
        expected.set(name, `verified ${i}`);
        expect(existsSync(join(ws, name))).toBe(false);
      }
      const blob = (bytes: string) =>
        join(ws, ".desk", "blobs", createHash("sha256").update(bytes).digest("hex"));
      for (const name of ["modified.txt", "new.txt"]) {
        const bytes = expected.get(name) as string;
        writeFileSync(join(ws, name), bytes);
        expect(existsSync(blob(bytes))).toBe(false);
      }
      const result =
        count === 1
          ? desk.promoteSnapshot({ snapshotId: ids[0] as string })
          : desk.mergeSnapshots({ snapshotIds: ids, promoteToWorkspace: true });
      if (!result.ok || !("checkpoint" in result)) throw new Error(JSON.stringify(result));
      for (const [name, bytes] of expected) {
        expect(readFileSync(join(ws, name), "utf8")).toBe(bytes);
        expect(readFileSync(blob(bytes), "utf8")).toBe(bytes);
        rmSync(join(ws, name));
      }
      writeFileSync(join(ws, "modified.txt"), "later edit");
      expect(desk.rewindCheckpoint(result.checkpoint.id).status).toBe(200);
      for (const [name, bytes] of expected)
        expect(readFileSync(join(ws, name), "utf8")).toBe(bytes);
      const parentBlob = blob("parent addition");
      const missing = { status: 404, code: "manifest_missing" };
      writeFileSync(parentBlob, "corrupt");
      expect(desk.rewindCheckpoint(result.checkpoint.id)).toEqual(missing);
      expect(readFileSync(parentBlob, "utf8")).toBe("corrupt");
      rmSync(parentBlob);
      expect(desk.rewindCheckpoint(result.checkpoint.id)).toEqual(missing);
      expect(existsSync(parentBlob)).toBe(false);
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

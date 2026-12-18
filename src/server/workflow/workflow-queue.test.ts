import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { getSnapshotStore } from "../workspace/snapshot-store.js";
import { getWorkspaceEngine } from "../workspace/workspace-engine.js";
import { cancelWorkflowOp, dispatchWorkflowOp } from "./workflow-runner.js";
import { getWorkflowStore } from "./workflow-store.js";

it.each(["queued", "waiting", "secondMount", "closed", "rolledBack"] as const)(
  "admits exactly the live workflow turns when cancellation is %s",
  async (phase) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-cancel-"));
    const db = openDatabase(":memory:");
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workflows = getWorkflowStore(db);
    const fx = createNarrowRuntimeContextFixture({
      db,
      workflows,
      snapshots: getSnapshotStore(db),
      workspace: getWorkspaceEngine(db),
      env: { DESK_MAX_CONCURRENT_WORKFLOW_TURNS: "1" },
      onSpawnDelegatedTurn: async () => blocked,
    });
    try {
      const topic = fx.ctx.createTopic({
        title: "queue",
        workspacePath: root,
        capabilityPackIds: ["project_fs"],
        autoDispatch: false,
      });
      function start(title: string) {
        const res = dispatchWorkflowOp(fx.ctx, {
          topicId: topic.id,
          blueprint: {
            title,
            entryNodeId: "a",
            autoPromoteOnVerify: false,
            edges: [],
            nodes: [
              {
                nodeId: "a",
                kind: "task",
                agentType: "worker",
                title,
                promptTemplate: title,
                sandboxMode: "readonly_shared",
              },
            ],
          },
        });
        if (res.status !== 200) throw new Error(JSON.stringify(res));
        return res.data.workflowRun.id;
      }
      start("first");
      const next = start("next");
      await fx.flushBackground();
      expect(fx.delegatedSpawns).toHaveLength(0);
      if (phase !== "queued") {
        await setImmediate();
        expect(fx.delegatedSpawns).toHaveLength(1);
      }
      const cancel = () =>
        expect(
          cancelWorkflowOp(
            phase === "secondMount" ? { ...fx.ctx, workflows: getWorkflowStore(db) } : fx.ctx,
            { workflowRunId: next },
          ).status,
        ).toBe(200);
      if (phase === "closed") fx.close();
      else if (phase === "rolledBack") {
        expect(() =>
          fx.store.transaction(() => {
            cancel();
            throw new Error("rollback");
          }),
        ).toThrow("rollback");
        expect(workflows.getById(next)?.status).toBe("running");
      } else {
        cancel();
        expect(workflows.getById(next)?.status).toBe("cancelled");
      }
      release();
      await setImmediate();
      await fx.flushBackground();
      expect(fx.delegatedSpawns).toHaveLength(phase === "rolledBack" ? 2 : 1);
    } finally {
      release();
      fx.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

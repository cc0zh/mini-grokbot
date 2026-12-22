import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreSessionEngine } from "../core/session.js";
import { createToolRegistry } from "../core/tools.js";
import { openKernelDb } from "../db.js";
import { sseText } from "../http/openai-stream-fixture.js";
import { corePrimitiveTools } from "../tools/registry.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { createSnapshot, ensureWorkspaceRepo, rmSafeSync } from "../workspace.js";
import { createCollaborationModule } from "./module.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSafeSync(dir, true);
  }
});

describe("Collaboration vertical business module (derive_candidate)", () => {
  it("forks a new child thread from a candidate snapshot ref via derive_candidate", async () => {
    const tmp = makeTempDir("mgb-collab-derive-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "app.ts"), "export const v = 1;\n", "utf8");
    await ensureWorkspaceRepo(ws);
    const snap = await createSnapshot(ws, "th_parent", "cand-a");

    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({ id: "t1", title: "Collab", workspacePath: ws });
      db.upsertThread({ id: "th_parent", topicId: "t1", title: "Parent" });

      let engine!: CoreSessionEngine<ToolExecutionContext>;
      const collabMod = createCollaborationModule({
        db,
        getEngine: () => engine,
        emit: () => {},
      });
      const registry = createToolRegistry<ToolExecutionContext>([
        ...corePrimitiveTools,
        ...(collabMod.createTools?.() ?? []),
      ]);
      engine = new CoreSessionEngine<ToolExecutionContext>({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
        llmFetch: async () => sseText("Iterated on candidate A"),
      });

      const ctx: ToolExecutionContext = {
        db,
        threadId: "th_parent",
        runId: "run_parent",
        workspacePath: ws,
        policy: { orchestrator: true },
        signal: new AbortController().signal,
      };

      const res = await registry.execute(ctx, "derive_candidate", {
        snapshotRef: snap.commitSha,
        title: "Iterate Candidate A",
        prompt: "Refine implementation",
      });
      expect(res.isError).toBe(false);
      const payload = JSON.parse(res.content) as {
        threadId: string;
        baseRef: string;
        status: string;
        replyText: string;
      };
      expect(payload.baseRef).toBe(snap.commitSha);
      expect(payload.status).toBe("completed");
      expect(payload.replyText).toBe("Iterated on candidate A");

      const derived = db.getThread(payload.threadId);
      expect(derived?.parentThreadId).toBe("th_parent");
      expect(derived?.baseRef).toBe(snap.commitSha);
      expect(derived?.defaultPolicy.orchestrator).toBe(false);
    } finally {
      db.close();
    }
  });
});

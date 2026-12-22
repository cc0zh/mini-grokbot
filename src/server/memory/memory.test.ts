import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { executeToolCall } from "../tools.js";
import { rmSafeSync } from "../workspace.js";
import {
  formatMemoryBlock,
  isRulesFilePath,
  RulesWriteForbiddenError,
  readMemorySnapshot,
  writeMemoryFileForAgent,
  writeRulesFileHumanOnly,
} from "./memory.js";
import { createMemoryRoutes } from "./routes.js";

function makeTempDir(prefix = "fp-mem-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

describe("file-based memory (zero SQL tables)", () => {
  it("reads/writes MEMORY.md and tracks fingerprint changes when RULES.md updates", () => {
    const ws = makeTempDir();
    const globalDir = makeTempDir();

    const empty = readMemorySnapshot(ws, globalDir);
    expect(formatMemoryBlock(empty)).toBe("");

    writeRulesFileHumanOnly({
      scope: "workspace",
      workspacePath: ws,
      content: "Never touch production DB.",
    });
    writeMemoryFileForAgent({
      scope: "workspace",
      workspacePath: ws,
      content: "Repo uses pnpm 10.",
      mode: "replace",
    });
    writeMemoryFileForAgent({
      scope: "workspace",
      workspacePath: ws,
      content: "Tests run via vitest.",
      mode: "append",
    });

    const snap = readMemorySnapshot(ws, globalDir);
    expect(snap.fingerprint).not.toBe(empty.fingerprint);
    expect(snap.workspaceRules).toContain("Never touch production DB.");
    expect(snap.workspaceMemory).toContain("Repo uses pnpm 10.\nTests run via vitest.");
    expect(readFileSync(path.join(ws, ".desk", "RULES.md"), "utf8")).toContain(
      "Never touch production DB.",
    );
  });

  it("hard-blocks agents from writing RULES.md", () => {
    const ws = makeTempDir();
    expect(isRulesFilePath(".desk/RULES.md")).toBe(true);
    expect(isRulesFilePath("rules.md")).toBe(true);
    expect(isRulesFilePath(".desk/MEMORY.md")).toBe(false);

    expect(() =>
      writeMemoryFileForAgent({
        scope: "workspace",
        workspacePath: ws,
        content: "sneaky override",
        targetFileName: ".desk/RULES.md",
      }),
    ).toThrow(RulesWriteForbiddenError);
  });

  it("exposes memory_read and memory_write tools across workspace/global scopes while blocking RULES.md", async () => {
    const ws = makeTempDir("fp-mem-tool-ws-");
    const globalDir = makeTempDir("fp-mem-tool-global-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const ctx = {
      db,
      threadId: "t1",
      runId: "r1",
      workspacePath: ws,
      globalDataDir: globalDir,
      policy: {},
      signal: new AbortController().signal,
    };

    const writeWs = await executeToolCall(ctx, "memory_write", {
      scope: "workspace",
      mode: "replace",
      content: "Workspace note v1",
    });
    expect(writeWs.isError).toBe(false);

    const appendGlobal = await executeToolCall(ctx, "memory_write", {
      scope: "global",
      mode: "append",
      content: "Global preference A",
    });
    expect(appendGlobal.isError).toBe(false);

    const rulesBlock = await executeToolCall(ctx, "memory_write", {
      file: "RULES.md",
      content: "hack",
    });
    expect(rulesBlock.isError).toBe(true);
    expect(rulesBlock.blockedCode).toBe("rules_write_forbidden");

    const readRes = await executeToolCall(ctx, "memory_read", {});
    expect(readRes.isError).toBe(false);
    const snap = JSON.parse(readRes.content) as {
      workspaceMemory: string;
      globalMemory: string;
      workspaceRules: string;
    };
    expect(snap.workspaceMemory).toContain("Workspace note v1");
    expect(snap.globalMemory).toContain("Global preference A");
    expect(snap.workspaceRules).toBe("");
  });

  it("serves GET/PUT memory and human-only RULES endpoints via createMemoryRoutes", async () => {
    const ws = makeTempDir("fp-mem-routes-ws-");
    const globalDir = makeTempDir("fp-mem-routes-global-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "top_mem", title: "Memory Topic", workspacePath: ws });
    const app = new Hono();
    app.route("/api", createMemoryRoutes({ db, globalDataDir: globalDir }));

    const missingRes = await app.request("/api/topics/no_such_topic/memory");
    expect(missingRes.status).toBe(404);

    const putRules = await app.request("/api/topics/top_mem/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "workspace", content: "Always verify builds." }),
    });
    expect(putRules.status).toBe(200);

    const putMem = await app.request("/api/topics/top_mem/memory", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "global", content: "User prefers TypeScript strict mode." }),
    });
    expect(putMem.status).toBe(200);

    const getRes = await app.request("/api/topics/top_mem/memory");
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      workspaceRules: string;
      globalMemory: string;
      fingerprint: string;
    };
    expect(body.workspaceRules).toBe("Always verify builds.");
    expect(body.globalMemory).toBe("User prefers TypeScript strict mode.");
    expect(body.fingerprint.length).toBeGreaterThan(0);
  });
});

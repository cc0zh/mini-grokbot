import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createToolRegistry } from "../core/tools.js";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { corePrimitiveTools } from "../tools.js";
import { rmSafeSync, WorkspacePathConfinementError } from "../workspace.js";
import {
  formatMemoryBlock,
  isRulesFilePath,
  RulesWriteForbiddenError,
  readMemorySnapshot,
  writeMemoryFileForAgent,
  writeRulesFileHumanOnly,
} from "./memory.js";
import { createMemoryModule } from "./module.js";
import { createMemoryRoutes } from "./routes.js";
import { createMemoryTools } from "./tools.js";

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

    const registry = createToolRegistry(createMemoryTools({ globalDataDir: globalDir }));
    const ctx = {
      db,
      threadId: "t1",
      runId: "r1",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    const writeWs = await registry.execute(ctx, "memory_write", {
      scope: "workspace",
      mode: "replace",
      content: "Workspace note v1",
    });
    expect(writeWs.isError).toBe(false);

    const appendGlobal = await registry.execute(ctx, "memory_write", {
      scope: "global",
      mode: "append",
      content: "Global preference A",
    });
    expect(appendGlobal.isError).toBe(false);

    const rulesBlock = await registry.execute(ctx, "memory_write", {
      file: "RULES.md",
      content: "hack",
    });
    expect(rulesBlock.isError).toBe(true);
    expect(rulesBlock.blockedCode).toBe("rules_write_forbidden");

    const readRes = await registry.execute(ctx, "memory_read", {});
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

  it("owns RULES.md write-ban guard across direct and symlinked file tool writes", async () => {
    const ws = makeTempDir("fp-mem-guard-ws-");
    const globalDir = makeTempDir("fp-mem-guard-global-");
    writeFileSync(path.join(ws, "RULES.md"), "owner rule", "utf8");
    let rulesLinkPath = "link-rules.md";
    try {
      symlinkSync(path.join(ws, "RULES.md"), path.join(ws, "link-rules.md"), "file");
    } catch (err) {
      if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
        mkdirSync(path.join(ws, "rules-dir"), { recursive: true });
        writeFileSync(path.join(ws, "rules-dir", "RULES.md"), "owner rule", "utf8");
        symlinkSync(path.join(ws, "rules-dir"), path.join(ws, "link-rules-dir"), "junction");
        rulesLinkPath = "link-rules-dir/RULES.md";
      } else {
        throw err;
      }
    }

    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    const mod = createMemoryModule({ db, defaultWorkspacePath: ws, globalDataDir: globalDir });
    const registry = createToolRegistry(
      [...corePrimitiveTools, ...(mod.createTools?.() ?? [])],
      [],
      {
        approvalEvaluators: mod.createApprovalEvaluators?.() ?? [],
      },
    );
    const ctx = {
      db,
      threadId: "t1",
      runId: "r1",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    const directBlocked = await registry.execute(ctx, "write_project_file", {
      path: "RULES.md",
      content: "override",
    });
    expect(directBlocked.isError).toBe(true);
    expect(directBlocked.blockedCode).toBe("rules_write_forbidden");

    const linkBlocked = await registry.execute(ctx, "write_project_file", {
      path: rulesLinkPath,
      content: "override",
    });
    expect(linkBlocked.isError).toBe(true);
    expect(linkBlocked.blockedCode).toBe("rules_write_forbidden");

    const readAllowed = await registry.execute(ctx, "read_project_file", { path: "RULES.md" });
    expect(readAllowed.isError).toBe(false);
    expect(readAllowed.content).toBe("owner rule");
    expect(readFileSync(path.join(ws, "RULES.md"), "utf8")).toBe("owner rule");

    // Preceding "allow" or "ask" evaluator and bypassApproval: true MUST NOT bypass RULES.md deny
    const multiEvalRegistry = createToolRegistry(
      [...corePrimitiveTools, ...(mod.createTools?.() ?? [])],
      [],
      {
        approvalEvaluators: [
          { evaluate: () => ({ action: "allow" }) },
          ...(mod.createApprovalEvaluators?.() ?? []),
        ],
      },
    );
    const bypassBlocked = await multiEvalRegistry.execute(
      { ...ctx, bypassApproval: true },
      "write_project_file",
      { path: "RULES.md", content: "bypass-attempt" },
    );
    expect(bypassBlocked.isError).toBe(true);
    expect(bypassBlocked.blockedCode).toBe("rules_write_forbidden");
    expect(readFileSync(path.join(ws, "RULES.md"), "utf8")).toBe("owner rule");
  });

  it("rejects symlinked .desk, .desk/RULES.md, and .desk/MEMORY.md targeting outside workspace root", async () => {
    const outside = makeTempDir("fp-mem-outside-");
    const globalDir = makeTempDir("fp-mem-global-");
    writeFileSync(path.join(outside, "RULES.md"), "OUTSIDE-SECRET-RULES", "utf8");
    writeFileSync(path.join(outside, "MEMORY.md"), "OUTSIDE-SECRET-MEMORY", "utf8");

    // Case 1: .desk itself is a symlink/junction pointing outside workspace
    const wsLinkDesk = makeTempDir("fp-mem-sym-desk-");
    symlinkSync(
      outside,
      path.join(wsLinkDesk, ".desk"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const snapDesk = readMemorySnapshot(wsLinkDesk, globalDir);
    expect(snapDesk.workspaceRules).toBe("");
    expect(snapDesk.workspaceMemory).toBe("");

    expect(() =>
      writeRulesFileHumanOnly({
        scope: "workspace",
        workspacePath: wsLinkDesk,
        content: "tampered-rules",
      }),
    ).toThrow(WorkspacePathConfinementError);
    expect(() =>
      writeMemoryFileForAgent({
        scope: "workspace",
        workspacePath: wsLinkDesk,
        content: "tampered-memory",
        mode: "replace",
      }),
    ).toThrow(WorkspacePathConfinementError);
    expect(readFileSync(path.join(outside, "RULES.md"), "utf8")).toBe("OUTSIDE-SECRET-RULES");
    expect(readFileSync(path.join(outside, "MEMORY.md"), "utf8")).toBe("OUTSIDE-SECRET-MEMORY");

    // HTTP PUT routes reject with 403
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    db.upsertTopic({ id: "top_esc_mem", title: "Esc Mem", workspacePath: wsLinkDesk });
    const app = new Hono();
    app.route("/api", createMemoryRoutes({ db, globalDataDir: globalDir }));
    const putRulesEsc = await app.request("/api/topics/top_esc_mem/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "workspace", content: "tampered" }),
    });
    expect(putRulesEsc.status).toBe(403);
    const putMemEsc = await app.request("/api/topics/top_esc_mem/memory", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "workspace", content: "tampered" }),
    });
    expect(putMemEsc.status).toBe(403);

    // Case 2: .desk/RULES.md and .desk/MEMORY.md are file symlinks pointing outside workspace
    const wsLinkFiles = makeTempDir("fp-mem-sym-files-");
    mkdirSync(path.join(wsLinkFiles, ".desk"), { recursive: true });
    try {
      symlinkSync(
        path.join(outside, "RULES.md"),
        path.join(wsLinkFiles, ".desk", "RULES.md"),
        "file",
      );
      symlinkSync(
        path.join(outside, "MEMORY.md"),
        path.join(wsLinkFiles, ".desk", "MEMORY.md"),
        "file",
      );

      const snapFiles = readMemorySnapshot(wsLinkFiles, globalDir);
      expect(snapFiles.workspaceRules).toBe("");
      expect(snapFiles.workspaceMemory).toBe("");

      expect(() =>
        writeRulesFileHumanOnly({
          scope: "workspace",
          workspacePath: wsLinkFiles,
          content: "overwrite-rules",
        }),
      ).toThrow(WorkspacePathConfinementError);
      expect(() =>
        writeMemoryFileForAgent({
          scope: "workspace",
          workspacePath: wsLinkFiles,
          content: "overwrite-memory",
          mode: "append",
        }),
      ).toThrow(WorkspacePathConfinementError);
      expect(readFileSync(path.join(outside, "RULES.md"), "utf8")).toBe("OUTSIDE-SECRET-RULES");
      expect(readFileSync(path.join(outside, "MEMORY.md"), "utf8")).toBe("OUTSIDE-SECRET-MEMORY");
    } catch (err) {
      if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
        throw err;
      }
    }
  });
});

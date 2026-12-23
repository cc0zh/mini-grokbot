import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import { createToolRegistry } from "../core/tools.js";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createMemoryModule } from "../memory/module.js";
import { corePrimitiveTools, executeToolCall } from "../tools.js";
import { resolveSafeWorkspacePath, rmSafeSync } from "../workspace.js";

function makeTempDir(prefix = "fp-sec-"): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(intervalMs);
  }
  return predicate();
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux" && existsSync(`/proc/${pid}/stat`)) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
      if (afterComm.startsWith("Z")) return false;
    }
    return true;
  } catch {
    return false;
  }
}

describe("tools security boundaries (path containment, symlinks, writableGlobs, process-tree kill)", () => {
  it("blocks writes outside writableGlobs including workspace symlinks targeting forbidden files", async () => {
    const ws = makeTempDir("fp-m1-scope-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t1", title: "Scope", workspacePath: ws });
    const thread = db.upsertThread({ id: "th1", topicId: "t1", title: "Main" });

    mkdirSync(path.join(ws, "src"), { recursive: true });
    mkdirSync(path.join(ws, "tests"), { recursive: true });
    writeFileSync(path.join(ws, "src/index.ts"), "export const v = 1;\n", "utf8");
    let linkedTargetPath = "tests/link.test.ts";
    try {
      symlinkSync(path.join(ws, "src/index.ts"), path.join(ws, "tests/link.test.ts"));
    } catch (err) {
      if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
        symlinkSync(path.join(ws, "src"), path.join(ws, "tests/link-src"), "junction");
        linkedTargetPath = "tests/link-src/index.ts";
      } else {
        throw err;
      }
    }

    const policy = { writableGlobs: ["tests/**"] };
    const ctx = {
      db,
      threadId: thread.id,
      runId: "r1",
      workspacePath: ws,
      policy,
      signal: new AbortController().signal,
    };

    // Allowed write inside tests/**
    const okWrite = await executeToolCall(ctx, "write_project_file", {
      path: "tests/a.test.ts",
      content: "ok\n",
    });
    expect(okWrite.isError).toBe(false);

    // Direct write to src/index.ts blocked at policy gate
    const blockedDirect = await executeToolCall(ctx, "write_project_file", {
      path: "src/index.ts",
      content: "bad\n",
    });
    expect(blockedDirect.isError).toBe(true);
    expect(blockedDirect.blockedCode).toBe("write_scope_forbidden");

    // Symlink targeting src/index.ts from inside tests/** blocked at realpath gate
    const blockedLinkWrite = await executeToolCall(ctx, "write_project_file", {
      path: linkedTargetPath,
      content: "escape\n",
    });
    expect(blockedLinkWrite.isError).toBe(true);
    expect(blockedLinkWrite.blockedCode).toBe("write_scope_forbidden");

    const blockedLinkEdit = await executeToolCall(ctx, "edit_project_file", {
      path: linkedTargetPath,
      oldText: "1",
      newText: "2",
    });
    expect(blockedLinkEdit.isError).toBe(true);
    expect(blockedLinkEdit.blockedCode).toBe("write_scope_forbidden");

    // Empty writableGlobs blocks all writes
    const emptyCtx = { ...ctx, policy: { writableGlobs: [] } };
    const blockedEmpty = await executeToolCall(emptyCtx, "write_project_file", {
      path: "tests/b.test.ts",
      content: "nope\n",
    });
    expect(blockedEmpty.isError).toBe(true);
    expect(blockedEmpty.blockedCode).toBe("write_scope_forbidden");
  });

  it("blocks .git / .GIT / sub/.GiT paths case-insensitively across path resolver and tools", async () => {
    for (const p of [".git/config", ".GIT/hooks/pre-commit", "sub/.GiT/HEAD", ".git"]) {
      const norm = normalizeWorkspaceRelPath(p);
      expect(norm.ok, p).toBe(false);
      if (!norm.ok) expect(norm.code).toBe("git_meta_forbidden");
    }

    const ws = makeTempDir("m5-git-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertThread({ id: "t1", title: "T1" });
    for (const p of [".git/hooks/pre-commit", ".GIT/config", "nested/.git/HEAD"]) {
      expect(() => resolveSafeWorkspacePath(ws, p)).toThrow(/git_meta_forbidden/);
      const readRes = await executeToolCall(
        {
          db,
          threadId: "t1",
          runId: "r1",
          workspacePath: ws,
          policy: {},
          signal: new AbortController().signal,
        },
        "read_project_file",
        { path: p },
      );
      expect(readRes.isError).toBe(true);
      expect(readRes.blockedCode).toBe("git_meta_forbidden");
      const writeRes = await executeToolCall(
        {
          db,
          threadId: "t1",
          runId: "r1",
          workspacePath: ws,
          policy: {},
          signal: new AbortController().signal,
        },
        "write_project_file",
        { path: p, content: "#!/bin/sh\n" },
      );
      expect(writeRes.isError).toBe(true);
      expect(writeRes.blockedCode).toBe("git_meta_forbidden");
    }
  });

  it("blocks parent-directory symlink escapes even when target file does not exist yet", async () => {
    const ws = makeTempDir("m5-sym-ws-");
    const outside = makeTempDir("m5-sym-out-");
    mkdirSync(path.join(ws, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(ws, "RULES.md"), "owner rule", "utf8");
    writeFileSync(path.join(ws, "plain.txt"), "not a dir", "utf8");

    const symType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outside, path.join(ws, "link-out"), symType);
    symlinkSync(path.join(ws, ".git"), path.join(ws, "link-git"), symType);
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

    db.upsertThread({ id: "t1", title: "T1" });
    const ctx = {
      db,
      threadId: "t1",
      runId: "r1",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    // Escapes workspace via symlinked parent + non-existent nested file
    expect(() => resolveSafeWorkspacePath(ws, "link-out/sub/new.txt")).toThrow(/Symlink escapes/);
    const escWrite = await executeToolCall(ctx, "write_project_file", {
      path: "link-out/sub/new.txt",
      content: "pwned",
    });
    expect(escWrite.isError).toBe(true);
    expect(escWrite.blockedCode).toBe("symlink_escape");
    expect(existsSync(path.join(outside, "sub", "new.txt"))).toBe(false);

    // Points into .git/hooks via symlinked directory + non-existent hook file
    const gitWrite = await executeToolCall(ctx, "write_project_file", {
      path: "link-git/hooks/post-checkout",
      content: "pwned",
    });
    expect(gitWrite.isError).toBe(true);
    expect(gitWrite.blockedCode).toBe("git_meta_forbidden");

    // Points to RULES.md via symlink (guarded by memory module)
    const memoryMod = createMemoryModule({ db, defaultWorkspacePath: ws, globalDataDir: ws });
    const guardedRegistry = createToolRegistry(
      [...corePrimitiveTools, ...(memoryMod.createTools?.() ?? [])],
      [],
      { approvalEvaluators: memoryMod.createApprovalEvaluators?.() ?? [] },
    );
    const rulesWrite = await guardedRegistry.execute(ctx, "write_project_file", {
      path: rulesLinkPath,
      content: "override",
    });
    expect(rulesWrite.isError).toBe(true);
    expect(rulesWrite.blockedCode).toBe("rules_write_forbidden");
    expect(readFileSync(path.join(ws, "RULES.md"), "utf8")).toBe("owner rule");

    // run_project_script cwd pointing to regular file or missing dir
    const fileCwd = await executeToolCall(ctx, "run_project_script", {
      command: process.execPath,
      args: ["-e", "console.log(1)"],
      cwd: "plain.txt",
    });
    expect(fileCwd.isError).toBe(true);
    expect(fileCwd.blockedCode).toBe("invalid_path");

    const missingCwd = await executeToolCall(ctx, "run_project_script", {
      command: process.execPath,
      args: ["-e", "console.log(1)"],
      cwd: "does-not-exist",
    });
    expect(missingCwd.isError).toBe(true);
    expect(missingCwd.blockedCode).toBe("invalid_path");
  });

  it("blocks RULES.md writes and workspace path traversal across file and memory tools", async () => {
    const ws = makeTempDir("tools-rules-ws-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const ctx = {
      db,
      threadId: "t1",
      runId: "r1",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    const memoryMod = createMemoryModule({ db, defaultWorkspacePath: ws, globalDataDir: ws });
    const guardedRegistry = createToolRegistry(
      [...corePrimitiveTools, ...(memoryMod.createTools?.() ?? [])],
      [],
      { approvalEvaluators: memoryMod.createApprovalEvaluators?.() ?? [] },
    );
    const rulesBlock = await guardedRegistry.execute(ctx, "write_project_file", {
      path: ".desk/RULES.md",
      content: "hack",
    });
    expect(rulesBlock.isError).toBe(true);
    expect(rulesBlock.blockedCode).toBe("rules_write_forbidden");

    const rawDeskBlock = await executeToolCall(ctx, "write_project_file", {
      path: ".desk/RULES.md",
      content: "hack",
    });
    expect(rawDeskBlock.isError).toBe(true);
    expect(rawDeskBlock.blockedCode).toBe("desk_meta_forbidden");

    const memRulesBlock = await guardedRegistry.execute(ctx, "memory_write", {
      file: "RULES.md",
      content: "hack",
    });
    expect(memRulesBlock.isError).toBe(true);
    expect(memRulesBlock.blockedCode).toBe("rules_write_forbidden");

    const escapeBlock = await executeToolCall(ctx, "read_project_file", {
      path: "../etc/passwd",
    });
    expect(escapeBlock.isError).toBe(true);
  });

  it("terminates spawned process tree on abort/timeout", async () => {
    const ws = makeTempDir("m5-kill-");
    const pidFile = path.join(ws, "grandchild.pid");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    let gcPid = 0;
    onTestFinished(() => {
      if (gcPid > 0 && isProcessAlive(gcPid)) {
        try {
          process.kill(gcPid, "SIGKILL");
        } catch {
          // already terminated
        }
      }
    });

    db.upsertThread({ id: "t1", title: "T1" });
    const ac = new AbortController();
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n");

    const promise = executeToolCall(
      {
        db,
        threadId: "t1",
        runId: "r1",
        workspacePath: ws,
        policy: {},
        signal: ac.signal,
      },
      "run_project_script",
      { command: process.execPath, args: ["-e", childScript] },
    );

    const pidWritten = await waitUntil(() => existsSync(pidFile), 3_000, 25);
    expect(pidWritten).toBe(true);
    gcPid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(gcPid).toBeGreaterThan(0);

    ac.abort(new Error("timeout"));
    const res = await promise;
    expect(res.isError).toBe(true);

    const terminated = await waitUntil(() => !isProcessAlive(gcPid), 2_000, 40);
    expect(terminated).toBe(true);
  });
});

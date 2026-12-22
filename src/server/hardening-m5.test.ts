import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeWorkspaceRelPath } from "../shared/workspace-path.js";
import { createKernelApp } from "./app.js";
import { openKernelDb } from "./db.js";
import { findSafeCompactionCutoff } from "./session.js";
import { executeToolCall } from "./tools.js";
import { resolveSafeWorkspacePath, rmSafeSync } from "./workspace.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fp-m5-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sseText(text: string): Response {
  return new Response(
    [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function sseToolCall(id: string, name: string, args: Record<string, unknown>): Response {
  return new Response(
    [
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSafeSync(dir);
  }
});

describe("M5.1 backend security & deep-water hardening", () => {
  it("blocks .git / .GIT / sub/.GiT paths case-insensitively across path resolver and tools", async () => {
    for (const p of [".git/config", ".GIT/hooks/pre-commit", "sub/.GiT/HEAD", ".git"]) {
      const norm = normalizeWorkspaceRelPath(p);
      expect(norm.ok, p).toBe(false);
      if (!norm.ok) expect(norm.code).toBe("git_meta_forbidden");
    }

    const ws = makeTempDir("m5-git-");
    const db = openKernelDb(":memory:");
    try {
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
    } finally {
      db.close();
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
    try {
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

      // Points to RULES.md via symlink
      const rulesWrite = await executeToolCall(ctx, "write_project_file", {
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
    } finally {
      db.close();
    }
  });

  it("terminates spawned process tree on abort/timeout", async () => {
    const ws = makeTempDir("m5-kill-");
    const pidFile = path.join(ws, "grandchild.pid");
    const db = openKernelDb(":memory:");
    try {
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

      // Wait briefly for grandchild PID to be written
      const deadline = Date.now() + 3000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(existsSync(pidFile)).toBe(true);
      const gcPid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
      expect(gcPid).toBeGreaterThan(0);

      ac.abort(new Error("timeout"));
      const res = await promise;
      expect(res.isError).toBe(true);

      // Poll briefly for OS to terminate grandchild (on Linux, a dead un-reaped grandchild may sit in state Z)
      let alive = true;
      const reapDeadline = Date.now() + 2000;
      while (alive && Date.now() < reapDeadline) {
        try {
          process.kill(gcPid, 0);
          if (process.platform === "linux" && existsSync(`/proc/${gcPid}/stat`)) {
            const stat = readFileSync(`/proc/${gcPid}/stat`, "utf8");
            const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
            if (afterComm.startsWith("Z")) {
              alive = false;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      db.close();
    }
  });

  it("streams web_fetch with a hard 512 KiB limit and calls reader.cancel()", async () => {
    const ws = makeTempDir("m5-fetch-");
    const db = openKernelDb(":memory:");
    let cancelCalls = 0;
    const bigChunk = new Uint8Array(256 * 1024).fill(65); // 'A'
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(bigChunk);
        if (pulls >= 10) controller.close();
      },
      cancel() {
        cancelCalls += 1;
      },
    });
    const fakeResponse = new Response(stream, {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
    const guard = await import("./infra/web-fetch-guard.js");
    vi.spyOn(guard, "guardedWebFetch").mockResolvedValue({
      response: fakeResponse,
      finalUrl: "https://example.com/huge",
      parsedFinalUrl: new URL("https://example.com/huge"),
      redirectCount: 0,
    });

    try {
      db.upsertThread({ id: "t1", title: "T1" });
      const res = await executeToolCall(
        {
          db,
          threadId: "t1",
          runId: "r1",
          workspacePath: ws,
          policy: {},
          signal: new AbortController().signal,
        },
        "web_fetch",
        { url: "https://example.com/huge" },
      );
      expect(res.isError).toBe(false);
      const parsed = JSON.parse(res.content) as { truncated: boolean; body: string };
      expect(parsed.truncated).toBe(true);
      expect(cancelCalls).toBe(1);
      expect(parsed.body).toContain("[truncated at 512 KiB]");
      expect(pulls).toBeLessThan(10);
    } finally {
      db.close();
    }
  });

  it("never splits assistant(tool_calls) from following tool messages during compaction", () => {
    const msgs = [
      { role: "user" as const, content: { text: "u0" } },
      {
        role: "assistant" as const,
        content: {
          text: "",
          parts: [{ type: "tool_call" as const, call: { id: "c1", name: "t", arguments: {} } }],
        },
      },
      {
        role: "tool" as const,
        content: {
          parts: [{ type: "tool_result" as const, toolCallId: "c1", name: "t", content: "ok" }],
        },
      },
      {
        role: "tool" as const,
        content: {
          parts: [{ type: "tool_result" as const, toolCallId: "c2", name: "t", content: "ok2" }],
        },
      },
      { role: "assistant" as const, content: { text: "done" } },
    ];
    // Target cutoff lands directly on a tool message (index 2 or 3)
    expect(findSafeCompactionCutoff(msgs, 2)).toBe(1);
    expect(findSafeCompactionCutoff(msgs, 3)).toBe(1);
    // Retained tail starting at 1 keeps assistant(tool_calls) + both tool results intact
    expect(msgs[findSafeCompactionCutoff(msgs, 3)]?.role).toBe("assistant");
  });

  it("exposes delegate_task and compare_candidates to model tool_calls and reports modelInfo in /api/state", async () => {
    const ws = makeTempDir("m5-deleg-");
    execFileSync("git", ["init"], { cwd: ws, stdio: "ignore" });
    writeFileSync(path.join(ws, "val.txt"), "0\n", "utf8");
    const dbDir = makeTempDir("m5-db-");

    let calls = 0;
    const inst = createKernelApp({
      dbPath: path.join(dbDir, "k.sqlite"),
      accessToken: "tok-m5",
      defaultWorkspacePath: ws,
      model: "gpt-4o-mini",
      disableScheduleRunner: true,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        if (lastUser.includes("SUBTASK_PROMPT")) {
          return sseText("subtask-ok");
        }
        if (lastUser.includes("CAND_ONE")) {
          return sseText("candidate-one-reply");
        }
        if (lastUser.includes("CAND_TWO")) {
          return sseText("candidate-two-reply");
        }
        calls += 1;
        if (calls === 1) {
          return sseToolCall("tc_del", "delegate_task", {
            title: "Sub",
            prompt: "SUBTASK_PROMPT",
            readOnly: true,
          });
        }
        if (calls === 2) {
          return sseText("delegated-done");
        }
        if (calls === 3) {
          return sseToolCall("tc_cmp", "compare_candidates", {
            title: "Pick winner",
            candidates: [
              { id: "c1", label: "One", prompt: "CAND_ONE" },
              { id: "c2", label: "Two", prompt: "CAND_TWO" },
            ],
          });
        }
        return sseText("unexpected");
      },
    });

    try {
      const stateRes = await inst.app.request("/api/state", {
        headers: { authorization: "Bearer tok-m5" },
      });
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as {
        modelInfo: {
          model: string;
          maxTokens: number;
          contextWindow: number;
          supportsVision: boolean;
        };
      };
      expect(stateJson.modelInfo.model).toBe("gpt-4o-mini");
      expect(stateJson.modelInfo.maxTokens).toBeGreaterThan(0);
      expect(stateJson.modelInfo.contextWindow).toBeGreaterThan(0);
      expect(stateJson.modelInfo.supportsVision).toBe(true);

      const th = inst.db.upsertThread({ id: "th-m5", title: "M5", defaultPolicy: {} });
      const r1 = await inst.engine.runTurn({
        threadId: th.id,
        workspacePath: ws,
        inputText: "run delegate",
      });
      expect(r1.run.status).toBe("completed");
      expect(r1.replyText).toBe("delegated-done");

      const r2 = await inst.engine.runTurn({
        threadId: th.id,
        workspacePath: ws,
        inputText: "run compare",
      });
      expect(r2.run.status).toBe("waiting_decision");
      expect(r2.decisionCard?.title).toBe("Pick winner");
      expect(r2.decisionCard?.options).toHaveLength(3); // c1, c2, discard
    } finally {
      await inst.close();
    }
  });
});

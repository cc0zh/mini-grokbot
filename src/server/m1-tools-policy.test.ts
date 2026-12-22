import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SseEvent } from "../shared/protocol.js";
import { matchesWritableGlobs } from "../shared/workspace-path.js";
import { mergeChildPolicy } from "./collaboration/delegation.js";
import { openKernelDb } from "./db.js";
import { executeToolCall, getSortedToolDeclarations } from "./tools.js";

function makeTempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe("M1 writableGlobs, readOnly exploration, web_search, and todo_write", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function setupWorkspaceAndDb() {
    const ws = makeTempDir("fp-m1-ws-");
    dirs.push(ws);
    const db = openKernelDb(":memory:");
    db.upsertTopic({ id: "t1", title: "M1", workspacePath: ws });
    const thread = db.upsertThread({ id: "th1", topicId: "t1", title: "Main" });
    return { ws, db, thread };
  }

  it("registers all 5 new M1 tools in deterministic sorted order", () => {
    const names = getSortedToolDeclarations().map((t) => t.name);
    for (const required of [
      "list_project_files",
      "find_project_files",
      "grep_project_files",
      "web_search",
      "todo_write",
    ]) {
      expect(names).toContain(required);
    }
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("enforces monotonic writableGlobs intersection in mergeChildPolicy", () => {
    // Only one side defined
    expect(mergeChildPolicy({ writableGlobs: ["src/**"] }).writableGlobs).toEqual(["src/**"]);
    expect(mergeChildPolicy({}, { writableGlobs: ["tests/**"] }).writableGlobs).toEqual([
      "tests/**",
    ]);

    // Empty array always wins
    expect(
      mergeChildPolicy({ writableGlobs: [] }, { writableGlobs: ["src/**"] }).writableGlobs,
    ).toEqual([]);
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: [] }).writableGlobs,
    ).toEqual([]);

    // Universal wildcard narrows to specific
    expect(
      mergeChildPolicy({ writableGlobs: ["**"] }, { writableGlobs: ["tests/**"] }).writableGlobs,
    ).toEqual(["tests/**"]);
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: ["**/*"] }).writableGlobs,
    ).toEqual(["src/**"]);

    // Containment narrows to subset
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: ["src/tests/**"] })
        .writableGlobs,
    ).toEqual(["src/tests/**"]);

    // Disjoint literal prefixes prune to []
    expect(
      mergeChildPolicy({ writableGlobs: ["src/**"] }, { writableGlobs: ["docs/**"] }).writableGlobs,
    ).toEqual([]);

    // Orthogonal patterns encode as && conjuncts
    const ortho = mergeChildPolicy(
      { writableGlobs: ["src/**"] },
      { writableGlobs: ["**/*.test.ts"] },
    );
    expect(ortho.writableGlobs).toEqual(["**/*.test.ts&&src/**"]);
    expect(matchesWritableGlobs("src/a.test.ts", ortho.writableGlobs)).toBe(true);
    expect(matchesWritableGlobs("src/sub/b.test.ts", ortho.writableGlobs)).toBe(true);
    expect(matchesWritableGlobs("src/a.ts", ortho.writableGlobs)).toBe(false);
    expect(matchesWritableGlobs("tests/a.test.ts", ortho.writableGlobs)).toBe(false);
  });

  it("blocks writes outside writableGlobs including workspace symlinks targeting forbidden files", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb();
    try {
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
    } finally {
      db.close();
    }
  });

  it("allows list/find/grep/todo_write in readOnly mode while blocking mutating tools and obeying ignores/symlinks", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb();
    const outside = makeTempDir("fp-m1-outside-");
    dirs.push(outside);
    try {
      mkdirSync(path.join(ws, "src"), { recursive: true });
      mkdirSync(path.join(ws, ".git"), { recursive: true });
      mkdirSync(path.join(ws, "node_modules/pkg"), { recursive: true });
      writeFileSync(path.join(ws, ".gitignore"), "ignored.log\n", "utf8");
      writeFileSync(path.join(ws, "src/app.ts"), "const needle = 'hello';\n", "utf8");
      writeFileSync(path.join(ws, "ignored.log"), "const needle = 'skip';\n", "utf8");
      writeFileSync(path.join(ws, ".git/config"), "needle\n", "utf8");
      writeFileSync(path.join(ws, "node_modules/pkg/index.js"), "needle\n", "utf8");
      writeFileSync(path.join(ws, "bin.dat"), Buffer.from([0x61, 0x00, 0x62]));
      writeFileSync(path.join(ws, "big.txt"), "needle\n".repeat(90_000));
      writeFileSync(path.join(outside, "secret.txt"), "needle_outside\n", "utf8");
      let escapeLinkName = "escape.txt";
      try {
        symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "escape.txt"));
      } catch (err) {
        if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
          symlinkSync(outside, path.join(ws, "escape-dir"), "junction");
          escapeLinkName = "escape-dir";
        } else {
          throw err;
        }
      }

      const ctx = {
        db,
        threadId: thread.id,
        runId: "r-ro",
        workspacePath: ws,
        policy: { readOnly: true },
        signal: new AbortController().signal,
      };

      // list_project_files works in readOnly and hides ignored / reserved / escaping symlinks
      const listRes = await executeToolCall(ctx, "list_project_files", {});
      expect(listRes.isError).toBe(false);
      const listData = JSON.parse(listRes.content) as { entries: Array<{ path: string }> };
      const listedPaths = listData.entries.map((e) => e.path);
      expect(listedPaths).toContain("src/app.ts");
      expect(listedPaths).not.toContain("ignored.log");
      expect(listedPaths).not.toContain(".git");
      expect(listedPaths).not.toContain("node_modules");
      expect(listedPaths).not.toContain(escapeLinkName);

      // find_project_files works with glob and substring
      const findGlob = await executeToolCall(ctx, "find_project_files", { pattern: "*.ts" });
      expect(findGlob.isError).toBe(false);
      const findGlobData = JSON.parse(findGlob.content) as { files: Array<{ path: string }> };
      expect(findGlobData.files.map((f) => f.path)).toEqual(["src/app.ts"]);

      // grep_project_files skips binaries, oversize files, ignores, and escapes
      const grepRes = await executeToolCall(ctx, "grep_project_files", { pattern: "needle" });
      expect(grepRes.isError).toBe(false);
      const grepData = JSON.parse(grepRes.content) as {
        matches: Array<{ path: string; line: number; text: string }>;
        skippedOversizeCount?: number;
        skippedOversizePaths?: string[];
      };
      expect(grepData.matches).toHaveLength(1);
      expect(grepData.matches[0]?.path).toBe("src/app.ts");
      expect(grepData.skippedOversizeCount).toBe(1);
      expect(grepData.skippedOversizePaths).toContain("big.txt");

      // invalid regex returns invalid_pattern
      const badRegex = await executeToolCall(ctx, "grep_project_files", { pattern: "[unclosed" });
      expect(badRegex.isError).toBe(true);
      expect(badRegex.blockedCode).toBe("invalid_pattern");

      // todo_write allowed in readOnly
      const todoRes = await executeToolCall(ctx, "todo_write", {
        todos: [{ text: "Inspect repo", status: "in_progress" }],
      });
      expect(todoRes.isError).toBe(false);

      // Mutating tools & non-readOnly delegate_task all blocked
      for (const [toolName, args] of [
        ["write_project_file", { path: "x.txt", content: "1" }],
        ["edit_project_file", { path: "src/app.ts", oldText: "hello", newText: "hi" }],
        ["run_project_script", { command: "echo", args: ["hi"] }],
        [
          "compare_candidates",
          {
            title: "cmp",
            candidates: [
              { id: "a", label: "A", prompt: "a" },
              { id: "b", label: "B", prompt: "b" },
            ],
          },
        ],
        ["delegate_task", { title: "child", prompt: "do work", readOnly: false }],
      ] as const) {
        const res = await executeToolCall(
          ctx,
          toolName,
          args as unknown as Record<string, unknown>,
        );
        expect(res.isError).toBe(true);
        expect(res.blockedCode).toBe("read_only_policy");
      }
    } finally {
      db.close();
    }
  });

  it("handles web_search unconfigured fallback, Exa fetch via SSRF guard, and blocks private endpoints", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb();
    const prevExa = process.env.EXA_API_KEY;
    const prevCustom = process.env.WEB_SEARCH_ENDPOINT;
    delete process.env.EXA_API_KEY;
    delete process.env.WEB_SEARCH_ENDPOINT;

    try {
      const baseCtx = {
        db,
        threadId: thread.id,
        runId: "r-web",
        workspacePath: ws,
        policy: {},
        signal: new AbortController().signal,
      };

      // Unconfigured returns deterministic structured error
      const uncfg = await executeToolCall(baseCtx, "web_search", { query: "vitest" });
      expect(uncfg.isError).toBe(true);
      expect(uncfg.blockedCode).toBe("web_search_not_configured");
      const uncfgJson = JSON.parse(uncfg.content) as { code: string; fallbackHint: string };
      expect(uncfgJson.code).toBe("web_search_not_configured");
      expect(uncfgJson.fallbackHint.length).toBeGreaterThan(0);

      // Configured EXA_API_KEY uses injected fetch through SSRF guard
      process.env.EXA_API_KEY = "test-key-123";
      const seenHeaders: Record<string, string> = {};
      const okRes = await executeToolCall(
        {
          ...baseCtx,
          webLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
          webFetchImpl: async (_url, init) => {
            const h = (init?.headers ?? {}) as Record<string, string>;
            Object.assign(seenHeaders, h);
            return new Response(
              JSON.stringify({
                results: [
                  { title: "Example", url: "https://example.com", text: "Hello search result" },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
        "web_search",
        { query: "hello", numResults: 3 },
      );
      expect(okRes.isError).toBe(false);
      expect(seenHeaders["x-api-key"]).toBe("test-key-123");
      const parsed = JSON.parse(okRes.content) as {
        ok: boolean;
        source: string;
        results: Array<{ title: string; url: string; snippet: string }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.source).toBe("exa");
      expect(parsed.results[0]?.title).toBe("Example");

      // Private/loopback custom endpoint blocked by SSRF guard
      delete process.env.EXA_API_KEY;
      process.env.WEB_SEARCH_ENDPOINT = "http://127.0.0.1:9999/search";
      const ssrfBlocked = await executeToolCall(baseCtx, "web_search", { query: "secret" });
      expect(ssrfBlocked.isError).toBe(true);
      expect(ssrfBlocked.blockedCode).toBe("web_search_denied");
    } finally {
      if (prevExa === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = prevExa;
      if (prevCustom === undefined) delete process.env.WEB_SEARCH_ENDPOINT;
      else process.env.WEB_SEARCH_ENDPOINT = prevCustom;
      db.close();
    }
  });

  it("normalizes, persists, and emits thread.upsert for todo_write", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb();
    const events: SseEvent[] = [];
    try {
      const ctx = {
        db,
        threadId: thread.id,
        runId: "r-todo",
        workspacePath: ws,
        policy: {},
        signal: new AbortController().signal,
        onThreadUpdated: (t: typeof thread) => {
          events.push({ type: "thread.upsert", thread: t });
        },
      };

      const res = await executeToolCall(ctx, "todo_write", {
        todos: [
          { content: "  First   step  ", status: "completed" },
          { text: "Second step", status: "in_progress" },
          { text: "Third step", status: "in_progress" },
          { text: "   ", status: "pending" },
        ],
      });
      expect(res.isError).toBe(false);
      const saved = db.getThread(thread.id);
      expect(saved?.todos).toEqual([
        { id: "t1", text: "First step", status: "done" },
        { id: "t2", text: "Second step", status: "in_progress" },
        { id: "t3", text: "Third step", status: "pending" },
      ]);
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("thread.upsert");

      // Clear with []
      const clr = await executeToolCall(ctx, "todo_write", { todos: [] });
      expect(clr.isError).toBe(false);
      expect(db.getThread(thread.id)?.todos).toEqual([]);
    } finally {
      db.close();
    }
  });
});

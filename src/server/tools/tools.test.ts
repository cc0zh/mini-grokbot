import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SseEvent } from "../../shared/protocol.js";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import {
  ErrorCircuitBreaker,
  evaluateToolPolicyGate,
  executeToolCall,
  getSortedToolDeclarations,
} from "../tools.js";
import { computeWorkspaceTreeSha256, rmSafeSync } from "../workspace.js";

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function setupWorkspaceAndDb(prefix = "fp-tools-ws-") {
  const ws = makeTempDir(prefix);
  const db = openKernelDb(":memory:");
  onTestFinished(() => db.close());
  db.upsertTopic({ id: "t1", title: "Tools", workspacePath: ws });
  const thread = db.upsertThread({ id: "th1", topicId: "t1", title: "Main" });
  return { ws, db, thread };
}

describe("tools module (registry, readOnly exploration, web tools, todo_write, circuit breaker)", () => {
  it("registers all M1 tools in deterministic sorted order and enforces single-point ToolPolicyGate", () => {
    const sorted = getSortedToolDeclarations();
    const names = sorted.map((t) => t.name);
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

    const writeTool = sorted.find((t) => t.name === "write_project_file");
    expect(writeTool).toBeDefined();
    if (!writeTool) return;
    expect(evaluateToolPolicyGate(writeTool, { readOnly: true }).allowed).toBe(false);
    expect(evaluateToolPolicyGate(writeTool, { deniedTools: ["write_project_file"] }).allowed).toBe(
      false,
    );
    expect(evaluateToolPolicyGate(writeTool, { allowedTools: ["read_project_file"] }).allowed).toBe(
      false,
    );
    expect(evaluateToolPolicyGate(writeTool, {}).allowed).toBe(true);
  });

  it("allows list/find/grep/todo_write in readOnly mode while blocking mutating tools and obeying ignores/symlinks", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb("fp-m1-ws-");
    const outside = makeTempDir("fp-m1-outside-");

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
      const res = await executeToolCall(ctx, toolName, args as unknown as Record<string, unknown>);
      expect(res.isError).toBe(true);
      expect(res.blockedCode).toBe("read_only_policy");
    }
  });

  it("handles web_search unconfigured fallback, Exa fetch via SSRF guard, and blocks private endpoints", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb("fp-web-search-");
    const prevExa = process.env.EXA_API_KEY;
    const prevCustom = process.env.WEB_SEARCH_ENDPOINT;
    delete process.env.EXA_API_KEY;
    delete process.env.WEB_SEARCH_ENDPOINT;
    onTestFinished(() => {
      if (prevExa === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = prevExa;
      if (prevCustom === undefined) delete process.env.WEB_SEARCH_ENDPOINT;
      else process.env.WEB_SEARCH_ENDPOINT = prevCustom;
    });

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
  });

  it("streams web_fetch with a hard 512 KiB limit and calls reader.cancel() through real guardedWebFetch", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb("fp-web-fetch-");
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

    const res = await executeToolCall(
      {
        db,
        threadId: thread.id,
        runId: "r1",
        workspacePath: ws,
        policy: {},
        signal: new AbortController().signal,
        webLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        webFetchImpl: async () => fakeResponse,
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
  });

  it("normalizes, persists, and emits thread.upsert for todo_write", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb("fp-todo-");
    const events: SseEvent[] = [];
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
  });

  it("trips ErrorCircuitBreaker on repeated identical tool errors", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb("fp-breaker-");
    const ctx = {
      db,
      threadId: thread.id,
      runId: "r-brk",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    const breaker = new ErrorCircuitBreaker(2);
    const e1 = await executeToolCall(ctx, "read_project_file", { path: "missing.txt" }, breaker);
    const e2 = await executeToolCall(ctx, "read_project_file", { path: "missing.txt" }, breaker);
    expect(e1.isError).toBe(true);
    expect(e1.content).not.toContain("CIRCUIT BREAKER");
    expect(e2.isError).toBe(true);
    expect(e2.content).toContain("CIRCUIT BREAKER");
  });

  it("spills oversized run_project_script output to .mgb-tmp/tool-outputs/exec-*.log and allows read_project_file inspection without workspace pollution", async () => {
    const { ws, db, thread } = setupWorkspaceAndDb("fp-spill-ws-");
    mkdirSync(path.join(ws, "scripts"), { recursive: true });
    writeFileSync(
      path.join(ws, "scripts", "emit-huge-log.mjs"),
      [
        "for (let i = 1; i <= 2400; i += 1) {",
        '  const tag = i === 1200 ? "ROOT_CAUSE_NEEDLE=ERR_SHARD_OVERFLOW_1200" : "normal_diagnostic_frame_payload_padding_0123456789";',
        '  console.log(`line-${String(i).padStart(4, "0")}: ${tag}`);',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const preTreeSha = await computeWorkspaceTreeSha256(ws);
    const ctx = {
      db,
      threadId: thread.id,
      runId: "r-spill",
      workspacePath: ws,
      policy: {},
      signal: new AbortController().signal,
    };

    const execRes = await executeToolCall(ctx, "run_project_script", {
      command: process.execPath,
      args: ["scripts/emit-huge-log.mjs"],
    });
    expect(execRes.isError).toBe(false);
    const execPayload = JSON.parse(execRes.content) as {
      ok: boolean;
      exitCode: number;
      outputTruncated: boolean;
      spilledOutputPath?: string;
      output: string;
    };
    expect(execPayload.ok).toBe(true);
    expect(execPayload.exitCode).toBe(0);
    expect(execPayload.outputTruncated).toBe(true);
    expect(execPayload.spilledOutputPath).toMatch(/^\.mgb-tmp\/tool-outputs\/exec-.*\.log$/);
    expect(execPayload.output).toContain(execPayload.spilledOutputPath ?? "");
    expect(execPayload.output).not.toContain("ROOT_CAUSE_NEEDLE=ERR_SHARD_OVERFLOW_1200");
    expect(await computeWorkspaceTreeSha256(ws)).toBe(preTreeSha);

    const readRes = await executeToolCall(ctx, "read_project_file", {
      path: execPayload.spilledOutputPath,
      offset: 1195,
      limit: 11,
    });
    expect(readRes.isError).toBe(false);
    expect(readRes.content).toContain("line-1200: ROOT_CAUSE_NEEDLE=ERR_SHARD_OVERFLOW_1200");
  });
});

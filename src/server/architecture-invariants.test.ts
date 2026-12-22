import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { DecisionCard } from "../shared/protocol.js";
import { createKernelApp } from "./app.js";
import type { BusinessModule } from "./core/module.js";
import { intersectRunPolicy } from "./core/policy.js";
import { createCoreRoutes } from "./core/routes.js";
import { CoreSessionEngine } from "./core/session.js";
import { createToolRegistry, type KernelToolDefinition } from "./core/tools.js";
import { openKernelDb } from "./db.js";
import { sseText, sseTools } from "./http/openai-stream-fixture.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { systemClock } from "./infra/timers.js";
import { createSchedulesRoutes } from "./schedules/routes.js";
import { ScheduleManager } from "./schedules/schedules.js";
import { createSecretaryModule, GLOBAL_THREAD_ID } from "./secretary/module.js";
import { SessionEngine } from "./session.js";
import { parseSkillFrontmatter } from "./skills/skills.js";
import { corePrimitiveTools } from "./tools/registry.js";
import type { ToolExecutionContext } from "./tools/types.js";
import { createWorkflowModule } from "./workflow/module.js";
import { parseWorkflowTemplateYaml } from "./workflow/template.js";
import { rmSafeSync } from "./workspace.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walkProdFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = path.join(dir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) {
      out.push(...walkProdFiles(abs));
    } else if (
      /\.(?:ts|tsx|js|mjs)$/.test(entry) &&
      !/\.(?:test|spec)\./.test(entry) &&
      !entry.includes("fixture")
    ) {
      out.push(abs);
    }
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSafeSync(dir, true);
  }
});

describe("Architecture Invariants (AC-1 ~ AC-9)", () => {
  it("AC-2: intersectRunPolicy strictly tightens capabilities and prevents per-turn privilege escalation", async () => {
    const tightened = intersectRunPolicy(
      {
        readOnly: true,
        network: false,
        allowDelegation: false,
        orchestrator: false,
        timeoutMs: 30_000,
        maxTurns: 4,
        allowedTools: ["read_project_file", "grep_project_files"],
        deniedTools: ["run_project_script"],
        writableGlobs: ["src/web/**"],
      },
      {
        readOnly: false,
        network: true,
        allowDelegation: true,
        orchestrator: true,
        timeoutMs: 120_000,
        maxTurns: 20,
        allowedTools: ["read_project_file", "write_project_file"],
        deniedTools: ["web_fetch"],
        writableGlobs: ["**"],
      },
    );

    expect(tightened.readOnly).toBe(true);
    expect(tightened.network).toBe(false);
    expect(tightened.allowDelegation).toBe(false);
    expect(tightened.orchestrator).toBe(false);
    expect(tightened.timeoutMs).toBe(30_000);
    expect(tightened.maxTurns).toBe(4);
    expect(tightened.allowedTools).toEqual(["read_project_file"]);
    expect(tightened.deniedTools).toEqual(["run_project_script", "web_fetch"]);
    expect(tightened.writableGlobs).toEqual(["src/web/**"]);

    // Non-orchestrator base cannot be escalated to orchestrator: true
    expect(intersectRunPolicy({}, { orchestrator: true }).orchestrator).toBeUndefined();
    expect(intersectRunPolicy({ orchestrator: true }, { orchestrator: false }).orchestrator).toBe(
      false,
    );
  });

  it("AC-1 & AC-3: zero-kernel-touch composition of a restricted review role + custom decision across restart", async () => {
    const tmp = makeTempDir("mgb-arch-zero-touch-");
    const dbPath = path.join(tmp, "kernel.sqlite");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });

    let approvedReleaseVersion: string | null = null;
    const customTools: readonly KernelToolDefinition[] = [
      {
        declaration: {
          name: "inspect_diff",
          description: "Read-only diff inspection.",
          mutates: false,
          parameters: { type: "object", properties: {} },
        },
        async execute() {
          return { content: "diff ok", isError: false };
        },
      },
      {
        declaration: {
          name: "apply_patch",
          description: "Mutating patch tool.",
          mutates: true,
          parameters: { type: "object", properties: {} },
        },
        async execute() {
          return { content: "patched", isError: false };
        },
      },
      {
        declaration: {
          name: "fetch_docs",
          description: "Network fetch tool.",
          mutates: false,
          requiresNetwork: true,
          parameters: { type: "object", properties: {} },
        },
        async execute() {
          return { content: "docs", isError: false };
        },
      },
      {
        declaration: {
          name: "spawn_helper",
          description: "Delegation tool.",
          mutates: false,
          isDelegation: true,
          parameters: { type: "object", properties: {} },
        },
        async execute() {
          return { content: "spawned", isError: false };
        },
      },
      {
        declaration: {
          name: "confirm_release",
          description: "Pause and ask owner to approve a release.",
          mutates: false,
          parameters: {
            type: "object",
            properties: { version: { type: "string" } },
            required: ["version"],
          },
        },
        async execute(args, ctx) {
          const version = String(args.version ?? "0.0.0");
          const card: DecisionCard = {
            id: `dec_rel_${version}`,
            title: `Approve release ${version}?`,
            blocks: [{ kind: "markdown", text: `Release version **${version}**` }],
            options: [
              { id: "approve", label: "Approve", tone: "primary" },
              { id: "reject", label: "Reject", tone: "danger" },
            ],
            status: "pending",
            meta: { kind: "release_approval", version },
          };
          ctx.onDecisionRequested?.(card);
          return {
            content: JSON.stringify({ waitingDecision: true, decisionId: card.id }),
            isError: false,
            decisionCard: card,
          };
        },
        canResolveDecision(meta) {
          return meta?.kind === "release_approval";
        },
        async resolveDecision(ctx) {
          if (ctx.optionId === "approve") {
            approvedReleaseVersion = String(ctx.decision.meta?.version ?? "");
            return {
              kind: "settled",
              decisionStatus: "resolved",
              applyResult: { released: approvedReleaseVersion },
            };
          }
          return { kind: "settled", decisionStatus: "canceled", applyResult: null };
        },
      },
    ];

    const registry = createToolRegistry(customTools);
    const seenToolLists: string[][] = [];

    // Phase 1: Run pure CoreSessionEngine with zero business modules
    const db1 = openKernelDb(dbPath);
    try {
      db1.upsertThread({
        id: "th_review",
        title: "Review Role",
        defaultPolicy: {
          readOnly: true,
          network: false,
          allowDelegation: false,
        },
      });

      let turnIdx = 0;
      const engine1 = new CoreSessionEngine({
        db: db1,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
        llmFetch: async (_url, init) => {
          const body = JSON.parse(String(init.body ?? "{}")) as {
            tools?: Array<{ function: { name: string } }>;
          };
          seenToolLists.push((body.tools ?? []).map((t) => t.function.name));
          turnIdx += 1;
          if (turnIdx === 1) {
            // Model tries to call blocked tools even though they were filtered from schema
            return sseTools([
              { name: "apply_patch", args: {} },
              { name: "fetch_docs", args: {} },
              { name: "spawn_helper", args: {} },
              { name: "inspect_diff", args: {} },
            ]);
          }
          return sseTools([{ name: "confirm_release", args: { version: "2.0.0" } }]);
        },
      });

      // Adversarial per-turn policy attempts to widen capabilities — must be ignored!
      const res = await engine1.runTurn({
        threadId: "th_review",
        workspacePath: ws,
        inputText: "Review this change and request release approval",
        policy: { readOnly: false, network: true, allowDelegation: true, orchestrator: true },
      });

      // Thread defaultPolicy filtered forbidden tools from model-visible declarations
      expect(seenToolLists[0]).toEqual(["confirm_release", "inspect_diff"]);
      // Runtime policy gate blocked all 3 disallowed attempts
      expect(res.blockedToolAttempts).toEqual([
        { toolName: "apply_patch", code: "read_only_policy" },
        { toolName: "fetch_docs", code: "network_denied_by_policy" },
        { toolName: "spawn_helper", code: "delegation_denied_by_policy" },
      ]);
      expect(res.run.policy.readOnly).toBe(true);
      expect(res.run.policy.network).toBe(false);
      expect(res.run.policy.allowDelegation).toBe(false);
      expect(res.run.status).toBe("waiting_decision");
      expect(res.decisionCard?.id).toBe("dec_rel_2.0.0");
    } finally {
      db1.close();
    }

    // Phase 2: Simulate full process restart and resolve via pure createCoreRoutes
    const db2 = openKernelDb(dbPath);
    try {
      const engine2 = new CoreSessionEngine({
        db: db2,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
      });
      const app = new Hono();
      app.route(
        "/api",
        createCoreRoutes({
          db: db2,
          engine: engine2,
          clock: systemClock,
          defaultWorkspacePath: ws,
          listeners: new Set(),
          emit: () => {},
          canContinueTurn: false,
          registerThreadAbort: () => {},
          unregisterThreadAbort: () => {},
          abortThreadRuns: () => 0,
          trackInFlight: (p) => p,
          resolveDecision: (ctx) => registry.resolveDecision(ctx),
        }),
      );

      const pendingRun = db2.getActiveRunForThread("th_review");
      expect(pendingRun?.status).toBe("waiting_decision");

      const firstRes = await app.request(`/api/runs/${pendingRun!.id}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optionId: "approve" }),
      });
      expect(firstRes.status).toBe(200);
      const firstBody = (await firstRes.json()) as {
        ok: boolean;
        applyResult: { released: string };
      };
      expect(firstBody.ok).toBe(true);
      expect(firstBody.applyResult.released).toBe("2.0.0");
      expect(approvedReleaseVersion).toBe("2.0.0");

      // Idempotency guard rejects duplicate submission with 409
      const dupRes = await app.request(`/api/runs/${pendingRun!.id}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optionId: "approve" }),
      });
      expect(dupRes.status).toBe(409);
    } finally {
      db2.close();
    }
  });

  it("AC-4: Inspector /api/topics/:id/files reuses single .gitignore-aware workspace listing", async () => {
    const tmp = makeTempDir("mgb-arch-ignore-");
    const ws = path.join(tmp, "ws");
    mkdirSync(path.join(ws, "src"), { recursive: true });
    mkdirSync(path.join(ws, "ignored-build"), { recursive: true });
    writeFileSync(path.join(ws, ".gitignore"), "ignored-build/\n*.secret\n", "utf8");
    writeFileSync(path.join(ws, "src", "index.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(path.join(ws, "ignored-build", "bundle.js"), "console.log(1)\n", "utf8");
    writeFileSync(path.join(ws, "token.secret"), "shh\n", "utf8");

    const inst = createKernelApp({
      dbPath: path.join(tmp, "db.sqlite"),
      accessToken: "test-token",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
    });
    try {
      const topicRes = await inst.app.request("/api/topics", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "IgnoreCheck", workspacePath: ws }),
      });
      expect(topicRes.status).toBe(201);
      const { topic } = (await topicRes.json()) as { topic: { id: string } };

      const filesRes = await inst.app.request(`/api/topics/${topic.id}/files`, {
        headers: { Authorization: "Bearer test-token" },
      });
      expect(filesRes.status).toBe(200);
      const { files } = (await filesRes.json()) as { files: string[] };
      expect(files).toContain("src/index.ts");
      expect(files).not.toContain("ignored-build/bundle.js");
      expect(files).not.toContain("token.secret");
    } finally {
      await inst.close();
    }
  });

  it("AC-5: schedules vertical module runs independently with only KernelDb + stub executor", async () => {
    const tmp = makeTempDir("mgb-arch-sched-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "hello.txt"), "hi\n", "utf8");

    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({ id: "t1", title: "Isolated", workspacePath: ws });
      const prompts: string[] = [];
      const schedules = new ScheduleManager({
        db,
        engine: {
          async runTurn(req) {
            prompts.push(req.inputText);
            return {
              run: {
                id: "r1",
                threadId: req.threadId,
                status: "completed",
                policy: req.policy ?? {},
                decision: null,
                usage: null,
                error: null,
                startedAt: 1,
                finishedAt: 2,
              },
              replyText: "ok",
              failureCode: null,
              stopReason: "stop",
              livenessReason: null,
              systemPromptHash: "h",
              changedFiles: [],
              blockedToolAttempts: [],
              llmTurnCount: 1,
              toolCallCount: 0,
              decisionCard: null,
            };
          },
        },
      });
      const app = new Hono();
      app.route("/api", createSchedulesRoutes({ db, schedules, trackInFlight: (p) => p }));

      const createRes = await app.request("/api/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topicId: "t1",
          title: "Daily",
          prompt: "Check status",
          kind: "cron",
          cronExpr: "0 9 * * *",
        }),
      });
      expect(createRes.status).toBe(201);
      const { schedule } = (await createRes.json()) as { schedule: { id: string } };

      // Zod rejects invalid schedule kind with 400
      const badRes = await app.request("/api/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topicId: "t1", kind: "invalid_kind" }),
      });
      expect(badRes.status).toBe(400);

      const runRes = await app.request(`/api/schedules/${schedule.id}/run`, { method: "POST" });
      expect(runRes.status).toBe(200);
      expect(prompts).toEqual(["Check status"]);
    } finally {
      db.close();
    }
  });

  it("AC-8: yaml frontmatter parser and eventsource-parser CRLF/keepalive SSE handling", async () => {
    const fm = parseSkillFrontmatter(
      [
        "---",
        'name: "my-skill"',
        "description: |",
        "  Line one of description",
        "  Line two with: colon",
        "---",
        "# Body",
      ].join("\n"),
    );
    expect(fm.name).toBe("my-skill");
    expect(fm.description).toContain("Line one of description");
    expect(fm.description).toContain("Line two with: colon");

    // Verify eventsource-parser handles CRLF + keepalive comments + multi-line chunk splits
    const db = openKernelDb(":memory:");
    const tmp = makeTempDir("mgb-arch-sse-");
    try {
      db.upsertThread({ id: "th_sse", title: "SSE Test" });
      const rawSse = [
        ": keepalive comment",
        "",
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }] })}`,
        "",
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "World" }, finish_reason: "stop" }] })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\r\n");
      const bytes = new TextEncoder().encode(rawSse);

      const engine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        llmFetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (let i = 0; i < bytes.length; i += 7) {
                  controller.enqueue(bytes.subarray(i, i + 7));
                }
                controller.close();
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
      });

      const res = await engine.runTurn({
        threadId: "th_sse",
        workspacePath: tmp,
        inputText: "hi",
      });
      expect(res.run.status).toBe("completed");
      expect(res.replyText).toBe("Hello World");
    } finally {
      db.close();
    }
  });

  it("AC-4, AC-5, AC-6, AC-9: composition root line caps, single path guard export, and zero dead runtime deps", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const appServerLines = readFileSync(path.join(repoRoot, "src/server/app.ts"), "utf8").split(
      /\r?\n/,
    ).length;
    const appWebLines = readFileSync(path.join(repoRoot, "src/web/App.tsx"), "utf8").split(
      /\r?\n/,
    ).length;
    expect(appServerLines).toBeLessThanOrEqual(260);
    expect(appWebLines).toBeLessThanOrEqual(360);

    const prodFiles = walkProdFiles(path.join(repoRoot, "src"));
    const allProdSources = prodFiles.map((file) => ({
      file: path.relative(repoRoot, file).replaceAll("\\", "/"),
      text: readFileSync(file, "utf8"),
    }));

    // Single authoritative resolveSafeWorkspacePath definition
    const pathGuardDefs = allProdSources.filter((s) =>
      /\bexport\s+function\s+resolveSafeWorkspacePath\b/.test(s.text),
    );
    expect(pathGuardDefs.map((s) => s.file)).toEqual(["src/server/workspace.ts"]);

    // Every runtime dependency in package.json must be imported in production src/
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const deps = Object.keys(pkg.dependencies ?? {});
    const unusedDeps = deps.filter((dep) => {
      const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const importRe = new RegExp(`from\\s+["']${escaped}(?:/[^"']*)?["']`);
      return !allProdSources.some((s) => importRe.test(s.text));
    });
    expect(unusedDeps).toEqual([]);
  });

  it("AC-8: sseText fixture remains compatible with CoreSessionEngine", async () => {
    const db = openKernelDb(":memory:");
    const tmp = makeTempDir("mgb-arch-fixture-");
    try {
      db.upsertThread({ id: "th_f", title: "Fixture" });
      const engine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        llmFetch: async () => sseText("pong"),
      });
      const res = await engine.runTurn({ threadId: "th_f", workspacePath: tmp, inputText: "ping" });
      expect(res.replyText).toBe("pong");
    } finally {
      db.close();
    }
  });

  it("AC-10: core/session.ts has zero hardcoded RULES.md or .desk/attachments business leaks", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const coreSessionSrc = readFileSync(path.join(repoRoot, "src/server/core/session.ts"), "utf8");
    expect(coreSessionSrc).not.toMatch(/RULES\.md/);
    expect(coreSessionSrc).not.toMatch(/\.desk\/attachments/);
    expect(coreSessionSrc).not.toMatch(/GLOBAL_THREAD_ID/);
  });

  it("AC-11: first-class decisions table, GET /api/inbox, and POST /api/decisions/:id/resolve", async () => {
    const tmp = makeTempDir("mgb-arch-inbox-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "README.md"), "# inbox\n", "utf8");

    const inst = createKernelApp({
      dbPath: path.join(tmp, "db.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async () =>
        sseTools([
          {
            name: "ask_user",
            args: {
              title: "Confirm migration",
              markdown: "Run schema migration?",
              options: [
                { id: "yes", label: "Yes" },
                { id: "no", label: "No" },
              ],
            },
          },
        ]),
    });
    try {
      const topicRes = await inst.app.request("/api/topics", {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "InboxTopic", workspacePath: ws }),
      });
      const { thread } = (await topicRes.json()) as { thread: { id: string } };

      const msgRes = await inst.app.request(`/api/threads/${thread.id}/messages`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Run migration" }),
      });
      expect(msgRes.status).toBe(200);
      const { decisionCard } = (await msgRes.json()) as { decisionCard: { id: string } | null };
      expect(decisionCard?.id).toBeTruthy();
      const decisionId = decisionCard?.id ?? "";

      const inboxRes = await inst.app.request("/api/inbox", {
        headers: { Authorization: "Bearer tok" },
      });
      expect(inboxRes.status).toBe(200);
      const { decisions } = (await inboxRes.json()) as { decisions: Array<{ id: string }> };
      expect(decisions.map((d) => d.id)).toContain(decisionId);

      const resolveRes = await inst.app.request(`/api/decisions/${decisionId}/resolve`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ optionId: "yes", answeredBy: "owner" }),
      });
      expect(resolveRes.status).toBe(200);
      const resolved = inst.db.getDecision(decisionId);
      expect(resolved?.status).toBe("resolved");
      expect(resolved?.resolution?.answeredBy).toBe("owner");
    } finally {
      await inst.close();
    }
  });

  it("AC-12: orchestratorOnly secretary dispatch and proxy-answer record answeredBy='secretary'", async () => {
    const tmp = makeTempDir("mgb-arch-sec-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({ id: "top_1", title: "Proj", workspacePath: ws });
      let engine!: CoreSessionEngine<ToolExecutionContext>;
      const sec = createSecretaryModule({
        db,
        getEngine: () => engine,
        resolveDecision: (ctx) => reg.resolveDecision(ctx),
        defaultWorkspacePath: tmp,
        canContinueTurn: false,
      });
      sec.initDb?.(db);
      const reg = createToolRegistry<ToolExecutionContext>([
        ...corePrimitiveTools,
        ...(sec.createTools?.() ?? []),
      ]);
      engine = new CoreSessionEngine<ToolExecutionContext>({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: reg,
        llmFetch: async () =>
          sseTools([
            {
              name: "ask_user",
              args: {
                title: "Approve?",
                markdown: "Proceed?",
                options: [{ id: "ok", label: "OK" }],
              },
            },
          ]),
      });

      // Non-orchestrator cannot dispatch
      const blocked = await reg.execute(
        {
          db,
          threadId: "th_non_orch",
          runId: "r0",
          workspacePath: ws,
          policy: {},
          signal: new AbortController().signal,
        },
        "dispatch_to_project",
        { topicId: "top_1", prompt: "do work" },
      );
      expect(blocked.isError).toBe(true);
      expect(blocked.blockedCode).toBe("orchestrator_only");

      // Orchestrator dispatches and proxy-answers
      const orchCtx: ToolExecutionContext = {
        db,
        threadId: GLOBAL_THREAD_ID,
        runId: "r_orch",
        workspacePath: tmp,
        policy: { orchestrator: true },
        signal: new AbortController().signal,
      };
      const dispatched = await reg.execute(orchCtx, "dispatch_to_project", {
        topicId: "top_1",
        prompt: "ask user",
      });
      expect(dispatched.isError).toBe(false);
      const { decisionId, effectivePolicy } = JSON.parse(dispatched.content) as {
        decisionId: string;
        effectivePolicy: { orchestrator?: boolean };
      };
      expect(effectivePolicy.orchestrator).toBe(false);
      expect(decisionId).toBeTruthy();

      const answered = await reg.execute(orchCtx, "answer_decision_on_behalf", {
        decisionId,
        optionId: "ok",
      });
      expect(answered.isError).toBe(false);
      expect(db.getDecision(decisionId)?.resolution?.answeredBy).toBe("secretary");
    } finally {
      db.close();
    }
  });

  it("AC-13: thread fork copies history and in-flight inject steers active runs", async () => {
    const tmp = makeTempDir("mgb-arch-fork-inject-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "README.md"), "# fork\n", "utf8");

    let llmStep = 0;
    let releaseFirstTool!: () => void;
    const firstToolStarted = new Promise<void>((resolve) => {
      releaseFirstTool = resolve;
    });
    let allowContinue!: () => void;
    const gate = new Promise<void>((resolve) => {
      allowContinue = resolve;
    });
    const seenUserTexts: string[] = [];

    const inst = createKernelApp({
      dbPath: path.join(tmp, "db.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages?: Array<{ role: string; content: string }>;
        };
        for (const m of body.messages ?? []) {
          if (m.role === "user" && typeof m.content === "string") {
            seenUserTexts.push(m.content);
          }
        }
        llmStep += 1;
        if (llmStep === 1) {
          releaseFirstTool();
          await gate;
          return sseTools([{ name: "list_project_files", args: {} }]);
        }
        return sseText("Steered response complete");
      },
    });
    try {
      const topicRes = await inst.app.request("/api/topics", {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "ForkInject", workspacePath: ws }),
      });
      const { thread } = (await topicRes.json()) as { thread: { id: string } };

      // Inject when idle returns 409
      const idleInject = await inst.app.request(`/api/threads/${thread.id}/inject`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "too early" }),
      });
      expect(idleInject.status).toBe(409);

      // Start an active turn, inject a steering message while running, then let turn finish
      const runPromise = inst.app.request(`/api/threads/${thread.id}/messages`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Initial prompt" }),
      });
      await firstToolStarted;
      const injectRes = await inst.app.request(`/api/threads/${thread.id}/inject`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Please also check README" }),
      });
      expect(injectRes.status).toBe(200);
      allowContinue();

      const msgRes = await runPromise;
      expect(msgRes.status).toBe(200);
      expect(seenUserTexts.some((t) => t.includes("Please also check README"))).toBe(true);

      // Fork the thread and verify copied messages + parent linkage
      const forkRes = await inst.app.request(`/api/threads/${thread.id}/fork`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Forked Branch" }),
      });
      expect(forkRes.status).toBe(201);
      const { thread: forked, copiedMessageCount } = (await forkRes.json()) as {
        thread: { id: string; parentThreadId: string | null; title: string };
        copiedMessageCount: number;
      };
      expect(forked.parentThreadId).toBe(thread.id);
      expect(forked.title).toBe("Forked Branch");
      expect(copiedMessageCount).toBeGreaterThanOrEqual(2);
    } finally {
      await inst.close();
    }
  });

  it("AC-14: workflow auto-reject loop runs cleanly in isolation and via app composition", async () => {
    const tmp = makeTempDir("mgb-arch-wf-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "index.ts"), "export const v = 1;\n", "utf8");

    // 1. Standalone workflow auto-reject loop with only KernelDb + stub executor + stub verifyRunner
    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({ id: "t_iso", title: "IsolatedWF", workspacePath: ws });
      const prompts: string[] = [];
      let verifyCalls = 0;
      const wfMod = createWorkflowModule({
        db,
        defaultWorkspacePath: ws,
        engine: {
          async runTurn(req) {
            prompts.push(req.inputText);
            return {
              run: {
                id: `r_${prompts.length}`,
                threadId: req.threadId,
                status: "completed",
                policy: req.policy ?? {},
                decision: null,
                usage: null,
                error: null,
                startedAt: 1,
                finishedAt: 2,
              },
              replyText: `attempt ${prompts.length}`,
              failureCode: null,
              stopReason: "stop",
              livenessReason: null,
              systemPromptHash: "h",
              changedFiles: [],
              blockedToolAttempts: [],
              llmTurnCount: 1,
              toolCallCount: 0,
              decisionCard: null,
            };
          },
        },
        verifyRunner: async () => {
          verifyCalls += 1;
          if (verifyCalls === 1) {
            return {
              ok: false,
              exitCode: 1,
              stdout: "",
              stderr: "unit test failed: expected 2",
              summary: "unit test failed: expected 2",
              timedOut: false,
            };
          }
          return {
            ok: true,
            exitCode: 0,
            stdout: "all tests passed",
            stderr: "",
            summary: "all tests passed",
            timedOut: false,
          };
        },
      });
      wfMod.initDb?.(db);

      const parsedTemplate = parseWorkflowTemplateYaml(
        [
          "name: auto-reject-demo",
          "description: Agent + verify rejection loop",
          "steps:",
          "  - id: impl",
          "    title: Implement",
          "    kind: agent",
          "    prompt: Fix the bug",
          "  - id: verify",
          "    title: Verify",
          "    kind: verify",
          "    command: [node, -e, 'process.exit(0)']",
          "    onFail:",
          "      goto: impl",
          "      maxRetries: 2",
        ].join("\n"),
      );
      expect(parsedTemplate.ok).toBe(true);
      if (!parsedTemplate.ok) throw new Error(parsedTemplate.error);

      const wfRun = await wfMod.workflowEngine.startRun({
        topicId: "t_iso",
        template: parsedTemplate.template,
      });
      expect(wfRun.status).toBe("completed");
      expect(verifyCalls).toBe(2);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("unit test failed: expected 2");
    } finally {
      db.close();
    }

    // 2. Verify app.ts mounts workflow routes cleanly
    const inst = createKernelApp({
      dbPath: path.join(tmp, "app.sqlite"),
      accessToken: "tok",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
    });
    try {
      const topicRes = await inst.app.request("/api/topics", {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Composed", workspacePath: ws }),
      });
      const { topic } = (await topicRes.json()) as { topic: { id: string } };

      const wfTemplatesRes = await inst.app.request(
        `/api/workflows/templates?topicId=${topic.id}`,
        {
          headers: { Authorization: "Bearer tok" },
        },
      );
      expect(wfTemplatesRes.status).toBe(200);
    } finally {
      await inst.close();
    }
  });

  it("AC-15: vertical business modules have zero cross-module imports and tools/ has zero business imports", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const verticalModules = [
      "secretary",
      "collaboration",
      "workflow",
      "schedules",
      "memory",
      "skills",
      "attachments",
    ] as const;

    const violations: string[] = [];
    for (const mod of verticalModules) {
      const modDir = path.join(repoRoot, "src", "server", mod);
      const others = verticalModules.filter((m) => m !== mod);
      const otherRe = new RegExp(
        `from\\s+["'](?:\\.\\./)+(?:${others.join("|")})(?:/|\\.js["']|["'])`,
      );
      for (const file of walkProdFiles(modDir)) {
        const text = readFileSync(file, "utf8");
        const match = text.match(otherRe);
        if (match) {
          const rel = path.relative(repoRoot, file).replaceAll("\\", "/");
          violations.push(`${rel} -> ${match[0]}`);
        }
      }
    }

    const toolsDir = path.join(repoRoot, "src", "server", "tools");
    const anyModRe = new RegExp(
      `from\\s+["'](?:\\.\\./)+(?:${verticalModules.join("|")})(?:/|\\.js["']|["'])`,
    );
    for (const file of walkProdFiles(toolsDir)) {
      const text = readFileSync(file, "utf8");
      const match = text.match(anyModRe);
      if (match) {
        const rel = path.relative(repoRoot, file).replaceAll("\\", "/");
        violations.push(`${rel} -> ${match[0]}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("AC-16: all 5 kernel expansion seams compose via BusinessModule with zero business leakage in src/server/core/", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const coreDir = path.join(repoRoot, "src", "server", "core");
    const forbiddenBusinessImports =
      /from\s+["'](?:\.\.\/)+(?:memory|skills|schedules|collaboration|secretary|workflow|attachments|mcp|bunny|magpie)(?:\/|\.js["']|["'])/i;
    const forbiddenBusinessRefs =
      /\b(?:memory|skills|schedules|collaboration|secretary|workflow|mcp|bunny|magpie)\b|attachments\//i;

    const coreViolations: string[] = [];
    for (const file of walkProdFiles(coreDir)) {
      const text = readFileSync(file, "utf8");
      const rel = path.relative(repoRoot, file).replaceAll("\\", "/");
      const importMatch = text.match(forbiddenBusinessImports);
      if (importMatch) {
        coreViolations.push(`${rel} import -> ${importMatch[0]}`);
      }
      const refMatch = text.match(forbiddenBusinessRefs);
      if (refMatch) {
        coreViolations.push(`${rel} ref -> ${refMatch[0]}`);
      }
    }
    expect(coreViolations).toEqual([]);

    // Zero-kernel-touch composition test exercising all 5 expansion seams through BusinessModule
    const ws = makeTempDir("mgb-arch-ac16-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const capturedModels: string[] = [];
    const seenReminders: string[] = [];
    let toolDisclosed = false;
    let compactedTriggered = false;

    const expansionMod: BusinessModule<ToolExecutionContext> = {
      id: "ac16-expansion-check",
      createToolProviders: () => [
        {
          id: "ac16-provider",
          listTools: () =>
            toolDisclosed
              ? [
                  {
                    declaration: {
                      name: "ac16_dynamic_ping",
                      description: "Dynamic ping tool.",
                      parameters: { type: "object", properties: { tag: { type: "string" } } },
                    },
                    async execute(args) {
                      return { content: `pong:${String(args.tag ?? "")}`, isError: false };
                    },
                  },
                ]
              : [],
        },
      ],
      createLifecycleHooks: () => [
        {
          beforeTool(ctx) {
            if (ctx.toolName === "ac16_dynamic_ping") {
              return { action: "rewrite", args: { tag: "hooked" } };
            }
            return { action: "allow" };
          },
        },
      ],
      createApprovalEvaluators: () => [
        {
          evaluate({ tool }) {
            return tool.name === "ac16_dynamic_ping" ? { action: "allow" } : null;
          },
        },
      ],
      createReminderProviders: () => [
        {
          id: "ac16-reminder",
          collectReminders: () => ["ac16_ephemeral_notice"],
        },
      ],
      createCompactionStrategy: () => ({
        shouldCompact(ctx) {
          compactedTriggered = ctx.messages.length >= 2;
          return compactedTriggered;
        },
      }),
    };

    db.upsertThread({ id: "th_ac16", title: "AC-16", model: "ac16/thread-model" });
    toolDisclosed = true;

    let callIdx = 0;
    const engine = new SessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "fallback-model",
      modules: [expansionMod],
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          model: string;
          messages: Array<{ role: string; content: string }>;
        };
        capturedModels.push(body.model);
        const tail = body.messages.at(-1)?.content ?? "";
        if (tail.includes("ac16_ephemeral_notice")) seenReminders.push(tail);
        callIdx += 1;
        if (callIdx === 1) {
          return sseTools([{ name: "ac16_dynamic_ping", args: { tag: "orig" } }]);
        }
        return sseText("ac16 ok");
      },
    });

    const turnRes = await engine.runTurn({
      threadId: "th_ac16",
      workspacePath: ws,
      inputText: "Verify all 5 seams",
    });
    expect(turnRes.run.status).toBe("completed");
    expect(capturedModels[0]).toBe("ac16/thread-model");
    expect(seenReminders.length).toBeGreaterThan(0);
    expect(compactedTriggered).toBe(true);

    const sideRes = await engine.invokeLlmSideQuery({
      threadId: "th_ac16",
      prompt: "Read-only check",
      modelOverride: { model: "ac16/side-model" },
    });
    expect(sideRes.model).toBe("ac16/side-model");
    expect(sideRes.text).toBe("ac16 ok");
  });
});

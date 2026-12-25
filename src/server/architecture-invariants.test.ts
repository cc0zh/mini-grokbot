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
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { DecisionCard } from "../shared/protocol.js";
import { createKernelApp } from "./app.js";
import { BUILTIN_MODULE_REGISTRATIONS } from "./builtin-modules.js";
import { grant, threadTools } from "./core/capabilities.js";
import type { BusinessModule } from "./core/module.js";
import { intersectRunPolicy } from "./core/policy.js";
import { CoreSessionEngine } from "./core/session.js";
import { createToolRegistry, type KernelToolDefinition } from "./core/tools.js";
import { openKernelDb } from "./db.js";
import { sseText, sseTools } from "./http/openai-stream-fixture.js";
import { onTestFinished } from "./infra/test-scope-fixture.js";
import { systemClock } from "./infra/timers.js";
import { testRoutes as createCoreRoutes } from "./routes-fixture.js";
import { SessionEngine } from "./session.js";
import type { ToolExecutionContext } from "./tools/types.js";
import { rmSafeSync } from "./workspace.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function verticalModulesAt(dir: string) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (f) =>
        f.isDirectory() && readdirSync(path.join(dir, f.name)).includes("module.manifest.json"),
    )
    .map((f) => f.name);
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

describe("Architecture Invariants & Structural Guardrails (AC-1 ~ AC-16)", () => {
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
    onTestFinished(() => db2.close());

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
    if (!pendingRun) throw new Error("expected pending run");

    const firstRes = await app.request(`/api/runs/${pendingRun.id}/decision`, {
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
    const dupRes = await app.request(`/api/runs/${pendingRun.id}/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "approve" }),
    });
    expect(dupRes.status).toBe(409);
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
    onTestFinished(() => inst.close());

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
  });

  it("does not compose business storage in the kernel or launch direct schedule turns", () => {
    const readServer = (name: string) => readFileSync(path.join(import.meta.dirname, name), "utf8");
    expect(readServer("db.ts")).not.toMatch(
      /module-storage|schedules\/|workflow\/|bindModuleStorage/,
    );
    expect(readServer("schedules/schedules.ts")).not.toMatch(
      /executeTurn|ExecutionTarget|ScheduleTurnExecutor/,
    );
    expect(readServer("core/routes.ts")).not.toContain("createDecisionService");
    expect(readServer("core/routes.ts")).not.toMatch(/DEFAULT_PROTECTED_THREAD_IDS|["']global["']/);
    expect(readServer("workspace.ts")).not.toMatch(
      /RULES\.md|rules_write_forbidden|isRulesBasename/,
    );
    expect(readServer("tools/types.ts")).not.toMatch(
      /globalDataDir|SkillContextOptions|onDelegateTask|onCompareCandidates|onDeriveCandidate/,
    );
    expect(readServer("workflow/engine.ts")).not.toMatch(
      /new AbortController|runMutex|resumeFromAgentDecision/,
    );
    expect(readServer("review-fixture.ts")).not.toMatch(
      /KernelDb|SessionEngine|JobRunner|node:sqlite|\.raw\b/,
    );
    expect(readServer("app.ts")).not.toMatch(
      /ADVANCE_COMMAND|scheduleData|workflowData|ScheduleManager|validateStoredAttachments/,
    );
  });
  it("vertical modules cannot construct a runtime, open storage or settle execution records", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const { scan } = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/architecture/scan.mjs")).href
    )) as {
      scan: (root?: string) => {
        violations: Array<{ rule: string; file: string; message: string }>;
        signals: string[];
      };
    };
    const result = scan(repoRoot);
    expect(result.violations).toEqual([]);
    expect(result.signals).toEqual([]);

    // Synthetic core type-only cycle, vertical module direct node:fs/db.ts imports,
    // and host imports bypassing module.ts must fail as blocking violations
    const syntheticRoot = makeTempDir("mgb-arch-scan-");
    writeFileSync(
      path.join(syntheticRoot, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { module: "NodeNext" } }),
    );
    mkdirSync(path.join(syntheticRoot, "src/server/core"), { recursive: true });
    mkdirSync(path.join(syntheticRoot, "src/server/demo"), { recursive: true });
    writeFileSync(
      path.join(syntheticRoot, "src/server/db.ts"),
      `export interface KernelDb { getTopic(): unknown }\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/core/a.ts"),
      `import type { B } from "./b.js"; export interface A { b?: B }\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/core/b.ts"),
      `import type { A } from "./a.js"; export interface B { a?: A }\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/demo/module.manifest.json"),
      JSON.stringify({ id: "demo", ports: [], db: [], tables: [] }),
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/demo/internal.ts"),
      `import type { KernelDb } from "../db.js"; export type Leak = KernelDb; export const h = 1;\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/demo/module.ts"),
      `import { readFileSync } from "node:fs"; export const f = readFileSync;\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/app.ts"),
      `import { h } from "./demo/internal.js"; export const a = h;\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/session.ts"),
      `import { h } from "./demo/internal.js"; export const s = h;\n`,
    );
    writeFileSync(
      path.join(syntheticRoot, "src/server/module-storage.ts"),
      `import { h } from "./demo/internal.js"; export const m = h;\n`,
    );
    const synthetic = scan(syntheticRoot);
    expect(
      synthetic.violations.some(
        (v) => v.rule === "cycle" && v.message.includes("src/server/core/a.ts"),
      ),
    ).toBe(true);
    expect(
      synthetic.violations.some(
        (v) =>
          v.rule === "host" &&
          v.file === "src/server/demo/module.ts" &&
          v.message.includes("node:fs"),
      ),
    ).toBe(true);
    expect(
      synthetic.violations.some(
        (v) =>
          v.rule === "boundary" &&
          v.file === "src/server/demo/internal.ts" &&
          v.message.includes("src/server/db.ts"),
      ),
    ).toBe(true);
    for (const hostFile of [
      "src/server/app.ts",
      "src/server/session.ts",
      "src/server/module-storage.ts",
    ]) {
      expect(
        synthetic.violations.some(
          (v) =>
            v.rule === "boundary" &&
            v.file === hostFile &&
            v.message.includes("src/server/demo/internal.ts"),
        ),
      ).toBe(true);
    }
  });

  it("grants physically omit unrelated resources and scope tool writes to the caller", () => {
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());
    const reader = grant(db, "test", "getTopic");
    expect(Object.keys(reader)).toEqual(["getTopic"]);
    expect(Object.isFrozen(reader)).toBe(true);
    const scoped = threadTools(db, "only");
    expect(scoped).not.toHaveProperty("raw");
    expect(scoped).not.toHaveProperty("updateRun");
    expect(() => scoped.updateThreadTodos("other", [], 0)).toThrow(/scope/);
    expect(() => scoped.listActiveMessages("other")).toThrow(/scope/);
  });
  it("Single path guard export and zero dead runtime deps", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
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
    const tmp = makeTempDir("mgb-arch-fixture-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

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
  });

  it("AC-10: core/session.ts has zero hardcoded RULES.md or .desk/attachments business leaks", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const coreSessionSrc = readFileSync(path.join(repoRoot, "src/server/core/session.ts"), "utf8");
    expect(coreSessionSrc).not.toMatch(/RULES\.md/);
    expect(coreSessionSrc).not.toMatch(/\.desk\/attachments/);
    expect(coreSessionSrc).not.toMatch(/GLOBAL_THREAD_ID/);
  });

  it("AC-16: all 5 kernel expansion seams compose via BusinessModule with zero business leakage in src/server/core/", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const coreDir = path.join(repoRoot, "src", "server", "core");
    const verticalModules = verticalModulesAt(import.meta.dirname);
    const forbiddenBusinessImports = new RegExp(
      `from\\s+["'](?:\\.\\.\\/)+(?:${verticalModules.join("|")})(?:\\/|\\.js["']|["'])`,
      "i",
    );
    const forbiddenBusinessRefs = new RegExp(
      verticalModules.map((mod) => (mod === "attachments" ? `${mod}/` : `\\b${mod}\\b`)).join("|"),
      "i",
    );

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

  it("AC-17: CI workflows only reference valid package.json scripts and stay aligned with verify:ci", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = new Set(Object.keys(pkg.scripts ?? {}));
    const pnpmBuiltins = new Set([
      "install",
      "i",
      "exec",
      "dlx",
      "add",
      "remove",
      "rm",
      "update",
      "up",
      "audit",
      "outdated",
      "store",
      "config",
      "env",
      "setup",
      "publish",
      "pack",
      "why",
      "list",
      "ls",
    ]);

    const workflowsDir = path.join(repoRoot, ".github", "workflows");
    const workflowFiles = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/i.test(f));
    expect(workflowFiles.length).toBeGreaterThan(0);

    const missing: string[] = [];
    for (const file of workflowFiles) {
      const content = readFileSync(path.join(workflowsDir, file), "utf8");
      for (const match of content.matchAll(/\bpnpm\s+(?:run\s+)?([a-z0-9][a-z0-9:_-]*)/gi)) {
        const name = match[1];
        if (!name || pnpmBuiltins.has(name)) continue;
        if (!scripts.has(name)) {
          missing.push(`${file}: pnpm ${name}`);
        }
      }
    }
    expect(missing).toEqual([]);

    // Single source of truth: verify:ci must cover check, test, formal, build, and server E2E.
    const verifyCi = pkg.scripts?.["verify:ci"] ?? "";
    expect(verifyCi).toContain("pnpm run check");
    expect(verifyCi).toContain("pnpm test");
    expect(verifyCi).toContain("pnpm run test:formal");
    expect(verifyCi).toContain("pnpm run build");
    expect(verifyCi).toContain("node scripts/verify-e2e-server.mjs");
    expect(pkg.scripts?.["test:e2e:server"] ?? "").toContain("pnpm run build:server");
    expect(pkg.scripts?.["test:e2e:server"] ?? "").toContain("node scripts/verify-e2e-server.mjs");
  });

  it("AC-18: AST import invariant rejects protocol.ts, schedule.ts, and workflow.ts imports from kernel files", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const kernelFiles = [
      ...walkProdFiles(path.join(repoRoot, "src", "server", "core")),
      path.join(repoRoot, "src", "server", "db.ts"),
      path.join(repoRoot, "src", "server", "workspace.ts"),
      path.join(repoRoot, "src", "server", "tools.ts"),
    ];
    const forbiddenTargets = new Set([
      "src/shared/protocol.ts",
      "src/shared/schedule.ts",
      "src/shared/workflow.ts",
    ]);

    const resolveRelImport = (fromAbs: string, specifier: string): string | null => {
      if (!specifier.startsWith(".")) return null;
      const base = path.resolve(path.dirname(fromAbs), specifier);
      const candidates = [
        base.replace(/\.js$/, ".ts"),
        base.replace(/\.js$/, ".tsx"),
        `${base}.ts`,
        `${base}.tsx`,
        base,
      ];
      for (const candidate of candidates) {
        const rel = path.relative(repoRoot, candidate).replaceAll("\\", "/");
        if (forbiddenTargets.has(rel)) return rel;
      }
      return null;
    };

    const violations: string[] = [];
    for (const abs of kernelFiles) {
      const rel = path.relative(repoRoot, abs).replaceAll("\\", "/");
      const source = ts.createSourceFile(
        abs,
        readFileSync(abs, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const checkSpecifier = (spec: ts.Expression | undefined) => {
        if (!spec || !ts.isStringLiteralLike(spec)) return;
        const resolved = resolveRelImport(abs, spec.text);
        if (resolved) {
          violations.push(`${rel} -> ${resolved}`);
        }
      };
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          checkSpecifier(node.moduleSpecifier);
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference)
        ) {
          checkSpecifier(node.moduleReference.expression);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          checkSpecifier(node.argument.literal);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          checkSpecifier(node.arguments[0]);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    expect(violations).toEqual([]);
  });

  it("AC-19: AST shell boundary guardrails keep web shell and shared core/trace decoupled from vertical features", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const parseFile = (relPath: string) => {
      const abs = path.join(repoRoot, relPath);
      return ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    };

    // 1. Web shell thread files must not hardcode the "global" thread ID literal.
    const webThreadShellFiles = [
      "src/web/store.ts",
      "src/web/Sidebar.tsx",
      "src/web/App.tsx",
      "src/web/useWorkbench.ts",
    ];
    const hardcodedGlobalViolations: string[] = [];
    for (const rel of webThreadShellFiles) {
      const ast = parseFile(rel);
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node) && node.text === "global") {
          const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
          hardcodedGlobalViolations.push(`${rel}:${line}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
    expect(hardcodedGlobalViolations).toEqual([]);

    // 2. Timeline.tsx must not access attachment.relPath or construct /attachments/ URLs.
    const timelineAst = parseFile("src/web/Timeline.tsx");
    const timelineViolations: string[] = [];
    const visitTimeline = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === "relPath") {
        const line = timelineAst.getLineAndCharacterOfPosition(node.getStart(timelineAst)).line + 1;
        timelineViolations.push(`src/web/Timeline.tsx:${line} accesses .relPath`);
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === "relPath"
      ) {
        const line = timelineAst.getLineAndCharacterOfPosition(node.getStart(timelineAst)).line + 1;
        timelineViolations.push(`src/web/Timeline.tsx:${line} accesses ['relPath']`);
      }
      if (
        (ts.isStringLiteralLike(node) && node.text.includes("/attachments/")) ||
        (ts.isTemplateHead(node) && node.text.includes("/attachments/")) ||
        (ts.isTemplateMiddle(node) && node.text.includes("/attachments/")) ||
        (ts.isTemplateTail(node) && node.text.includes("/attachments/"))
      ) {
        const line = timelineAst.getLineAndCharacterOfPosition(node.getStart(timelineAst)).line + 1;
        timelineViolations.push(`src/web/Timeline.tsx:${line} constructs /attachments/ URL`);
      }
      ts.forEachChild(node, visitTimeline);
    };
    visitTimeline(timelineAst);
    expect(timelineViolations).toEqual([]);

    // 3. src/shared/trace.ts and src/server/core/trace.ts must not contain step.* or delegation.* literals.
    const traceViolations: string[] = [];
    for (const rel of ["src/shared/trace.ts", "src/server/core/trace.ts"]) {
      const ast = parseFile(rel);
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node) && /^(?:step|delegation)\./.test(node.text)) {
          const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
          traceViolations.push(`${rel}:${line} -> ${node.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
    expect(traceViolations).toEqual([]);

    // 4. src/shared/core.ts and src/shared/trace.ts must not import vertical shared contracts or protocol barrel.
    const sharedViolations: string[] = [];
    for (const rel of ["src/shared/core.ts", "src/shared/trace.ts"]) {
      const ast = parseFile(rel);
      const visit = (node: ts.Node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteralLike(node.moduleSpecifier) &&
          /(?:^|\/)(?:protocol|schedule|workflow)(?:\.js|\.ts)?$/.test(node.moduleSpecifier.text)
        ) {
          sharedViolations.push(`${rel} -> ${node.moduleSpecifier.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
    expect(sharedViolations).toEqual([]);
  });

  it("AC-20: AST test boundary guardrails keep .raw in db.test.ts and separate server/web test layers", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const walkTestFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const abs = path.join(dir, entry);
        const st = statSync(abs);
        if (st.isDirectory()) {
          out.push(...walkTestFiles(abs));
        } else if (/\.(?:test|spec)\.(?:ts|tsx)$/.test(entry)) {
          out.push(abs);
        }
      }
      return out;
    };

    const resolveRelPath = (fromAbs: string, specifier: string): string | null => {
      if (!specifier.startsWith(".")) return null;
      const base = path.resolve(path.dirname(fromAbs), specifier);
      return path.relative(repoRoot, base).replaceAll("\\", "/");
    };

    const testFiles = walkTestFiles(path.join(repoRoot, "src"));
    const rawViolations: string[] = [];
    const serverImportsWebViolations: string[] = [];
    const webImportsServerAppViolations: string[] = [];

    for (const abs of testFiles) {
      const rel = path.relative(repoRoot, abs).replaceAll("\\", "/");
      const source = ts.createSourceFile(
        abs,
        readFileSync(abs, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const isDbTest = rel === "src/server/db.test.ts";
      const isServerTest = rel.startsWith("src/server/");
      const isWebTest = rel.startsWith("src/web/");

      const checkImportSpecifier = (spec: ts.Expression | undefined, node: ts.Node) => {
        if (!spec || !ts.isStringLiteralLike(spec)) return;
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const resolved = resolveRelPath(abs, spec.text);

        if (isServerTest && resolved && resolved.startsWith("src/web/")) {
          serverImportsWebViolations.push(`${rel}:${line} -> ${spec.text}`);
        }
        if (isWebTest) {
          if (spec.text === "node:sqlite") {
            webImportsServerAppViolations.push(`${rel}:${line} -> ${spec.text}`);
          } else if (
            resolved &&
            (resolved.startsWith("src/server/") || resolved === "src/server")
          ) {
            webImportsServerAppViolations.push(`${rel}:${line} -> ${spec.text}`);
          }
        }
      };

      const visit = (node: ts.Node) => {
        // 1. Disallow `.raw` property/element access outside src/server/db.test.ts
        if (!isDbTest) {
          if (ts.isPropertyAccessExpression(node) && node.name.text === "raw") {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            rawViolations.push(`${rel}:${line} accesses .raw`);
          } else if (
            ts.isElementAccessExpression(node) &&
            ts.isStringLiteralLike(node.argumentExpression) &&
            node.argumentExpression.text === "raw"
          ) {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            rawViolations.push(`${rel}:${line} accesses ['raw']`);
          }
        }

        // 2. Disallow cross-layer imports
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          checkImportSpecifier(node.moduleSpecifier, node);
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference)
        ) {
          checkImportSpecifier(node.moduleReference.expression, node);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          checkImportSpecifier(node.argument.literal, node);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          checkImportSpecifier(node.arguments[0], node);
        }

        // 3. Disallow createKernelApp identifier in web tests
        if (isWebTest && ts.isIdentifier(node) && node.text === "createKernelApp") {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          webImportsServerAppViolations.push(`${rel}:${line} references createKernelApp`);
        }

        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    expect(rawViolations).toEqual([]);
    expect(serverImportsWebViolations).toEqual([]);
    expect(webImportsServerAppViolations).toEqual([]);
  });

  it("AC-21: AST host composition guardrails forbid hardcoded business module IDs and table constants in app.ts and module-storage.ts", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    const verticalModules = verticalModulesAt(import.meta.dirname);
    const forbiddenModuleIds = new Set(verticalModules);
    const targetFiles = ["src/server/app.ts", "src/server/module-storage.ts"];

    const resolveRelPath = (fromAbs: string, specifier: string): string | null => {
      if (!specifier.startsWith(".")) return null;
      const base = path.resolve(path.dirname(fromAbs), specifier);
      return path.relative(repoRoot, base).replaceAll("\\", "/");
    };

    const literalViolations: string[] = [];
    const importViolations: string[] = [];
    const tableConstantViolations: string[] = [];

    for (const rel of targetFiles) {
      const abs = path.join(repoRoot, rel);
      const source = ts.createSourceFile(
        abs,
        readFileSync(abs, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );

      const checkImportSpecifier = (spec: ts.Expression | undefined, node: ts.Node) => {
        if (!spec || !ts.isStringLiteralLike(spec)) return;
        const resolved = resolveRelPath(abs, spec.text);
        if (!resolved || !resolved.startsWith("src/server/")) return;
        const modDir = resolved.slice("src/server/".length).split("/")[0];
        if (modDir && forbiddenModuleIds.has(modDir)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          importViolations.push(`${rel}:${line} imports ${spec.text}`);
        }
      };

      const visit = (node: ts.Node) => {
        // 1. Forbid business module ID string literals
        if (ts.isStringLiteralLike(node) && forbiddenModuleIds.has(node.text)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          literalViolations.push(`${rel}:${line} contains module literal "${node.text}"`);
        }

        // 2. Forbid direct imports of individual business module directories
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          checkImportSpecifier(node.moduleSpecifier, node);
        } else if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference)
        ) {
          checkImportSpecifier(node.moduleReference.expression, node);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          checkImportSpecifier(node.argument.literal, node);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          checkImportSpecifier(node.arguments[0], node);
        }

        // 3. Forbid static enumeration/import of individual business module *_TABLES constants
        if (ts.isIdentifier(node) && /^[A-Z][A-Z0-9_]*_TABLES$/.test(node.text)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          tableConstantViolations.push(`${rel}:${line} references ${node.text}`);
        }

        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    expect(literalViolations).toEqual([]);
    expect(importViolations).toEqual([]);
    expect(tableConstantViolations).toEqual([]);

    // 4. Built-in module registry must cover all discovered vertical modules and agree with manifests
    const registeredIds = BUILTIN_MODULE_REGISTRATIONS.map((m) => m.id);
    expect([...registeredIds].sort()).toEqual([...verticalModules].sort());
    expect(new Set(registeredIds).size).toBe(registeredIds.length);

    for (const reg of BUILTIN_MODULE_REGISTRATIONS) {
      const manifest = JSON.parse(
        readFileSync(path.join(import.meta.dirname, reg.id, "module.manifest.json"), "utf8"),
      ) as { id: string; db: string[]; tables: string[] };
      expect(reg.id).toBe(manifest.id);
      expect([...reg.tables].sort()).toEqual([...manifest.tables].sort());
      for (const dbKey of reg.db) {
        expect(manifest.db, `${reg.id} db key ${dbKey}`).toContain(dbKey);
      }
    }
  });
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SseEvent } from "../shared/protocol.js";
import { AttachmentValidationError, storeImageAttachment } from "./attachments/attachments.js";
import type { DecisionResolver } from "./core/module.js";
import { createCoreRoutes } from "./core/routes.js";
import { CoreSessionEngine, DEFAULT_BASE_SYSTEM_PROMPT } from "./core/session.js";
import { createToolRegistry, type KernelToolDefinition } from "./core/tools.js";
import { openKernelDb } from "./db.js";
import { systemClock } from "./infra/timers.js";
import { writeRulesFileHumanOnly } from "./memory/memory.js";
import { SessionEngine } from "./session.js";
import { activateSkill, listSkills } from "./skills/skills.js";
import {
  ErrorCircuitBreaker,
  evaluateToolPolicyGate,
  executeToolCall,
  getSortedToolDeclarations,
} from "./tools.js";
import { destroyIsolatedWorktree } from "./workspace.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fp-kernel-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function sseTextResponse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function sseToolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  const payload = [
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
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("kernel M1.2 (skills, attachments, ToolPolicyGate, SessionEngine)", () => {
  it("resolves skills in repo > global > builtin precedence order", () => {
    const ws = makeTempDir("skills-ws-");
    const globalDir = makeTempDir("skills-global-");
    const builtinDir = makeTempDir("skills-builtin-");

    for (const [root, body] of [
      [builtinDir, "builtin body"],
      [globalDir, "global body"],
      [path.join(ws, "skills"), "repo body"],
    ] as const) {
      const d = path.join(root, "alpha");
      mkdirSync(d, { recursive: true });
      writeFileSync(
        path.join(d, "SKILL.md"),
        `---\nname: alpha\ndescription: test\n---\n${body}\n`,
      );
    }

    const list = listSkills({
      workspacePath: ws,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.layer).toBe("repo");

    const loaded = activateSkill("alpha", {
      workspacePath: ws,
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    expect(loaded?.content).toContain("repo body");
  });

  it("validates image attachments and persists under .desk/attachments", () => {
    const ws = makeTempDir("att-ws-");
    const ref = storeImageAttachment({ workspacePath: ws, name: "pixel.png", bytes: TINY_PNG });
    expect(ref.mimeType).toBe("image/png");
    expect(ref.relPath).toMatch(/^\.desk\/attachments\/[a-f0-9]{64}\.png$/);
    expect(existsSync(path.join(ws, ref.relPath))).toBe(true);

    expect(() =>
      storeImageAttachment({
        workspacePath: ws,
        name: "bad.svg",
        bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
      }),
    ).toThrow(AttachmentValidationError);
  });

  it("keeps tool declarations sorted and enforces single-point ToolPolicyGate", () => {
    const sorted = getSortedToolDeclarations();
    const names = sorted.map((t) => t.name);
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

  it("blocks RULES.md writes, path escapes, and trips circuit breaker on repeated errors", async () => {
    const ws = makeTempDir("tools-ws-");
    const db = openKernelDb(":memory:");
    try {
      const ctx = {
        db,
        threadId: "t1",
        runId: "r1",
        workspacePath: ws,
        policy: {},
        signal: new AbortController().signal,
      };
      const rulesBlock = await executeToolCall(ctx, "write_project_file", {
        path: ".desk/RULES.md",
        content: "hack",
      });
      expect(rulesBlock.isError).toBe(true);
      expect(rulesBlock.blockedCode).toBe("rules_write_forbidden");

      const memRulesBlock = await executeToolCall(ctx, "memory_write", {
        file: "RULES.md",
        content: "hack",
      });
      expect(memRulesBlock.isError).toBe(true);
      expect(memRulesBlock.blockedCode).toBe("rules_write_forbidden");

      const escapeBlock = await executeToolCall(ctx, "read_project_file", {
        path: "../etc/passwd",
      });
      expect(escapeBlock.isError).toBe(true);

      const breaker = new ErrorCircuitBreaker(2);
      const e1 = await executeToolCall(ctx, "read_project_file", { path: "missing.txt" }, breaker);
      const e2 = await executeToolCall(ctx, "read_project_file", { path: "missing.txt" }, breaker);
      expect(e1.content).not.toContain("CIRCUIT BREAKER");
      expect(e2.content).toContain("CIRCUIT BREAKER");
    } finally {
      db.close();
    }
  });

  it("freezes static prefix byte-identically across rule updates and readOnly toggles", async () => {
    const ws = makeTempDir("sess-ws-");
    const db = openKernelDb(":memory:");
    try {
      const now = 1_700_000_000_000;
      db.upsertThread({
        id: "th-freeze",
        topicId: null,
        parentThreadId: null,
        title: "Freeze Test",
        defaultPolicy: {},
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });

      const capturedRequests: Array<{
        messages: Array<{ role: string; content: string }>;
        tools: unknown[];
      }> = [];
      const engine = new SessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        llmFetch: async (_url, init) => {
          capturedRequests.push(JSON.parse(String(init.body)));
          return sseTextResponse("ok");
        },
      });

      const r1 = await engine.runTurn({
        threadId: "th-freeze",
        workspacePath: ws,
        inputText: "turn 1",
      });
      writeRulesFileHumanOnly({ scope: "workspace", workspacePath: ws, content: "NEW RULE v2" });
      const r2 = await engine.runTurn({
        threadId: "th-freeze",
        workspacePath: ws,
        inputText: "turn 2",
        policy: { readOnly: true },
      });

      expect(r1.systemPromptHash).toBe(r2.systemPromptHash);
      expect(capturedRequests[0]?.messages[0]?.content).toBe(
        capturedRequests[1]?.messages[0]?.content,
      );
      expect(JSON.stringify(capturedRequests[0]?.tools)).toBe(
        JSON.stringify(capturedRequests[1]?.tools),
      );
      expect(capturedRequests[1]?.messages.at(-1)?.content).toContain("readOnly=true");
      expect(capturedRequests[1]?.messages.at(-1)?.content).toContain(
        "RULES.md or MEMORY.md changed",
      );
    } finally {
      db.close();
    }
  });

  it("pauses on ask_user with a universal DecisionCard and compacts long histories", async () => {
    const ws = makeTempDir("sess-card-ws-");
    const db = openKernelDb(":memory:");
    try {
      const now = 1_700_000_000_000;
      db.upsertThread({
        id: "th-card",
        topicId: null,
        parentThreadId: null,
        title: "Card Test",
        defaultPolicy: {},
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });

      // Seed long messages to trigger rolling compaction
      for (let i = 0; i < 10; i += 1) {
        db.appendMessage({
          threadId: "th-card",
          role: i % 2 === 0 ? "user" : "assistant",
          content: { text: `needle_${i} ` + "x".repeat(400) },
          createdAt: now + i,
        });
      }

      const engine = new SessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        compactCharThreshold: 1000,
        llmFetch: async () =>
          sseToolCallResponse("c1", "ask_user", {
            title: "Choose approach",
            markdown: "Pick A or B",
            options: [{ id: "a", label: "Option A" }],
          }),
      });

      const res = await engine.runTurn({
        threadId: "th-card",
        workspacePath: ws,
        inputText: "start",
      });
      expect(res.run.status).toBe("waiting_decision");
      expect(res.decisionCard?.title).toBe("Choose approach");
      expect(res.decisionCard?.options[0]?.id).toBe("a");

      const thread = db.getThread("th-card");
      expect(thread?.compactedSummary).toBeTruthy();
      expect(thread?.compactedBeforeId).toBeGreaterThan(0);
      // Compacted originals remain searchable via messages_fts
      expect(db.searchMessages("needle_0", { threadId: "th-card" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("keeps CoreSessionEngine business-agnostic, enforces topic policy ceiling, and runs tool approval gate", async () => {
    expect(DEFAULT_BASE_SYSTEM_PROMPT).not.toContain("RULES.md");

    const ws = makeTempDir("core-approval-ws-");
    const db = openKernelDb(":memory:");
    const events: SseEvent[] = [];
    const executedArgs: Array<Record<string, unknown>> = [];

    try {
      const now = 1_700_000_000_000;
      db.upsertTopic({
        id: "topic-ceil",
        title: "Strict Topic",
        workspacePath: ws,
        defaultPolicy: {
          requireApprovalFor: ["deploy_release"],
          deniedTools: ["forbidden_tool"],
        },
        createdAt: now,
        updatedAt: now,
      });
      db.upsertThread({
        id: "th-ceil",
        topicId: "topic-ceil",
        title: "Release Thread",
        defaultPolicy: {},
        createdAt: now,
        updatedAt: now,
      });

      const tools: KernelToolDefinition[] = [
        {
          declaration: {
            name: "deploy_release",
            description: "Deploy a release tag.",
            parameters: { type: "object", properties: { tag: { type: "string" } } },
          },
          async execute(args) {
            executedArgs.push(args);
            return { content: `deployed:${String(args.tag ?? "")}`, isError: false };
          },
        },
        {
          declaration: {
            name: "forbidden_tool",
            description: "Denied by topic ceiling.",
            parameters: { type: "object", properties: {} },
          },
          async execute() {
            return { content: "should never run", isError: false };
          },
        },
      ];
      const registry = createToolRegistry(tools);

      let fetchCall = 0;
      const engine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
        onEvent: (evt) => events.push(evt),
        llmFetch: async (_url, init) => {
          fetchCall += 1;
          const body = JSON.parse(String(init.body)) as {
            tools?: Array<{ function: { name: string } }>;
          };
          if (fetchCall === 1) {
            // Topic ceiling hides forbidden_tool from model schema list
            const names = (body.tools ?? []).map((t) => t.function.name);
            expect(names).toContain("deploy_release");
            expect(names).not.toContain("forbidden_tool");
            return sseToolCallResponse("call-deploy", "deploy_release", { tag: "v1.2.3" });
          }
          return sseTextResponse("Deployment verified.");
        },
      });

      const routes = createCoreRoutes({
        db,
        engine,
        clock: systemClock,
        defaultWorkspacePath: ws,
        listeners: new Set(),
        emit: (evt) => events.push(evt),
        canContinueTurn: true,
        registerThreadAbort: () => {},
        unregisterThreadAbort: () => {},
        abortThreadRuns: () => 0,
        trackInFlight: (p) => p,
        resolveDecision: (ctx) => registry.resolveDecision(ctx),
      });

      const res = await engine.runTurn({
        threadId: "th-ceil",
        workspacePath: ws,
        inputText: "Deploy v1.2.3",
      });
      expect(res.run.status).toBe("waiting_decision");
      expect(res.decisionCard?.meta).toMatchObject({
        kind: "tool_approval",
        toolName: "deploy_release",
        args: { tag: "v1.2.3" },
      });
      expect(executedArgs).toHaveLength(0);

      // Decision persisted in inbox + decision_ref part in messages + decision.upsert emitted
      const inboxRes = await routes.request("/inbox");
      expect(inboxRes.status).toBe(200);
      const inboxBody = (await inboxRes.json()) as { decisions: Array<{ id: string }> };
      expect(inboxBody.decisions.map((d) => d.id)).toContain(res.decisionCard?.id);
      expect(events.some((e) => e.type === "decision.upsert")).toBe(true);

      const msgs = db.listActiveMessages("th-ceil");
      const hasDecisionRef = msgs.some((m) =>
        (m.content.parts ?? []).some(
          (p) => p.type === "decision_ref" && p.decisionId === res.decisionCard?.id,
        ),
      );
      expect(hasDecisionRef).toBe(true);

      // Resolve via POST /decisions/:id/resolve -> executes approved tool and continues turn
      const resolveRes = await routes.request(`/decisions/${res.decisionCard?.id}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optionId: "approve" }),
      });
      expect(resolveRes.status).toBe(200);
      const resolveBody = (await resolveRes.json()) as {
        ok: boolean;
        applyResult: { approved: boolean; content: string };
        replyText: string;
      };
      expect(resolveBody.ok).toBe(true);
      expect(resolveBody.applyResult).toMatchObject({
        approved: true,
        content: "deployed:v1.2.3",
      });
      expect(executedArgs).toEqual([{ tag: "v1.2.3" }]);
      expect(resolveBody.replyText).toBe("Deployment verified.");
    } finally {
      db.close();
    }
  });

  it("supports in-flight message injection, concurrency semaphore, stale-writeback guard, fork, and standalone decisions", async () => {
    const ws = makeTempDir("core-features-ws-");
    writeFileSync(path.join(ws, "hello.txt"), "initial\n", "utf8");
    const db = openKernelDb(":memory:");
    const createdWorktrees: string[] = [];

    try {
      const now = 1_700_000_000_000;
      db.upsertTopic({
        id: "t-feat",
        title: "Feature Topic",
        workspacePath: ws,
        createdAt: now,
        updatedAt: now,
      });
      for (const id of ["th-inj", "th-c1", "th-c2", "th-c3", "th-stale"]) {
        db.upsertThread({ id, topicId: "t-feat", title: id, createdAt: now, updatedAt: now });
      }

      // 1) In-flight injection ("运行中插话")
      const seenUserContents: string[] = [];
      let releaseFirstLlm!: () => void;
      const firstLlmStarted = new Promise<void>((resolve) => {
        releaseFirstLlm = resolve;
      });
      let continueFirstLlm!: () => void;
      const waitFirstLlm = new Promise<void>((resolve) => {
        continueFirstLlm = resolve;
      });
      let injTurn = 0;

      const injEngine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        llmFetch: async (_url, init) => {
          injTurn += 1;
          const payload = JSON.parse(String(init.body)) as {
            messages: Array<{ role: string; content: string }>;
          };
          for (const m of payload.messages) {
            if (m.role === "user") seenUserContents.push(m.content);
          }
          if (injTurn === 1) {
            releaseFirstLlm();
            await waitFirstLlm;
            return sseTextResponse("first draft");
          }
          return sseTextResponse("adjusted with steering");
        },
      });

      let wfResolvedOption: string | null = null;
      const wfResolver: DecisionResolver = {
        canResolve: (meta) => meta?.kind === "wf_gate",
        async resolve(ctx) {
          wfResolvedOption = ctx.optionId ?? null;
          return { kind: "settled", decisionStatus: "resolved", applyResult: { gate: "passed" } };
        },
      };

      const routes = createCoreRoutes({
        db,
        engine: injEngine,
        clock: systemClock,
        defaultWorkspacePath: ws,
        protectedThreadIds: ["custom-protected"],
        listeners: new Set(),
        emit: () => {},
        canContinueTurn: false,
        registerThreadAbort: () => {},
        unregisterThreadAbort: () => {},
        abortThreadRuns: () => 0,
        trackInFlight: (p) => p,
        resolveDecision: async () => ({ kind: "settled", decisionStatus: "resolved" }),
        decisionResolvers: [wfResolver],
      });

      // Idle inject -> 409 no_active_run
      const idleInject = await routes.request("/threads/th-inj/inject", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });
      expect(idleInject.status).toBe(409);

      const turnPromise = injEngine.runTurn({
        threadId: "th-inj",
        workspacePath: ws,
        inputText: "start task",
        takeCheckpoint: true,
      });
      await firstLlmStarted;

      const activeInject = await routes.request("/threads/th-inj/inject", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "actually use TypeScript strict mode" }),
      });
      expect(activeInject.status).toBe(200);
      continueFirstLlm();

      const injResult = await turnPromise;
      expect(injResult.replyText).toBe("adjusted with steering");
      expect(seenUserContents).toContain("actually use TypeScript strict mode");

      // 2) Fork thread (from message + isolated worktree)
      const injMsgs = db.listActiveMessages("th-inj");
      const firstUserMsg = injMsgs[0];
      expect(firstUserMsg).toBeDefined();
      const forkRes = await routes.request("/threads/th-inj/fork", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fromMessageId: firstUserMsg?.id,
          title: "Forked Experiment",
          isolated: true,
          defaultPolicy: { readOnly: true },
        }),
      });
      expect(forkRes.status).toBe(201);
      const forkBody = (await forkRes.json()) as {
        thread: {
          id: string;
          parentThreadId: string;
          worktreePath: string | null;
          defaultPolicy: { readOnly?: boolean };
        };
        copiedMessageCount: number;
      };
      if (forkBody.thread.worktreePath) createdWorktrees.push(forkBody.thread.worktreePath);
      expect(forkBody.thread.parentThreadId).toBe("th-inj");
      expect(forkBody.thread.defaultPolicy.readOnly).toBe(true);
      expect(forkBody.copiedMessageCount).toBe(1);
      expect(forkBody.thread.worktreePath).toBeTruthy();
      const forkedWt = forkBody.thread.worktreePath ?? "";
      expect(readFileSync(path.join(forkedWt, "hello.txt"), "utf8")).toBe("initial\n");

      // 3) Protected thread IDs configurable
      db.upsertThread({
        id: "custom-protected",
        title: "Protected",
        createdAt: now,
        updatedAt: now,
      });
      const delProtected = await routes.request("/threads/custom-protected", { method: "DELETE" });
      expect(delProtected.status).toBe(400);

      // 4) Standalone decision resolver (runId = null)
      db.upsertDecision({
        id: "dec-standalone-1",
        runId: null,
        threadId: null,
        topicId: "t-feat",
        owner: { kind: "workflow", id: "wf-run-1" },
        title: "Standalone Gate",
        blocks: [{ kind: "markdown", text: "Continue workflow?" }],
        options: [{ id: "go", label: "Go" }],
        status: "pending",
        expiresAt: null,
        meta: { kind: "wf_gate" },
        createdAt: now,
        updatedAt: now,
      });
      const wfRes = await routes.request("/decisions/dec-standalone-1/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optionId: "go", answeredBy: "secretary" }),
      });
      expect(wfRes.status).toBe(200);
      expect(wfResolvedOption).toBe("go");
      expect(db.getDecision("dec-standalone-1")?.status).toBe("resolved");
      expect(db.getDecision("dec-standalone-1")?.resolution?.answeredBy).toBe("secretary");

      // 5) Global concurrency semaphore caps peak concurrency at 2
      let currentActive = 0;
      let peakActive = 0;
      const semEngine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        maxConcurrentRuns: 2,
        llmFetch: async () => {
          currentActive += 1;
          peakActive = Math.max(peakActive, currentActive);
          try {
            await systemClock.sleep(30, new AbortController().signal);
          } finally {
            currentActive -= 1;
          }
          return sseTextResponse("done");
        },
      });
      const semResults = await Promise.all([
        semEngine.runTurn({ threadId: "th-c1", workspacePath: ws, inputText: "a" }),
        semEngine.runTurn({ threadId: "th-c2", workspacePath: ws, inputText: "b" }),
        semEngine.runTurn({ threadId: "th-c3", workspacePath: ws, inputText: "c" }),
      ]);
      expect(semResults.every((r) => r.run.status === "completed")).toBe(true);
      expect(peakActive).toBe(2);

      // 6) Stale-writeback guard: externally canceled run is never overwritten to completed
      const staleEngine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        llmFetch: async () => {
          // Simulate external cancellation while LLM request is in flight
          db.updateRun("run-stale-1", {
            status: "canceled",
            error: "external_cancel",
            finishedAt: now + 50,
          });
          return sseTextResponse("late response");
        },
      });
      const staleRes = await staleEngine.runTurn({
        threadId: "th-stale",
        workspacePath: ws,
        inputText: "hello",
        runId: "run-stale-1",
      });
      expect(staleRes.run.status).toBe("canceled");
      expect(db.getRun("run-stale-1")?.status).toBe("canceled");
    } finally {
      for (const wt of createdWorktrees) {
        destroyIsolatedWorktree(wt);
      }
      db.close();
    }
  });
});

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SseEvent } from "../../shared/protocol.js";
import { createKernelApp } from "../app.js";
import { openKernelDb } from "../db.js";
import { createCompletionEncoder, sseText, sseTools } from "../http/openai-stream-fixture.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { systemClock } from "../infra/timers.js";
import { writeRulesFileHumanOnly } from "../memory/memory.js";
import { createMemoryModule } from "../memory/module.js";
import { testRoutes as createCoreRoutes } from "../routes-fixture.js";
import { findSafeCompactionCutoff, SessionEngine } from "../session.js";
import { destroyIsolatedWorktree, ensureWorkspaceRepo, rmSafeSync } from "../workspace.js";
import type { DecisionResolver } from "./module.js";
import { CoreSessionEngine, DEFAULT_BASE_SYSTEM_PROMPT } from "./session.js";
import { createToolRegistry, type KernelToolDefinition } from "./tools.js";

function makeTempDir(prefix = "fp-core-session-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function chunksToStream(chunks: Iterable<Uint8Array>): ReadableStream<Uint8Array> {
  const list = [...chunks];
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of list) controller.enqueue(c);
      controller.close();
    },
  });
}

describe("CoreSessionEngine & SessionEngine (prefix freeze, compaction, retry, approval, steering, fork)", () => {
  it("freezes static prefix byte-identically across rule updates and readOnly toggles", async () => {
    const ws = makeTempDir("sess-ws-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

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
      modules: [createMemoryModule({ db, defaultWorkspacePath: ws, globalDataDir: ws })],
      llmFetch: async (_url, init) => {
        capturedRequests.push(JSON.parse(String(init.body)));
        return sseText("ok");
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
  });

  it("pauses on ask_user with a universal DecisionCard and compacts long histories", async () => {
    const ws = makeTempDir("sess-card-ws-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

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
        content: { text: `needle_${i} ${"x".repeat(400)}` },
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
        sseTools([
          {
            name: "ask_user",
            args: {
              title: "Choose approach",
              markdown: "Pick A or B",
              options: [{ id: "a", label: "Option A" }],
            },
          },
        ]),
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

  it("emits run.delta.reset on mid-stream TCP EOF retry and reducer clears stale partial text", async () => {
    const ws = makeTempDir("fp-reset-ws-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    await ensureWorkspaceRepo(ws);
    db.upsertTopic({
      id: "topic_r",
      title: "Reset Test",
      workspacePath: ws,
      createdAt: 1000,
      updatedAt: 1000,
    });
    db.upsertThread({
      id: "th_r",
      topicId: "topic_r",
      parentThreadId: null,
      title: "Main",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      createdAt: 1000,
      updatedAt: 1000,
    });

    const events: SseEvent[] = [];
    let calls = 0;
    const engine = new SessionEngine({
      db,
      baseUrl: "https://mock.local/v1",
      apiKey: "k",
      model: "m",
      retryBaseMs: 1,
      retryRandom: () => 0.5,
      onEvent: (ev) => events.push(ev),
      llmFetch: async () => {
        calls += 1;
        if (calls === 1) {
          const encode = createCompletionEncoder("m", "eof_1");
          let step = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (step === 0) {
                step = 1;
                controller.enqueue(encode({ content: "STALE_PARTIAL_" }));
                return;
              }
              controller.error(new Error("unexpected EOF"));
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return sseText("CLEAN_FINAL_REPLY");
      },
    });

    const res = await engine.runTurn({
      threadId: "th_r",
      workspacePath: ws,
      inputText: "hello",
      runId: "run_reset_1",
    });
    expect(res.run.status).toBe("completed");
    expect(res.replyText).toBe("CLEAN_FINAL_REPLY");

    // Confirm run.delta.reset sits between the stale partial delta and the clean retry delta
    const deltaEvents = events.filter(
      (e): e is Extract<SseEvent, { type: "run.delta" | "run.delta.reset" }> =>
        e.type === "run.delta" || e.type === "run.delta.reset",
    );
    const resetIdx = deltaEvents.findIndex((e) => e.type === "run.delta.reset");
    expect(resetIdx).toBeGreaterThan(0);
    expect(deltaEvents[resetIdx]).toEqual({
      type: "run.delta.reset",
      runId: "run_reset_1",
      threadId: "th_r",
    });
    const beforeResetText = deltaEvents
      .slice(0, resetIdx)
      .filter((e): e is Extract<SseEvent, { type: "run.delta" }> => e.type === "run.delta")
      .map((e) => e.text)
      .join("");
    const afterResetText = deltaEvents
      .slice(resetIdx + 1)
      .filter((e): e is Extract<SseEvent, { type: "run.delta" }> => e.type === "run.delta")
      .map((e) => e.text)
      .join("");
    expect(beforeResetText).toBe("STALE_PARTIAL_");
    expect(afterResetText).toBe("CLEAN_FINAL_REPLY");
    expect(
      events.some(
        (e) =>
          e.type === "run.upsert" && e.run.id === "run_reset_1" && e.run.status === "completed",
      ),
    ).toBe(true);
  });

  it("auto-compacts on context_overflow (including tool results) and recovers on retry", async () => {
    const ws = makeTempDir("fp-overflow-ws-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    await ensureWorkspaceRepo(ws);
    writeFileSync(path.join(ws, "spec.txt"), "LARGE_SPEC_CONTENT", "utf8");
    db.upsertTopic({
      id: "topic_o",
      title: "Overflow Test",
      workspacePath: ws,
      createdAt: 1000,
      updatedAt: 1000,
    });
    db.upsertThread({
      id: "th_o",
      topicId: "topic_o",
      parentThreadId: null,
      title: "Main",
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      createdAt: 1000,
      updatedAt: 1000,
    });

    let call = 0;
    const engine = new SessionEngine({
      db,
      baseUrl: "https://mock.local/v1",
      apiKey: "k",
      model: "m",
      llmFetch: async () => {
        call += 1;
        if (call === 1) {
          const encode = createCompletionEncoder("m", "o_1");
          return new Response(
            chunksToStream([
              encode({
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    type: "function",
                    function: { name: "read_project_file", arguments: '{"path":"spec.txt"}' },
                  },
                ],
              }),
              encode({}, "tool_calls"),
            ]),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (call === 2) {
          return Response.json(
            {
              error: {
                code: "context_length_exceeded",
                message: "maximum context length exceeded",
              },
            },
            { status: 400 },
          );
        }
        return sseText("RECOVERED_AFTER_COMPACT");
      },
    });

    const res = await engine.runTurn({
      threadId: "th_o",
      workspacePath: ws,
      inputText: "read and analyze",
    });
    expect(res.run.status).toBe("completed");
    expect(res.failureCode).toBeNull();
    expect(res.replyText).toBe("RECOVERED_AFTER_COMPACT");
    expect(call).toBe(3);

    const updatedThread = db.getThread("th_o");
    expect(updatedThread?.compactedSummary).toBeTruthy();
    expect(updatedThread?.compactedBeforeId).toBeGreaterThan(0);
  });

  it("keeps CoreSessionEngine business-agnostic, enforces topic policy ceiling, and runs tool approval gate", async () => {
    expect(DEFAULT_BASE_SYSTEM_PROMPT).not.toContain("RULES.md");

    const ws = makeTempDir("core-approval-ws-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const events: SseEvent[] = [];
    const executedArgs: Array<Record<string, unknown>> = [];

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
          return sseTools([{ name: "deploy_release", args: { tag: "v1.2.3" } }]);
        }
        return sseText("Deployment verified.");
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
  });

  it("supports in-flight message injection, concurrency semaphore, stale-writeback guard, fork, and standalone decisions", async () => {
    const ws = makeTempDir("core-features-ws-");
    writeFileSync(path.join(ws, "hello.txt"), "initial\n", "utf8");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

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
    onTestFinished(() => continueFirstLlm());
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
          return sseText("first draft");
        }
        return sseText("adjusted with steering");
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
    if (forkBody.thread.worktreePath) {
      const wtPath = forkBody.thread.worktreePath;
      onTestFinished(() => destroyIsolatedWorktree(wtPath));
    }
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
        return sseText("done");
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
        return sseText("late response");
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
  });

  it("AC-8: eventsource-parser handles CRLF, keepalive comments, and split chunks cleanly", async () => {
    const tmp = makeTempDir("mgb-core-sse-");
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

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
  });

  it("AC-11: first-class decisions table, GET /api/inbox, and POST /api/decisions/:id/resolve", async () => {
    const tmp = makeTempDir("mgb-core-inbox-");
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
    onTestFinished(() => inst.close());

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
  });

  it("AC-13: thread fork copies history and in-flight inject steers active runs", async () => {
    const tmp = makeTempDir("mgb-core-fork-inject-");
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
    onTestFinished(() => allowContinue());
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
    onTestFinished(() => inst.close());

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
  });
});

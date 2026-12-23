import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DecisionRecord, RunPolicy, SseEvent } from "../../shared/protocol.js";
import {
  createDecisionService,
  type DecisionContinueTurnParams,
  type DecisionServiceDeps,
} from "../core/decisions.js";
import { CoreSessionEngine } from "../core/session.js";
import { createToolRegistry } from "../core/tools.js";
import { openKernelDb } from "../db.js";
import { sseText, sseTools } from "../http/openai-stream-fixture.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { corePrimitiveTools } from "../tools/registry.js";
import type { ToolExecutionContext } from "../tools/types.js";
import { rmSafeSync } from "../workspace.js";
import { createSecretaryModule, GLOBAL_THREAD_ID } from "./module.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSafeSync(dir, true);
  }
});

function decisionFixture(
  db: ReturnType<typeof openKernelDb>,
  getEngine: () => CoreSessionEngine<ToolExecutionContext>,
  resolveDecision: DecisionServiceDeps["resolveDecision"],
  emit?: (e: SseEvent) => void,
  resume = true,
) {
  return createDecisionService({
    db,
    resolveDecision,
    ...(emit ? { emit } : {}),
    ...(resume
      ? {
          continueTurn: async ({ run, inputText, workspacePath }: DecisionContinueTurnParams) =>
            getEngine().runTurn({
              threadId: run.threadId,
              policy: run.policy,
              inputText,
              workspacePath,
            }),
        }
      : {}),
  }).settle;
}
describe("Secretary vertical business module", () => {
  it("blocks non-orchestrator threads via orchestratorOnly policy gate and schema filtering", async () => {
    const tmp = makeTempDir("mgb-sec-gate-");
    const db = openKernelDb(":memory:");
    try {
      let engine!: CoreSessionEngine<ToolExecutionContext>;
      const secModule = createSecretaryModule({
        db,
        getEngine: () => engine,
        settleDecision: decisionFixture(
          db,
          () => engine,
          (ctx) => registry.resolveDecision(ctx),
        ),
      });
      secModule.initDb?.();

      expect(db.getThread(GLOBAL_THREAD_ID)?.defaultPolicy.orchestrator).toBe(true);

      const registry = createToolRegistry<ToolExecutionContext>([
        ...corePrimitiveTools,
        ...(secModule.createTools?.() ?? []),
      ]);
      engine = new CoreSessionEngine<ToolExecutionContext>({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
      });

      const nonOrchNames = registry
        .getSortedDeclarations({ orchestrator: false })
        .map((d) => d.name);
      expect(nonOrchNames).not.toContain("list_projects");
      expect(nonOrchNames).not.toContain("dispatch_to_project");
      expect(nonOrchNames).not.toContain("list_inbox_decisions");
      expect(nonOrchNames).not.toContain("answer_decision_on_behalf");

      const orchNames = registry.getSortedDeclarations({ orchestrator: true }).map((d) => d.name);
      expect(orchNames).toContain("list_projects");
      expect(orchNames).toContain("dispatch_to_project");
      expect(orchNames).toContain("list_inbox_decisions");
      expect(orchNames).toContain("answer_decision_on_behalf");

      db.upsertThread({ id: "th_normal", title: "Normal Thread", defaultPolicy: {} });
      const normalCtx: ToolExecutionContext = {
        db,
        threadId: "th_normal",
        runId: "run_1",
        workspacePath: tmp,
        policy: {},
        signal: new AbortController().signal,
      };

      for (const toolName of [
        "list_projects",
        "dispatch_to_project",
        "list_inbox_decisions",
        "answer_decision_on_behalf",
      ]) {
        const res = await registry.execute(normalCtx, toolName, {
          topicId: "t1",
          prompt: "hi",
          decisionId: "d1",
          optionId: "approve",
        });
        expect(res.isError).toBe(true);
        expect(res.blockedCode).toBe("orchestrator_only");
      }
    } finally {
      db.close();
    }
  });

  it("lists projects and dispatches cross-project tasks while intersecting policy and stripping orchestrator", async () => {
    const tmp = makeTempDir("mgb-sec-dispatch-");
    const wsAlpha = path.join(tmp, "alpha");
    mkdirSync(wsAlpha, { recursive: true });
    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({
        id: "topic_alpha",
        title: "Alpha",
        workspacePath: wsAlpha,
        defaultPolicy: { network: false, maxTurns: 5 },
      });
      db.upsertThread({ id: "th_alpha_main", topicId: "topic_alpha", title: "Alpha Main" });

      const seenChildPolicies: RunPolicy[] = [];
      const events: SseEvent[] = [];
      let engine!: CoreSessionEngine<ToolExecutionContext>;
      const secModule = createSecretaryModule({
        db,
        getEngine: () => engine,
        settleDecision: decisionFixture(
          db,
          () => engine,
          (ctx) => registry.resolveDecision(ctx),
          (e) => events.push(e),
        ),
        emit: (e) => events.push(e),
      });
      secModule.initDb?.();

      const registry = createToolRegistry<ToolExecutionContext>([
        ...corePrimitiveTools,
        ...(secModule.createTools?.() ?? []),
      ]);

      engine = new CoreSessionEngine<ToolExecutionContext>({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
        llmFetch: async () => sseText("Alpha task done"),
      });

      const orchCtx: ToolExecutionContext = {
        db,
        threadId: GLOBAL_THREAD_ID,
        runId: "run_orch",
        workspacePath: tmp,
        policy: { orchestrator: true, maxTurns: 10, timeoutMs: 60_000 },
        signal: new AbortController().signal,
      };

      const listRes = await registry.execute(orchCtx, "list_projects", {});
      expect(listRes.isError).toBe(false);
      const listPayload = JSON.parse(listRes.content) as {
        projects: Array<{ topicId: string; title: string; threadCount: number }>;
      };
      expect(listPayload.projects).toHaveLength(1);
      expect(listPayload.projects[0]?.topicId).toBe("topic_alpha");
      expect(listPayload.projects[0]?.threadCount).toBe(1);

      const dispatchRes = await registry.execute(orchCtx, "dispatch_to_project", {
        topicId: "topic_alpha",
        title: "Audit Alpha",
        prompt: "Summarize alpha status",
        readOnly: true,
        maxTurns: 20, // must be tightened by topic.defaultPolicy.maxTurns = 5
      });
      expect(dispatchRes.isError).toBe(false);
      const dispatchPayload = JSON.parse(dispatchRes.content) as {
        topicId: string;
        threadId: string;
        status: string;
        effectivePolicy: RunPolicy;
        replyText: string;
      };
      expect(dispatchPayload.topicId).toBe("topic_alpha");
      expect(dispatchPayload.status).toBe("completed");
      expect(dispatchPayload.replyText).toBe("Alpha task done");
      expect(dispatchPayload.effectivePolicy.orchestrator).toBe(false);
      expect(dispatchPayload.effectivePolicy.readOnly).toBe(true);
      expect(dispatchPayload.effectivePolicy.network).toBe(false);
      expect(dispatchPayload.effectivePolicy.maxTurns).toBe(5);

      const createdChild = db.getThread(dispatchPayload.threadId);
      expect(createdChild?.topicId).toBe("topic_alpha");
      expect(createdChild?.parentThreadId).toBe(GLOBAL_THREAD_ID);
      expect(createdChild?.defaultPolicy.orchestrator).toBe(false);
      seenChildPolicies.push(dispatchPayload.effectivePolicy);
      expect(seenChildPolicies[0]?.orchestrator).toBe(false);
      expect(events.some((e) => e.type === "thread.upsert")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("lists inbox decisions and proxy-answers on behalf of user with answeredBy='secretary'", async () => {
    const tmp = makeTempDir("mgb-sec-proxy-");
    const wsBeta = path.join(tmp, "beta");
    mkdirSync(wsBeta, { recursive: true });
    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({ id: "topic_beta", title: "Beta", workspacePath: wsBeta });
      db.upsertThread({ id: "th_beta", topicId: "topic_beta", title: "Beta Main" });

      const events: SseEvent[] = [];
      let engine!: CoreSessionEngine<ToolExecutionContext>;
      const secModule = createSecretaryModule({
        db,
        getEngine: () => engine,
        settleDecision: decisionFixture(
          db,
          () => engine,
          (ctx) => registry.resolveDecision(ctx),
          (e) => events.push(e),
        ),
        emit: (e) => events.push(e),
      });
      secModule.initDb?.();

      const registry = createToolRegistry<ToolExecutionContext>([
        ...corePrimitiveTools,
        ...(secModule.createTools?.() ?? []),
      ]);

      let callCount = 0;
      engine = new CoreSessionEngine<ToolExecutionContext>({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
        llmFetch: async () => {
          callCount += 1;
          if (callCount === 1) {
            return sseTools([
              {
                name: "ask_user",
                args: {
                  title: "Choose deployment window",
                  markdown: "Pick morning or evening.",
                  options: [
                    { id: "morning", label: "Morning" },
                    { id: "evening", label: "Evening" },
                  ],
                },
              },
            ]);
          }
          return sseText("Scheduled for morning per secretary decision.");
        },
      });

      // Child thread pauses on ask_user decision
      const childTurn = await engine.runTurn({
        threadId: "th_beta",
        workspacePath: wsBeta,
        inputText: "Prepare deployment",
      });
      expect(childTurn.run.status).toBe("waiting_decision");
      const decisionId = childTurn.decisionCard?.id;
      expect(decisionId).toBeTruthy();

      const orchCtx: ToolExecutionContext = {
        db,
        threadId: GLOBAL_THREAD_ID,
        runId: "run_sec_1",
        workspacePath: tmp,
        policy: { orchestrator: true, readOnly: true },
        signal: new AbortController().signal,
      };

      // Denied when allowDelegation === false
      const deniedRes = await registry.execute(
        { ...orchCtx, policy: { orchestrator: true, allowDelegation: false } },
        "answer_decision_on_behalf",
        { decisionId, optionId: "morning" },
      );
      expect(deniedRes.isError).toBe(true);
      expect(deniedRes.blockedCode).toBe("delegation_denied_by_policy");

      // List inbox decisions sees the pending decision
      const inboxRes = await registry.execute(orchCtx, "list_inbox_decisions", {});
      expect(inboxRes.isError).toBe(false);
      const inboxPayload = JSON.parse(inboxRes.content) as {
        decisions: Array<{ id: string; topicId: string | null }>;
      };
      expect(inboxPayload.decisions.map((d) => d.id)).toContain(decisionId);

      // Secretary resolves the pending decision on the user's behalf
      const answerRes = await registry.execute(orchCtx, "answer_decision_on_behalf", {
        decisionId,
        optionId: "morning",
        text: "Owner prefers morning deploys.",
      });
      expect(answerRes.isError).toBe(false);
      const answerPayload = JSON.parse(answerRes.content) as {
        ok: boolean;
        status: string;
        answeredBy: string;
        continuedRunId: string | null;
        replyText: string | null;
      };
      expect(answerPayload.ok).toBe(true);
      expect(answerPayload.status).toBe("resolved");
      expect(answerPayload.answeredBy).toBe("secretary");
      expect(answerPayload.continuedRunId).toBeTruthy();
      expect(answerPayload.replyText).toBe("Scheduled for morning per secretary decision.");

      const persisted = db.getDecision(decisionId!) as DecisionRecord | null;
      expect(persisted?.status).toBe("resolved");
      expect(persisted?.resolution?.answeredBy).toBe("secretary");
      expect(persisted?.resolution?.optionId).toBe("morning");
      expect(persisted?.meta?.answeredBy).toBe("secretary");
      expect(events.some((e) => e.type === "decision.upsert")).toBe(true);

      // Pending inbox is now empty
      expect(db.listPendingDecisions()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("Chain B: secretary's local readOnly=true never contaminates dispatched writable project threads", async () => {
    const tmp = makeTempDir("mgb-sec-chain-b-");
    const wsGamma = path.join(tmp, "gamma");
    mkdirSync(wsGamma, { recursive: true });
    const db = openKernelDb(":memory:");
    try {
      db.upsertTopic({
        id: "topic_gamma",
        title: "Gamma",
        workspacePath: wsGamma,
        defaultPolicy: { writableGlobs: ["src/**"] },
      });

      let engine!: CoreSessionEngine<ToolExecutionContext>;
      const secModule = createSecretaryModule({
        db,
        getEngine: () => engine,
        settleDecision: decisionFixture(
          db,
          () => engine,
          (ctx) => registry.resolveDecision(ctx),
        ),
      });
      secModule.initDb?.();

      const globalThread = db.getThread(GLOBAL_THREAD_ID);
      expect(globalThread?.defaultPolicy).toEqual({ orchestrator: true, readOnly: true });

      const registry = createToolRegistry<ToolExecutionContext>([
        ...corePrimitiveTools,
        ...(secModule.createTools?.() ?? []),
      ]);

      let callNum = 0;
      engine = new CoreSessionEngine<ToolExecutionContext>({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "m",
        toolRegistry: registry,
        llmFetch: async () => {
          callNum += 1;
          if (callNum === 1) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "src/hello.ts", content: "export const hi = 1;\n" },
              },
            ]);
          }
          return sseText("Wrote src/hello.ts");
        },
      });

      // Secretary itself is still blocked from writing locally
      const secLocalWrite = await registry.execute(
        {
          db,
          threadId: GLOBAL_THREAD_ID,
          runId: "run_sec_local",
          workspacePath: tmp,
          policy: globalThread!.defaultPolicy,
          signal: new AbortController().signal,
        },
        "write_project_file",
        { path: "nope.txt", content: "blocked" },
      );
      expect(secLocalWrite.isError).toBe(true);
      expect(secLocalWrite.blockedCode).toBe("read_only_policy");

      // Dispatching from the readOnly secretary to writable topic_gamma must allow writing within topic writableGlobs
      const dispatched = await registry.execute(
        {
          db,
          threadId: GLOBAL_THREAD_ID,
          runId: "run_sec_dispatch",
          workspacePath: tmp,
          policy: globalThread!.defaultPolicy,
          signal: new AbortController().signal,
        },
        "dispatch_to_project",
        {
          topicId: "topic_gamma",
          prompt: "Create src/hello.ts",
        },
      );
      expect(dispatched.isError).toBe(false);
      const payload = JSON.parse(dispatched.content) as {
        status: string;
        effectivePolicy: RunPolicy;
        changedFiles: string[];
      };
      expect(payload.status).toBe("completed");
      expect(payload.effectivePolicy.readOnly).toBeUndefined();
      expect(payload.effectivePolicy.orchestrator).toBe(false);
      expect(payload.effectivePolicy.writableGlobs).toEqual(["src/**"]);
      expect(readFileSync(path.join(wsGamma, "src", "hello.ts"), "utf8")).toBe(
        "export const hi = 1;\n",
      );
    } finally {
      db.close();
    }
  });

  it("AC-12: orchestratorOnly secretary dispatch and proxy-answer record answeredBy='secretary'", async () => {
    const tmp = makeTempDir("mgb-sec-ac12-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "top_1", title: "Proj", workspacePath: ws });
    let engine!: CoreSessionEngine<ToolExecutionContext>;
    const sec = createSecretaryModule({
      db,
      getEngine: () => engine,
      settleDecision: decisionFixture(
        db,
        () => engine,
        (ctx) => reg.resolveDecision(ctx),
        undefined,
        false,
      ),
    });
    sec.initDb?.();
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
  });
});

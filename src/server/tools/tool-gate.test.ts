import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import { createTopicCapabilityRegistry, resolveWorkerPolicy } from "./tool-core.js";
import { createToolGate, extractToolGateDenialCode, wrapToolsWithGate } from "./tool-gate.js";

type GateableTool<TArgs = unknown> = {
  name: string;
  execute: (
    toolCallId: string,
    args: TArgs,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    details: unknown;
    isError?: boolean;
  }>;
};

import { ALL_TOOL_POLICY_VIEW as POLICY_VIEW } from "./registry.js";

const FULL_REGISTRY = createTopicCapabilityRegistry(
  (topicId) => (topicId === "topic-empty" ? [] : [...CAPABILITY_PACK_IDS]),
  POLICY_VIEW,
);

const riskOf = (toolName: string) => POLICY_VIEW.get(toolName)?.risk ?? "write";

function createMountedRegistry(topicId: string) {
  return createTopicCapabilityRegistry(
    (id) => (id === topicId ? [...CAPABILITY_PACK_IDS] : []),
    POLICY_VIEW,
  );
}

describe("tool-gate & capabilities role/plane invariants", () => {
  it("honors live revocation without expanding a turn's original grant on remount", () => {
    let mounted: readonly (typeof CAPABILITY_PACK_IDS)[number][] = ["project_fs"];
    const registry = createTopicCapabilityRegistry(() => mounted, POLICY_VIEW);
    const gate = createToolGate({
      ...resolveWorkerPolicy(POLICY_VIEW, mounted),
      runId: "run",
      threadId: "worker",
      topicId: "topic",
      capabilityRegistry: registry,
    });
    expect(gate.evaluate("read_project_file", "read", {}).allowed).toBe(true);
    mounted = ["project_exec"];
    for (const name of ["read_project_file", "run_project_script"]) {
      expect(gate.evaluate(name, riskOf(name), {})).toMatchObject({
        allowed: false,
        code: "capability_not_mounted",
      });
    }
  });

  it("reports denial codes for invalid role, topic, depth, scope and delegated writes", () => {
    function check(
      toolName: string,
      args: unknown,
      overrides: Partial<Parameters<typeof createToolGate>[0]> = {},
    ) {
      const gate = createToolGate({
        runId: "run",
        threadId: "worker",
        sessionKind: "coworker",
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
        ...overrides,
      });
      return gate.evaluate(toolName, riskOf(toolName), args);
    }
    const write = { path: "src/a.ts", content: "x" };
    const cases: Array<[string, unknown, Partial<Parameters<typeof createToolGate>[0]>, string]> = [
      ["write_project_file", write, { sessionKind: "secretary" }, "secretary_tool_forbidden"],
      ["dispatch_worker", { topicId: "topic-a" }, {}, "worker_control_tool_forbidden"],
      ["read_project_file", { topicId: "topic-b", path: "README.md" }, {}, "cross_topic_denied"],
      [
        "web_search",
        { query: "sqlite" },
        { actorTopicId: "topic-empty" },
        "capability_not_mounted",
      ],
      [
        "web_search",
        { query: "sqlite" },
        { sessionKind: "subagent", allowedPacks: ["project_exec"] },
        "capability_not_mounted",
      ],
      [
        "todo_write",
        { todos: [] },
        { sessionKind: "subagent", callerDepth: 2 },
        "coworker_only_tool_forbidden",
      ],
      [
        "spawn_subagent",
        { task: "sub" },
        { agentType: "worker", workflowRunId: "wf-123" },
        "workflow_nested_spawn_forbidden",
      ],
      [
        "edit_project_file",
        write,
        { agentType: "worker", sandboxMode: "readonly_shared" },
        "readonly_sandbox_write_forbidden",
      ],
      [
        "manage_schedule",
        { action: "create", topicId: "topic-a" },
        { sessionKind: "secretary", trustLevel: "delegated" },
        "delegated_trust_forbidden",
      ],
    ];
    for (const [tool, args, context, code] of cases)
      expect(check(tool, args, context), tool).toMatchObject({ allowed: false, code });
    for (const tool of ["spawn_subagent", "ask"]) {
      expect(check(tool, {}, { sessionKind: "subagent", callerDepth: 2 })).toMatchObject({
        allowed: false,
        code: "caller_depth_forbidden",
      });
    }
    for (const agentType of ["scout", "reviewer"] as const) {
      for (const tool of ["write_project_file", "spawn_subagent"])
        expect(check(tool, write, { agentType })).toMatchObject({
          allowed: false,
          code: "agent_type_tool_forbidden",
        });
    }
    expect(
      check(
        "manage_schedule",
        { action: "list" },
        { sessionKind: "secretary", trustLevel: "delegated" },
      ).allowed,
    ).toBe(true);
    const tester = { sessionKind: "subagent", agentType: "tester" } as const;
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("**/*.test.*");
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("scripts/verify/**");

    for (const allowedPath of [
      "src/state/receipt-read-seeding.test.ts",
      "src/server/tools/web-tools.test.ts",
      "src/governance/ask-relay-kernel.formal.test.ts",
      "scripts/verify/ensure-build.mjs",
      "tests/smoke.spec.ts",
    ]) {
      expect(
        check("write_project_file", { path: allowedPath, content: "export {};" }, tester).allowed,
      ).toBe(true);
    }

    for (const forbiddenPath of [
      "src/prod.ts",
      "src/runtime/web-capabilities.ts",
      "scripts/test-changed.mjs",
      "package.json",
    ]) {
      expect(
        check("edit_project_file", { path: forbiddenPath, oldText: "a", newText: "b" }, tester),
      ).toMatchObject({ allowed: false, code: "write_scope_forbidden" });
    }
  });

  it("deduplicates canonical JSON control mutations and exempts idempotentSessionState & rejected executions from budget", async () => {
    const gate = createToolGate({
      runId: "run-gate-1",
      threadId: "w-1",
      trustLevel: "delegated",
      sessionKind: "coworker",
      agentType: "general",
      actorTopicId: "topic-a",
      capabilityRegistry: FULL_REGISTRY,
      callerDepth: 1,
      maxDelegatedMutations: 2,
    });

    for (let i = 0; i < 4; i += 1) {
      const dec = gate.evaluate("todo_write", "control", {
        todos: [{ id: "t1", text: "step", status: "in_progress" }],
      });
      expect(dec.allowed).toBe(true);
      gate.recordSuccess("todo_write", "control", dec.idempotencyKey);
    }
    expect(gate.getRecordedMutationCount()).toBe(0);

    let executedCalls = 0;
    const askStub: GateableTool<{ a: number; b: string }> = {
      name: "ask",
      async execute(_id, args) {
        executedCalls += 1;
        if (args.a === 0) {
          return {
            content: [{ type: "text", text: "rejected" }],
            details: { accepted: false },
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: "ok" }],
          details: { accepted: true },
        };
      },
    };
    const [wrappedAsk] = wrapToolsWithGate([askStub], gate, riskOf);
    if (!wrappedAsk) throw new Error("missing wrappedAsk");

    const failedRes = await wrappedAsk.execute("c0", { a: 0, b: "retryable" });
    expect(failedRes.isError).toBe(true);
    expect(gate.getRecordedMutationCount()).toBe(0);

    const okRes = await wrappedAsk.execute("c1", { a: 1, b: "same" });
    expect(okRes.isError).toBeUndefined();
    expect(gate.getRecordedMutationCount()).toBe(1);

    const dupRes = await wrappedAsk.execute(
      "c2",
      JSON.parse('{"b":"same","a":1}') as { a: number; b: string },
    );
    expect(dupRes.isError).toBe(true);
    expect(extractToolGateDenialCode(dupRes)).toBe("duplicate_mutation_blocked");
    expect(executedCalls).toBe(2);
  });

  it("allows >32 legitimate run_project_script runs without consuming the 32 file-write mutation quota", async () => {
    const topicId = "topic-quota-decouple";
    const gate = createToolGate({
      runId: "run-script-decoupled",
      threadId: "worker-1",
      sessionKind: "coworker",
      trustLevel: "delegated",
      topicId,
      capabilityRegistry: createMountedRegistry(topicId),
      maxDelegatedMutations: 32,
    });

    let scriptExecCount = 0;
    let fileWriteCount = 0;

    const scriptTool: GateableTool<{ command: string; args?: string[] }> = {
      name: "run_project_script",
      async execute(_callId, args) {
        scriptExecCount += 1;
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, exitCode: 0, args }) }],
          details: { ok: true, exitCode: 0, stdout: "PASS\n", stderr: "" },
          isError: false,
        };
      },
    };

    const writeTool: GateableTool<{ path: string; content: string }> = {
      name: "write_project_file",
      async execute(_callId, args) {
        fileWriteCount += 1;
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, path: args.path }) }],
          details: { ok: true, path: args.path },
          isError: false,
        };
      },
    };

    const [gatedScript] = wrapToolsWithGate([scriptTool], gate, riskOf);
    const [gatedWrite] = wrapToolsWithGate([writeTool], gate, riskOf);
    if (!gatedScript || !gatedWrite) throw new Error("Expected wrapped tools");

    for (let i = 0; i < 40; i += 1) {
      const res = await gatedScript.execute(`call-script-${i}`, {
        command: "pnpm",
        args: i % 2 === 0 ? ["check"] : ["test:changed"],
      });
      expect(res.isError).toBe(false);
      expect(extractToolGateDenialCode(res)).toBeNull();
    }

    expect(scriptExecCount).toBe(40);
    expect(gate.getRecordedMutationCount()).toBe(0);

    for (let i = 0; i < 32; i += 1) {
      const res = await gatedWrite.execute(`call-write-${i}`, {
        path: `src/mod-${i}.ts`,
        content: `export const v = ${i};\n`,
      });
      expect(res.isError).toBe(false);
    }
    expect(fileWriteCount).toBe(32);
    expect(gate.getRecordedMutationCount()).toBe(32);

    const overWrite = await gatedWrite.execute("call-write-33", {
      path: "src/mod-33.ts",
      content: "export const v = 33;\n",
    });
    expect(overWrite.isError).toBe(true);
    expect(extractToolGateDenialCode(overWrite)).toBe("mutation_budget_exceeded");

    const postWriteVerify = await gatedScript.execute("call-script-after-writes", {
      command: "pnpm",
      args: ["test:changed"],
    });
    expect(postWriteVerify.isError).toBe(false);
    expect(scriptExecCount).toBe(41);
  });

  it("trips circuit breaker on consecutive identical (tool, args, outcomeFingerprint) errors, but resets on progress", async () => {
    const topicId = "topic-error-breaker";
    const gate = createToolGate({
      runId: "run-breaker-1",
      threadId: "worker-1",
      sessionKind: "coworker",
      trustLevel: "delegated",
      topicId,
      capabilityRegistry: createMountedRegistry(topicId),
      maxIdenticalErrorStreak: 3,
    });

    let currentStderr = "AssertionError: expected 1 to equal 2";
    let underlyingRuns = 0;

    const scriptTool: GateableTool<{ command: string; args?: string[] }> = {
      name: "run_project_script",
      async execute() {
        underlyingRuns += 1;
        const details = {
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: currentStderr,
          durationMs: 10 + underlyingRuns * 7,
          postExecTreeSha256: "a".repeat(64),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(details) }],
          details,
          isError: true,
        };
      },
    };

    const editTool: GateableTool<{ path: string; oldText: string; newText: string }> = {
      name: "edit_project_file",
      async execute(_callId, args) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, path: args.path }) }],
          details: { ok: true, path: args.path },
          isError: false,
        };
      },
    };

    const [gatedScript] = wrapToolsWithGate([scriptTool], gate, riskOf);
    const [gatedEdit] = wrapToolsWithGate([editTool], gate, riskOf);
    if (!gatedScript || !gatedEdit) throw new Error("Expected wrapped tools");

    for (let i = 1; i <= 3; i += 1) {
      const res = await gatedScript.execute(`fail-${i}`, {
        command: "pnpm",
        args: ["vitest", "run"],
      });
      expect(res.isError).toBe(true);
      expect(extractToolGateDenialCode(res)).toBeNull();
    }
    expect(underlyingRuns).toBe(3);

    const tripped = await gatedScript.execute("fail-4-tripped", {
      command: "pnpm",
      args: ["vitest", "run"],
    });
    expect(tripped.isError).toBe(true);
    expect(extractToolGateDenialCode(tripped)).toBe("repeated_identical_error_blocked");
    expect(underlyingRuns).toBe(3);

    const editRes = await gatedEdit.execute("fix-1", {
      path: "src/calc.ts",
      oldText: "return 1;",
      newText: "return 2;",
    });
    expect(editRes.isError).toBe(false);

    for (let i = 1; i <= 2; i += 1) {
      const res = await gatedScript.execute(`post-edit-fail-${i}`, {
        command: "pnpm",
        args: ["vitest", "run"],
      });
      expect(extractToolGateDenialCode(res)).toBeNull();
    }
    currentStderr = "AssertionError: expected 3 to equal 4 (different failure!)";
    const changedErrRes = await gatedScript.execute("post-edit-different-fp-3", {
      command: "pnpm",
      args: ["vitest", "run"],
    });
    expect(extractToolGateDenialCode(changedErrRes)).toBeNull();

    const afterProgressRes = await gatedScript.execute("post-edit-different-fp-4", {
      command: "pnpm",
      args: ["vitest", "run"],
    });
    expect(extractToolGateDenialCode(afterProgressRes)).toBeNull();
    expect(underlyingRuns).toBe(7);
  });
});

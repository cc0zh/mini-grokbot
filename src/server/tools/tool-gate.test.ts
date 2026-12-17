import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import { WORKFLOW_PRESETS } from "../workflow/workflow-presets.js";
import { createToolPolicyRegistryView, createTopicCapabilityRegistry } from "./tool-core.js";
import {
  computeToolErrorFingerprint,
  createToolGate,
  extractToolGateDenialCode,
  type GateableTool,
  RoleToolPolicy,
  wrapToolsWithGate,
} from "./tool-gate.js";

const POLICY_VIEW = createToolPolicyRegistryView([
  {
    id: "dispatch_worker",
    label: "dispatch",
    progressPhrase: "dispatch",
    risk: "control",
    controlPlaneGroup: "control",
    forbidInWorkflowNode: true,
  },
  {
    id: "manage_schedule",
    label: "schedule",
    progressPhrase: "schedule",
    risk: "control",
    controlPlaneGroup: "control",
    delegatedPolicy: "list_action_only",
    forbidInWorkflowNode: true,
  },
  {
    id: "read_project_file",
    label: "read",
    progressPhrase: "read",
    risk: "read",
    capabilityPack: "project_fs",
    fileAccess: "read",
    detailField: "path",
  },
  {
    id: "write_project_file",
    label: "write",
    progressPhrase: "write",
    risk: "write",
    capabilityPack: "project_fs",
    fileAccess: "write",
    detailField: "path",
    allowedAgentTypes: ["general", "worker", "tester"],
    writeScopeGatedForAgentTypes: ["tester"],
  },
  {
    id: "edit_project_file",
    label: "edit",
    progressPhrase: "edit",
    risk: "write",
    capabilityPack: "project_fs",
    fileAccess: "write",
    detailField: "path",
    allowedAgentTypes: ["general", "worker", "tester"],
    writeScopeGatedForAgentTypes: ["tester"],
  },
  {
    id: "run_project_script",
    label: "exec",
    progressPhrase: "exec",
    risk: "write",
    capabilityPack: "project_exec",
    scriptExecution: true,
    allowedAgentTypes: ["general", "worker", "tester"],
  },
  {
    id: "web_search",
    label: "web",
    progressPhrase: "web",
    risk: "read",
    capabilityPack: "web_search_fetch",
  },
  {
    id: "ask",
    label: "ask",
    progressPhrase: "ask",
    risk: "control",
    workerBuiltIn: true,
    maxCallerDepth: 1,
  },
  {
    id: "spawn_subagent",
    label: "spawn",
    progressPhrase: "spawn",
    risk: "control",
    workerBuiltIn: true,
    maxCallerDepth: 1,
    allowedAgentTypes: ["general", "worker"],
    forbidInWorkflowNode: true,
  },
  {
    id: "todo_write",
    label: "todo",
    progressPhrase: "todo",
    risk: "control",
    workerBuiltIn: true,
    coworkerOnly: true,
    idempotentSessionState: true,
    maxCallerDepth: 1,
  },
]);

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
  it("enforces plane separation, cross-topic denial, capability pack attenuation, and caller depth limits", () => {
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        toolName: "write_project_file",
        args: { path: "src/a.ts", content: "x" },
      }),
    ).toEqual({ allowed: false, code: "secretary_tool_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: "dispatch_worker",
        args: { topicId: "topic-a", prompt: "hi" },
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
      }),
    ).toEqual({ allowed: false, code: "worker_control_tool_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: "read_project_file",
        args: { topicId: "topic-b", path: "README.md" },
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
      }),
    ).toMatchObject({ allowed: false, code: "cross_topic_denied" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: "web_search",
        args: { query: "sqlite" },
        actorTopicId: "topic-empty",
        capabilityRegistry: FULL_REGISTRY,
      }),
    ).toMatchObject({ allowed: false, code: "capability_not_mounted" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        toolName: "web_search",
        args: { query: "sqlite" },
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
        allowedPacks: ["project_exec"],
      }),
    ).toMatchObject({ allowed: false, code: "capability_not_mounted" });

    for (const forbiddenAtDepth2 of ["spawn_subagent", "ask"]) {
      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "subagent",
          toolName: forbiddenAtDepth2,
          args: {},
          actorTopicId: "topic-a",
          capabilityRegistry: FULL_REGISTRY,
          callerDepth: 2,
        }),
      ).toMatchObject({ allowed: false, code: "caller_depth_forbidden" });
    }
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        toolName: "todo_write",
        args: { todos: [] },
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
        callerDepth: 2,
      }),
    ).toMatchObject({ allowed: false, code: "coworker_only_tool_forbidden" });
  });

  it("enforces scout/reviewer readonly isolation, tester writeScope, tdd-critic-loop alignment, workflow nested spawn block, and delegated trust limits", () => {
    for (const roRole of ["scout", "reviewer"] as const) {
      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          agentType: roRole,
          toolName: "write_project_file",
          args: { path: "src/a.ts", content: "x" },
          actorTopicId: "topic-a",
          capabilityRegistry: FULL_REGISTRY,
        }),
      ).toMatchObject({ allowed: false, code: "agent_type_tool_forbidden" });

      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          agentType: roRole,
          toolName: "spawn_subagent",
          args: { task: "nested" },
          actorTopicId: "topic-a",
          capabilityRegistry: FULL_REGISTRY,
        }),
      ).toMatchObject({ allowed: false, code: "agent_type_tool_forbidden" });
    }

    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("**/*.test.*");
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("scripts/verify/**");

    for (const allowedPath of [
      "src/state/receipt-read-seeding.test.ts",
      "src/runtime/web-capabilities.isolated.test.ts",
      "src/governance/ask-relay-kernel.formal.test.ts",
      "scripts/verify/cases/live-config.mjs",
      "tests/smoke.spec.ts",
    ]) {
      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "subagent",
          agentType: "tester",
          toolName: "write_project_file",
          args: { path: allowedPath, content: "export {};\n" },
          actorTopicId: "topic-a",
          capabilityRegistry: FULL_REGISTRY,
        }),
      ).toEqual({ allowed: true });
    }

    for (const forbiddenPath of [
      "src/prod.ts",
      "src/runtime/web-capabilities.ts",
      "scripts/audit-agents.mjs",
      "package.json",
    ]) {
      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "subagent",
          agentType: "tester",
          toolName: "edit_project_file",
          args: { path: forbiddenPath, oldText: "a", newText: "b" },
          actorTopicId: "topic-a",
          capabilityRegistry: FULL_REGISTRY,
        }),
      ).toMatchObject({ allowed: false, code: "write_scope_forbidden" });
    }

    const bp = WORKFLOW_PRESETS.build("tdd-critic-loop", {
      title: "TDD Co-located Unit Verification",
      prompt: "Add failing unit test then fix implementation",
      verifyCommand: "pnpm test:changed",
      capabilityPacks: [...CAPABILITY_PACK_IDS],
    });
    const writeTestsNode = bp.nodes.find((n) => n.nodeId === "write_tests");
    expect(writeTestsNode?.kind).toBe("task");
    if (writeTestsNode?.kind === "task") {
      expect(writeTestsNode.agentType).toBe("tester");
      expect(writeTestsNode.sandboxMode).toBe("cow_isolated");
      expect(writeTestsNode.writeScope).toEqual([...TESTER_DEFAULT_WRITE_SCOPE]);
    }

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        workflowRunId: "wf-123",
        toolName: "spawn_subagent",
        args: { task: "sub" },
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
      }),
    ).toMatchObject({ allowed: false, code: "workflow_nested_spawn_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        sandboxMode: "readonly_shared",
        toolName: "edit_project_file",
        args: { path: "src/a.ts", edits: [] },
        actorTopicId: "topic-a",
        capabilityRegistry: FULL_REGISTRY,
      }),
    ).toMatchObject({ allowed: false, code: "readonly_sandbox_write_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        trustLevel: "delegated",
        toolName: "manage_schedule",
        args: { action: "create", topicId: "topic-a" },
        policyView: POLICY_VIEW,
      }),
    ).toMatchObject({ allowed: false, code: "delegated_trust_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        trustLevel: "delegated",
        toolName: "manage_schedule",
        args: { action: "list" },
        policyView: POLICY_VIEW,
      }),
    ).toEqual({ allowed: true });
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

    const fpA = computeToolErrorFingerprint({
      details: { ok: false, exitCode: 1, stderr: "err-same", durationMs: 12 },
    });
    const fpB = computeToolErrorFingerprint({
      details: { ok: false, exitCode: 1, stderr: "err-same", durationMs: 985 },
    });
    expect(fpA).toBe(fpB);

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

import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { TESTER_DEFAULT_WRITE_SCOPE } from "../infra/agent-catalog.js";
import { WORKFLOW_PRESETS } from "../workflow/workflow-presets.js";
import { createTopicCapabilityRegistry } from "./capabilities.js";
import {
  computeToolErrorFingerprint,
  createToolGate,
  extractToolGateDenialCode,
  type GateableTool,
  RoleToolPolicy,
  type ToolRisk,
  wrapToolsWithGate,
} from "./tool-gate.js";
import { createToolPolicyRegistryView } from "./tool-spec.js";

const GATE_POLICY_VIEW = createToolPolicyRegistryView([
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
]);

function riskFromCatalog(toolName: string): ToolRisk {
  return GATE_POLICY_VIEW.get(toolName)?.risk ?? "write";
}

function createMountedRegistry(topicId: string) {
  return createTopicCapabilityRegistry(
    (id) => (id === topicId ? [...CAPABILITY_PACK_IDS] : []),
    GATE_POLICY_VIEW,
  );
}

describe("tester writeScope & tdd-critic-loop co-located test alignment", () => {
  const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS], GATE_POLICY_VIEW);

  it("allows tester role to write co-located src/**/*.test.ts and scripts/verify/** while blocking production src/**/*.ts", () => {
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("**/*.test.*");
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("scripts/verify/**");

    for (const allowedPath of [
      "src/state/receipt-read-seeding.test.ts",
      "src/runtime/web-capabilities.isolated.test.ts",
      "src/governance/ask-relay-kernel.formal.test.ts",
      "scripts/verify/cases/live-config.mjs",
      "tests/smoke.spec.ts",
    ]) {
      const dec = RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        agentType: "tester",
        toolName: "write_project_file",
        args: { path: allowedPath, content: "export {};\n" },
        actorTopicId: "topic-1",
        capabilityRegistry: registry,
      });
      expect(dec).toEqual({ allowed: true });
    }

    for (const forbiddenPath of [
      "src/state/receipt-read-seeding.ts",
      "src/runtime/web-capabilities.ts",
      "scripts/audit-agents.mjs",
      "package.json",
    ]) {
      const dec = RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        agentType: "tester",
        toolName: "edit_project_file",
        args: { path: forbiddenPath, oldText: "a", newText: "b" },
        actorTopicId: "topic-1",
        capabilityRegistry: registry,
      });
      expect(dec.allowed).toBe(false);
      if (!dec.allowed) {
        expect(dec.code).toBe("write_scope_forbidden");
      }
    }
  });

  it("propagates aligned TESTER_DEFAULT_WRITE_SCOPE into tdd-critic-loop write_tests task node", () => {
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
  });
});

describe("ToolGate script quota decoupling & identical-error circuit breaker", () => {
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
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, exitCode: 0, args }),
            },
          ],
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
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, path: args.path }),
            },
          ],
          details: { ok: true, path: args.path },
          isError: false,
        };
      },
    };

    const [gatedScript] = wrapToolsWithGate([scriptTool], gate, riskFromCatalog);
    const [gatedWrite] = wrapToolsWithGate([writeTool], gate, riskFromCatalog);
    if (!gatedScript || !gatedWrite) {
      throw new Error("Expected wrapped tools");
    }

    // Run 40 consecutive test/check script invocations (> 32 file-write budget)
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

    // Real file writes still consume the 32 file-write budget and block on the 33rd write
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

    // Even after the 32 file-write quota is exhausted, running verification scripts remains allowed!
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
      async execute(_callId, _args) {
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

    const editTool: GateableTool<{
      path: string;
      oldText: string;
      newText: string;
    }> = {
      name: "edit_project_file",
      async execute(_callId, args) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, path: args.path }),
            },
          ],
          details: { ok: true, path: args.path },
          isError: false,
        };
      },
    };

    const [gatedScript] = wrapToolsWithGate([scriptTool], gate, riskFromCatalog);
    const [gatedEdit] = wrapToolsWithGate([editTool], gate, riskFromCatalog);
    if (!gatedScript || !gatedEdit) {
      throw new Error("Expected wrapped tools");
    }

    // Ignore volatile durationMs when computing error outcome fingerprint
    const fpA = computeToolErrorFingerprint({
      details: { ok: false, exitCode: 1, stderr: "err-same", durationMs: 12 },
    });
    const fpB = computeToolErrorFingerprint({
      details: { ok: false, exitCode: 1, stderr: "err-same", durationMs: 985 },
    });
    expect(fpA).toBe(fpB);

    // 3 identical failing runs with identical command+args+error fingerprint build the streak
    for (let i = 1; i <= 3; i += 1) {
      const res = await gatedScript.execute(`fail-${i}`, {
        command: "pnpm",
        args: ["vitest", "run"],
      });
      expect(res.isError).toBe(true);
      expect(extractToolGateDenialCode(res)).toBeNull();
    }
    expect(underlyingRuns).toBe(3);

    // 4th identical invocation without any intervening progress is circuit-broken by ToolGate
    const tripped = await gatedScript.execute("fail-4-tripped", {
      command: "pnpm",
      args: ["vitest", "run"],
    });
    expect(tripped.isError).toBe(true);
    expect(extractToolGateDenialCode(tripped)).toBe("repeated_identical_error_blocked");
    expect(underlyingRuns).toBe(3);

    // Intervening successful file edit resets the no-progress error streak
    const editRes = await gatedEdit.execute("fix-1", {
      path: "src/calc.ts",
      oldText: "return 1;",
      newText: "return 2;",
    });
    expect(editRes.isError).toBe(false);

    // Now re-running the same test command is permitted; if error fingerprint changes, streak resets to 1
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

    // Because error fingerprint changed on attempt 3, attempt 4 is NOT tripped yet (streak is only 1)
    const afterProgressRes = await gatedScript.execute("post-edit-different-fp-4", {
      command: "pnpm",
      args: ["vitest", "run"],
    });
    expect(extractToolGateDenialCode(afterProgressRes)).toBeNull();
    expect(underlyingRuns).toBe(7);
  });
});

import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS, TESTER_DEFAULT_WRITE_SCOPE } from "../contracts/index.js";
import { createTopicCapabilityRegistry } from "./capabilities.js";
import { RoleToolPolicy } from "./tool-gate.js";
import { WORKFLOW_PRESETS } from "./workflow-presets.js";

describe("tester writeScope & tdd-critic-loop co-located test alignment", () => {
  const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);

  it("allows tester role to write co-located src/**/*.test.ts and scripts/verify/** while blocking production src/**/*.ts", () => {
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("**/*.test.*");
    expect(TESTER_DEFAULT_WRITE_SCOPE).toContain("scripts/verify/**");

    for (const allowedPath of [
      "src/state/receipt-read-seeding.test.ts",
      "src/runtime/web-capabilities.isolated.test.ts",
      "scripts/verify/formal/ask-relay.formal.ts",
      "scripts/verify/cases/daily-crud.mjs",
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
      "scripts/arch-check.mjs",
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

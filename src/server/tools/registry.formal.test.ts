import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  type AgentType,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
  type SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import { AGENT_TYPE_IDS } from "../infra/agent-catalog.js";
import { type PbtRng, runProperty } from "../infra/pbt-test-fixture.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "./registry.js";
import { createTopicCapabilityRegistry, defineToolSet } from "./tool-core.js";
import { createToolGate } from "./tool-gate.js";

const IS_FORMAL_FULL = process.env.FORMAL_FULL === "1";

// Independent approval of catalog order and role access. Each tool is reviewed once.
const EXPECTED_CATALOG = [
  ["create_topic", "control"],
  ["dispatch_worker", "control"],
  ["dispatch_workflow", "control"],
  ["cancel_workflow", "control"],
  ["resume_workflow", "control"],
  ["steer_worker", "control"],
  ["stop_worker", "control"],
  ["dismiss_coworker", "control"],
  ["get_worker_receipt", "control"],
  ["session_stats", "control"],
  ["session_activity", "control"],
  ["session_read", "control"],
  ["conversation_search", "shared"],
  ["conversation_read", "shared"],
  ["working_state", "control"],
  ["inspect_receipt", "shared"],
  ["reply_worker_ask", "control"],
  ["manage_schedule", "control"],
  ["list_topics", "control"],
  ["memory_search", "shared"],
  ["memory_read", "worker"],
  ["memory_rule_write", "worker"],
  ["web_search", "worker"],
  ["web_fetch", "worker"],
  ["list_project_files", "worker"],
  ["read_project_file", "worker"],
  ["write_project_file", "worker"],
  ["edit_project_file", "worker"],
  ["grep_project_files", "worker"],
  ["find_project_files", "worker"],
  ["run_project_script", "worker"],
  ["run_code", "worker"],
  ["ask", "worker"],
  ["spawn_subagent", "worker"],
  ["activate_skill", "worker"],
  ["todo_write", "worker"],
] as const;

function pickSubset<T>(rng: PbtRng, items: readonly T[]): T[] {
  return items.filter(() => rng() > 0.5);
}

describe("runtime/tools/registry completeness, prompt sync, readonly guard & I4 invariants", () => {
  it("separates memory access by role and shares thread-bound paging but reserves ledger mutation for the secretary", () => {
    const secretary = ALL_TOOL_POLICY_VIEW.secretaryToolSet;
    expect(secretary.has("memory_search")).toBe(true);
    expect(secretary.has("memory_read")).toBe(false);
    expect(secretary.has("memory_upsert")).toBe(false);
    const registry = createTopicCapabilityRegistry(() => ["topic_memory"], ALL_TOOL_POLICY_VIEW);
    const coworkerTools = registry.resolveAllowedWorkerTools("topic", {
      sessionKind: "coworker",
      callerDepth: 1,
      agentType: "general",
    });
    const subagentTools = registry.resolveAllowedWorkerTools("topic", {
      sessionKind: "subagent",
      callerDepth: 2,
      agentType: "general",
    });
    expect(secretary.has("working_state")).toBe(true);
    expect(coworkerTools).not.toContain("working_state");
    expect(subagentTools).not.toContain("working_state");
    expect(coworkerTools).toContain("memory_search");
    expect(coworkerTools).toContain("memory_read");
    expect(coworkerTools).toContain("memory_rule_write");
    expect(coworkerTools).not.toContain("memory_upsert");
    expect(subagentTools).not.toContain("memory_rule_write");
    for (const id of ["conversation_read", "conversation_search"]) {
      expect(secretary.has(id)).toBe(true);
      expect(coworkerTools).toContain(id);
      expect(subagentTools).toContain(id);
    }
  });

  it("rejects duplicate registrations before a second definition can mask the first", () => {
    const [first] = ALL_DEFINED_TOOLS;
    assert(first);
    expect(() => defineToolSet([first, first])).toThrow(/Duplicate tool registration/);
  });

  it("preserves the approved catalog order, role boundaries and retired tool absence", () => {
    const policy = ALL_TOOL_POLICY_VIEW;
    expect(ALL_DEFINED_TOOLS.map((tool) => tool.descriptor.id)).toEqual(
      EXPECTED_CATALOG.map(([id]) => id),
    );
    expect(policy.allToolIds).toEqual(EXPECTED_CATALOG.map(([id]) => id));
    expect(policy.secretaryToolIds).toEqual(
      EXPECTED_CATALOG.filter(([, role]) => role !== "worker").map(([id]) => id),
    );
    expect(policy.secretaryControlToolIds).toEqual(
      EXPECTED_CATALOG.filter(([, role]) => role === "control").map(([id]) => id),
    );
    expect(policy.workerToolIds).toEqual(
      EXPECTED_CATALOG.filter(([, role]) => role !== "control").map(([id]) => id),
    );

    // Retired tools must never reappear
    for (const retired of ["memory_upsert", "update_task_progress"]) {
      expect(
        createTopicCapabilityRegistry(
          () => CAPABILITY_PACK_IDS,
          ALL_TOOL_POLICY_VIEW,
        ).resolveAllowedWorkerTools("topic", { sessionKind: "coworker" }),
      ).not.toContain(retired);
      expect(ALL_TOOL_POLICY_VIEW.get(retired)).toBeUndefined();
      expect(ALL_TOOL_POLICY_VIEW.workerToolSet.has(retired)).toBe(false);
      expect(ALL_TOOL_POLICY_VIEW.secretaryToolSet.has(retired)).toBe(false);
    }

    // Every DefinedTool must carry a valid object JSON Schema
    for (const tool of ALL_DEFINED_TOOLS) {
      expect(tool.descriptor.id.length).toBeGreaterThan(0);
      expect(tool.descriptor.label.length).toBeGreaterThan(0);
      expect(tool.description.length).toBeGreaterThan(0);
      const params = tool.parameters as { type?: string };
      expect(params.type).toBe("object");
    }
  });

  it("enforces readonly role write prohibition across all production tools, including cow_isolated", () => {
    const fullRegistry = createTopicCapabilityRegistry(
      () => [...CAPABILITY_PACK_IDS],
      ALL_TOOL_POLICY_VIEW,
    );

    for (const roRole of ["scout", "reviewer"] as const) {
      const advertised = new Set(
        fullRegistry.resolveAllowedWorkerTools("topic-ro", {
          sessionKind: "coworker",
          agentType: roRole,
          sandboxMode: "cow_isolated",
          callerDepth: 1,
        }),
      );

      for (const desc of ALL_TOOL_POLICY_VIEW.descriptors) {
        const isWriteOrMutatingRoleTool =
          desc.risk === "write" ||
          desc.fileAccess === "write" ||
          desc.scriptExecution === true ||
          desc.id === "spawn_subagent" ||
          desc.id === "memory_rule_write";

        if (isWriteOrMutatingRoleTool) {
          expect(
            advertised.has(desc.id),
            `Readonly role ${roRole} must never advertise write/spawn tool ${desc.id}`,
          ).toBe(false);

          const decision = createToolGate({
            runId: "ro",
            threadId: "worker",
            sessionKind: "coworker",
            agentType: roRole,
            actorTopicId: "topic-ro",
            capabilityRegistry: fullRegistry,
            sandboxMode: "cow_isolated",
            callerDepth: 1,
          }).evaluate(desc.id, desc.risk, {
            path: "src/index.ts",
            content: "x",
            command: "node",
            summary: "rule",
          });
          expect(decision.allowed, `ToolGate must block ${roRole} from executing ${desc.id}`).toBe(
            false,
          );
        }
      }
    }
  });

  it("i4-production-registry-monotonic-attenuation", async () => {
    interface Sample {
      readonly idx: number;
      readonly evalDepth: number;
      readonly packs: CapabilityPackId[];
      readonly sandboxMode: SnapshotSandboxMode;
      readonly agentType: AgentType;
      readonly sessionKind: "coworker" | "subagent";
      readonly inWorkflow: boolean;
    }

    await runProperty<Sample>(
      "i4-production-registry-monotonic-attenuation",
      IS_FORMAL_FULL ? 64 : 24,
      (rng, idx) => ({
        idx,
        evalDepth: idx % 3,
        packs: pickSubset(rng, [...CAPABILITY_PACK_IDS]),
        sandboxMode: rng() < 0.5 ? "readonly_shared" : "cow_isolated",
        agentType: AGENT_TYPE_IDS[idx % AGENT_TYPE_IDS.length] ?? "general",
        sessionKind: rng() < 0.5 ? "coworker" : "subagent",
        inWorkflow: rng() < 0.35,
      }),
      (s) => {
        const topicId = `topic-reg-i4-${s.idx}`;
        const registry = createTopicCapabilityRegistry(
          () => [...CAPABILITY_PACK_IDS],
          ALL_TOOL_POLICY_VIEW,
        );
        const packSet = new Set(s.packs);
        const workflowRunId = s.inWorkflow ? "wf-node-1" : null;
        const resolved = new Set(
          registry.resolveAllowedWorkerTools(topicId, {
            sessionKind: s.sessionKind,
            agentType: s.agentType,
            callerDepth: s.evalDepth,
            allowedPacks: s.packs,
            sandboxMode: s.sandboxMode,
            workflowRunId,
          }),
        );

        const gate = createToolGate({
          runId: `run-${s.idx}`,
          threadId: `thr-${s.idx}`,
          sessionKind: s.sessionKind,
          agentType: s.agentType,
          topicId,
          capabilityRegistry: registry,
          callerDepth: s.evalDepth,
          allowedPacks: s.packs,
          sandboxMode: s.sandboxMode,
          workflowRunId,
        });

        for (const toolId of ALL_TOOL_POLICY_VIEW.workerToolIds) {
          const meta = ALL_TOOL_POLICY_VIEW.get(toolId);
          assert(meta, `missing descriptor for ${toolId}`);
          const coworkerOk = meta.coworkerOnly !== true || s.sessionKind === "coworker";
          const depthOk = ALL_TOOL_POLICY_VIEW.isAllowedAtDepth(toolId, s.evalDepth);
          const packOk = meta.capabilityPack === undefined || packSet.has(meta.capabilityPack);
          const roOk = !(s.sandboxMode === "readonly_shared" && meta.risk === "write");
          const wfOk = !(workflowRunId && meta.forbidInWorkflowNode === true);
          const roleOk =
            meta.allowedAgentTypes === undefined || meta.allowedAgentTypes.includes(s.agentType);
          const expected = coworkerOk && depthOk && packOk && roOk && wfOk && roleOk;

          assert.equal(
            resolved.has(toolId),
            expected,
            `advertising mismatch on ${toolId} (role=${s.agentType}, kind=${s.sessionKind}, depth=${s.evalDepth}, mode=${s.sandboxMode}, wf=${s.inWorkflow})`,
          );

          // Use a test path so tester's default path writeScope doesn't mask role/depth checks
          const safeArgs = { topicId, path: "src/sample.test.ts" };
          const gateDec = gate.evaluate(toolId, meta.risk, safeArgs);
          assert.equal(gateDec.allowed, expected, `ToolGate mismatch on ${toolId}`);
        }
      },
      function* (s) {
        if (s.packs.length > 0) yield { ...s, packs: s.packs.slice(1) };
      },
    );
  });
});

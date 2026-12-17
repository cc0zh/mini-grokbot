import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type AgentType,
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
  type SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import { AGENT_TYPE_IDS } from "../infra/agent-catalog.js";
import { type PbtRng, runProperty } from "../infra/pbt-test-fixture.js";
import { SECRETARY_SYSTEM_PROMPT } from "../session/desk-context.js";
import { createTopicCapabilityRegistry } from "./capabilities.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "./registry.js";
import { createToolGate, RoleToolPolicy } from "./tool-gate.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const EXPECTED_32_TOOL_IDS = [
  "create_topic",
  "dispatch_worker",
  "dispatch_workflow",
  "cancel_workflow",
  "resume_workflow",
  "steer_worker",
  "stop_worker",
  "dismiss_coworker",
  "get_worker_receipt",
  "session_stats",
  "session_activity",
  "session_read",
  "inspect_receipt",
  "reply_worker_ask",
  "manage_schedule",
  "list_topics",
  "memory_search",
  "memory_read",
  "memory_rule_write",
  "web_search",
  "web_fetch",
  "list_project_files",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "grep_project_files",
  "find_project_files",
  "run_project_script",
  "ask",
  "spawn_subagent",
  "activate_skill",
  "todo_write",
] as const;

const EXPECTED_17_SECRETARY_TOOLS = [
  "create_topic",
  "dispatch_worker",
  "dispatch_workflow",
  "cancel_workflow",
  "resume_workflow",
  "steer_worker",
  "stop_worker",
  "dismiss_coworker",
  "get_worker_receipt",
  "session_stats",
  "session_activity",
  "session_read",
  "inspect_receipt",
  "reply_worker_ask",
  "manage_schedule",
  "list_topics",
  "memory_search",
] as const;

function pickSubset<T>(rng: PbtRng, items: readonly T[]): T[] {
  return items.filter(() => rng() > 0.5);
}

describe("runtime/tools/registry completeness, prompt sync, readonly guard, I4 & anti-funnel locks", () => {
  it("1. locks exact 32 tool definitions, 17 secretary tools, retired tool absence, and 1:1 SECRETARY_SYSTEM_PROMPT sync", () => {
    expect(ALL_DEFINED_TOOLS).toHaveLength(32);
    expect([...ALL_TOOL_POLICY_VIEW.allToolIds]).toEqual([...EXPECTED_32_TOOL_IDS]);
    expect(new Set(ALL_TOOL_POLICY_VIEW.allToolIds).size).toBe(32);
    expect([...ALL_TOOL_POLICY_VIEW.secretaryToolIds]).toEqual([...EXPECTED_17_SECRETARY_TOOLS]);
    expect(ALL_TOOL_POLICY_VIEW.secretaryControlToolIds).toHaveLength(15);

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

    // SECRETARY_SYSTEM_PROMPT tool list must match ALL_TOOL_POLICY_VIEW.secretaryToolIds 1:1
    const promptLineMatch = /你仅能使用以下控制面工具：([^。]+)。/.exec(SECRETARY_SYSTEM_PROMPT);
    expect(promptLineMatch).not.toBeNull();
    const promptTools = (promptLineMatch?.[1] ?? "").split("、").map((s) => s.trim());
    expect(promptTools).toEqual([...ALL_TOOL_POLICY_VIEW.secretaryToolIds]);
  });

  it("2. enforces strict readonly role write prohibition across all 32 production tools (even in cow_isolated sandbox)", () => {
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

          const decision = RoleToolPolicy.evaluate({
            sessionKind: "coworker",
            agentType: roRole,
            toolName: desc.id,
            args: { path: "src/index.ts", content: "x", command: "node", summary: "rule" },
            actorTopicId: "topic-ro",
            capabilityRegistry: fullRegistry,
            sandboxMode: "cow_isolated",
            callerDepth: 1,
          });
          expect(
            decision.allowed,
            `RoleToolPolicy must block ${roRole} from executing ${desc.id}`,
          ).toBe(false);
        }
      }
    }
  });

  it("3. i4-production-registry-monotonic-attenuation", async () => {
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
          const policyDec = RoleToolPolicy.evaluate({
            sessionKind: s.sessionKind,
            agentType: s.agentType,
            toolName: toolId,
            args: safeArgs,
            actorTopicId: topicId,
            capabilityRegistry: registry,
            callerDepth: s.evalDepth,
            allowedPacks: s.packs,
            sandboxMode: s.sandboxMode,
            workflowRunId,
          });
          assert.equal(policyDec.allowed, expected, `RoleToolPolicy mismatch on ${toolId}`);

          const gateDec = gate.evaluate(toolId, meta.risk, safeArgs);
          assert.equal(gateDec.allowed, expected, `ToolGate mismatch on ${toolId}`);
        }
      },
      function* (s) {
        if (s.packs.length > 0) yield { ...s, packs: s.packs.slice(1) };
      },
    );
  });

  it("4. enforces static anti-funnel lock: registry.ts has only 2 allowed importers and at most 6 suites are reached indirectly per tool", async () => {
    const testChangedHref = new URL("../../../scripts/test-changed.mjs", import.meta.url).href;
    const mod = (await import(testChangedHref)) as {
      buildRepoImportGraph: (opts: { rootDir: string; useCache: boolean }) => {
        reverseDeps: Map<string, Set<string>>;
      };
      planAffectedVerification: (
        files: readonly string[],
        opts: { rootDir: string; graph: unknown },
      ) => { vitestFiles: readonly string[] };
    };

    const graph = mod.buildRepoImportGraph({ rootDir: REPO_ROOT, useCache: false });
    const registryImporters = [
      ...(graph.reverseDeps.get("src/server/tools/registry.ts") ?? []),
    ].sort();
    expect(registryImporters).toEqual([
      "src/server/http/service.ts",
      "src/server/tools/registry.formal.test.ts",
    ]);

    const toolsDir = path.join(REPO_ROOT, "src", "server", "tools");
    const expectedSingleToolFiles = EXPECTED_32_TOOL_IDS.map(
      (id) => `${id.replaceAll("_", "-")}.ts`,
    ).sort();
    const dirEntries = new Set(readdirSync(toolsDir));
    const singleToolFiles = expectedSingleToolFiles.filter((f) => dirEntries.has(f));
    expect(singleToolFiles).toHaveLength(32);

    for (const fileName of singleToolFiles) {
      const rel = `src/server/tools/${fileName}`;
      const plan = mod.planAffectedVerification([rel], { rootDir: REPO_ROOT, graph });
      // A real consumer is useful coverage. Keep transitive fan-out bounded and
      // make sure the incremental runner cannot quietly drop the real tests.
      const direct = [...(graph.reverseDeps.get(rel) ?? [])].filter((f) => f.endsWith(".test.ts"));
      expect(plan.vitestFiles).toEqual(
        expect.arrayContaining([
          ...direct,
          "src/server/tools/registry.formal.test.ts",
          "src/server/http/service.test.ts",
        ]),
      );
      const indirect = plan.vitestFiles.filter((f) => !direct.includes(f));
      expect(indirect.length, `${rel} -> ${indirect.join(", ")}`).toBeLessThanOrEqual(6);
    }
  });
});

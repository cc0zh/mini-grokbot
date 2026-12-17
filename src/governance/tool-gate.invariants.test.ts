import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../contracts/agent-primitives.js";
import { createToolPolicyRegistryView } from "../contracts/tool-spec.js";
import { createTopicCapabilityRegistry } from "./capabilities.js";
import {
  createToolGate,
  extractToolGateDenialCode,
  type GateableTool,
  RoleToolPolicy,
  wrapToolsWithGate,
} from "./tool-gate.js";

describe("governance/tool-gate & capabilities role/plane invariants", () => {
  const policyView = createToolPolicyRegistryView([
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
  const fullRegistry = createTopicCapabilityRegistry(
    (topicId) => (topicId === "topic-empty" ? [] : [...CAPABILITY_PACK_IDS]),
    policyView,
  );

  it("enforces plane separation, cross-topic denial, capability pack attenuation, and caller depth limits", () => {
    // Secretary cannot execute worker tools
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        toolName: "write_project_file",
        args: { path: "src/a.ts", content: "x" },
      }),
    ).toEqual({ allowed: false, code: "secretary_tool_forbidden" });

    // Worker cannot execute secretary control tools
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: "dispatch_worker",
        args: { topicId: "topic-a", prompt: "hi" },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
      }),
    ).toEqual({ allowed: false, code: "worker_control_tool_forbidden" });

    // Cross-topic denial
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: "read_project_file",
        args: { topicId: "topic-b", path: "README.md" },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
      }),
    ).toMatchObject({ allowed: false, code: "cross_topic_denied" });

    // Unmounted capability pack & subagent allowedPacks attenuation
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: "web_search",
        args: { query: "sqlite" },
        actorTopicId: "topic-empty",
        capabilityRegistry: fullRegistry,
      }),
    ).toMatchObject({ allowed: false, code: "capability_not_mounted" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        toolName: "web_search",
        args: { query: "sqlite" },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
        allowedPacks: ["project_exec"],
      }),
    ).toMatchObject({ allowed: false, code: "capability_not_mounted" });

    // Depth=2 subagent cannot spawn nested subagents or call ask/todo_write
    for (const forbiddenAtDepth2 of ["spawn_subagent", "ask"]) {
      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "subagent",
          toolName: forbiddenAtDepth2,
          args: {},
          actorTopicId: "topic-a",
          capabilityRegistry: fullRegistry,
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
        capabilityRegistry: fullRegistry,
        callerDepth: 2,
      }),
    ).toMatchObject({ allowed: false, code: "coworker_only_tool_forbidden" });
  });

  it("enforces scout/reviewer readonly isolation, tester writeScope, workflow nested spawn block, and delegated trust limits", () => {
    for (const roRole of ["scout", "reviewer"] as const) {
      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          agentType: roRole,
          toolName: "write_project_file",
          args: { path: "src/a.ts", content: "x" },
          actorTopicId: "topic-a",
          capabilityRegistry: fullRegistry,
        }),
      ).toMatchObject({ allowed: false, code: "agent_type_tool_forbidden" });

      expect(
        RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          agentType: roRole,
          toolName: "spawn_subagent",
          args: { task: "nested" },
          actorTopicId: "topic-a",
          capabilityRegistry: fullRegistry,
        }),
      ).toMatchObject({ allowed: false, code: "agent_type_tool_forbidden" });
    }

    // Tester writeScope blocks implementation files and allows test files
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "tester",
        toolName: "write_project_file",
        args: { path: "src/prod.ts", content: "export const x = 1;" },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
      }),
    ).toMatchObject({ allowed: false, code: "write_scope_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "tester",
        toolName: "write_project_file",
        args: { path: "src/prod.test.ts", content: "export {};" },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
      }),
    ).toEqual({ allowed: true });

    // Workflow node run blocks nested spawn_subagent and start_workflow
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        workflowRunId: "wf-123",
        toolName: "spawn_subagent",
        args: { task: "sub" },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
      }),
    ).toMatchObject({ allowed: false, code: "workflow_nested_spawn_forbidden" });

    // Readonly shared sandbox blocks write tools
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        sandboxMode: "readonly_shared",
        toolName: "edit_project_file",
        args: { path: "src/a.ts", edits: [] },
        actorTopicId: "topic-a",
        capabilityRegistry: fullRegistry,
      }),
    ).toMatchObject({ allowed: false, code: "readonly_sandbox_write_forbidden" });

    // Delegated trust blocks non-list schedule mutations and global memory writes
    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        trustLevel: "delegated",
        toolName: "manage_schedule",
        args: { action: "create", topicId: "topic-a" },
        policyView,
      }),
    ).toMatchObject({ allowed: false, code: "delegated_trust_forbidden" });

    expect(
      RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        trustLevel: "delegated",
        toolName: "manage_schedule",
        args: { action: "list" },
        policyView,
      }),
    ).toEqual({ allowed: true });
  });

  it("deduplicates canonical JSON control mutations, exempts idempotentSessionState & rejected executions from budget", async () => {
    const gate = createToolGate({
      runId: "run-gate-1",
      threadId: "w-1",
      trustLevel: "delegated",
      sessionKind: "coworker",
      agentType: "general",
      actorTopicId: "topic-a",
      capabilityRegistry: fullRegistry,
      callerDepth: 1,
      maxDelegatedMutations: 2,
    });

    // Repeated todo_write never consumes delegated mutation budget or triggers duplicate_mutation_blocked
    for (let i = 0; i < 4; i += 1) {
      const dec = gate.evaluate("todo_write", "control", {
        todos: [{ id: "t1", text: "step", status: "in_progress" }],
      });
      expect(dec.allowed).toBe(true);
      gate.recordSuccess("todo_write", "control", dec.idempotencyKey);
    }
    expect(gate.getRecordedMutationCount()).toBe(0);

    // Canonical JSON key-order independence on control tool dedup
    let executedCalls = 0;
    const askTool: GateableTool<{ a: number; b: string }> = {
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
    const [wrappedAsk] = wrapToolsWithGate(
      [askTool],
      gate,
      (name) => policyView.get(name)?.risk ?? "read",
    );

    if (!wrappedAsk) throw new Error("missing wrappedAsk");
    // Rejected execution does NOT record success or consume budget
    const failedRes = await wrappedAsk.execute("c0", { a: 0, b: "retryable" });
    expect(failedRes.isError).toBe(true);
    expect(gate.getRecordedMutationCount()).toBe(0);

    // Accepted execution consumes 1 slot; reordered keys with identical semantics hit duplicate_mutation_blocked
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
});

import {
  type CapabilityPackId,
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  type WorkflowBlueprint,
  type WorkflowEdge,
  type WorkflowForkBranch,
  type WorkflowNode,
  type WorkflowPresetBuildArgs,
  type WorkflowPresetId,
  type WorkflowVerifyGatePredicate,
  workflowPresetIdSchema,
} from "../contracts/index.js";

function clampNodeTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replaceAll("\0", "").trim();
  const chars = [...cleaned];
  if (chars.length < 2) return fallback;
  return chars.slice(0, 16).join("");
}

function clampBlueprintTitle(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replaceAll("\0", "").trim();
  const chars = [...cleaned];
  if (chars.length === 0) return fallback;
  return chars.slice(0, 80).join("");
}

function resolveBounceLimit(maxBounces: number | undefined, fallback = 3): number {
  if (maxBounces === undefined || !Number.isInteger(maxBounces)) return fallback;
  return Math.min(MAX_LOOP_BOUNCES, Math.max(1, maxBounces));
}

function resolveVerifyGatePredicate(verifyCommand?: string): WorkflowVerifyGatePredicate {
  const trimmed = verifyCommand?.trim();
  if (trimmed && trimmed.length > 0) {
    return { kind: "script_exit_zero", command: trimmed };
  }
  return { kind: "receipt_status" };
}

function normalizeBranchLabels(
  branches: readonly string[] | undefined,
  defaults: readonly string[],
): string[] {
  const source = branches && branches.length >= 2 ? branches : defaults;
  return source
    .slice(0, MAX_FORK_BRANCHES)
    .map((item, idx) => clampNodeTitle(item, `分支${idx + 1}`));
}

function optionalPacks(
  packs?: readonly CapabilityPackId[],
): { capabilityPacks: CapabilityPackId[] } | Record<string, never> {
  return packs && packs.length > 0 ? { capabilityPacks: [...packs] } : {};
}

function buildArenaCompareBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "多方案并行实测赛马");
  const goal = args.prompt?.trim() || "请独立实现并验证当前任务需求。";
  const labels = normalizeBranchLabels(args.branches, ["方案一", "方案二"]);
  const gate = resolveVerifyGatePredicate(args.verifyCommand);
  const packs = optionalPacks(args.capabilityPacks);

  const nodes: WorkflowNode[] = [
    {
      kind: "task",
      nodeId: "prepare",
      title: "方案拆解",
      promptTemplate: `只读审阅当前工作区并明确各赛马分支的共同约束与验收标准：\n${goal}`,
      sandboxMode: "readonly_shared",
      ...packs,
    },
  ];
  const edges: WorkflowEdge[] = [];
  const forkBranches: WorkflowForkBranch[] = [];

  for (let i = 0; i < labels.length; i += 1) {
    const num = i + 1;
    const branchKey = `branch_${num}`;
    const label = labels[i] as string;
    const implId = `impl_${branchKey}`;
    const verifyId = `verify_${branchKey}`;

    forkBranches.push({
      branchKey,
      label,
      targetNodeId: implId,
      promptOverride: `你正在执行并行赛马分支「${label}」。请在独立沙箱中完成实现并运行实证验证：\n${goal}`,
    });
    nodes.push(
      {
        kind: "task",
        nodeId: implId,
        title: clampNodeTitle(label, `方案${num}`),
        promptTemplate: `在隔离沙箱内完成「${label}」方案实现并验证结果：\n${goal}`,
        sandboxMode: "cow_isolated",
        ...packs,
      },
      {
        kind: "verify_gate",
        nodeId: verifyId,
        title: clampNodeTitle(`验证${label}`, `验证${num}`),
        gate,
        onFail: "escalate",
      },
    );
    edges.push(
      {
        kind: "next",
        edgeId: `edge_${implId}_to_${verifyId}`,
        fromNodeId: implId,
        toNodeId: verifyId,
      },
      {
        kind: "next",
        edgeId: `edge_${verifyId}_to_join`,
        fromNodeId: verifyId,
        toNodeId: "join_arena",
      },
    );
  }

  nodes.push({
    kind: "join",
    nodeId: "join_arena",
    title: "实证对比裁决",
    joinMode: "human_compare_pick",
    waitPolicy: "all_settled",
  });
  edges.unshift({
    kind: "fork",
    edgeId: "edge_fork_arena",
    fromNodeId: "prepare",
    branches: forkBranches,
  });

  return {
    id: "arena-compare",
    title,
    entryNodeId: "prepare",
    nodes,
    edges,
  };
}

function buildTddCriticLoopBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "测试先行与挑刺闭环");
  const goal = args.prompt?.trim() || "请先编写可复现的失败测试，再实现并通过复核。";
  const maxBounces = resolveBounceLimit(args.maxBounces, 3);
  const gate = resolveVerifyGatePredicate(args.verifyCommand);
  const packs = optionalPacks(args.capabilityPacks);

  return {
    id: "tdd-critic-loop",
    title,
    entryNodeId: "write_tests",
    nodes: [
      {
        kind: "task",
        nodeId: "write_tests",
        title: "先写测试与约束",
        promptTemplate: `以严格评审与测试作者视角，先编写覆盖目标需求与边界条件的测试或验收用例：\n${goal}`,
        sandboxMode: "cow_isolated",
        sessionSlot: "critic",
        ...packs,
      },
      {
        kind: "task",
        nodeId: "implement",
        title: "编写功能实现",
        promptTemplate: `根据已建立的测试与验收要求完成最小清晰实现，并确保全部测试通过：\n${goal}`,
        sandboxMode: "cow_isolated",
        ...packs,
      },
      {
        kind: "verify_gate",
        nodeId: "verify_tests",
        title: "测试实证门禁",
        gate,
        onFail: "loop",
      },
      {
        kind: "task",
        nodeId: "critic_review",
        title: "同人只读复核",
        promptTemplate: `以同一审查上下文只读复核实现改动、测试真实性与潜在回归问题：\n${goal}`,
        sandboxMode: "readonly_shared",
        sessionSlot: "critic",
        ...packs,
      },
      {
        kind: "join",
        nodeId: "join_review",
        title: "人工验收晋升",
        joinMode: "single_review_promote",
        waitPolicy: "all_settled",
      },
    ],
    edges: [
      {
        kind: "next",
        edgeId: "edge_tests_to_impl",
        fromNodeId: "write_tests",
        toNodeId: "implement",
      },
      {
        kind: "next",
        edgeId: "edge_impl_to_verify",
        fromNodeId: "implement",
        toNodeId: "verify_tests",
      },
      {
        kind: "loop",
        edgeId: "edge_verify_bounce",
        fromNodeId: "verify_tests",
        toNodeId: "implement",
        maxBounces,
        onCondition: "gate_failed",
      },
      {
        kind: "next",
        edgeId: "edge_verify_to_review",
        fromNodeId: "verify_tests",
        toNodeId: "critic_review",
      },
      {
        kind: "loop",
        edgeId: "edge_review_bounce",
        fromNodeId: "critic_review",
        toNodeId: "implement",
        maxBounces,
        onCondition: "review_rejected",
      },
      {
        kind: "next",
        edgeId: "edge_review_to_join",
        fromNodeId: "critic_review",
        toNodeId: "join_review",
      },
    ],
  };
}

function buildParallelResearchBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "多路并行调研汇总");
  const goal = args.prompt?.trim() || "请并行调研多个子议题并汇总成带溯源的报告。";
  const labels = normalizeBranchLabels(args.branches, ["子题调研一", "子题调研二"]);
  const packs = optionalPacks(args.capabilityPacks);
  const researchPacks: CapabilityPackId[] =
    args.capabilityPacks && !args.capabilityPacks.includes("web_search_fetch")
      ? [...args.capabilityPacks]
      : ["web_search_fetch"];

  const nodes: WorkflowNode[] = [
    {
      kind: "task",
      nodeId: "scope_research",
      title: "拆解调研子题",
      promptTemplate: `明确各并行子议题的检索范围与引用要求：\n${goal}`,
      sandboxMode: "readonly_shared",
      ...packs,
    },
  ];
  const edges: WorkflowEdge[] = [];
  const forkBranches: WorkflowForkBranch[] = [];

  for (let i = 0; i < labels.length; i += 1) {
    const num = i + 1;
    const branchKey = `research_${num}`;
    const label = labels[i] as string;
    const nodeId = `collect_${branchKey}`;

    forkBranches.push({
      branchKey,
      label,
      targetNodeId: nodeId,
      promptOverride: `仅针对子议题「${label}」开展只读联网检索与事实核验，保留来源链接：\n${goal}`,
    });
    nodes.push({
      kind: "task",
      nodeId,
      title: clampNodeTitle(label, `调研${num}`),
      promptTemplate: `只读检索子议题「${label}」并输出带来源的要点摘要：\n${goal}`,
      sandboxMode: "readonly_shared",
      capabilityPacks: researchPacks,
    });
    edges.push({
      kind: "next",
      edgeId: `edge_${nodeId}_to_join`,
      fromNodeId: nodeId,
      toNodeId: "join_research",
    });
  }

  nodes.push(
    {
      kind: "join",
      nodeId: "join_research",
      title: "汇流调研存根",
      joinMode: "auto_disjoint_merge",
      waitPolicy: "all_settled",
    },
    {
      kind: "task",
      nodeId: "synthesize",
      title: "汇总成文",
      promptTemplate: `综合各并行调研分支的实证材料与出处，撰写完整结构化报告：\n${goal}`,
      sandboxMode: "cow_isolated",
      ...packs,
    },
  );
  edges.unshift({
    kind: "fork",
    edgeId: "edge_fork_research",
    fromNodeId: "scope_research",
    branches: forkBranches,
  });
  edges.push({
    kind: "next",
    edgeId: "edge_join_to_synthesize",
    fromNodeId: "join_research",
    toNodeId: "synthesize",
  });

  return {
    id: "parallel-research",
    title,
    entryNodeId: "scope_research",
    nodes,
    edges,
  };
}

function buildShadowSelfHealBlueprint(args: WorkflowPresetBuildArgs = {}): WorkflowBlueprint {
  const title = clampBlueprintTitle(args.title, "后台静默影子自愈");
  const goal = args.prompt?.trim() || "请在隔离沙箱中复现并尝试修复问题，仅在实测通过后提交审查。";
  const gate = resolveVerifyGatePredicate(args.verifyCommand);
  const packs = optionalPacks(args.capabilityPacks);

  return {
    id: "shadow-self-heal",
    title,
    entryNodeId: "shadow_fix",
    nodes: [
      {
        kind: "task",
        nodeId: "shadow_fix",
        title: "影子复现试修",
        promptTemplate: `在隔离沙箱内定位根因并做最小化修复，严禁改动无关文件：\n${goal}`,
        sandboxMode: "cow_isolated",
        ...packs,
      },
      {
        kind: "verify_gate",
        nodeId: "verify_heal",
        title: "实测验证门禁",
        gate,
        onFail: "silent_drop",
      },
      {
        kind: "join",
        nodeId: "join_heal",
        title: "静默过滤推送",
        joinMode: "silent_drop_if_unverified",
        waitPolicy: "all_settled",
      },
    ],
    edges: [
      {
        kind: "next",
        edgeId: "edge_fix_to_verify",
        fromNodeId: "shadow_fix",
        toNodeId: "verify_heal",
      },
      {
        kind: "next",
        edgeId: "edge_verify_to_join",
        fromNodeId: "verify_heal",
        toNodeId: "join_heal",
      },
    ],
  };
}

const PRESET_BUILDERS: Readonly<
  Record<WorkflowPresetId, (args?: WorkflowPresetBuildArgs) => WorkflowBlueprint>
> = Object.freeze({
  "arena-compare": buildArenaCompareBlueprint,
  "tdd-critic-loop": buildTddCriticLoopBlueprint,
  "parallel-research": buildParallelResearchBlueprint,
  "shadow-self-heal": buildShadowSelfHealBlueprint,
});

function buildPresetBlueprint(
  presetId: WorkflowPresetId,
  args?: WorkflowPresetBuildArgs,
): WorkflowBlueprint {
  return PRESET_BUILDERS[presetId](args);
}

export const WORKFLOW_PRESETS = Object.freeze({
  "arena-compare": buildArenaCompareBlueprint,
  "tdd-critic-loop": buildTddCriticLoopBlueprint,
  "parallel-research": buildParallelResearchBlueprint,
  "shadow-self-heal": buildShadowSelfHealBlueprint,
  build: buildPresetBlueprint,
  ids: workflowPresetIdSchema.options,
});

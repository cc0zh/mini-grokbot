import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type CapabilityPackId,
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  TESTER_DEFAULT_WRITE_SCOPE,
  type WorkflowBlueprint,
  type WorkflowBuiltinPresetId,
  type WorkflowEdge,
  type WorkflowForkBranch,
  type WorkflowNode,
  type WorkflowPresetBuildArgs,
  type WorkflowPresetId,
  type WorkflowPresetSource,
  type WorkflowValidationError,
  type WorkflowVerifyGatePredicate,
  workflowBlueprintSchema,
  workflowBuiltinPresetIdSchema,
  workflowPresetIdSchema,
} from "../contracts/index.js";
import { WorkflowKernel } from "./workflow-kernel.js";
import { parseDeclarativeWorkflowDocument, substituteBlueprintArgs } from "./workflow-yaml.js";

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
      agentType: "scout",
      promptTemplate:
        "只读审阅当前工作区根目录并输出统一的根目录文件路径与测试接口契约。" +
        "严禁编写任何实现代码，严禁诱导下游分支创建 branchA/、branchB/ 等隔离子目录（所有分支均已在各自独立沙箱根目录运行）：\n" +
        goal,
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
      promptOverride:
        `你正在执行并行赛马分支「${label}」（位于独立拷贝沙箱根目录）。请严格按上游统一契约直接在沙箱根目录实现并运行实证验证（禁止创建分支子目录）：\n` +
        goal,
    });
    nodes.push(
      {
        kind: "task",
        nodeId: implId,
        title: clampNodeTitle(label, `方案${num}`),
        agentType: "worker",
        promptTemplate:
          `直接在当前隔离沙箱根目录内完成「${label}」方案实现并验证结果（禁止新建分支子目录）：\n` +
          goal,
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
    autoPromoteOnVerify: false,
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
    autoPromoteOnVerify: false,
    nodes: [
      {
        kind: "task",
        nodeId: "write_tests",
        title: "先写测试与约束",
        agentType: "tester",
        writeScope: [...TESTER_DEFAULT_WRITE_SCOPE],
        promptTemplate: `以严格评审与测试作者视角，仅在测试目录/测试文件内先编写覆盖目标需求与边界条件的测试或验收用例：\n${goal}`,
        sandboxMode: "cow_isolated",
        sessionSlot: "critic",
        ...packs,
      },
      {
        kind: "task",
        nodeId: "implement",
        title: "编写功能实现",
        agentType: "worker",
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
        agentType: "reviewer",
        promptTemplate: `以同一审查上下文只读复核实现改动、测试真实性与潜在回归问题：\n${goal}\n\n[强制裁决格式] 回复末尾必须单独一行输出严格封闭标签 <verdict>PASS</verdict>（仅在完全通过时）或 <verdict>REJECT</verdict>（存在缺陷或未充分验证时）。缺失或非法标签将被按 Fail-Closed 规则判为 REJECT 打回。`,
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
      agentType: "scout",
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
      agentType: "scout",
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
      agentType: "worker",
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
    autoPromoteOnVerify: false,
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
    autoPromoteOnVerify: false,
    nodes: [
      {
        kind: "task",
        nodeId: "shadow_fix",
        title: "影子复现试修",
        agentType: "worker",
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
  Record<WorkflowBuiltinPresetId, (args?: WorkflowPresetBuildArgs) => WorkflowBlueprint>
> = Object.freeze({
  "arena-compare": buildArenaCompareBlueprint,
  "tdd-critic-loop": buildTddCriticLoopBlueprint,
  "parallel-research": buildParallelResearchBlueprint,
  "shadow-self-heal": buildShadowSelfHealBlueprint,
});

function buildPresetBlueprint(
  presetId: WorkflowBuiltinPresetId,
  args?: WorkflowPresetBuildArgs,
): WorkflowBlueprint {
  return PRESET_BUILDERS[presetId](args);
}

const WORKFLOW_FILE_EXTS = [".yaml", ".yml", ".json"] as const;

function resolveGlobalWorkflowsDir(overrideDir?: string | null, env = process.env): string {
  const custom = overrideDir?.trim() || env.DESK_GLOBAL_WORKFLOWS_DIR?.trim();
  return custom || path.join(os.homedir(), ".grokbot", "workflows");
}

function findPresetFileInDir(dir: string | null, presetId: string): string | null {
  if (!dir || !existsSync(dir)) return null;
  for (const ext of WORKFLOW_FILE_EXTS) {
    const candidate = path.join(dir, `${presetId}${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export type ResolvedWorkflowPresetResult =
  | {
      readonly ok: true;
      readonly presetId: WorkflowPresetId;
      readonly presetSource: WorkflowPresetSource;
      readonly blueprint: WorkflowBlueprint;
    }
  | {
      readonly ok: false;
      readonly code: "preset_not_found" | "invalid_blueprint";
      readonly errors: readonly WorkflowValidationError[];
    };

function loadAndValidateExternalFile(params: {
  filePath: string;
  presetId: WorkflowPresetId;
  presetSource: "project" | "global";
  mergedArgs: Readonly<Record<string, unknown>>;
  titleOverride?: string | undefined;
  topicCapabilityPacks?: readonly CapabilityPackId[] | undefined;
}): ResolvedWorkflowPresetResult {
  let parsedDoc: unknown;
  try {
    const rawText = readFileSync(params.filePath, "utf8");
    parsedDoc = parseDeclarativeWorkflowDocument(rawText);
  } catch (error) {
    return {
      ok: false,
      code: "invalid_blueprint",
      errors: [
        {
          code: "invalid_blueprint_syntax",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }

  const substituted = substituteBlueprintArgs(parsedDoc, params.mergedArgs);
  const candidateObj =
    substituted && typeof substituted === "object" && !Array.isArray(substituted)
      ? {
          id: params.presetId,
          ...(substituted as Record<string, unknown>),
          ...(params.titleOverride ? { title: params.titleOverride } : {}),
        }
      : substituted;

  const schemaRes = workflowBlueprintSchema.safeParse(candidateObj);
  if (!schemaRes.success) {
    return {
      ok: false,
      code: "invalid_blueprint",
      errors: schemaRes.error.issues.map((iss) => ({
        code: "invalid_blueprint_syntax" as const,
        message: `${iss.path.join(".") || "blueprint"}: ${iss.message}`,
      })),
    };
  }

  const dagCheck = WorkflowKernel.validateBlueprint(schemaRes.data, params.topicCapabilityPacks);
  if (!dagCheck.ok) {
    return { ok: false, code: "invalid_blueprint", errors: dagCheck.errors };
  }
  return {
    ok: true,
    presetId: params.presetId,
    presetSource: params.presetSource,
    blueprint: schemaRes.data,
  };
}

export function resolveWorkflowPreset(input: {
  readonly presetId: string;
  readonly workspacePath?: string | null;
  readonly globalWorkflowsDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly presetArgs?: WorkflowPresetBuildArgs;
  readonly topicCapabilityPacks?: readonly CapabilityPackId[];
}): ResolvedWorkflowPresetResult {
  const idCheck = workflowPresetIdSchema.safeParse(input.presetId);
  if (!idCheck.success) {
    return {
      ok: false,
      code: "preset_not_found",
      errors: [
        { code: "invalid_blueprint_syntax", message: `Invalid presetId "${input.presetId}".` },
      ],
    };
  }
  const presetId = idCheck.data;
  const mergedArgs: Record<string, unknown> = {
    ...(input.args ?? {}),
    ...(input.presetArgs?.title ? { title: input.presetArgs.title } : {}),
    ...(input.presetArgs?.prompt ? { prompt: input.presetArgs.prompt } : {}),
    ...(input.presetArgs?.verifyCommand ? { verifyCommand: input.presetArgs.verifyCommand } : {}),
    ...(input.presetArgs?.maxBounces !== undefined
      ? { maxBounces: input.presetArgs.maxBounces }
      : {}),
  };

  const projectDir = input.workspacePath
    ? path.join(input.workspacePath, ".grokbot", "workflows")
    : null;
  const projectFile = findPresetFileInDir(projectDir, presetId);
  if (projectFile) {
    return loadAndValidateExternalFile({
      filePath: projectFile,
      presetId,
      presetSource: "project",
      mergedArgs,
      titleOverride: input.presetArgs?.title,
      topicCapabilityPacks: input.topicCapabilityPacks,
    });
  }

  const globalDir = resolveGlobalWorkflowsDir(input.globalWorkflowsDir, input.env);
  const globalFile = findPresetFileInDir(globalDir, presetId);
  if (globalFile) {
    return loadAndValidateExternalFile({
      filePath: globalFile,
      presetId,
      presetSource: "global",
      mergedArgs,
      titleOverride: input.presetArgs?.title,
      topicCapabilityPacks: input.topicCapabilityPacks,
    });
  }

  const builtinCheck = workflowBuiltinPresetIdSchema.safeParse(presetId);
  if (builtinCheck.success) {
    const blueprint = buildPresetBlueprint(builtinCheck.data, input.presetArgs);
    const dagCheck = WorkflowKernel.validateBlueprint(blueprint, input.topicCapabilityPacks);
    if (!dagCheck.ok) {
      return { ok: false, code: "invalid_blueprint", errors: dagCheck.errors };
    }
    return {
      ok: true,
      presetId,
      presetSource: "builtin",
      blueprint,
    };
  }

  return {
    ok: false,
    code: "preset_not_found",
    errors: [
      {
        code: "invalid_blueprint_syntax",
        message: `Workflow preset "${presetId}" not found in project (.grokbot/workflows), global (~/.grokbot/workflows), or builtin presets.`,
      },
    ],
  };
}

export function listAvailableWorkflowPresetIds(options?: {
  readonly workspacePath?: string | null;
  readonly globalWorkflowsDir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Array<{ presetId: WorkflowPresetId; presetSource: WorkflowPresetSource }> {
  const seen = new Map<WorkflowPresetId, WorkflowPresetSource>();
  const scanDir = (dir: string | null, source: "project" | "global") => {
    if (!dir || !existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      const ext = WORKFLOW_FILE_EXTS.find((e) => entry.endsWith(e));
      if (!ext) continue;
      const slug = entry.slice(0, -ext.length);
      const parsed = workflowPresetIdSchema.safeParse(slug);
      if (parsed.success && !seen.has(parsed.data)) {
        seen.set(parsed.data, source);
      }
    }
  };
  scanDir(
    options?.workspacePath ? path.join(options.workspacePath, ".grokbot", "workflows") : null,
    "project",
  );
  scanDir(resolveGlobalWorkflowsDir(options?.globalWorkflowsDir, options?.env), "global");
  for (const id of workflowBuiltinPresetIdSchema.options) {
    if (!seen.has(id)) seen.set(id, "builtin");
  }
  return [...seen.entries()].map(([presetId, presetSource]) => ({ presetId, presetSource }));
}

export type CriticVerdictReason =
  | "explicit_pass"
  | "explicit_reject"
  | "missing_tag"
  | "invalid_value"
  | "conflicting_tags";

const VERDICT_TAG_RE = /<verdict>([\s\S]*?)<\/verdict>/g;

export function parseCriticVerdict(rawText: string): {
  readonly verdict: "PASS" | "REJECT";
  readonly reason: CriticVerdictReason;
} {
  if (!rawText) return { verdict: "REJECT", reason: "missing_tag" };
  const values: string[] = [];
  VERDICT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null = VERDICT_TAG_RE.exec(rawText);
  while (match) {
    values.push((match[1] ?? "").trim());
    match = VERDICT_TAG_RE.exec(rawText);
  }
  if (values.length === 0) {
    return { verdict: "REJECT", reason: "missing_tag" };
  }
  for (const v of values) {
    if (v !== "PASS" && v !== "REJECT") {
      return { verdict: "REJECT", reason: "invalid_value" };
    }
  }
  const hasPass = values.includes("PASS");
  const hasReject = values.includes("REJECT");
  if (hasPass && hasReject) {
    return { verdict: "REJECT", reason: "conflicting_tags" };
  }
  return hasPass
    ? { verdict: "PASS", reason: "explicit_pass" }
    : { verdict: "REJECT", reason: "explicit_reject" };
}

export const WORKFLOW_PRESETS = Object.freeze({
  "arena-compare": buildArenaCompareBlueprint,
  "tdd-critic-loop": buildTddCriticLoopBlueprint,
  "parallel-research": buildParallelResearchBlueprint,
  "shadow-self-heal": buildShadowSelfHealBlueprint,
  build: buildPresetBlueprint,
  resolve: resolveWorkflowPreset,
  listAvailable: listAvailableWorkflowPresetIds,
  parseCriticVerdict,
  ids: workflowBuiltinPresetIdSchema.options,
});

import {
  type ContextPeerSession,
  type ContextSegment,
  type ContextSegmentDetail,
  type DeskContextTelemetry,
  deskContextTelemetrySchema,
} from "../../shared/http.js";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import type { Message } from "../../shared/session-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { CAPABILITY_PACK_CATALOG } from "../infra/agent-catalog.js";
import { DEFAULT_CONTEXT_WINDOW } from "../infra/model-config.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { type CompactionBudget, resolveCompactionBudget } from "../session/context-footprint.js";
import {
  assemblePromptEnvelope,
  PromptSegments,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "../session/session-prompts.js";
import type {
  CollectedSessionContextData,
  RawDispatcherContextData,
  RawSessionContextData,
  RawWorkerContextData,
} from "../session/session-types.js";
import { ptcCatalog } from "../tools/ptc/tool-sdk.js";
import type { TopicCapabilityRegistry } from "../tools/tool-core.js";
import { type DefinedTool, getToolSchemaMeta } from "../tools/tool-core.js";

function resolveContextWindow(env: NodeJS.ProcessEnv): number {
  const raw = env.OPENAI_CONTEXT_WINDOW?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

function buildRuleDetails(
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] },
  includeDetail: boolean,
): ContextSegmentDetail[] {
  const sorted = [...hardRules.global, ...hardRules.topic].sort((a, b) =>
    a.scope === b.scope ? a.id.localeCompare(b.id) : a.scope.localeCompare(b.scope),
  );
  return sorted.slice(0, 8).map((rule) => {
    const summaryText = rule.summary.trim();
    const detailText = rule.detail.trim();
    const body =
      includeDetail && detailText && detailText !== summaryText
        ? `${summaryText} | ${detailText}`
        : summaryText;
    const line = `<rule id="${rule.id}" scope="${rule.scope}">${body}</rule>`;
    const shortLabel = [...summaryText].slice(0, 26).join("");
    return {
      id: rule.id,
      label: [...summaryText].length > 26 ? `${shortLabel}…` : shortLabel || rule.id,
      meta: rule.scope === "global" ? "全局规矩" : "项目规矩",
      tokens: estimateTextTokens(line),
    };
  });
}

function buildToolBreakdown(
  toolIds: readonly string[],
  isWorker: boolean,
  registry: TopicCapabilityRegistry,
  toolById: ReadonlyMap<string, DefinedTool>,
) {
  const controlDetails: ContextSegmentDetail[] = [];
  const capabilityDetails: ContextSegmentDetail[] = [];
  const toolPayloads: Array<{ name: string; description: string; parameters: unknown }> = [];
  let controlTokens = 0;
  let capabilityTokens = 0;

  for (const id of toolIds) {
    const defined = toolById.get(id);
    const catalogMeta = defined?.descriptor ?? registry.policyView.get(id);
    const meta = defined
      ? getToolSchemaMeta(defined)
      : {
          name: id,
          label: catalogMeta?.label ?? id,
          description: "",
          parameters: { type: "object", properties: {} },
        };
    const description =
      id === "run_code" && defined
        ? `${meta.description}\n\n${ptcCatalog([...toolById.values()], new Set(toolIds)).sdk}`
        : meta.description;
    const payload = { name: meta.name, description, parameters: meta.parameters };
    toolPayloads.push(payload);
    const tokens = estimateTextTokens(JSON.stringify(payload));
    const isControl = isWorker
      ? catalogMeta?.capabilityPack === undefined
      : catalogMeta?.controlPlaneGroup === "control";
    const label = `${meta.label} (${meta.name})`;
    if (isControl) {
      controlTokens += tokens;
      controlDetails.push({ id, label, tokens });
    } else {
      capabilityTokens += tokens;
      const packId = registry.requiredPackForTool(id);
      capabilityDetails.push({
        id,
        label,
        meta: packId ? CAPABILITY_PACK_CATALOG[packId].label : (catalogMeta?.label ?? "共享能力"),
        tokens,
      });
    }
  }
  return { toolPayloads, controlTokens, controlDetails, capabilityTokens, capabilityDetails };
}

function summarizeHistoryMessages(input: {
  readonly retainedMessages: readonly Message[];
  readonly historyOmitted: number;
  readonly roleLabels: { user: string; assistant: string };
  readonly userLabel: string;
  readonly botLabel: string;
  readonly trackDeskUpdates: boolean;
  readonly handoffXml?: string;
}) {
  let userMsgTokens = 0;
  let userMsgCount = 0;
  let botMsgTokens = 0;
  let botMsgCount = 0;
  let updateMsgTokens = 0;
  let updateMsgCount = 0;
  let lastLineTokens = 0;

  for (const msg of input.retainedMessages) {
    const lineTokens = estimateTextTokens(
      `${PromptSegments.formatHistoryMessageLine(msg, input.roleLabels)}\n`,
    );
    lastLineTokens = lineTokens;
    if (input.trackDeskUpdates && PromptSegments.isDeskUpdateMessage(msg)) {
      updateMsgTokens += lineTokens;
      updateMsgCount += 1;
    } else if (msg.author === "user") {
      userMsgTokens += lineTokens;
      userMsgCount += 1;
    } else {
      botMsgTokens += lineTokens;
      botMsgCount += 1;
    }
  }

  const omittedTokens =
    input.historyOmitted > 0
      ? estimateTextTokens(`<omitted count="${input.historyOmitted}" />\n`)
      : 0;
  const handoffTokens = input.handoffXml ? estimateTextTokens(input.handoffXml) : 0;
  const messagesTokens =
    userMsgTokens + botMsgTokens + updateMsgTokens + omittedTokens + handoffTokens;

  const details: ContextSegmentDetail[] = [];
  if (userMsgCount > 0) {
    details.push({
      id: "user_messages",
      label: input.userLabel,
      meta: `${userMsgCount} 条`,
      tokens: userMsgTokens,
    });
  }
  if (botMsgCount > 0) {
    details.push({
      id: "assistant_messages",
      label: input.botLabel,
      meta: `${botMsgCount} 条`,
      tokens: botMsgTokens,
    });
  }
  if (updateMsgCount > 0) {
    details.push({
      id: "desk_updates",
      label: "后台回传汇总",
      meta: `${updateMsgCount} 条`,
      tokens: updateMsgTokens,
    });
  }
  if (handoffTokens > 0) {
    details.push({ id: "handoff_summary", label: "前序交接摘要", tokens: handoffTokens });
  }
  if (input.historyOmitted > 0) {
    details.push({
      id: "omitted_marker",
      label: "已滚动省略记录",
      meta: `已省略 ${input.historyOmitted} 条`,
      tokens: omittedTokens,
    });
  }
  return { messagesTokens, details, botMsgCount, lastLineTokens };
}

function finalizeRoleMetrics(input: {
  readonly roleLabel: string;
  readonly rollThresholdTokens: number | null;
  readonly historyIncluded: number;
  readonly historyOmitted: number;
  readonly hasActiveRun: boolean;
  readonly lastRetainedIsUser: boolean;
  readonly botMsgCount: number;
  readonly lastLineTokens: number;
  readonly dynamicTailTokens: number;
  readonly segments: ContextSegment[];
}) {
  const usedTokens = input.segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const trailingUserTokens =
    input.hasActiveRun && input.lastRetainedIsUser ? input.lastLineTokens : 0;
  const newInputTokens =
    input.botMsgCount === 0
      ? usedTokens
      : Math.min(usedTokens, input.dynamicTailTokens + trailingUserTokens);
  return {
    roleLabel: input.roleLabel,
    usedTokens,
    cachedPrefixTokens: usedTokens - newInputTokens,
    newInputTokens,
    historyIncluded: input.historyIncluded,
    historyOmitted: input.historyOmitted,
    rollThresholdTokens: input.rollThresholdTokens,
    segments: input.segments,
  };
}

function computeDispatcherMetrics(
  data: RawDispatcherContextData,
  contextWindow: number,
  budget: CompactionBudget,
  registry: TopicCapabilityRegistry,
  toolById: ReadonlyMap<string, DefinedTool>,
) {
  const systemPrompt = SECRETARY_SYSTEM_PROMPT;
  const toolBreakdown = buildToolBreakdown(
    registry.policyView.secretaryToolIds,
    false,
    registry,
    toolById,
  );
  const situationRendered = PromptSegments.buildSituationXml(data.situation);
  const situationXml = situationRendered.xml;
  const roleLabels = { user: "user", assistant: "secretary" };
  const { hardRulesXml, handoffXml, trimmed } = assemblePromptEnvelope({
    previewReserve: budget.outputReserveTokens,
    systemPrompt,
    tools: toolBreakdown.toolPayloads,
    hardRules: data.hardRules,
    includeRuleDetails: false,
    ...(data.handoffSummary ? { handoffSummary: data.handoffSummary } : {}),
    history: data.history,
    roleLabels,
    tailBlocks: [situationXml],
    contextWindow,
  });

  const hist = summarizeHistoryMessages({
    retainedMessages: trimmed.retainedMessages,
    historyOmitted: trimmed.historyOmitted,
    roleLabels,
    userLabel: "用户消息",
    botLabel: "助手回复",
    trackDeskUpdates: true,
    handoffXml,
  });
  const systemPromptTokens = estimateTextTokens(systemPrompt);
  const rulesTokens = hardRulesXml ? estimateTextTokens(hardRulesXml) : 0;
  const subagentsTokens = estimateTextTokens(situationXml);

  const renderedTopics = situationRendered.topicBreakdown.map((t) => ({
    id: t.topicId,
    label: t.title,
    meta: `${t.workerCount} 个任务`,
    tokens: estimateTextTokens(t.xml),
  }));
  const subagentDetails: ContextSegmentDetail[] = renderedTopics.slice(0, 8);
  if (renderedTopics.length > 8) {
    const rest = renderedTopics.slice(8);
    subagentDetails.push({
      id: "other_topics",
      label: `其余 ${rest.length} 个项目`,
      tokens: rest.reduce((sum, item) => sum + item.tokens, 0),
    });
  }

  return finalizeRoleMetrics({
    roleLabel: data.sessionKind === "secretary" ? "调度 · 常驻秘书" : `调度 · ${data.name}`,
    rollThresholdTokens: data.rollThresholdTokens,
    historyIncluded: trimmed.historyIncluded,
    historyOmitted: trimmed.historyOmitted,
    hasActiveRun: data.hasActiveRun,
    lastRetainedIsUser: trimmed.retainedMessages.at(-1)?.author === "user",
    botMsgCount: hist.botMsgCount,
    lastLineTokens: hist.lastLineTokens,
    dynamicTailTokens: subagentsTokens,
    segments: [
      { id: "messages", label: "消息", tokens: hist.messagesTokens, details: hist.details },
      {
        id: "system_prompt",
        label: "系统提示",
        tokens: systemPromptTokens,
        details: [
          {
            id: "secretary_prompt",
            label: data.sessionKind === "secretary" ? "常驻秘书系统指令" : "独立调度会话指令",
            tokens: systemPromptTokens,
          },
        ],
      },
      {
        id: "system_tools",
        label: "系统工具",
        tokens: toolBreakdown.controlTokens,
        details: toolBreakdown.controlDetails,
      },
      {
        id: "capability_tools",
        label: "能力包",
        tokens: toolBreakdown.capabilityTokens,
        details: toolBreakdown.capabilityDetails,
      },
      {
        id: "rules",
        label: "硬规矩",
        tokens: rulesTokens,
        details: buildRuleDetails(data.hardRules, false),
      },
      { id: "memory_context", label: "记忆与检查点", tokens: 0, details: [] },
      { id: "subagents", label: "子智能体态势", tokens: subagentsTokens, details: subagentDetails },
    ],
  });
}

function computeWorkerMetrics(
  data: RawWorkerContextData,
  contextWindow: number,
  budget: CompactionBudget,
  registry: TopicCapabilityRegistry,
  toolById: ReadonlyMap<string, DefinedTool>,
) {
  const systemPrompt = WORKER_SYSTEM_PROMPT;
  const allowedTools = registry.resolveAllowedWorkerTools(data.topic.id, {
    sessionKind: data.sessionKind,
    agentType: data.agentType,
    callerDepth: data.worker.depth,
    ...(data.worker.allowedPacks !== null ? { allowedPacks: data.worker.allowedPacks } : {}),
    ...(data.worker.workflowRunId ? { workflowRunId: data.worker.workflowRunId } : {}),
  });
  const toolBreakdown = buildToolBreakdown(allowedTools, true, registry, toolById);
  const memoryIndexXml = PromptSegments.formatMemoryIndexXml(
    data.memoryIndex,
    data.l2RemainingCount ?? 0,
  );
  const checkpointsXml = PromptSegments.formatRecentCheckpointsXml(data.recentCheckpoints);
  const roleLabels = { user: "user", assistant: "worker" };
  const { hardRulesXml, handoffXml, trimmed } = assemblePromptEnvelope({
    previewReserve: budget.outputReserveTokens,
    handoffSummary: data.worker.handoffSummary,
    systemPrompt,
    tools: toolBreakdown.toolPayloads,
    hardRules: data.hardRules,
    includeRuleDetails: true,
    ...(memoryIndexXml ? { memoryIndexXml } : {}),
    history: data.history,
    roleLabels,
    tailBlocks: [checkpointsXml],
    contextWindow,
  });

  const hist = summarizeHistoryMessages({
    retainedMessages: trimmed.retainedMessages,
    historyOmitted: trimmed.historyOmitted,
    roleLabels,
    userLabel: "指令与输入",
    botLabel: "执行记录与结论",
    trackDeskUpdates: false,
    handoffXml,
  });
  const systemPromptTokens = estimateTextTokens(systemPrompt);
  const rulesTokens = hardRulesXml ? estimateTextTokens(hardRulesXml) : 0;
  const memoryIndexTokens = memoryIndexXml ? estimateTextTokens(memoryIndexXml) : 0;
  const checkpointsTokens = checkpointsXml ? estimateTextTokens(checkpointsXml) : 0;

  const memoryDetails: ContextSegmentDetail[] = [];
  if (data.memoryIndex.length > 0) {
    memoryDetails.push({
      id: "memory_index",
      label: "经验摘要索引",
      meta: `${data.memoryIndex.length} 条`,
      tokens: memoryIndexTokens,
    });
  }
  if (data.recentCheckpoints.length > 0) {
    memoryDetails.push({
      id: "recent_checkpoints",
      label: "最近检查点接力",
      meta: `${data.recentCheckpoints.length} 个`,
      tokens: checkpointsTokens,
    });
  }

  return finalizeRoleMetrics({
    roleLabel: `执行 · ${data.worker.name}`,
    rollThresholdTokens: budget.softLine,
    historyIncluded: trimmed.historyIncluded,
    historyOmitted: trimmed.historyOmitted,
    hasActiveRun: data.hasActiveRun,
    lastRetainedIsUser: trimmed.retainedMessages.at(-1)?.author === "user",
    botMsgCount: hist.botMsgCount,
    lastLineTokens: hist.lastLineTokens,
    dynamicTailTokens: checkpointsTokens,
    segments: [
      { id: "messages", label: "消息", tokens: hist.messagesTokens, details: hist.details },
      {
        id: "system_prompt",
        label: "系统提示",
        tokens: systemPromptTokens,
        details: [
          {
            id: "worker_prompt",
            label: data.isHumanTurn ? "直接对话执行指令" : "后台 Worker 执行纪律",
            tokens: systemPromptTokens,
          },
        ],
      },
      {
        id: "system_tools",
        label: "系统工具",
        tokens: toolBreakdown.controlTokens,
        details: toolBreakdown.controlDetails,
      },
      {
        id: "capability_tools",
        label: "能力包",
        tokens: toolBreakdown.capabilityTokens,
        details: toolBreakdown.capabilityDetails,
      },
      {
        id: "rules",
        label: "硬规矩",
        tokens: rulesTokens,
        details: buildRuleDetails(data.hardRules, true),
      },
      {
        id: "memory_context",
        label: "记忆与检查点",
        tokens: memoryIndexTokens + checkpointsTokens,
        details: memoryDetails,
      },
      { id: "subagents", label: "子智能体态势", tokens: 0, details: [] },
    ],
  });
}

function computePeerEntry(
  peer: RawSessionContextData,
  currentThreadId: string,
  contextWindow: number,
  budget: CompactionBudget,
  registry: TopicCapabilityRegistry,
  toolById: ReadonlyMap<string, DefinedTool>,
): ContextPeerSession {
  const usedTokens =
    peer.kind === "dispatcher"
      ? computeDispatcherMetrics(peer, contextWindow, budget, registry, toolById).usedTokens
      : computeWorkerMetrics(peer, contextWindow, budget, registry, toolById).usedTokens;
  return {
    threadId: peer.threadId,
    name: peer.name,
    sessionKind: peer.sessionKind,
    roleTag: peer.kind === "dispatcher" ? "调度" : "执行",
    topicId: peer.kind === "dispatcher" ? peer.topicId : peer.topic.id,
    topicTitle: peer.kind === "dispatcher" ? peer.topicTitle : peer.topic.title,
    workerState: peer.kind === "worker" ? peer.worker.workerState : null,
    isCurrent: peer.threadId === currentThreadId,
    usedTokens,
    contextWindow,
  };
}

export function buildContextWindowTelemetry(input: {
  collected: CollectedSessionContextData;
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  tools?: readonly DefinedTool[] | undefined;
}): DeskContextTelemetry {
  const contextWindow = resolveContextWindow(input.env);
  const budget = resolveCompactionBudget(
    contextWindow,
    parsePositiveIntEnv(input.env.OPENAI_MAX_TOKENS),
    input.env,
  );
  const modelId = input.env.OPENAI_MODEL?.trim() || null;
  const { current, peers } = input.collected;
  const toolById = new Map((input.tools ?? []).map((t) => [t.descriptor.id, t]));
  const metrics =
    current.kind === "dispatcher"
      ? computeDispatcherMetrics(current, contextWindow, budget, input.capabilityRegistry, toolById)
      : computeWorkerMetrics(current, contextWindow, budget, input.capabilityRegistry, toolById);
  return deskContextTelemetrySchema.parse({
    modelId,
    roleLabel: metrics.roleLabel,
    contextWindow,
    outputReserveTokens: budget.outputReserveTokens,
    usedTokens: metrics.usedTokens,
    remainingTokens: Math.max(0, contextWindow - metrics.usedTokens),
    cachedPrefixTokens: metrics.cachedPrefixTokens,
    newInputTokens: metrics.newInputTokens,
    historyIncluded: metrics.historyIncluded,
    historyOmitted: metrics.historyOmitted,
    rollThresholdTokens: metrics.rollThresholdTokens,
    segments: metrics.segments,
    peerSessions: peers.map((peer) =>
      computePeerEntry(
        peer,
        current.threadId,
        contextWindow,
        budget,
        input.capabilityRegistry,
        toolById,
      ),
    ),
  });
}

import {
  type CapabilityPackId,
  type ContextPeerSession,
  type ContextSegment,
  type ContextSegmentDetail,
  type DeskContextTelemetry,
  deskContextTelemetrySchema,
  type MemoryItem,
  type Message,
  SECRETARY_CONTROL_TOOL_IDS,
  SECRETARY_CONTROL_TOOL_SET,
  SECRETARY_TOOL_IDS,
  type ToolId,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import type {
  CollectedSessionContextData,
  RawDispatcherContextData,
  RawSessionContextData,
  RawWorkerContextData,
} from "../orchestration/context-snapshot.js";
import {
  buildSituationXml,
  escapeXmlAttr,
  formatHardRulesXml,
  formatMemoryIndexXml,
  SECRETARY_SYSTEM_PROMPT,
  trimThreadHistory,
} from "./desk-context.js";
import { escapePromptData } from "./prompt-data.js";
import { estimateTextTokens } from "./token-estimate.js";
import { getToolSchemaMeta } from "./tools.js";

const DEFAULT_CONTEXT_WINDOW = 273_000;
const OUTPUT_RESERVE_TOKENS = 4_096;
const PROMPT_SAFETY_MARGIN_TOKENS = 128;

const PACK_LABELS: Record<CapabilityPackId, string> = {
  topic_memory: "记忆能力包",
  web_search_fetch: "联网检索",
  project_fs: "项目文件",
  project_exec: "脚本执行",
};

const WORKER_CONTROL_TOOL_IDS = new Set<ToolId>([
  "update_task_progress",
  "request_user_decision",
  "escalate_to_secretary",
]);

function resolveContextWindow(env: NodeJS.ProcessEnv): number {
  const raw = env.OPENAI_CONTEXT_WINDOW?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_CONTEXT_WINDOW;
}

function buildWorkerSystemPromptText(data: RawWorkerContextData): string {
  const stagesHint =
    data.topic.stages.length > 0
      ? `本项目阶段列：[${data.topic.stages.join(" / ")}]。调用 update_task_progress 更新 stage 时必须严格使用上述阶段名之一，严禁写入状态说明或长句。`
      : "本项目未预设阶段列：推进任务时请用 2~6 字简短阶段名（如 调研/方案/实现/验收）调用 update_task_progress 更新 stage，严禁写入状态说明或长句。";
  return [
    `你是主题「${data.topic.title}」（topicId=${data.topic.id}）的独立 Worker（${data.worker.name}）。`,
    "你只能操作当前主题内的记忆与搜索结果，严禁跨主题访问；若遇到需要跨主题引用或对齐的诉求，或目录未绑定/缺失导致当前任务受阻无法完成，请调用 escalate_to_secretary 上浮给全局秘书协调并结束本回合。",
    stagesHint,
    data.isHumanTakeover
      ? "当前由用户直接旁路对话接管中：直接回应用户需求并推进当前主题任务。"
      : [
          "这是秘书派发的后台任务，执行纪律：",
          "1) 全局与本主题硬规矩已在 <hard-rules> 中置顶注入，必须严格遵守；本主题经验摘要索引在 <memory-index> 中，需要细节时按需调用 memory_read(id) 读取，或用 memory_search 检索（仅限 global 与当前主题）。",
          "2) 若在任务中验证了可跨任务复用的关键经验或推翻旧结论，可调用 memory_upsert(summary, detail, supersedesId?) 沉淀（仅限当前主题，严禁修改主人硬规矩）；若需联网查证，可并发调用 web_search/web_fetch，并在完成调研后输出简明结构化结论；若联网不可用则基于已知记忆与专业知识给出可执行结论。",
          "3) 若遇明显歧义或互斥方案需要用户拍板，调用 request_user_decision(question, options, summary) 上报卡点并结束本回合等待用户决定。",
        ].join("\n"),
  ].join("\n");
}

function formatMessageXmlLine(msg: Message, roleLabels: { user: string; bot: string }): string {
  const trimmed = msg.text.trim();
  if (
    msg.author === "user" &&
    trimmed.startsWith("<desk-updates") &&
    trimmed.endsWith("</desk-updates>")
  ) {
    return `<message role="system-updates">\n${trimmed}\n</message>`;
  }
  const role = msg.author === "user" ? roleLabels.user : roleLabels.bot;
  return `<message role="${escapeXmlAttr(role)}">${escapePromptData(msg.text)}</message>`;
}

function isDeskUpdateMessage(msg: Message): boolean {
  const trimmed = msg.text.trim();
  return (
    msg.author === "user" &&
    trimmed.startsWith("<desk-updates") &&
    trimmed.endsWith("</desk-updates>")
  );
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
  toolIds: readonly ToolId[],
  isWorker: boolean,
  registry: TopicCapabilityRegistry,
) {
  const controlDetails: ContextSegmentDetail[] = [];
  const capabilityDetails: ContextSegmentDetail[] = [];
  const toolPayloads: Array<{ name: string; description: string; parameters: unknown }> = [];
  let controlTokens = 0;
  let capabilityTokens = 0;

  for (const id of toolIds) {
    const meta = getToolSchemaMeta(id);
    const payload = {
      name: meta.name,
      description: meta.description,
      parameters: meta.parameters,
    };
    toolPayloads.push(payload);
    const tokens = estimateTextTokens(JSON.stringify(payload));
    const isControl = isWorker
      ? WORKER_CONTROL_TOOL_IDS.has(id)
      : SECRETARY_CONTROL_TOOL_SET.has(id);

    if (isControl) {
      controlTokens += tokens;
      controlDetails.push({
        id,
        label: `${meta.label} (${meta.name})`,
        tokens,
      });
    } else {
      capabilityTokens += tokens;
      const packId = registry.requiredPackForTool(id);
      capabilityDetails.push({
        id,
        label: `${meta.label} (${meta.name})`,
        meta: packId ? PACK_LABELS[packId] : "记忆能力包",
        tokens,
      });
    }
  }

  return {
    toolPayloads,
    controlTokens,
    controlDetails,
    capabilityTokens,
    capabilityDetails,
  };
}

function computeDispatcherMetrics(
  data: RawDispatcherContextData,
  contextWindow: number,
  registry: TopicCapabilityRegistry,
): {
  roleLabel: string;
  usedTokens: number;
  cachedPrefixTokens: number;
  newInputTokens: number;
  historyIncluded: number;
  historyOmitted: number;
  rollThresholdTokens: number;
  segments: ContextSegment[];
} {
  const systemPrompt = SECRETARY_SYSTEM_PROMPT;
  const toolBreakdown = buildToolBreakdown(SECRETARY_TOOL_IDS, false, registry);
  const hardRulesXml = formatHardRulesXml(data.hardRules, { includeDetail: false });
  const handoffXml = data.handoffSummary?.trim()
    ? `<handoff-summary>\n${escapePromptData(data.handoffSummary.trim())}\n</handoff-summary>`
    : "";
  const situationXml = buildSituationXml(data.situation).xml;

  const stablePrefix = [hardRulesXml, handoffXml].filter(Boolean).join("\n");
  const baseEnvelope = [
    stablePrefix,
    '<history>\n<omitted count="999" />\n</history>',
    situationXml,
  ]
    .filter(Boolean)
    .join("\n");

  const baseOverhead = estimateTextTokens(
    JSON.stringify([
      {
        role: "system",
        content: systemPrompt,
        tools: toolBreakdown.toolPayloads,
      },
      { role: "user", content: baseEnvelope },
    ]),
  );

  const budgetTokens = Math.max(
    0,
    contextWindow - OUTPUT_RESERVE_TOKENS - baseOverhead - PROMPT_SAFETY_MARGIN_TOKENS,
  );
  const roleLabels = { user: "user", bot: "secretary" };
  const trimmed = trimThreadHistory({
    messages: data.history,
    roleLabels,
    budgetTokens,
  });

  let userMsgTokens = 0;
  let userMsgCount = 0;
  let botMsgTokens = 0;
  let botMsgCount = 0;
  let updateMsgTokens = 0;
  let updateMsgCount = 0;
  let lastLineTokens = 0;

  for (const msg of trimmed.retainedMessages) {
    const lineTokens = estimateTextTokens(`${formatMessageXmlLine(msg, roleLabels)}\n`);
    lastLineTokens = lineTokens;
    if (isDeskUpdateMessage(msg)) {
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
    trimmed.historyOmitted > 0
      ? estimateTextTokens(`<omitted count="${trimmed.historyOmitted}" />\n`)
      : 0;
  const handoffTokens = handoffXml ? estimateTextTokens(handoffXml) : 0;
  const messagesTokens =
    userMsgTokens + botMsgTokens + updateMsgTokens + omittedTokens + handoffTokens;

  const messageDetails: ContextSegmentDetail[] = [];
  if (userMsgCount > 0) {
    messageDetails.push({
      id: "user_messages",
      label: "用户消息",
      meta: `${userMsgCount} 条`,
      tokens: userMsgTokens,
    });
  }
  if (botMsgCount > 0) {
    messageDetails.push({
      id: "assistant_messages",
      label: "助手回复",
      meta: `${botMsgCount} 条`,
      tokens: botMsgTokens,
    });
  }
  if (updateMsgCount > 0) {
    messageDetails.push({
      id: "desk_updates",
      label: "后台回传汇总",
      meta: `${updateMsgCount} 条`,
      tokens: updateMsgTokens,
    });
  }
  if (handoffTokens > 0) {
    messageDetails.push({
      id: "handoff_summary",
      label: "前序交接摘要",
      tokens: handoffTokens,
    });
  }
  if (trimmed.historyOmitted > 0) {
    messageDetails.push({
      id: "omitted_marker",
      label: "已滚动省略记录",
      meta: `已省略 ${trimmed.historyOmitted} 条`,
      tokens: omittedTokens,
    });
  }

  const systemPromptTokens = estimateTextTokens(systemPrompt);
  const rulesTokens = hardRulesXml ? estimateTextTokens(hardRulesXml) : 0;
  const subagentsTokens = estimateTextTokens(situationXml);

  const subagentDetails: ContextSegmentDetail[] = data.situation.topics.slice(0, 8).map((t) => ({
    id: t.topicId,
    label: t.title,
    meta: `${t.workers.length} 个任务`,
    tokens: estimateTextTokens(`<topic id="${t.topicId}" title="${t.title}" />`),
  }));

  const segments: ContextSegment[] = [
    { id: "messages", label: "消息", tokens: messagesTokens, details: messageDetails },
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
    {
      id: "subagents",
      label: "子智能体态势",
      tokens: subagentsTokens,
      details: subagentDetails,
    },
  ];

  const usedTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const trailingUserTokens =
    data.hasActiveRun && trimmed.retainedMessages.at(-1)?.author === "user" ? lastLineTokens : 0;
  const newInputTokens = Math.min(usedTokens, subagentsTokens + trailingUserTokens);
  const cachedPrefixTokens = usedTokens - newInputTokens;

  return {
    roleLabel: data.sessionKind === "secretary" ? "调度 · 常驻秘书" : `调度 · ${data.name}`,
    usedTokens,
    cachedPrefixTokens,
    newInputTokens,
    historyIncluded: trimmed.historyIncluded,
    historyOmitted: trimmed.historyOmitted,
    rollThresholdTokens: data.rollThresholdTokens,
    segments,
  };
}

function computeWorkerMetrics(
  data: RawWorkerContextData,
  contextWindow: number,
  registry: TopicCapabilityRegistry,
): {
  roleLabel: string;
  usedTokens: number;
  cachedPrefixTokens: number;
  newInputTokens: number;
  historyIncluded: number;
  historyOmitted: number;
  rollThresholdTokens: number | null;
  segments: ContextSegment[];
} {
  const systemPrompt = buildWorkerSystemPromptText(data);
  const allowedTools = registry.resolveAllowedWorkerTools(data.topic.id);
  const toolBreakdown = buildToolBreakdown(allowedTools, true, registry);

  const hardRulesXml = formatHardRulesXml(data.hardRules, { includeDetail: true });
  const memoryIndexXml = formatMemoryIndexXml(data.memoryIndex);
  const cpLines = data.recentCheckpoints.map(
    (cp) =>
      `  <checkpoint id="${escapeXmlAttr(cp.id)}" stage="${escapeXmlAttr(cp.stage ?? "")}" kind="${escapeXmlAttr(cp.kind)}">${escapePromptData(cp.intentSummary)}${cp.files.length > 0 ? ` [${escapePromptData(cp.files.join(", "))}]` : ""}</checkpoint>`,
  );
  const checkpointsXml =
    cpLines.length > 0 ? `<recent-checkpoints>\n${cpLines.join("\n")}\n</recent-checkpoints>` : "";
  const dynamicContextBlock = [memoryIndexXml, checkpointsXml].filter(Boolean).join("\n");
  const baseEnvelope = [
    hardRulesXml,
    '<history>\n<omitted count="999" />\n</history>',
    dynamicContextBlock,
  ]
    .filter(Boolean)
    .join("\n");

  const baseOverhead = estimateTextTokens(
    JSON.stringify([
      {
        role: "system",
        content: systemPrompt,
        tools: toolBreakdown.toolPayloads,
      },
      { role: "user", content: baseEnvelope },
    ]),
  );

  const budgetTokens = Math.max(
    0,
    contextWindow - OUTPUT_RESERVE_TOKENS - baseOverhead - PROMPT_SAFETY_MARGIN_TOKENS,
  );
  const roleLabels = { user: "user", bot: "worker" };
  const trimmed = trimThreadHistory({
    messages: data.history,
    roleLabels,
    budgetTokens,
  });

  let userMsgTokens = 0;
  let userMsgCount = 0;
  let botMsgTokens = 0;
  let botMsgCount = 0;
  let lastLineTokens = 0;

  for (const msg of trimmed.retainedMessages) {
    const lineTokens = estimateTextTokens(`${formatMessageXmlLine(msg, roleLabels)}\n`);
    lastLineTokens = lineTokens;
    if (msg.author === "user") {
      userMsgTokens += lineTokens;
      userMsgCount += 1;
    } else {
      botMsgTokens += lineTokens;
      botMsgCount += 1;
    }
  }

  const omittedTokens =
    trimmed.historyOmitted > 0
      ? estimateTextTokens(`<omitted count="${trimmed.historyOmitted}" />\n`)
      : 0;
  const messagesTokens = userMsgTokens + botMsgTokens + omittedTokens;

  const messageDetails: ContextSegmentDetail[] = [];
  if (userMsgCount > 0) {
    messageDetails.push({
      id: "user_messages",
      label: "指令与输入",
      meta: `${userMsgCount} 条`,
      tokens: userMsgTokens,
    });
  }
  if (botMsgCount > 0) {
    messageDetails.push({
      id: "assistant_messages",
      label: "执行记录与结论",
      meta: `${botMsgCount} 条`,
      tokens: botMsgTokens,
    });
  }
  if (trimmed.historyOmitted > 0) {
    messageDetails.push({
      id: "omitted_marker",
      label: "已滚动省略记录",
      meta: `已省略 ${trimmed.historyOmitted} 条`,
      tokens: omittedTokens,
    });
  }

  const systemPromptTokens = estimateTextTokens(systemPrompt);
  const rulesTokens = hardRulesXml ? estimateTextTokens(hardRulesXml) : 0;
  const memoryIndexTokens = memoryIndexXml ? estimateTextTokens(memoryIndexXml) : 0;
  const checkpointsTokens = checkpointsXml ? estimateTextTokens(checkpointsXml) : 0;
  const memoryContextTokens = memoryIndexTokens + checkpointsTokens;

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

  const segments: ContextSegment[] = [
    { id: "messages", label: "消息", tokens: messagesTokens, details: messageDetails },
    {
      id: "system_prompt",
      label: "系统提示",
      tokens: systemPromptTokens,
      details: [
        {
          id: "worker_prompt",
          label: data.isHumanTakeover ? "旁路接管执行指令" : "后台 Worker 执行纪律",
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
      tokens: memoryContextTokens,
      details: memoryDetails,
    },
    { id: "subagents", label: "子智能体态势", tokens: 0, details: [] },
  ];

  const usedTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0);
  const trailingUserTokens =
    data.hasActiveRun && trimmed.retainedMessages.at(-1)?.author === "user" ? lastLineTokens : 0;
  const newInputTokens = Math.min(usedTokens, memoryContextTokens + trailingUserTokens);
  const cachedPrefixTokens = usedTokens - newInputTokens;

  return {
    roleLabel: `执行 · ${data.worker.name}`,
    usedTokens,
    cachedPrefixTokens,
    newInputTokens,
    historyIncluded: trimmed.historyIncluded,
    historyOmitted: trimmed.historyOmitted,
    rollThresholdTokens: null,
    segments,
  };
}

function computePeerEntry(
  peer: RawSessionContextData,
  currentThreadId: string,
  contextWindow: number,
  registry: TopicCapabilityRegistry,
): ContextPeerSession {
  const usedTokens =
    peer.kind === "dispatcher"
      ? computeDispatcherMetrics(peer, contextWindow, registry).usedTokens
      : computeWorkerMetrics(peer, contextWindow, registry).usedTokens;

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

/**
 * Computes an exact, additive breakdown of the active session's prompt context window
 * and peer session context usage without making any model calls.
 */
export function buildContextWindowTelemetry(input: {
  collected: CollectedSessionContextData;
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
}): DeskContextTelemetry {
  const contextWindow = resolveContextWindow(input.env);
  const modelId = input.env.OPENAI_MODEL?.trim() || null;
  const { current, peers } = input.collected;

  const metrics =
    current.kind === "dispatcher"
      ? computeDispatcherMetrics(current, contextWindow, input.capabilityRegistry)
      : computeWorkerMetrics(current, contextWindow, input.capabilityRegistry);

  const peerSessions = peers.map((peer) =>
    computePeerEntry(peer, current.threadId, contextWindow, input.capabilityRegistry),
  );

  // Keep SECRETARY_CONTROL_TOOL_IDS referenced cleanly if needed for invariants
  void SECRETARY_CONTROL_TOOL_IDS;

  return deskContextTelemetrySchema.parse({
    modelId,
    roleLabel: metrics.roleLabel,
    contextWindow,
    outputReserveTokens: OUTPUT_RESERVE_TOKENS,
    usedTokens: metrics.usedTokens,
    remainingTokens: Math.max(0, contextWindow - metrics.usedTokens),
    cachedPrefixTokens: metrics.cachedPrefixTokens,
    newInputTokens: metrics.newInputTokens,
    historyIncluded: metrics.historyIncluded,
    historyOmitted: metrics.historyOmitted,
    rollThresholdTokens: metrics.rollThresholdTokens,
    segments: metrics.segments,
    peerSessions,
  });
}

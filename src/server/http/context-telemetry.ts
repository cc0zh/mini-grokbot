import { createInitialSystemMessage, toToolDeclaration } from "@earendil-works/pi-ai";
import {
  type ContextSegment,
  type ContextSegmentDetail,
  type DeskContextTelemetry,
  deskContextTelemetrySchema,
} from "../../shared/http.js";
import type { MemoryItem } from "../../shared/memory-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { CAPABILITY_PACK_CATALOG } from "../infra/agent-catalog.js";
import type { AttachmentCasStore } from "../infra/attachment-cas.js";
import { ImagePolicy } from "../infra/image-policy.js";
import { DEFAULT_CONTEXT_WINDOW, modelContextSettings } from "../infra/model-config.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { estimateProjected, resolveCompactionBudget } from "../session/context-footprint.js";
import { ptcStoreKeysBlock } from "../session/ptc-dispatch.js";
import type { SessionCompaction } from "../session/session-compaction.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  hydrateUserMessageContent,
  PromptSegments,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "../session/session-prompts.js";
import type {
  CollectedSessionContextData,
  RawSessionContextData,
} from "../session/session-types.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type DefinedTool,
  type TopicCapabilityRegistry,
} from "../tools/tool-core.js";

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

interface TelemetryInput {
  collected: CollectedSessionContextData;
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  tools: readonly DefinedTool[];
  compaction: SessionCompaction;
  attachmentCas?: AttachmentCasStore;
}

// Providers return a total, not a per-section invoice. Apportion the measured
// total by local section weights, conserving every token including rounding.
function apportion<T extends { tokens: number }>(items: T[], total: number) {
  const weight = items.reduce((n, s) => n + s.tokens, 0);
  if (!weight) return;
  let cumulative = 0,
    assigned = 0;
  for (const item of items) {
    cumulative += item.tokens;
    const through = Math.round((total * cumulative) / weight);
    item.tokens = through - assigned;
    assigned = through;
  }
}

function project(
  data: RawSessionContextData,
  input: TelemetryInput,
  contextWindow: number,
  modelId: string,
) {
  const { capabilityRegistry: registry, compaction } = input;
  const source = compaction.telemetrySource(data.threadId, modelId);
  const { history, stablePrefix, reminders: stateReminder } = source;
  const dispatcher = data.kind === "dispatcher";
  const systemPrompt = dispatcher ? SECRETARY_SYSTEM_PROMPT : WORKER_SYSTEM_PROMPT;
  const tools = dispatcher
    ? bindSecretaryTools(input.tools)
    : bindWorkerToolsForTopic(
        input.tools,
        data.topic.id,
        registry,
        {},
        {
          sessionKind: data.sessionKind,
          agentType: data.agentType,
          callerDepth: data.worker.depth,
          allowedPacks: data.worker.allowedPacks,
          workflowRunId: data.worker.workflowRunId,
        },
      );
  const system = createInitialSystemMessage(systemPrompt, tools.map(toToolDeclaration));
  if (!system) throw new Error("Missing system prompt");
  const vision = {
    supportsVision: ImagePolicy.resolveVisionSupport(input.env),
    ...(input.attachmentCas ? { attachmentCas: input.attachmentCas } : {}),
  };
  const model = { api: "openai-completions" as const, provider: "openai-compatible", id: modelId };
  const active = data.hasActiveRun && history.messages.at(-1)?.author === "user";
  const current = active ? (history.messages.at(-1)?.text ?? "") : "";
  const common = {
    history: active ? history.messages.slice(0, -1) : history.messages,
    stablePrefix,
    hardRules: data.hardRules,
    stateReminder,
    handoffSummary: history.handoffSummary,
    systemPrompt,
    tools,
    contextWindow,
    vision,
    model,
  };
  const envelope = dispatcher
    ? buildSecretaryUserPrompt({ ...common, currentText: current, situation: data.situation })
    : buildWorkerUserPrompt({
        ...common,
        currentTask: current,
        ptcReminder: ptcStoreKeysBlock(source.ptcKeys),
        replayReceipts: history.receipts,
        memoryIndex: data.memoryIndex,
        l2RemainingCount: data.l2RemainingCount ?? 0,
        recentCheckpoints: data.recentCheckpoints,
        topicMeta: {
          topicId: data.topic.id,
          topicTitle: data.topic.title,
          workerName: data.name,
          isHumanTurn: data.isHumanTurn,
        },
      });
  const tail = {
    role: "user" as const,
    content: hydrateUserMessageContent(envelope.promptMessage, vision),
    timestamp: 0,
  };
  const footprint = source.measure([system, ...envelope.historyMessages, tail]);
  const usedTokens = footprint.inputTokens;
  const systemTools: ContextSegmentDetail[] = [],
    capabilityTools: ContextSegmentDetail[] = [];
  for (const tool of tools) {
    const descriptor = registry.policyView.get(tool.name);
    const control = dispatcher
      ? descriptor?.controlPlaneGroup === "control"
      : descriptor?.capabilityPack === undefined;
    const pack = registry.requiredPackForTool(tool.name);
    (control ? systemTools : capabilityTools).push({
      id: tool.name,
      label: `${descriptor?.label ?? tool.name} (${tool.name})`,
      ...(pack ? { meta: CAPABILITY_PACK_CATALOG[pack].label } : {}),
      tokens: estimateTextTokens(JSON.stringify(toToolDeclaration(tool))),
    });
  }
  const detailSum = (details: ContextSegmentDetail[]) => details.reduce((n, d) => n + d.tokens, 0);
  const rules = buildRuleDetails(data.hardRules, !dispatcher);
  const topics = dispatcher
    ? PromptSegments.buildSituationXml(data.situation).topicBreakdown.map((t) => ({
        id: t.topicId,
        label: t.title,
        meta: `${t.workerCount} 个任务`,
        tokens: estimateTextTokens(t.xml),
      }))
    : [];
  const memory: ContextSegmentDetail[] = [];
  if (!dispatcher) {
    if (data.memoryIndex.length)
      memory.push({
        id: "memory_index",
        label: "经验摘要索引",
        meta: `${data.memoryIndex.length} 条`,
        tokens: estimateTextTokens(
          PromptSegments.formatMemoryIndexXml(data.memoryIndex, data.l2RemainingCount ?? 0),
        ),
      });
    if (data.recentCheckpoints.length)
      memory.push({
        id: "recent_checkpoints",
        label: "最近检查点接力",
        tokens: estimateTextTokens(
          PromptSegments.formatRecentCheckpointsXml(data.recentCheckpoints),
        ),
      });
  }
  const messages: ContextSegmentDetail[] = [];
  const visible = history.messages;
  for (const [id, label, rows] of [
    [
      "user_messages",
      "用户消息",
      visible.filter((m) => m.author === "user" && !PromptSegments.isDeskUpdateMessage(m)),
    ],
    ["assistant_messages", "助手回复", visible.filter((m) => m.author === "assistant")],
    ["desk_updates", "后台回传汇总", visible.filter(PromptSegments.isDeskUpdateMessage)],
  ] as const) {
    if (rows.length)
      messages.push({
        id,
        label,
        meta: `${rows.length} 条`,
        tokens: rows.reduce((n, m) => n + estimateTextTokens(m.text) + 6, 0),
      });
  }
  if (history.handoffSummary)
    messages.push({
      id: "handoff_summary",
      label: "前序交接摘要",
      tokens: estimateTextTokens(history.handoffSummary),
    });
  const receipts = envelope.historyMessages.filter((m) => m.role === "toolResult");
  if (receipts.length)
    messages.push({ id: "tool_results", label: "工具回执", tokens: estimateProjected(receipts) });
  if (stateReminder)
    messages.push({
      id: "working_state",
      label: "近期约定",
      tokens: estimateTextTokens(stateReminder),
    });
  const dynamic = estimateProjected([tail]);
  const contentTokens = estimateProjected(envelope.historyMessages) + dynamic;
  const segments: ContextSegment[] = [
    {
      id: "messages",
      label: "消息",
      tokens: Math.max(0, contentTokens - detailSum(topics) - detailSum(memory) - detailSum(rules)),
      details: messages,
    },
    {
      id: "system_prompt",
      label: "系统提示",
      tokens: estimateTextTokens(systemPrompt) + 6,
      details: [
        {
          id: dispatcher ? "secretary_prompt" : "worker_prompt",
          label: dispatcher ? "常驻秘书系统指令" : "执行指令",
          tokens: estimateTextTokens(systemPrompt),
        },
      ],
    },
    { id: "system_tools", label: "系统工具", tokens: detailSum(systemTools), details: systemTools },
    {
      id: "capability_tools",
      label: "能力包",
      tokens: detailSum(capabilityTools),
      details: capabilityTools,
    },
    { id: "rules", label: "硬规矩", tokens: detailSum(rules), details: rules },
    { id: "memory_context", label: "记忆与检查点", tokens: detailSum(memory), details: memory },
    { id: "subagents", label: "子智能体态势", tokens: detailSum(topics), details: topics },
  ];
  apportion(segments, usedTokens);
  for (const segment of segments) apportion(segment.details, segment.tokens);
  const newInputTokens = visible.some((m) => m.author === "assistant")
    ? Math.min(usedTokens, dynamic)
    : usedTokens;
  return {
    usedTokens,
    cachedPrefixTokens: usedTokens - newInputTokens,
    newInputTokens,
    footprint,
    roleLabel: dispatcher ? "调度 · 常驻秘书" : `执行 · ${data.name}`,
    historyIncluded: visible.length,
    historyOmitted: source.archived,
    segments,
    status: source.status,
  };
}

export function buildContextWindowTelemetry(raw: TelemetryInput): DeskContextTelemetry {
  const input = { ...raw, env: modelContextSettings(raw.env) };
  const {
    env,
    collected: { current, peers },
  } = input;
  const contextWindow = parsePositiveIntEnv(env.OPENAI_CONTEXT_WINDOW) ?? DEFAULT_CONTEXT_WINDOW;
  const budget = resolveCompactionBudget(
    contextWindow,
    parsePositiveIntEnv(env.OPENAI_MAX_TOKENS),
    env,
  );
  const modelId = env.OPENAI_MODEL?.trim() || "";
  const { status, ...metrics } = project(current, input, contextWindow, modelId);
  return deskContextTelemetrySchema.parse({
    ...metrics,
    compaction: { ...status, ...budget },
    modelId: modelId || null,
    contextWindow,
    outputReserveTokens: budget.outputReserveTokens,
    remainingTokens: Math.max(0, contextWindow - metrics.usedTokens),
    rollThresholdTokens: budget.softLine,
    peerSessions: peers.map((peer) => ({
      threadId: peer.threadId,
      name: peer.name,
      sessionKind: peer.sessionKind,
      roleTag: peer.kind === "dispatcher" ? "调度" : "执行",
      topicId: peer.kind === "dispatcher" ? peer.topicId : peer.topic.id,
      topicTitle: peer.kind === "dispatcher" ? peer.topicTitle : peer.topic.title,
      workerState: peer.kind === "worker" ? peer.worker.workerState : null,
      isCurrent: peer.threadId === current.threadId,
      usedTokens:
        peer.threadId === current.threadId
          ? metrics.usedTokens
          : project(peer, input, contextWindow, modelId).usedTokens,
      contextWindow,
    })),
  });
}

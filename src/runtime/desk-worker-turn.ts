import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type DeskBlockedToolAttempt,
  type WorkerReceipt,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import { compileLawsFromMemoryItems } from "../governance/law-gate.js";
import {
  createToolGate,
  extractToolGateDenialCode,
  wrapToolsWithGate,
} from "../governance/tool-gate.js";
import type { WorkerTurnInput, WorkerTurnOutput } from "../orchestration/desk-coordinator.js";
import { buildWorkerUserPrompt } from "./desk-context.js";
import { formatToolDetail, sanitizePlainSummary } from "./desk-formatters.js";
import { escapePromptData } from "./prompt-data.js";
import {
  bindWorkerToolsForTopic,
  type ToolContext,
  toolProgressPhrase,
  toolRisk,
} from "./tools.js";
import type { WebCapabilityProvider } from "./web-capabilities.js";

export type LiveModelResolution = {
  liveModel: Model<Api>;
  liveStreamFn: StreamFn;
};

export interface WorkspaceToolHooks {
  listProjectFiles(topicId: string, workspacePath: string | null): unknown;
  readProjectFile(topicId: string, workspacePath: string | null, relPath: string): unknown;
  writeProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    content: string,
  ): unknown;
  runProjectScript(
    workspacePath: string | null,
    input: { command: string; args?: string[]; timeoutMs?: number },
  ): Promise<unknown> | unknown;
}

function logWorkerTurnTelemetry(payload: {
  mode: "live";
  paidLlmCalls: number;
  topicId: string;
  receiptStatus: WorkerReceipt["status"];
  historyTotal: number;
  historyIncluded: number;
  historyOmitted: number;
}): void {
  console.log(
    JSON.stringify({
      type: "desk_turn",
      role: "worker",
      ...payload,
    }),
  );
}

export async function executeWorkerTurn({
  input,
  env: _env,
  capabilityRegistry,
  webProvider,
  workspaceHooks,
  resolveLiveModel,
  getPaidLlmCallCount,
}: {
  input: WorkerTurnInput;
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  webProvider: WebCapabilityProvider;
  workspaceHooks?: WorkspaceToolHooks;
  resolveLiveModel: () => Promise<LiveModelResolution>;
  getPaidLlmCallCount: () => number;
}): Promise<WorkerTurnOutput> {
  const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
  const compiledLaws = compileLawsFromMemoryItems([
    ...(input.hardRules?.global ?? []),
    ...(input.hardRules?.topic ?? []),
  ]);
  const workerGate = createToolGate({
    runId: input.runId,
    threadId: input.threadId,
    botId: "desk-worker",
    hop: 0,
    tainted: false,
    sessionKind: "worker",
    topicId: input.topic.id,
    capabilityRegistry,
    resolveTargetTopicId: input.resolveTargetTopicId,
    laws: compiledLaws,
  });

  let decisionRequest: { question: string; options: string[]; summary?: string } | null = null;
  let escalationRequest: { reason: string; suggestedAction?: string } | null = null;

  const workerContext: ToolContext = {
    memorySearch: (searchInput) => input.memorySearch(searchInput),
    memoryRead: (readInput) => input.memoryRead(readInput),
    memoryUpsert: (upsertInput) => input.memoryUpsert(upsertInput),
    webSearch: (query) => webProvider.webSearch(query),
    webFetch: (url) => webProvider.webFetch(url),
    listProjectFiles: () =>
      workspaceHooks
        ? workspaceHooks.listProjectFiles(input.topic.id, input.topic.workspacePath)
        : { ok: false, code: "workspace_not_bound" },
    readProjectFile: (relPath) =>
      workspaceHooks
        ? workspaceHooks.readProjectFile(input.topic.id, input.topic.workspacePath, relPath)
        : { ok: false, code: "workspace_not_bound" },
    writeProjectFile: (relPath, content) =>
      workspaceHooks
        ? workspaceHooks.writeProjectFile(
            input.topic.id,
            input.topic.workspacePath,
            relPath,
            content,
          )
        : { ok: false, code: "workspace_not_bound" },
    runProjectScript: (args) =>
      workspaceHooks
        ? workspaceHooks.runProjectScript(input.topic.workspacePath, args)
        : { ok: false, code: "workspace_not_bound" },
    updateTaskProgress: (args) =>
      input.updateTaskProgress
        ? input.updateTaskProgress({
            ...(args.stage !== undefined ? { stage: args.stage } : {}),
            ...(args.bounce !== undefined ? { bounce: args.bounce } : {}),
            ...(args.todos !== undefined ? { todos: args.todos } : {}),
            ...(args.lifecycleMode !== undefined ? { lifecycleMode: args.lifecycleMode } : {}),
          })
        : { ok: false, code: "unavailable" },
    ...(input.onExecStart ? { onExecStart: () => input.onExecStart?.() } : {}),
    ...(input.onExecEnd ? { onExecEnd: () => input.onExecEnd?.() } : {}),
    requestUserDecision: (args) => {
      decisionRequest = {
        question: args.question,
        options: args.options ?? [],
        ...(args.summary ? { summary: args.summary } : {}),
      };
      return { accepted: true, recorded: true };
    },
    escalateToSecretary: (args) => {
      const res = input.escalateToSecretary ? input.escalateToSecretary(args) : { accepted: false };
      if (res.accepted) {
        escalationRequest = {
          reason: args.reason,
          ...(args.suggestedAction ? { suggestedAction: args.suggestedAction } : {}),
        };
      }
      return res;
    },
  };

  const gatedTools = wrapToolsWithGate(
    bindWorkerToolsForTopic(input.topic.id, capabilityRegistry, workerContext),
    workerGate,
    toolRisk,
  );

  const { liveModel: model, liveStreamFn: streamFn } = await resolveLiveModel();
  const stagesHint =
    input.topic.stages.length > 0
      ? `本项目阶段列：[${input.topic.stages.join(" / ")}]。调用 update_task_progress 更新 stage 时必须严格使用上述阶段名之一，严禁写入状态说明或长句。`
      : "调用 update_task_progress 更新 stage 时只传简短阶段名，严禁写入状态说明或长句。";
  const systemPrompt = [
    `你是主题「${input.topic.title}」（topicId=${input.topic.id}）的独立 Worker（${input.worker.name}）。`,
    "你只能操作当前主题内的记忆与搜索结果，严禁跨主题访问；若遇到需要跨主题引用或对齐的诉求，或目录未绑定/缺失导致当前任务受阻无法完成，请调用 escalate_to_secretary 上浮给全局秘书协调并结束本回合。",
    stagesHint,
    input.isHumanTakeover
      ? "当前由用户直接旁路对话接管中：直接回应用户需求并推进当前主题任务。"
      : [
          "这是秘书派发的后台任务，执行纪律：",
          "1) 全局与本主题硬规矩已在 <hard-rules> 中置顶注入，必须严格遵守；本主题经验摘要索引在 <memory-index> 中，需要细节时按需调用 memory_read(id) 读取，或用 memory_search 检索（仅限 global 与当前主题）。",
          "2) 若在任务中验证了可跨任务复用的关键经验或推翻旧结论，可调用 memory_upsert(summary, detail, supersedesId?) 沉淀（仅限当前主题，严禁修改主人硬规矩）；若需联网查证，可并发调用 web_search/web_fetch，并在完成调研后输出简明结构化结论；若联网不可用则基于已知记忆与专业知识给出可执行结论。",
          "3) 若遇明显歧义或互斥方案需要用户拍板，调用 request_user_decision(question, options, summary) 上报卡点并结束本回合等待用户决定。",
        ].join("\n"),
  ].join("\n");

  let finalTurnText = "";
  let lastAnyTurnText = "";
  let currentTurnText = "";
  let lastTurnStopReason: string | null = null;
  let lastTurnErrorMessage: string | null = null;

  const agent = new Agent({
    initialState: { model, systemPrompt, tools: gatedTools },
    steeringMode: "all",
    toolExecution: "parallel",
    streamFn,
  });

  let steerOpen = true;
  input.setSteerHandler?.((steerText) => {
    if (!steerOpen || input.signal.aborted) return false;
    agent.steer({
      role: "user",
      content: [{ type: "text", text: `<steer>${escapePromptData(steerText)}</steer>` }],
      timestamp: Date.now(),
    });
    return true;
  });

  const boundWorkerToolNames = new Set(gatedTools.map((tool) => tool.name));
  const recordedBlockedCallIds = new Set<string>();
  const toolCallsMeta = new Map<string, { startedAt: number; detail: string | null }>();
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "turn_start") {
      currentTurnText = "";
      input.onProgress?.("model");
    } else if (event.type === "turn_end") {
      const assistantMsg = event.message.role === "assistant" ? event.message : null;
      lastTurnStopReason = assistantMsg?.stopReason ?? null;
      lastTurnErrorMessage = assistantMsg?.errorMessage ?? null;
      const trimmed = currentTurnText.trim();
      if (trimmed) {
        lastAnyTurnText = trimmed;
        if (event.toolResults.length === 0 && assistantMsg?.stopReason === "stop") {
          finalTurnText = trimmed;
        }
      }
    } else if (event.type === "tool_execution_start") {
      if (!boundWorkerToolNames.has(event.toolName)) {
        const decision = workerGate.evaluate(event.toolName, toolRisk(event.toolName), event.args);
        if (!decision.allowed) {
          blockedToolAttempts.push({ toolName: event.toolName, code: decision.code });
          recordedBlockedCallIds.add(event.toolCallId);
        }
      }
      input.onProgress?.("tool");
      const detail = formatToolDetail(event.toolName, event.args);
      toolCallsMeta.set(event.toolCallId, { startedAt: performance.now(), detail });
      input.onToolActivity?.({
        phase: "started",
        toolName: event.toolName,
        phrase: toolProgressPhrase(event.toolName),
        detail,
      });
    } else if (event.type === "tool_execution_end") {
      if (event.isError && !recordedBlockedCallIds.has(event.toolCallId)) {
        const denialCode = extractToolGateDenialCode(event.result);
        if (denialCode) {
          blockedToolAttempts.push({ toolName: event.toolName, code: denialCode });
          recordedBlockedCallIds.add(event.toolCallId);
        }
      }
      input.onProgress?.("model");
      const meta = toolCallsMeta.get(event.toolCallId);
      toolCallsMeta.delete(event.toolCallId);
      input.onToolActivity?.({
        phase: "finished",
        toolName: event.toolName,
        phrase: toolProgressPhrase(event.toolName),
        detail: meta?.detail ?? null,
        isError: Boolean(event.isError),
        durationMs:
          meta === undefined ? 0 : Math.max(0, Math.round(performance.now() - meta.startedAt)),
      });
    } else if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      input.onProgress?.("text");
      currentTurnText += event.assistantMessageEvent.delta;
      input.onTextDelta?.(event.assistantMessageEvent.delta);
    }
  });

  const workerPrompt = buildWorkerUserPrompt({
    history: input.history,
    ...(input.hardRules ? { hardRules: input.hardRules } : {}),
    ...(input.memoryIndex ? { memoryIndex: input.memoryIndex } : {}),
    ...(input.recentCheckpoints ? { recentCheckpoints: input.recentCheckpoints } : {}),
    currentTask: input.inputText,
    systemPrompt,
    tools: gatedTools,
    contextWindow: model.contextWindow,
  });

  const onAbort = () => agent.abort();
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt(workerPrompt.userPrompt);
  } finally {
    steerOpen = false;
    input.setSteerHandler?.(undefined);
    input.signal.removeEventListener("abort", onAbort);
    unsubscribe();
  }

  if (input.signal.aborted) {
    throw input.signal.reason instanceof Error ? input.signal.reason : new Error("worker_aborted");
  }

  if (lastTurnStopReason === "error" || agent.state.errorMessage) {
    const msg = lastTurnErrorMessage || String(agent.state.errorMessage ?? "upstream_model_error");
    throw new Error(`model_error: ${msg}`);
  }

  const pendingDecision = decisionRequest as {
    question: string;
    options: string[];
    summary?: string;
  } | null;
  const pendingEscalation = escalationRequest as {
    reason: string;
    suggestedAction?: string;
  } | null;

  const factFallbackReply = `已完成「${input.topic.title}」任务。`;
  const finalReply = finalTurnText || lastAnyTurnText || factFallbackReply;
  const receipt: WorkerReceipt = pendingDecision
    ? workerReceiptSchema.parse({
        status: "waiting_user",
        summary: sanitizePlainSummary(
          `[${input.topic.title}] ${pendingDecision.summary || pendingDecision.question}`,
        ),
        needs_user_input: sanitizePlainSummary(
          pendingDecision.options.length > 0
            ? `${pendingDecision.question}（可选：${pendingDecision.options.join(" / ")}）`
            : pendingDecision.question,
        ),
      })
    : pendingEscalation
      ? workerReceiptSchema.parse({
          status: "waiting_user",
          summary: sanitizePlainSummary(`[${input.topic.title}] ${pendingEscalation.reason}`),
          needs_user_input: sanitizePlainSummary(
            pendingEscalation.suggestedAction ?? pendingEscalation.reason,
          ),
        })
      : workerReceiptSchema.parse({
          status: "done",
          summary: sanitizePlainSummary(`[${input.topic.title}] ${finalReply}`),
        });

  logWorkerTurnTelemetry({
    mode: "live",
    paidLlmCalls: getPaidLlmCallCount(),
    topicId: input.topic.id,
    receiptStatus: receipt.status,
    historyTotal: workerPrompt.historyTotal,
    historyIncluded: workerPrompt.historyIncluded,
    historyOmitted: workerPrompt.historyOmitted,
  });

  return {
    replyText: finalReply,
    receipt,
    blockedToolAttempts,
    ...(pendingDecision ? { decisionOptions: pendingDecision.options } : {}),
    ...(pendingEscalation && !pendingDecision ? { escalated: true } : {}),
  };
}

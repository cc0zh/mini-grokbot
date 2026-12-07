import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  type Api,
  fauxAssistantMessage,
  type fauxProvider,
  type Model,
} from "@earendil-works/pi-ai";
import {
  type DeskBlockedToolAttempt,
  type WorkerReceipt,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import { createToolGate, wrapToolsWithGate } from "../governance/tool-gate.js";
import type { WorkerTurnInput, WorkerTurnOutput } from "../orchestration/desk-coordinator.js";
import { buildWorkerUserPrompt } from "./desk-context.js";
import { formatToolDetail, sanitizePlainSummary, sleep } from "./desk-mock-helpers.js";
import {
  configureWorkerMockResponses,
  createMockFauxRuntime,
  handleWorkerMockToolEnd,
} from "./desk-mock-script.js";
import { escapePromptData } from "./prompt-data.js";
import {
  bindWorkerToolsForTopic,
  type ToolContext,
  toolProgressPhrase,
  toolRisk,
} from "./tools.js";
import type { WebCapabilityProvider, WebSearchResponse } from "./web-capabilities.js";

export type LiveModelResolution = {
  liveModel?: Model<Api>;
  liveStreamFn?: StreamFn;
};

function logWorkerTurnTelemetry(payload: {
  mode: "live" | "stub";
  paidLlmCalls: number;
  topicId: string;
  receiptStatus: WorkerReceipt["status"];
  pageCreatedOrUpdated: boolean;
  pageNudgeCount: number;
  truncationNudgeCount: number;
  historyTotal: number;
  historyIncluded: number;
  historyOmitted: number;
  hasPageOutline: boolean;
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
  env,
  capabilityRegistry,
  webProvider,
  resolveOptionalLiveModel,
  getPaidLlmCallCount,
}: {
  input: WorkerTurnInput;
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  webProvider: WebCapabilityProvider;
  resolveOptionalLiveModel: () => Promise<LiveModelResolution>;
  getPaidLlmCallCount: () => number;
}): Promise<WorkerTurnOutput> {
  const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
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
  });

  let memorySnippet = input.topic.memoryDoc;
  let latestSearch: WebSearchResponse | null = null;
  let latestFetchTitle: string | null = null;
  let currentPage = input.page;
  let pageCreatedOrUpdated = false;
  let pageNudgeCount = 0;
  let decisionRequest: { question: string; options: string[]; summary?: string } | null = null;

  const workerContext: ToolContext = {
    readTopicMemory: (targetTopicId, query) => {
      const res = input.readTopicMemory(targetTopicId, query) as
        | { ok: true; memoryDoc: string }
        | { ok: false; code: string };
      if (res.ok) memorySnippet = res.memoryDoc;
      return res;
    },
    writeMemory: (content) => input.writeMemory(content),
    readPage: (target) => {
      const res = input.readPage(target) as { ok?: boolean; page?: typeof currentPage };
      if (res?.page !== undefined) currentPage = res.page;
      return res;
    },
    writePage: (change, target) => {
      const res = input.writePage(change, target);
      if (res.accepted) {
        pageCreatedOrUpdated = true;
        const refreshed = input.readPage(
          res.pageId ? { topicId: input.topic.id, pageId: res.pageId } : target,
        ) as { ok?: boolean; page?: typeof currentPage };
        if (refreshed?.page !== undefined) currentPage = refreshed.page;
      }
      return res;
    },
    webSearch: async (query) => {
      const res = await webProvider.webSearch(query);
      if (res.ok) latestSearch = res;
      return res;
    },
    webFetch: async (url) => {
      const res = await webProvider.webFetch(url);
      if (res.ok) latestFetchTitle = res.title;
      return res;
    },
    requestUserDecision: (args) => {
      decisionRequest = {
        question: args.question,
        options: args.options ?? [],
        ...(args.summary ? { summary: args.summary } : {}),
      };
      return { accepted: true, recorded: true };
    },
    escalateToSecretary: (args) =>
      input.escalateToSecretary ? input.escalateToSecretary(args) : { accepted: false },
  };

  const gatedTools = wrapToolsWithGate(
    bindWorkerToolsForTopic(input.topic.id, capabilityRegistry, workerContext),
    workerGate,
    toolRisk,
  );

  const { liveModel, liveStreamFn } = await resolveOptionalLiveModel();
  const systemPrompt = [
    `你是主题「${input.topic.title}」（topicId=${input.topic.id}）的独立 Worker（${input.worker.name}）。`,
    "你只能操作当前主题内的记忆、搜索结果与活 Page，严禁跨主题访问；若遇到需要跨主题引用或对齐的诉求，请调用 escalate_to_secretary 上浮给全局秘书协调。",
    input.isHumanTakeover
      ? [
          "当前由用户直接旁路对话接管中：直接回应用户需求；如用户要求补充/写入/更新 Page，必须在本回合调用 write_page 完成原地修订或新增块后再回复，严禁只说“我将写入”。",
          input.page
            ? `当前已有活 Page（pageId=${input.page.id}, version=${input.page.version}），增量更新请用 write_page({ topicId: "${input.topic.id}", pageId: "${input.page.id}", change: { operation: "insert_block", expectedVersion: ${input.page.version}, afterBlockId: "${input.page.blocks.at(-1)?.id ?? ""}", text: "..." } })。`
            : `当前尚无活 Page，新建请用 write_page({ topicId: "${input.topic.id}", change: { operation: "create", blocks: ["标题\\n正文...", "- [ ] 清单项"] } })。`,
        ].join("\n")
      : input.revisionContext
        ? "这是经秘书转派的活 Page 批注修订任务：必须先调用 read_page，再对目标 block_id 调用 write_page(replace_block/insert_block) 原地修订，严禁重写整页、保留全部勾选状态；严禁只输出计划文字就结束。"
        : [
            "这是秘书派发的后台任务，执行纪律：",
            "1) 主题记忆已预装在 <topic-memory> 中，无需重复调用 read_topic_memory；若需联网查证，可并发调用 web_search/web_fetch，但必须在同一回合内调用 write_page 完成创建或原地更新后再输出简短总结。",
            "2) 若 web_search 不可用或返回失败，直接基于 <topic-memory> 与专业知识调用 write_page 落页，切勿空手结束。",
            input.page
              ? `3) 本 Worker 已有活 Page（pageId=${input.page.id}, version=${input.page.version}），请先 read_page（或按当前 expectedVersion=${input.page.version}）调用 write_page(operation="insert_block" 或 "replace_block") 原地更新；write_page 会立即返回最新 pageId/blockIds，且本回合内 read_page 可立即读到刚写入的内容。`
              : `3) 当前尚无活 Page，落页时请调用 write_page({ topicId: "${input.topic.id}", change: { operation: "create", blocks: ["标题\\n核心结论...", "- [ ] 可勾选行动项"] } })，清单项以 "- [ ] " 开头；若内容较长，可先创建核心块，再用返回的 pageId 与 blockIds 分块调用 insert_block 追加，切勿塞满单次 JSON 导致截断。`,
            "4) 若遇明显歧义或互斥落页方案需要用户拍板，调用 request_user_decision(question, options, summary) 上报卡点并结束本回合等待用户决定。",
          ].join("\n"),
  ].join("\n");

  const delayMs = input.isHumanTakeover
    ? 0
    : Number(env.WORKER_STEP_DELAY_MS ?? (liveModel ? 0 : 120));
  if (delayMs > 0) {
    await sleep(delayMs, input.signal);
  }

  let model: Model<Api>;
  let streamFn: StreamFn;
  let faux: ReturnType<typeof fauxProvider> | undefined;
  const goalTargetText =
    input.inputText.split(/\r?\n/).find((line) => line.startsWith("【执行目标】")) ??
    input.inputText;
  const isMockStall =
    !liveModel &&
    !input.isHumanTakeover &&
    /(?:模拟卡死|WATCHDOG_STALL|长时间阻塞)/i.test(goalTargetText);
  const isMockTransientError =
    !liveModel &&
    !input.isHumanTakeover &&
    /(?:模拟可恢复异常|TRANSIENT_ERROR)/i.test(goalTargetText) &&
    !input.inputText.includes("【自动重试】");
  const isMockDecision =
    /(?:待拍板|需要拍板|二选一|方案A)/i.test(goalTargetText) &&
    !input.inputText.includes("【用户拍板决定】");
  const isMockMissingPage =
    !liveModel && !input.isHumanTakeover && /MOCK_MISSING_PAGE/i.test(goalTargetText);
  const mounted = new Set(capabilityRegistry.resolveTopicPacks(input.topic.id));

  if (liveModel && liveStreamFn) {
    model = liveModel;
    streamFn = liveStreamFn;
  } else {
    const mock = createMockFauxRuntime(env, input.signal);
    faux = mock.faux;
    model = mock.model;
    streamFn = mock.streamFn;
    configureWorkerMockResponses({
      faux,
      turn: input,
      mounted,
      currentPage,
      memorySnippet,
      isMockMissingPage,
      isMockDecision,
    });
  }

  let finalTurnText = "";
  let lastAnyTurnText = "";
  let currentTurnText = "";
  let lastTurnStopReason: string | null = null;
  let lastTurnErrorMessage: string | null = null;
  let truncationNudgeCount = 0;
  const shouldRequirePageWrite =
    mounted.has("topic_page_rw") &&
    (!input.isHumanTakeover ||
      /(?:写入|更新|补充|加一条|加一段|落页|写进).*(?:Page|活页|文档)/i.test(input.inputText));

  const agent = new Agent({
    initialState: { model, systemPrompt, tools: gatedTools },
    steeringMode: "all",
    toolExecution: "parallel",
    streamFn,
  });

  if (liveModel && shouldRequirePageWrite) {
    agent.finishTurn = (turn) => {
      if (turn.message.role !== "assistant") return;
      if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") {
        return;
      }
      if (
        turn.message.stopReason === "length" &&
        !decisionRequest &&
        !pageCreatedOrUpdated &&
        truncationNudgeCount < 1
      ) {
        truncationNudgeCount += 1;
        const hint = currentPage
          ? `你上一轮输出触发了单次长度上限被截断，导致工具参数未执行。当前已有活 Page（pageId="${currentPage.id}", expectedVersion=${currentPage.version}），请改用精简分块的 write_page(insert_block/replace_block) 分步写入，不要一次性输出过长 JSON。`
          : `你上一轮输出触发了单次长度上限（write_page 参数被截断未执行）。请立刻先用 write_page({ topicId: "${input.topic.id}", change: { operation: "create", blocks: ["标题\\n核心结论...", "关键数据或方案对比..."] } }) 先落 2–3 个核心块，再用返回的 pageId 与 blockIds 调用 insert_block 追加其余区块。`;
        agent.followUp({
          role: "user",
          content: [{ type: "text", text: hint }],
          timestamp: Date.now(),
        });
        return undefined;
      }
      if (turn.toolResults.length > 0) return;
      if (decisionRequest || pageCreatedOrUpdated || pageNudgeCount >= 1) return;

      pageNudgeCount += 1;
      const shapeHint = currentPage
        ? `当前已有活 Page（pageId="${currentPage.id}", expectedVersion=${currentPage.version}, afterBlockId="${currentPage.blocks.at(-1)?.id ?? ""}"），请立即调用 write_page({ topicId: "${input.topic.id}", pageId: "${currentPage.id}", change: { operation: "insert_block", expectedVersion: ${currentPage.version}, afterBlockId: "${currentPage.blocks.at(-1)?.id ?? ""}", text: "..." } }) 或 replace_block 原地更新。`
        : `当前尚无活 Page，请立即调用 write_page({ topicId: "${input.topic.id}", change: { operation: "create", blocks: ["标题\\n核心结论...", "- [ ] 可勾选行动项"] } }) 创建活 Page。`;
      agent.followUp({
        role: "user",
        content: [
          {
            type: "text",
            text: `你刚刚只输出了文字而未实际调用 write_page，本主题活 Page 尚未更新。\n${shapeHint}\n若联网搜索失败，请直接基于 <topic-memory> 与已有知识调用 write_page 落页，切勿空手结束。`,
          },
        ],
        timestamp: Date.now(),
      });
      return undefined;
    };
  }

  let steerOpen = true;
  input.setSteerHandler?.((steerText) => {
    if (!steerOpen || input.signal.aborted) return false;
    if (faux) {
      faux.appendResponses([fauxAssistantMessage(`Worker 已收到中途插话：${steerText}`)]);
    }
    agent.steer({
      role: "user",
      content: [{ type: "text", text: `<steer>${escapePromptData(steerText)}</steer>` }],
      timestamp: Date.now(),
    });
    return true;
  });

  const revisionState = { pending: 0, total: 0 };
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
      if (faux && !input.isHumanTakeover) {
        handleWorkerMockToolEnd({
          toolName: event.toolName,
          faux,
          turn: input,
          mounted,
          currentPage,
          memorySnippet,
          latestSearch,
          latestFetchTitle,
          revisionState,
        });
      }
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
    topicPageSkeletons: input.topicPageSkeletons,
    topicMemoryDoc: input.topic.memoryDoc,
    currentTask: input.inputText,
    systemPrompt,
    tools: gatedTools,
    contextWindow: model.contextWindow,
  });

  const onAbort = () => agent.abort();
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (isMockTransientError) {
      throw new Error("TRANSIENT_UPSTREAM_TIMEOUT: 上游短暂限流，收窄范围后可重试");
    }
    if (isMockStall) {
      await sleep(Number(env.DESK_MOCK_STALL_MS ?? 30_000), input.signal);
    }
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

  const missingRequiredPage = shouldRequirePageWrite && !pendingDecision && !pageCreatedOrUpdated;
  if (missingRequiredPage && (liveModel || isMockMissingPage)) {
    const blocker =
      lastTurnStopReason === "length" ? "model_output_truncated" : "missing_page_artifact";
    const errSummary =
      lastTurnStopReason === "length"
        ? `[${input.topic.title}] 生成内容超出单轮输出上限导致写页被截断，未能生成活 Page。`
        : `[${input.topic.title}] 本轮仅输出过程说明，未实际写入活 Page。`;
    const receipt = workerReceiptSchema.parse({
      status: "error",
      summary: sanitizePlainSummary(errSummary),
      blocker,
      ...(currentPage?.id ? { page_id: currentPage.id } : {}),
    });
    logWorkerTurnTelemetry({
      mode: liveModel ? "live" : "stub",
      paidLlmCalls: getPaidLlmCallCount(),
      topicId: input.topic.id,
      receiptStatus: receipt.status,
      pageCreatedOrUpdated,
      pageNudgeCount,
      truncationNudgeCount,
      historyTotal: workerPrompt.historyTotal,
      historyIncluded: workerPrompt.historyIncluded,
      historyOmitted: workerPrompt.historyOmitted,
      hasPageOutline: input.topicPageSkeletons.length > 0,
    });
    return {
      replyText: errSummary,
      receipt,
      blockedToolAttempts,
      pageId: currentPage?.id ?? null,
    };
  }

  const factFallbackReply = currentPage
    ? `已完成「${input.topic.title}」活 Page 更新（共 ${currentPage.blocks.length} 个区块，v${currentPage.version}）。`
    : `已完成「${input.topic.title}」任务。`;
  const finalReply =
    finalTurnText ||
    (pageCreatedOrUpdated ? factFallbackReply : lastAnyTurnText) ||
    factFallbackReply;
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
        ...(currentPage?.id ? { page_id: currentPage.id } : {}),
      })
    : workerReceiptSchema.parse({
        status: "done",
        summary: sanitizePlainSummary(`[${input.topic.title}] ${finalReply}`),
        ...(currentPage?.id ? { page_id: currentPage.id } : {}),
      });

  logWorkerTurnTelemetry({
    mode: liveModel ? "live" : "stub",
    paidLlmCalls: getPaidLlmCallCount(),
    topicId: input.topic.id,
    receiptStatus: receipt.status,
    pageCreatedOrUpdated,
    pageNudgeCount,
    truncationNudgeCount,
    historyTotal: workerPrompt.historyTotal,
    historyIncluded: workerPrompt.historyIncluded,
    historyOmitted: workerPrompt.historyOmitted,
    hasPageOutline: input.topicPageSkeletons.length > 0,
  });

  return {
    replyText: finalReply,
    receipt,
    blockedToolAttempts,
    pageId: currentPage?.id ?? null,
    ...(currentPage ? { blockCount: currentPage.blocks.length } : {}),
    ...(pendingDecision ? { decisionOptions: pendingDecision.options } : {}),
  };
}

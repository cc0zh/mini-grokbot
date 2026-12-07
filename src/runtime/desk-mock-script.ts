import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type Api,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Model,
} from "@earendil-works/pi-ai";
import type {
  CapabilityPackId,
  DeskBlockedToolAttempt,
  PageChange,
  TopicPage,
} from "../contracts/index.js";
import type { ToolGate } from "../governance/tool-gate.js";
import type { SecretaryTurnInput, WorkerTurnInput } from "../orchestration/desk-coordinator.js";
import { extractBrief } from "./desk-context.js";
import {
  buildSynthesizedBlocks,
  detectForbiddenSecretaryTargets,
  extractRecentHandbackRecall,
  formatCallbackTriageReply,
  parseCallbackUpdates,
  pickTargetTopic,
  sleep,
} from "./desk-mock-helpers.js";
import { toolRisk } from "./tools.js";
import type { WebSearchResponse } from "./web-capabilities.js";

const DEFAULT_CONTEXT_WINDOW = 273_000;

export function createMockFauxRuntime(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): {
  faux: ReturnType<typeof fauxProvider>;
  model: Model<Api>;
  streamFn: StreamFn;
} {
  const faux = fauxProvider({ api: "faux", tokenSize: { min: 64, max: 64 } });
  const scripted = createModels();
  scripted.setProvider(faux.provider);
  const mockModel = faux.getModel();
  const model: Model<Api> = {
    ...mockModel,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: 2048,
  };
  const mockStreamDelayMs = Number(env.DESK_MOCK_STREAM_MS ?? 0);
  const streamFn: StreamFn = async (m, ctx, opts) => {
    if (mockStreamDelayMs > 0) {
      await sleep(mockStreamDelayMs, opts?.signal ?? signal).catch(() => undefined);
    }
    return scripted.streamSimple(m, ctx, opts);
  };
  return { faux, model, streamFn };
}

export function configureSecretaryMockResponses(input: {
  faux: ReturnType<typeof fauxProvider>;
  turn: SecretaryTurnInput;
  secretaryGate: ToolGate;
  blockedToolAttempts: DeskBlockedToolAttempt[];
}): void {
  const { faux, turn, secretaryGate, blockedToolAttempts } = input;
  const forbiddenTargets =
    turn.revisionContext || turn.isCallbackTurn
      ? []
      : detectForbiddenSecretaryTargets(turn.inputText);

  if (turn.isCallbackTurn) {
    const parsedUpdates = parseCallbackUpdates(turn.inputText);
    const recoverable = turn.allowCallbackDispatch
      ? parsedUpdates.find(
          (u) =>
            u.kind === "worker_error" &&
            u.retryBudget === "1" &&
            (/TRANSIENT_/i.test(u.blocker) || /临时异常|限流|timeout/i.test(u.summary)),
        )
      : undefined;
    if (recoverable) {
      const targetTopic = pickTargetTopic(recoverable.summary, turn.topics, recoverable.topicId);
      if (targetTopic) {
        faux.setResponses([
          fauxAssistantMessage(
            fauxToolCall("dispatch_worker", {
              topicId: targetTopic.id,
              brief: extractBrief(`自动重试：${targetTopic.title}任务`, 30),
              prompt: `【自动重试】上一轮因临时异常失败（${recoverable.summary}），请收窄查询范围后重新完成「${targetTopic.title}」任务并更新活 Page。`,
              requiresApproval: false,
              ...(recoverable.workerSessionId
                ? { workerSessionId: recoverable.workerSessionId }
                : {}),
            }),
          ),
        ]);
        return;
      }
    }
    faux.setResponses([fauxAssistantMessage(formatCallbackTriageReply(turn.inputText))]);
    return;
  }

  if (turn.revisionContext) {
    const rev = turn.revisionContext;
    const targetTopic = pickTargetTopic(turn.inputText, turn.topics, turn.preferredTopicId);
    if (!targetTopic) {
      faux.setResponses([fauxAssistantMessage("未找到关联主题，无法派发修订。 ")]);
      return;
    }
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("dispatch_worker", {
          topicId: targetTopic.id,
          brief: extractBrief(`按批注修订「${targetTopic.title}」活页`, 30),
          prompt: turn.inputText,
          requiresApproval: false,
          workerSessionId: rev.workerSessionId,
        }),
      ),
    ]);
    return;
  }

  if (forbiddenTargets.length > 0) {
    for (const target of forbiddenTargets) {
      const dec = secretaryGate.evaluate(target, toolRisk(target), { query: turn.inputText });
      if (!dec.allowed) {
        blockedToolAttempts.push({ toolName: target, code: dec.code });
      }
    }
    const deniedSummary = blockedToolAttempts.map((a) => `${a.toolName} -> ${a.code}`).join("；");
    faux.setResponses([
      fauxAssistantMessage(
        `控制面已拦截越权调用（${deniedSummary}）。秘书仅负责派发与读取结构化回执，如需执行搜索或写 Page，请先派发对应主题的 Worker。`,
      ),
    ]);
    return;
  }

  if (/(?:列出|有哪些|查看).*(?:主题|Topic)/i.test(turn.inputText)) {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("list_topics", {})),
      fauxAssistantMessage(
        `当前共有 ${turn.topics.length} 个长期主题：${turn.topics.map((t) => `「${t.title}」`).join("、")}。请告诉我你想推进哪一项。`,
      ),
    ]);
    return;
  }

  if (/(?:查看|读取).*(?:回执|receipt|进展)/i.test(turn.inputText)) {
    const targetTopic = pickTargetTopic(turn.inputText, turn.topics, turn.preferredTopicId);
    const worker = targetTopic?.workers.at(-1);
    faux.setResponses(
      worker
        ? [
            fauxAssistantMessage(
              fauxToolCall("get_worker_receipt", { workerSessionId: worker.id }),
            ),
            fauxAssistantMessage(
              worker.lastReceipt
                ? `主题「${targetTopic?.title}」最新结构化回执（${worker.lastReceipt.status}）：${worker.lastReceipt.summary}`
                : `主题「${targetTopic?.title}」下的 Worker 当前状态为 ${worker.workerState}，暂无完成回执。`,
            ),
          ]
        : [fauxAssistantMessage("当前主题下还没有 Worker 记录，先派发一个任务吧。")],
    );
    return;
  }

  if (
    !/(?:先发确认卡|先确认|发确认卡)/i.test(turn.inputText) &&
    /(?:(?:刚才|刚刚|前面|上面|旁路|交回).*(?:改了什么|做了什么|同步了什么|改动.*什么|什么改动)|(?:刚才|刚刚|旁路).*改.*什么|我.*(?:刚才|刚刚).*(?:改|加|写).*什么)/i.test(
      turn.inputText,
    )
  ) {
    const recalled = extractRecentHandbackRecall(turn.history, turn.situation);
    faux.setResponses([
      fauxAssistantMessage(
        recalled
          ? `根据交回同步信息，${recalled}。相关改动已保留在对应活 Page 与主题上下文中，接下来我可以继续帮你细化压测或补充边界清单。`
          : "当前还没有收到新的旁路交回变更记录；需要我检查哪个主题的活 Page 进展吗？",
      ),
    ]);
    return;
  }

  if (
    /(?:先同步|先聊|先记下|先别派|先说背景|同步下背景|同步一下背景)/i.test(turn.inputText) &&
    !/(?:帮我整理|帮我产出|帮我写|帮我调研|生成|开始派|派发|修订|更新|产出|先发确认卡)/i.test(
      turn.inputText,
    )
  ) {
    faux.setResponses([
      fauxAssistantMessage(
        "收到，已记下这部分背景与重点要求。你可以继续补充约束或告诉我直接开始整理，我会整合前后文再撰写完整指令派发给主题 Worker。",
      ),
    ]);
    return;
  }

  const targetTopic = pickTargetTopic(turn.inputText, turn.topics, turn.preferredTopicId);
  if (!targetTopic) {
    faux.setResponses([
      fauxAssistantMessage("当前还没有任何长期主题，请先在左栏新建一个主题后再派发任务。"),
    ]);
    return;
  }
  const targetWorker = targetTopic.workers.at(-1);
  const requiresApproval = /(?:先发确认卡|先确认|发确认卡|确认后再派|审批后再派)/.test(
    turn.inputText,
  );
  const cleanGoal = turn.inputText
    .replace(/^(?:请先发确认卡再派发[:：]?|请先确认再派发[:：]?)\s*/u, "")
    .trim();
  const priorUsers = turn.history
    .filter((msg) => msg.author === "user" && !msg.text.trimStart().startsWith("<desk-updates"))
    .slice(-3)
    .map((msg) => msg.text.replace(/\s+/g, " ").trim());
  const situationTopic = turn.situation.topics.find((t) => t.topicId === targetTopic.id);
  const pageHint =
    situationTopic && situationTopic.pages.length > 0
      ? situationTopic.pages.map((p) => `${p.title}(v${p.version})`).join("、")
      : "";
  const selfContainedPrompt = [
    `【执行目标】围绕主题「${targetTopic.title}」完成：${cleanGoal}`,
    `【综合前文讨论与约束】${priorUsers.length > 0 ? priorUsers.join("；") : "（本轮首次交代）"}；本次核心要求：${cleanGoal}`,
    `【活 Page 落点要求】${pageHint ? `基于既有活 Page（${pageHint}）原地补充修订并保留已有勾选，` : "新建主题活 Page，"}提炼结构化结论与可执行清单，完成后回传 <=300 字纯文本摘要。`,
  ].join("\n");
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("dispatch_worker", {
        topicId: targetTopic.id,
        brief: extractBrief(cleanGoal, 30),
        prompt: selfContainedPrompt,
        requiresApproval,
        ...(targetWorker ? { workerSessionId: targetWorker.id } : {}),
      }),
    ),
  ]);
}

export function appendSecretaryDispatchAck(input: {
  faux: ReturnType<typeof fauxProvider>;
  turn: SecretaryTurnInput;
  dispatchedTopicId?: string;
  dispatchResultCode?: string;
}): void {
  const targetTopic = input.turn.topics.find((t) => t.id === input.dispatchedTopicId);
  const label = targetTopic ? `「${targetTopic.title}」` : "该主题";
  if (input.dispatchResultCode === "worker_human_taken_over") {
    input.faux.appendResponses([
      fauxAssistantMessage(
        `${label}的 Worker 当前正处于「旁路接管中」，秘书自动派发已强制退避。如需恢复托管，请在该 Worker 会话中点击「交回秘书」。`,
      ),
    ]);
  } else if (input.dispatchResultCode === "approval_required") {
    const revCount = input.turn.revisionContext?.annotations.length ?? 0;
    input.faux.appendResponses([
      fauxAssistantMessage(
        revCount > 0
          ? `已汇总 ${revCount} 条批注并生成派活确认卡，请点击「同意派发」由${label} Worker 原地块级修订（保留全部勾选状态）。`
          : `已为${label}生成派活确认卡，请在下方点击「同意派发」后由后台 Worker 静默执行。`,
      ),
    ]);
  } else {
    input.faux.appendResponses([fauxAssistantMessage(`已直派给${label}的 Worker 后台执行。`)]);
  }
}

export function configureWorkerMockResponses(input: {
  faux: ReturnType<typeof fauxProvider>;
  turn: WorkerTurnInput;
  mounted: ReadonlySet<CapabilityPackId>;
  currentPage: TopicPage | null;
  memorySnippet: string;
  isMockMissingPage: boolean;
  isMockDecision: boolean;
}): void {
  const { faux, turn, mounted, currentPage, memorySnippet, isMockMissingPage, isMockDecision } =
    input;
  const hasMemory = mounted.has("topic_memory");
  const hasWeb = mounted.has("web_search_fetch");
  const hasPage = mounted.has("topic_page_rw");

  if (turn.isHumanTakeover) {
    const wantsPageUpdate =
      hasPage && /(?:写入|更新|补充|加一条|加一段).*Page|写进文档/i.test(turn.inputText);
    if (wantsPageUpdate) {
      const change: PageChange = currentPage
        ? {
            operation: "insert_block",
            expectedVersion: currentPage.version,
            afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
            text: `人工补充 · ${turn.inputText.trim()}`,
          }
        : {
            operation: "create",
            blocks: [`${turn.topic.title} · 人工协同记录`, `补充说明：${turn.inputText.trim()}`],
          };
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("write_page", { topicId: turn.topic.id, change })),
        fauxAssistantMessage(
          `已按你的旁路指令原地更新主题「${turn.topic.title}」的 Page（已保留既有勾选状态）。`,
        ),
      ]);
    } else {
      faux.setResponses([
        fauxAssistantMessage(
          `已收到你的旁路指令：「${turn.inputText.trim().slice(0, 80)}」。当前由你直接接管「${turn.topic.title}」执行线程，秘书自动调度保持退避；需要我继续整理时随时告诉我或点击「交回秘书」。`,
        ),
      ]);
    }
    return;
  }

  if (isMockMissingPage) {
    faux.setResponses([fauxAssistantMessage("我先读取本主题记忆，并同时联网检索权威来源。")]);
  } else if (isMockDecision) {
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("request_user_decision", {
          question: "请拍板落页侧重点：优先补齐线上压测数据，还是先收敛故障降级预案？",
          options: ["方案 A：优先线上压测与容量指标", "方案 B：优先故障降级与熔断预案"],
          summary: "存在两个互斥落页方向，等待用户拍板后再产出活 Page。",
        }),
      ),
      fauxAssistantMessage(
        "当前存在两个互斥方案需要你拍板：方案 A（优先线上压测与容量指标）或方案 B（优先故障降级与熔断预案），请在右侧卡片确认。",
      ),
    ]);
  } else if (turn.revisionContext && hasPage) {
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("read_page", {
          topicId: turn.topic.id,
          pageId: turn.revisionContext.pageId,
        }),
      ),
    ]);
  } else if (hasMemory) {
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("read_topic_memory", {
          topicId: turn.topic.id,
          query: turn.inputText,
        }),
      ),
    ]);
  } else if (hasWeb) {
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("web_search", { query: `${turn.topic.title} ${turn.inputText}` }),
      ),
    ]);
  } else if (hasPage) {
    const blocks = buildSynthesizedBlocks({
      topic: turn.topic,
      task: turn.inputText,
      memorySnippet,
      searchResult: null,
      fetchTitle: null,
    });
    const change: PageChange = currentPage
      ? {
          operation: "insert_block",
          expectedVersion: currentPage.version,
          afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
          text: `增量更新：${turn.inputText.trim().slice(0, 120)}`,
        }
      : { operation: "create", blocks };
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write_page", { topicId: turn.topic.id, change })),
      fauxAssistantMessage(`已完成「${turn.topic.title}」的 Page 输出。`),
    ]);
  } else {
    faux.setResponses([
      fauxAssistantMessage(
        `已完成「${turn.topic.title}」任务处理：${turn.inputText.slice(0, 100)}`,
      ),
    ]);
  }
}

export function handleWorkerMockToolEnd(input: {
  toolName: string;
  faux: ReturnType<typeof fauxProvider>;
  turn: WorkerTurnInput;
  mounted: ReadonlySet<CapabilityPackId>;
  currentPage: TopicPage | null;
  memorySnippet: string;
  latestSearch: WebSearchResponse | null;
  latestFetchTitle: string | null;
  revisionState: { pending: number; total: number };
}): void {
  const {
    toolName,
    faux,
    turn,
    mounted,
    currentPage,
    memorySnippet,
    latestSearch,
    latestFetchTitle,
  } = input;
  if (toolName === "read_page" && turn.revisionContext) {
    if (!currentPage) {
      faux.appendResponses([fauxAssistantMessage("未找到待修订的 Page。")]);
      return;
    }
    const grouped = new Map<string, string[]>();
    for (const item of turn.revisionContext.annotations) {
      const list = grouped.get(item.blockId) ?? [];
      list.push(item.body.trim());
      grouped.set(item.blockId, list);
    }
    const toolMessages = [];
    for (const [blockId, notes] of grouped.entries()) {
      const block = currentPage.blocks.find((b) => b.id === blockId);
      if (!block) continue;
      const combined = notes.join("；");
      const checklistMatch = /^((?:-\s*\[[ xX]\]|\[[ xX]\]|☐|☑)\s*)(.*)$/s.exec(block.text);
      const revisedText = checklistMatch
        ? `${checklistMatch[1]}${checklistMatch[2]}（已按批注修订：${combined}）`
        : `${block.text}\n【按批注修订】${combined}`;
      toolMessages.push(
        fauxAssistantMessage(
          fauxToolCall("write_page", {
            topicId: turn.topic.id,
            pageId: currentPage.id,
            change: {
              operation: "replace_block",
              expectedVersion: currentPage.version,
              blockId,
              text: revisedText,
            },
          }),
        ),
      );
    }
    if (toolMessages.length === 0) {
      faux.appendResponses([fauxAssistantMessage("未匹配到可修订的目标区块，已保留原 Page。")]);
      return;
    }
    input.revisionState.pending = toolMessages.length;
    input.revisionState.total = toolMessages.length;
    faux.appendResponses(toolMessages);
    return;
  }

  if (toolName === "write_page" && turn.revisionContext) {
    input.revisionState.pending -= 1;
    if (input.revisionState.pending === 0 && currentPage) {
      faux.appendResponses([
        fauxAssistantMessage(
          `已按 ${turn.revisionContext.annotations.length} 条批注原地修订 ${input.revisionState.total} 个区块（v${currentPage.version + 1}），全部既有勾选状态已完整保留。`,
        ),
      ]);
    }
    return;
  }

  if (toolName === "read_topic_memory") {
    if (mounted.has("web_search_fetch")) {
      faux.appendResponses([
        fauxAssistantMessage(
          fauxToolCall("web_search", {
            query: `${turn.topic.title} ${turn.inputText.slice(0, 80)}`,
          }),
        ),
      ]);
    } else if (mounted.has("topic_page_rw")) {
      const blocks = buildSynthesizedBlocks({
        topic: turn.topic,
        task: turn.inputText,
        memorySnippet,
        searchResult: null,
        fetchTitle: null,
      });
      const change: PageChange = currentPage
        ? {
            operation: "insert_block",
            expectedVersion: currentPage.version,
            afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
            text: `记忆梳理：${turn.inputText.trim().slice(0, 120)}`,
          }
        : { operation: "create", blocks };
      faux.appendResponses([
        fauxAssistantMessage(fauxToolCall("write_page", { topicId: turn.topic.id, change })),
        fauxAssistantMessage(`已读取「${turn.topic.title}」主题资料并更新活 Page。`),
      ]);
    } else {
      faux.appendResponses([
        fauxAssistantMessage(`已读取主题「${turn.topic.title}」背景资料并完成整理。`),
      ]);
    }
    return;
  }

  if (toolName === "web_search") {
    const firstUrl =
      latestSearch?.results[0]?.url ?? "https://desk.local.invalid/notes/topic-brief";
    faux.appendResponses([fauxAssistantMessage(fauxToolCall("web_fetch", { url: firstUrl }))]);
    return;
  }

  if (toolName === "web_fetch") {
    if (mounted.has("topic_page_rw")) {
      const blocks = buildSynthesizedBlocks({
        topic: turn.topic,
        task: turn.inputText,
        memorySnippet,
        searchResult: latestSearch,
        fetchTitle: latestFetchTitle,
      });
      const change: PageChange = currentPage
        ? {
            operation: "insert_block",
            expectedVersion: currentPage.version,
            afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
            text: `${blocks[2] ?? blocks[0]}`,
          }
        : { operation: "create", blocks };
      faux.appendResponses([
        fauxAssistantMessage(fauxToolCall("write_page", { topicId: turn.topic.id, change })),
        fauxAssistantMessage(
          `已结合「${turn.topic.title}」背景资料与公开调研，${currentPage ? "原地补充" : "创建"}活 Page。`,
        ),
      ]);
    } else {
      faux.appendResponses([
        fauxAssistantMessage(`已完成「${turn.topic.title}」联网调研（原始网页保留在 Worker 侧）。`),
      ]);
    }
  }
}

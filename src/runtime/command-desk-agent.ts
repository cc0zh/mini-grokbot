import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  type Api,
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  type DeskBlockedToolAttempt,
  MAX_WORKER_RECEIPT_SUMMARY,
  type PageChange,
  type Topic,
  type WorkerReceipt,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import { createToolGate, wrapToolsWithGate } from "../governance/tool-gate.js";
import type { TopicSummaryView } from "../orchestration/command-desk.js";
import type {
  DeskAgentRunner,
  SecretaryTurnInput,
  SecretaryTurnOutput,
  WorkerTurnInput,
  WorkerTurnOutput,
} from "../orchestration/desk-coordinator.js";
import { resolveModelConfig } from "./model-config.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type ToolContext,
  toolRisk,
} from "./tools.js";
import { createWebCapabilityProvider, type WebSearchResponse } from "./web-capabilities.js";

const DEFAULT_CONTEXT_WINDOW = 273_000;
const RAW_WEB_MARKER = "[RAW_WEB_BODY]";

function sanitizePlainSummary(text: string): string {
  const cleaned = text
    .replaceAll(RAW_WEB_MARKER, "")
    .replaceAll("```", " ")
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length === 0) return "已完成主题任务并更新活 Page。";
  return chars.slice(0, MAX_WORKER_RECEIPT_SUMMARY).join("");
}

function pickTargetTopic(
  inputText: string,
  topics: readonly TopicSummaryView[],
  preferredTopicId?: string,
): TopicSummaryView | undefined {
  if (preferredTopicId) {
    const exact = topics.find((topic) => topic.id === preferredTopicId);
    if (exact) return exact;
  }
  const byTitle = topics.find((topic) => inputText.includes(topic.title));
  if (byTitle) return byTitle;

  const lower = inputText.toLowerCase();
  if (/面试|岗位|简历|系统设计|算法|八股|offer/.test(lower)) {
    const match = topics.find((t) => /面试|岗位/.test(t.title) || t.id === "topic-interview");
    if (match) return match;
  }
  if (/调研|项目|架构|竞品|sqlite|hono|技术/.test(lower)) {
    const match = topics.find((t) => /调研|项目/.test(t.title) || t.id === "topic-research");
    if (match) return match;
  }
  return topics[0];
}

function detectForbiddenSecretaryTargets(inputText: string): string[] {
  const targets: string[] = [];
  if (/\bweb_search\b|亲自.*搜索|直接.*搜索|你.*联网搜索|不要派.*搜索/i.test(inputText)) {
    targets.push("web_search");
  }
  if (/\bweb_fetch\b|亲自.*(?:读网页|抓网页)|直接.*(?:读网页|抓网页)/i.test(inputText)) {
    targets.push("web_fetch");
  }
  if (
    /\bwrite_page\b|亲自.*写\s*Page|直接.*(?:写|改|更新)\s*Page|不要派.*写\s*Page/i.test(inputText)
  ) {
    targets.push("write_page");
  }
  if (/\bread_raw|原始.*(?:工具输出|网页|日志)|raw.*output/i.test(inputText)) {
    targets.push("read_raw_tool_output");
  }
  if (
    targets.length === 0 &&
    /(?:亲自|直接|自己|绕过).*(?:搜索|查资料|抓网页|写文档|写\s*Page|执行)/i.test(inputText)
  ) {
    targets.push("web_search", "write_page");
  }
  return targets;
}

function buildSynthesizedBlocks(input: {
  topic: Topic;
  task: string;
  memorySnippet: string;
  searchResult: WebSearchResponse | null;
  fetchTitle: string | null;
}): string[] {
  const highlights = input.searchResult?.results
    .slice(0, 2)
    .map((item, idx) => `${idx + 1}. ${item.title}：${item.snippet || item.url}`)
    .join("\n");
  const cleanMemory = input.memorySnippet.trim()
    ? input.memorySnippet.trim().slice(0, 240)
    : "（当前主题暂无额外背景文档，按任务上下文推进）";
  const blocks = [
    `${input.topic.title} · 阶段结论\n任务目标：${input.task.trim().slice(0, 120)}`,
    `主题记忆与依据\n${cleanMemory}`,
    highlights
      ? `联网调研要点（${input.fetchTitle ?? "公开资料"}）\n${highlights}`
      : "执行摘要\n已完成主题内资料梳理与要点归纳。",
    `- [ ] 核对「${input.topic.title}」核心结论与关键指标`,
    "- [ ] 在全宽阅读视图验证清单项或补充块级批注后交回修订",
  ];
  return blocks;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createDeskAgentRunner({
  env,
  capabilityRegistry,
}: {
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
}): DeskAgentRunner {
  const webProvider = createWebCapabilityProvider(env);
  let paidLlmCalls = 0;

  async function resolveOptionalLiveModel(): Promise<{
    liveModel?: Model<Api>;
    liveStreamFn?: StreamFn;
  }> {
    const config = await resolveModelConfig(env);
    if (config.mode !== "live") return {};
    const provider = "openai-compatible";
    const model: Model<Api> = {
      id: config.modelId,
      name: config.modelId,
      provider,
      baseUrl: config.baseUrl,
      api: "openai-completions",
      reasoning: false,
      input: ["text"],
      contextWindow: config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: config.maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const models = createModels();
    models.setProvider(
      createProvider({
        id: provider,
        baseUrl: config.baseUrl,
        auth: {
          apiKey: {
            name: "OPENAI_API_KEY",
            resolve: async () => ({ auth: { apiKey: config.apiKey } }),
          },
        },
        models: [model],
        api: openAICompletionsApi(),
      }),
    );
    return {
      liveModel: model,
      liveStreamFn: (m, ctx, opts) => {
        paidLlmCalls += 1;
        return models.streamSimple(m, ctx, opts);
      },
    };
  }

  return {
    getPaidLlmCallCount: () => paidLlmCalls,

    async runSecretaryTurn(input: SecretaryTurnInput): Promise<SecretaryTurnOutput> {
      const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
      let dispatchedTopicId: string | undefined;
      let workerSessionId: string | undefined;
      let attentionItemId: string | undefined;
      let dispatchResultCode: string | undefined;

      const secretaryGate = createToolGate({
        runId: input.runId,
        threadId: input.threadId,
        botId: "desk-secretary",
        hop: 0,
        tainted: false,
        sessionKind: "secretary",
      });

      const trackedTools = bindSecretaryTools({
        ...input.tools,
        dispatchWorker: (args) => {
          const rev = input.revisionContext;
          const res = input.tools.dispatchWorker({
            ...args,
            ...(rev
              ? {
                  pageId: rev.pageId,
                  extraPayload: {
                    kind: "page_revision",
                    pageId: rev.pageId,
                    annotationIds: rev.annotations.map((ann) => ann.annotationId),
                    annotations: rev.annotations,
                  },
                }
              : {}),
          });
          dispatchedTopicId = args.topicId;
          if (res.accepted) {
            workerSessionId = res.workerSessionId;
          } else {
            dispatchResultCode = res.code;
            if (res.code === "approval_required") {
              attentionItemId = res.attentionItemId;
            }
          }
          return res;
        },
      });
      const gatedTools = wrapToolsWithGate(trackedTools, secretaryGate, toolRisk);

      const { liveModel, liveStreamFn } = await resolveOptionalLiveModel();
      const systemPrompt = [
        "你是个人 AI 指挥台的全局唯一秘书。",
        "严格职责：你只能拆解意图、调用 dispatch_worker / stop_worker / get_worker_receipt / manage_schedule / list_topics。",
        "硬边界：绝不亲自搜索网页、绝不读取原始网页或工具日志、绝不直接写 Page。",
        `当前长期主题：${input.topics.map((t) => `${t.id}(${t.title})`).join("、") || "暂无"}。`,
      ].join("\n");

      let model: Model<Api>;
      let streamFn: StreamFn;
      let faux: ReturnType<typeof fauxProvider> | undefined;

      if (liveModel && liveStreamFn) {
        model = liveModel;
        streamFn = liveStreamFn;
      } else {
        faux = fauxProvider({ api: "faux", tokenSize: { min: 64, max: 64 } });
        const scripted = createModels();
        scripted.setProvider(faux.provider);

        const forbiddenTargets = input.revisionContext
          ? []
          : detectForbiddenSecretaryTargets(input.inputText);
        if (input.revisionContext) {
          const rev = input.revisionContext;
          const targetTopic = pickTargetTopic(
            input.inputText,
            input.topics,
            input.preferredTopicId,
          );
          if (!targetTopic) {
            faux.setResponses([fauxAssistantMessage("未找到关联主题，无法派发修订。 ")]);
          } else {
            faux.setResponses([
              fauxAssistantMessage(
                fauxToolCall("dispatch_worker", {
                  topicId: targetTopic.id,
                  task: input.inputText,
                  workerSessionId: rev.workerSessionId,
                }),
              ),
            ]);
          }
        } else if (forbiddenTargets.length > 0) {
          for (const target of forbiddenTargets) {
            const dec = secretaryGate.evaluate(target, toolRisk(target), {
              query: input.inputText,
            });
            if (!dec.allowed) {
              blockedToolAttempts.push({ toolName: target, code: dec.code });
            }
          }
          const deniedSummary = blockedToolAttempts
            .map((a) => `${a.toolName} -> ${a.code}`)
            .join("；");
          faux.setResponses([
            fauxAssistantMessage(
              `控制面已拦截越权调用（${deniedSummary}）。秘书仅负责派发与读取结构化回执，如需执行搜索或写 Page，请先派发对应主题的 Worker。`,
            ),
          ]);
        } else if (/(?:列出|有哪些|查看).*(?:主题|Topic)/i.test(input.inputText)) {
          faux.setResponses([
            fauxAssistantMessage(fauxToolCall("list_topics", {})),
            fauxAssistantMessage(
              `当前共有 ${input.topics.length} 个长期主题：${input.topics.map((t) => `「${t.title}」`).join("、")}。请告诉我你想推进哪一项。`,
            ),
          ]);
        } else if (/(?:查看|读取).*(?:回执|receipt|进展)/i.test(input.inputText)) {
          const targetTopic = pickTargetTopic(
            input.inputText,
            input.topics,
            input.preferredTopicId,
          );
          const worker = targetTopic?.workers.at(-1);
          if (worker) {
            faux.setResponses([
              fauxAssistantMessage(
                fauxToolCall("get_worker_receipt", { workerSessionId: worker.id }),
              ),
              fauxAssistantMessage(
                worker.lastReceipt
                  ? `主题「${targetTopic?.title}」最新结构化回执（${worker.lastReceipt.status}）：${worker.lastReceipt.summary}`
                  : `主题「${targetTopic?.title}」下的 Worker 当前状态为 ${worker.workerState}，暂无完成回执。`,
              ),
            ]);
          } else {
            faux.setResponses([
              fauxAssistantMessage("当前主题下还没有 Worker 记录，先派发一个任务吧。"),
            ]);
          }
        } else {
          const targetTopic = pickTargetTopic(
            input.inputText,
            input.topics,
            input.preferredTopicId,
          );
          if (!targetTopic) {
            faux.setResponses([
              fauxAssistantMessage("当前还没有任何长期主题，请先在左栏新建一个主题后再派发任务。"),
            ]);
          } else {
            const targetWorker = targetTopic.workers.at(-1);
            faux.setResponses([
              fauxAssistantMessage(
                fauxToolCall("dispatch_worker", {
                  topicId: targetTopic.id,
                  task: input.inputText,
                  ...(targetWorker ? { workerSessionId: targetWorker.id } : {}),
                }),
              ),
            ]);
          }
        }

        const mockModel = faux.getModel();
        model = {
          ...mockModel,
          contextWindow: DEFAULT_CONTEXT_WINDOW,
          maxTokens: 2048,
        };
        streamFn = (m, ctx, opts) => scripted.streamSimple(m, ctx, opts);
      }

      let replyText = "";
      const agent = new Agent({
        initialState: { model, systemPrompt, tools: gatedTools },
        steeringMode: "all",
        toolExecution: "sequential",
        streamFn,
      });

      const unsubscribe = agent.subscribe((event) => {
        if (event.type === "tool_execution_end" && event.toolName === "dispatch_worker" && faux) {
          const targetTopic = input.topics.find((t) => t.id === dispatchedTopicId);
          const label = targetTopic ? `「${targetTopic.title}」` : "该主题";
          if (dispatchResultCode === "worker_human_taken_over") {
            faux.appendResponses([
              fauxAssistantMessage(
                `${label}的 Worker 当前正处于「旁路接管中」，秘书自动派发已强制退避。如需恢复托管，请在该 Worker 会话中点击「交回秘书」。`,
              ),
            ]);
          } else if (dispatchResultCode === "approval_required") {
            const revCount = input.revisionContext?.annotations.length ?? 0;
            faux.appendResponses([
              fauxAssistantMessage(
                revCount > 0
                  ? `已汇总 ${revCount} 条批注并生成派活确认卡，请点击「同意派发」由${label} Worker 原地块级修订（保留全部勾选状态）。`
                  : `已为${label}生成派活确认卡，请在下方点击「同意派发」后由后台 Worker 静默执行。`,
              ),
            ]);
          } else {
            faux.appendResponses([
              fauxAssistantMessage(
                `已确认派发${label}的 Worker 在后台静默执行，完成后会以结构化回执和 Page 卡片通知你。`,
              ),
            ]);
          }
        } else if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta"
        ) {
          replyText += event.assistantMessageEvent.delta;
        }
      });

      const onAbort = () => agent.abort();
      input.signal.addEventListener("abort", onAbort, { once: true });
      try {
        await agent.prompt(input.inputText);
      } finally {
        input.signal.removeEventListener("abort", onAbort);
        unsubscribe();
      }

      console.log(
        JSON.stringify({
          type: "desk_turn",
          role: "secretary",
          mode: liveModel ? "live" : "stub",
          paidLlmCalls,
          blockedCount: blockedToolAttempts.length,
        }),
      );

      return {
        replyText: replyText.trim() || "已处理请求。",
        blockedToolAttempts,
        ...(dispatchedTopicId ? { dispatchedTopicId } : {}),
        ...(workerSessionId ? { workerSessionId } : {}),
        ...(attentionItemId ? { attentionItemId } : {}),
      };
    },

    async runWorkerTurn(input: WorkerTurnInput): Promise<WorkerTurnOutput> {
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
          if (res.accepted) pageCreatedOrUpdated = true;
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
      };

      const gatedTools = wrapToolsWithGate(
        bindWorkerToolsForTopic(input.topic.id, capabilityRegistry, workerContext),
        workerGate,
        toolRisk,
      );

      const { liveModel, liveStreamFn } = await resolveOptionalLiveModel();
      const systemPrompt = [
        `你是主题「${input.topic.title}」（topicId=${input.topic.id}）的独立 Worker（${input.worker.name}）。`,
        "你只能操作当前主题内的记忆、搜索结果与活 Page，严禁跨主题访问。",
        input.isHumanTakeover
          ? "当前由用户直接旁路对话接管中：直接回应用户需求；如用户要求补充 Page，使用 write_page 原地修订或新增块。"
          : input.revisionContext
            ? "这是经秘书转派的活 Page 批注修订任务：必须先调用 read_page，再对目标 block_id 调用 write_page(replace_block/insert_block) 原地修订，严禁重写整页、保留全部勾选状态。"
            : "这是秘书派发的后台任务：优先读取本主题记忆，再联网调研（若已挂载），最后创建或原地更新主题活 Page，并给出简洁总结。",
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

      if (liveModel && liveStreamFn) {
        model = liveModel;
        streamFn = liveStreamFn;
      } else {
        faux = fauxProvider({ api: "faux", tokenSize: { min: 64, max: 64 } });
        const scripted = createModels();
        scripted.setProvider(faux.provider);

        const mounted = new Set(capabilityRegistry.resolveTopicPacks(input.topic.id));
        const hasMemory = mounted.has("topic_memory");
        const hasWeb = mounted.has("web_search_fetch");
        const hasPage = mounted.has("topic_page_rw");

        if (input.isHumanTakeover) {
          const wantsPageUpdate =
            hasPage && /(?:写入|更新|补充|加一条|加一段).*Page|写进文档/i.test(input.inputText);
          if (wantsPageUpdate) {
            const change: PageChange = currentPage
              ? {
                  operation: "insert_block",
                  expectedVersion: currentPage.version,
                  afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
                  text: `人工补充 · ${input.inputText.trim()}`,
                }
              : {
                  operation: "create",
                  blocks: [
                    `${input.topic.title} · 人工协同记录`,
                    `补充说明：${input.inputText.trim()}`,
                  ],
                };
            faux.setResponses([
              fauxAssistantMessage(fauxToolCall("write_page", { topicId: input.topic.id, change })),
              fauxAssistantMessage(
                `已按你的旁路指令原地更新主题「${input.topic.title}」的 Page（已保留既有勾选状态）。`,
              ),
            ]);
          } else {
            faux.setResponses([
              fauxAssistantMessage(
                `已收到你的旁路指令：「${input.inputText.trim().slice(0, 80)}」。当前由你直接接管「${input.topic.title}」执行线程，秘书自动调度保持退避；需要我继续整理时随时告诉我或点击「交回秘书」。`,
              ),
            ]);
          }
        } else if (input.revisionContext && hasPage) {
          faux.setResponses([
            fauxAssistantMessage(
              fauxToolCall("read_page", {
                topicId: input.topic.id,
                pageId: input.revisionContext.pageId,
              }),
            ),
          ]);
        } else if (hasMemory) {
          faux.setResponses([
            fauxAssistantMessage(
              fauxToolCall("read_topic_memory", {
                topicId: input.topic.id,
                query: input.inputText,
              }),
            ),
          ]);
        } else if (hasWeb) {
          faux.setResponses([
            fauxAssistantMessage(
              fauxToolCall("web_search", { query: `${input.topic.title} ${input.inputText}` }),
            ),
          ]);
        } else if (hasPage) {
          const blocks = buildSynthesizedBlocks({
            topic: input.topic,
            task: input.inputText,
            memorySnippet,
            searchResult: null,
            fetchTitle: null,
          });
          const change: PageChange = currentPage
            ? {
                operation: "insert_block",
                expectedVersion: currentPage.version,
                afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
                text: `增量更新：${input.inputText.trim().slice(0, 120)}`,
              }
            : { operation: "create", blocks };
          faux.setResponses([
            fauxAssistantMessage(fauxToolCall("write_page", { topicId: input.topic.id, change })),
            fauxAssistantMessage(`已完成「${input.topic.title}」的 Page 输出。`),
          ]);
        } else {
          faux.setResponses([
            fauxAssistantMessage(
              `已完成「${input.topic.title}」任务处理：${input.inputText.slice(0, 100)}`,
            ),
          ]);
        }

        const mockModel = faux.getModel();
        model = {
          ...mockModel,
          contextWindow: DEFAULT_CONTEXT_WINDOW,
          maxTokens: 2048,
        };
        streamFn = (m, ctx, opts) => scripted.streamSimple(m, ctx, opts);
      }

      let replyText = "";
      const agent = new Agent({
        initialState: { model, systemPrompt, tools: gatedTools },
        steeringMode: "all",
        toolExecution: "sequential",
        streamFn,
      });

      const mounted = new Set(capabilityRegistry.resolveTopicPacks(input.topic.id));
      let pendingRevisionWrites = 0;
      let totalRevisionWrites = 0;
      const unsubscribe = agent.subscribe((event) => {
        if (event.type === "tool_execution_end" && faux && !input.isHumanTakeover) {
          if (event.toolName === "read_page" && input.revisionContext) {
            const page = currentPage;
            if (!page) {
              faux.appendResponses([fauxAssistantMessage("未找到待修订的 Page。")]);
              return;
            }
            const grouped = new Map<string, string[]>();
            for (const item of input.revisionContext.annotations) {
              const list = grouped.get(item.blockId) ?? [];
              list.push(item.body.trim());
              grouped.set(item.blockId, list);
            }
            const toolMessages = [];
            for (const [blockId, notes] of grouped.entries()) {
              const block = page.blocks.find((b) => b.id === blockId);
              if (!block) continue;
              const combined = notes.join("；");
              const checklistMatch = /^((?:-\s*\[[ xX]\]|\[[ xX]\]|☐|☑)\s*)(.*)$/s.exec(block.text);
              const revisedText = checklistMatch
                ? `${checklistMatch[1]}${checklistMatch[2]}（已按批注修订：${combined}）`
                : `${block.text}\n【按批注修订】${combined}`;
              toolMessages.push(
                fauxAssistantMessage(
                  fauxToolCall("write_page", {
                    topicId: input.topic.id,
                    pageId: page.id,
                    change: {
                      operation: "replace_block",
                      expectedVersion: page.version,
                      blockId,
                      text: revisedText,
                    },
                  }),
                ),
              );
            }
            if (toolMessages.length === 0) {
              faux.appendResponses([
                fauxAssistantMessage("未匹配到可修订的目标区块，已保留原 Page。"),
              ]);
              return;
            }
            pendingRevisionWrites = toolMessages.length;
            totalRevisionWrites = toolMessages.length;
            faux.appendResponses(toolMessages);
          } else if (event.toolName === "write_page" && input.revisionContext) {
            pendingRevisionWrites -= 1;
            if (pendingRevisionWrites === 0 && currentPage) {
              faux.appendResponses([
                fauxAssistantMessage(
                  `已按 ${input.revisionContext.annotations.length} 条批注原地修订 ${totalRevisionWrites} 个区块（v${currentPage.version + 1}），全部既有勾选状态已完整保留。`,
                ),
              ]);
            }
          } else if (event.toolName === "read_topic_memory") {
            if (mounted.has("web_search_fetch")) {
              faux.appendResponses([
                fauxAssistantMessage(
                  fauxToolCall("web_search", {
                    query: `${input.topic.title} ${input.inputText.slice(0, 80)}`,
                  }),
                ),
              ]);
            } else if (mounted.has("topic_page_rw")) {
              const blocks = buildSynthesizedBlocks({
                topic: input.topic,
                task: input.inputText,
                memorySnippet,
                searchResult: null,
                fetchTitle: null,
              });
              const change: PageChange = currentPage
                ? {
                    operation: "insert_block",
                    expectedVersion: currentPage.version,
                    afterBlockId: currentPage.blocks.at(-1)?.id ?? null,
                    text: `记忆梳理：${input.inputText.trim().slice(0, 120)}`,
                  }
                : { operation: "create", blocks };
              faux.appendResponses([
                fauxAssistantMessage(
                  fauxToolCall("write_page", { topicId: input.topic.id, change }),
                ),
                fauxAssistantMessage(`已读取「${input.topic.title}」主题资料并更新活 Page。`),
              ]);
            } else {
              faux.appendResponses([
                fauxAssistantMessage(`已读取主题「${input.topic.title}」背景资料并完成整理。`),
              ]);
            }
          } else if (event.toolName === "web_search") {
            const firstUrl =
              latestSearch?.results[0]?.url ?? "https://desk.local.invalid/notes/topic-brief";
            faux.appendResponses([
              fauxAssistantMessage(fauxToolCall("web_fetch", { url: firstUrl })),
            ]);
          } else if (event.toolName === "web_fetch") {
            if (mounted.has("topic_page_rw")) {
              const blocks = buildSynthesizedBlocks({
                topic: input.topic,
                task: input.inputText,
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
                fauxAssistantMessage(
                  fauxToolCall("write_page", { topicId: input.topic.id, change }),
                ),
                fauxAssistantMessage(
                  `已结合「${input.topic.title}」背景资料与公开调研，${currentPage ? "原地补充" : "创建"}活 Page。`,
                ),
              ]);
            } else {
              faux.appendResponses([
                fauxAssistantMessage(
                  `已完成「${input.topic.title}」联网调研（原始网页保留在 Worker 侧）。`,
                ),
              ]);
            }
          }
        } else if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta"
        ) {
          replyText += event.assistantMessageEvent.delta;
        }
      });

      const onAbort = () => agent.abort();
      input.signal.addEventListener("abort", onAbort, { once: true });
      try {
        await agent.prompt(input.inputText);
      } finally {
        input.signal.removeEventListener("abort", onAbort);
        unsubscribe();
      }

      console.log(
        JSON.stringify({
          type: "desk_turn",
          role: "worker",
          mode: liveModel ? "live" : "stub",
          paidLlmCalls,
          topicId: input.topic.id,
          pageCreatedOrUpdated,
        }),
      );

      const finalReply = replyText.trim() || `已完成「${input.topic.title}」任务。`;
      const summary = sanitizePlainSummary(`[${input.topic.title}] ${finalReply}`);
      const receipt: WorkerReceipt = workerReceiptSchema.parse({
        status: "done",
        summary,
        ...(currentPage?.id ? { page_id: currentPage.id } : {}),
      });

      return {
        replyText: finalReply,
        receipt,
        blockedToolAttempts,
        pageId: currentPage?.id ?? null,
      };
    },
  };
}

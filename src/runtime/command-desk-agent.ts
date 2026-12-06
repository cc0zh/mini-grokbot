import { createHash } from "node:crypto";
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
  DeskQueuedUpdate,
  DeskSituationSnapshot,
  SecretaryTurnInput,
  SecretaryTurnOutput,
  WorkerTurnInput,
  WorkerTurnOutput,
} from "../orchestration/desk-coordinator.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  extractBrief,
  formatDeskDispatchEnvelope,
  formatDeskUpdatesEnvelope,
  SECRETARY_SYSTEM_PROMPT,
} from "./desk-context.js";
import { resolveModelConfig } from "./model-config.js";
import { escapePromptData } from "./prompt-data.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type ToolContext,
  toolProgressPhrase,
  toolRisk,
} from "./tools.js";
import { createWebCapabilityProvider, type WebSearchResponse } from "./web-capabilities.js";

const DEFAULT_CONTEXT_WINDOW = 273_000;
const RAW_WEB_MARKER = "[RAW_WEB_BODY]";

function unescapePromptData(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseCallbackUpdates(xml: string): Array<{
  kind: string;
  topicId: string;
  topicTitle: string;
  workerSessionId: string;
  pageId: string;
  pageTitle: string;
  pageVersion: string;
  blocker: string;
  needsUserInput: string;
  retryBudget: string;
  summary: string;
}> {
  const items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    pageId: string;
    pageTitle: string;
    pageVersion: string;
    blocker: string;
    needsUserInput: string;
    retryBudget: string;
    summary: string;
  }> = [];
  const updateRe = /<update\s+([^>]*)>([\s\S]*?)<\/update>/g;
  for (const match of xml.matchAll(updateRe)) {
    const attrText = match[1] ?? "";
    const body = match[2] ?? "";
    const attr = (name: string) => {
      const m = new RegExp(`${name}="([^"]*)"`).exec(attrText);
      return m?.[1] ? unescapePromptData(m[1]) : "";
    };
    const untrustedMatch = /<untrusted-content\b[^>]*>([\s\S]*?)<\/untrusted-content>/.exec(body);
    const summary = unescapePromptData((untrustedMatch?.[1] ?? body).trim());
    items.push({
      kind: attr("kind"),
      topicId: attr("topicId"),
      topicTitle: attr("topicTitle"),
      workerSessionId: attr("workerSessionId"),
      pageId: attr("pageId"),
      pageTitle: attr("pageTitle"),
      pageVersion: attr("pageVersion"),
      blocker: attr("blocker"),
      needsUserInput: attr("needsUserInput"),
      retryBudget: attr("retryBudget"),
      summary,
    });
  }
  return items;
}

function extractRecentHandbackRecall(
  history: SecretaryTurnInput["history"],
  situation: DeskSituationSnapshot,
): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg?.text.includes("<update")) continue;
    const parsed = parseCallbackUpdates(msg.text);
    const handback = parsed.find((u) => u.kind === "worker_handback");
    if (handback) {
      return `「${handback.topicTitle}」旁路交回记录：${handback.summary}`;
    }
    const done = parsed.find((u) => u.kind === "worker_done");
    if (done) {
      return `「${done.topicTitle}」最新执行记录：${done.summary}`;
    }
  }
  for (const topic of situation.topics) {
    for (const worker of topic.workers) {
      if (worker.latestReceiptOneLiner) {
        return `「${topic.title}」最新回执：${worker.latestReceiptOneLiner}`;
      }
    }
  }
  return null;
}

function formatCallbackTriageReply(xml: string): string {
  const updates = parseCallbackUpdates(xml);
  if (updates.length === 0) {
    return "后台状态已同步更新，当前一切正常。如需推进下一步请随时告诉我。";
  }
  const sentences = updates.slice(0, 3).map((u) => {
    const cleanSummary = u.summary.replace(/[。！!;；]+$/u, "");
    if (u.kind === "worker_waiting_user") {
      const detail = u.needsUserInput || cleanSummary;
      return `主题「${u.topicTitle}」需要你拍板决定：${detail}。\n请直接在右侧「待拍板审批」卡片选择方案并点击确认续跑，或点进该 Worker 旁路接管。`;
    }
    if (u.kind === "worker_stalled") {
      return `主题「${u.topicTitle}」后台执行超时已自动中止：${cleanSummary}。\n建议在右侧异常卡片点击「重新派发」，或点进该 Worker 会话旁路接管排查。`;
    }
    if (u.kind === "worker_interrupted") {
      return `主题「${u.topicTitle}」的任务因服务重启已中断并安全收口：${cleanSummary}。\n如需继续执行，请在右侧卡片点击「重新派发」或直接告诉我新的指示。`;
    }
    if (u.kind === "worker_error") {
      return `主题「${u.topicTitle}」后台执行异常：${cleanSummary}。你可以让我重新派发，或点进该 Worker 旁路排查。`;
    }
    if (u.kind === "worker_handback") {
      return `已接收「${u.topicTitle}」旁路交回同步：${cleanSummary}。后续我会延续这些改动协同，请随时追问或下达下一步要求。`;
    }
    const pageCue = u.pageVersion ? `（活 Page 已更新至 v${u.pageVersion}）` : "";
    return `主题「${u.topicTitle}」后台任务已完成${pageCue}：${cleanSummary}。可直接打开下方活 Page 查看详情，或告知下一步调整方向。`;
  });
  return sentences.join("\n");
}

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

function extractCleanTaskGoal(rawTask: string): string {
  const lines = rawTask
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const goalLine = lines.find((line) => line.startsWith("【执行目标】"));
  if (goalLine) {
    const stripped = goalLine
      .replace(/^【执行目标】\s*/, "")
      .replace(/^围绕主题「[^」]+」完成[：:]\s*/, "")
      .trim();
    if (stripped) return stripped.slice(0, 120);
  }
  const firstPlain = lines.find((line) => !line.startsWith("【")) ?? lines[0] ?? rawTask.trim();
  return firstPlain.slice(0, 120);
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
  const cleanGoal = extractCleanTaskGoal(input.task);
  const blocks = [
    `${input.topic.title} · 阶段结论\n任务目标：${cleanGoal}`,
    `主题记忆与依据\n${cleanMemory}`,
    highlights
      ? `联网调研要点（${input.fetchTitle ?? "公开资料"}）\n${highlights}`
      : "执行摘要\n已完成主题内资料梳理与要点归纳。",
    `- [ ] 核对「${input.topic.title}」核心结论与关键指标`,
    "- [ ] 在全宽阅读视图验证清单项或补充块级批注后交回修订",
  ];
  return blocks;
}

function formatToolDetail(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const rec = args as Record<string, unknown>;
  if (toolName === "web_search" && typeof rec.query === "string") {
    return rec.query.trim().slice(0, 42) || null;
  }
  if (toolName === "web_fetch" && typeof rec.url === "string") {
    try {
      return new URL(rec.url).hostname.slice(0, 42);
    } catch {
      return rec.url.slice(0, 42) || null;
    }
  }
  if (toolName === "dispatch_worker" && typeof rec.brief === "string") {
    return rec.brief.trim().slice(0, 42) || null;
  }
  if (toolName === "request_user_decision" && typeof rec.question === "string") {
    return rec.question.trim().slice(0, 42) || null;
  }
  if (toolName === "write_page") {
    const op =
      typeof (rec.change as { operation?: unknown } | undefined)?.operation === "string"
        ? (rec.change as { operation: string }).operation
        : typeof rec.operation === "string"
          ? rec.operation
          : "";
    if (op === "create") return "新建活页";
    if (op === "insert_block") return "新增区块";
    if (op === "replace_block") return "修订区块";
    if (op === "delete_block") return "删除区块";
  }
  return null;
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
    }, ms).unref();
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
      maxTokens: config.explicitMaxTokens ?? Math.max(config.maxTokens, 8_192),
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

    auditDispatchWorker: (audit) => {
      const gate = createToolGate({
        runId: audit.runId,
        threadId: audit.threadId,
        botId: "desk-secretary",
        hop: 0,
        tainted: false,
        sessionKind: "secretary",
      });
      gate.evaluate("dispatch_worker", toolRisk("dispatch_worker"), audit.args);
    },

    formatDeskUpdates: (updates: readonly DeskQueuedUpdate[]) => formatDeskUpdatesEnvelope(updates),

    formatDeskDispatch: (info) => formatDeskDispatchEnvelope(info),

    async runSecretaryTurn(input: SecretaryTurnInput): Promise<SecretaryTurnOutput> {
      const blockedToolAttempts: DeskBlockedToolAttempt[] = [];
      let dispatchedTopicId: string | undefined;
      let dispatchedBrief: string | undefined;
      let dispatchedPrompt: string | undefined;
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
            requiresApproval: args.requiresApproval ?? false,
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
          dispatchedBrief = args.brief;
          dispatchedPrompt = args.prompt || args.task;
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
      const systemPrompt = SECRETARY_SYSTEM_PROMPT;
      const systemPromptHash = createHash("sha256").update(systemPrompt).digest("hex");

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

        const forbiddenTargets =
          input.revisionContext || input.isCallbackTurn
            ? []
            : detectForbiddenSecretaryTargets(input.inputText);
        if (input.isCallbackTurn) {
          const parsedUpdates = parseCallbackUpdates(input.inputText);
          const recoverable = input.allowCallbackDispatch
            ? parsedUpdates.find(
                (u) =>
                  u.kind === "worker_error" &&
                  u.retryBudget === "1" &&
                  (/TRANSIENT_/i.test(u.blocker) || /临时异常|限流|timeout/i.test(u.summary)),
              )
            : undefined;
          if (recoverable) {
            const targetTopic = pickTargetTopic(
              recoverable.summary,
              input.topics,
              recoverable.topicId,
            );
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
            } else {
              faux.setResponses([fauxAssistantMessage(formatCallbackTriageReply(input.inputText))]);
            }
          } else {
            faux.setResponses([fauxAssistantMessage(formatCallbackTriageReply(input.inputText))]);
          }
        } else if (input.revisionContext) {
          const rev = input.revisionContext;
          const targetTopic = pickTargetTopic(
            input.inputText,
            input.topics,
            input.preferredTopicId,
          );
          if (!targetTopic) {
            faux.setResponses([fauxAssistantMessage("未找到关联主题，无法派发修订。 ")]);
          } else {
            const brief = extractBrief(`按批注修订「${targetTopic.title}」活页`, 30);
            faux.setResponses([
              fauxAssistantMessage(
                fauxToolCall("dispatch_worker", {
                  topicId: targetTopic.id,
                  brief,
                  prompt: input.inputText,
                  requiresApproval: false,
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
        } else if (
          !/(?:先发确认卡|先确认|发确认卡)/i.test(input.inputText) &&
          /(?:(?:刚才|刚刚|前面|上面|旁路|交回).*(?:改了什么|做了什么|同步了什么|改动.*什么|什么改动)|(?:刚才|刚刚|旁路).*改.*什么|我.*(?:刚才|刚刚).*(?:改|加|写).*什么)/i.test(
            input.inputText,
          )
        ) {
          const recalled = extractRecentHandbackRecall(input.history, input.situation);
          faux.setResponses([
            fauxAssistantMessage(
              recalled
                ? `根据交回同步信息，${recalled}。相关改动已保留在对应活 Page 与主题上下文中，接下来我可以继续帮你细化压测或补充边界清单。`
                : "当前还没有收到新的旁路交回变更记录；需要我检查哪个主题的活 Page 进展吗？",
            ),
          ]);
        } else if (
          /(?:先同步|先聊|先记下|先别派|先说背景|同步下背景|同步一下背景)/i.test(input.inputText) &&
          !/(?:帮我整理|帮我产出|帮我写|帮我调研|生成|开始派|派发|修订|更新|产出|先发确认卡)/i.test(
            input.inputText,
          )
        ) {
          faux.setResponses([
            fauxAssistantMessage(
              "收到，已记下这部分背景与重点要求。你可以继续补充约束或告诉我直接开始整理，我会整合前后文再撰写完整指令派发给主题 Worker。",
            ),
          ]);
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
            const requiresApproval = /(?:先发确认卡|先确认|发确认卡|确认后再派|审批后再派)/.test(
              input.inputText,
            );
            const cleanGoal = input.inputText
              .replace(/^(?:请先发确认卡再派发[:：]?|请先确认再派发[:：]?)\s*/u, "")
              .trim();
            const priorUsers = input.history
              .filter(
                (msg) => msg.author === "user" && !msg.text.trimStart().startsWith("<desk-updates"),
              )
              .slice(-3)
              .map((msg) => msg.text.replace(/\s+/g, " ").trim());
            const situationTopic = input.situation.topics.find((t) => t.topicId === targetTopic.id);
            const pageHint =
              situationTopic && situationTopic.pages.length > 0
                ? situationTopic.pages.map((p) => `${p.title}(v${p.version})`).join("、")
                : "";
            const selfContainedPrompt = [
              `【执行目标】围绕主题「${targetTopic.title}」完成：${cleanGoal}`,
              `【综合前文讨论与约束】${priorUsers.length > 0 ? priorUsers.join("；") : "（本轮首次交代）"}；本次核心要求：${cleanGoal}`,
              `【活 Page 落点要求】${pageHint ? `基于既有活 Page（${pageHint}）原地补充修订并保留已有勾选，` : "新建主题活 Page，"}提炼结构化结论与可执行清单，完成后回传 <=300 字纯文本摘要。`,
            ].join("\n");
            const brief = extractBrief(`${cleanGoal}`, 30);
            faux.setResponses([
              fauxAssistantMessage(
                fauxToolCall("dispatch_worker", {
                  topicId: targetTopic.id,
                  brief,
                  prompt: selfContainedPrompt,
                  requiresApproval,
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
        const mockStreamDelayMs = Number(env.DESK_MOCK_STREAM_MS ?? 0);
        streamFn = async (m, ctx, opts) => {
          if (mockStreamDelayMs > 0) {
            await sleep(mockStreamDelayMs, opts?.signal ?? input.signal).catch(() => undefined);
          }
          return scripted.streamSimple(m, ctx, opts);
        };
      }

      const activeSecretaryTools =
        input.isCallbackTurn && !input.allowCallbackDispatch
          ? gatedTools.filter((tool) => tool.name !== "dispatch_worker")
          : gatedTools;

      const assembled = buildSecretaryUserPrompt({
        history: input.history,
        situation: input.situation,
        ...(input.silentUpdates ? { silentUpdates: input.silentUpdates } : {}),
        currentText: input.inputText,
        ...(input.isCallbackTurn ? { isCallbackTurn: true } : {}),
        systemPrompt,
        tools: activeSecretaryTools,
        contextWindow: model.contextWindow,
      });

      let replyText = "";
      const toolCallsMeta = new Map<string, { startedAt: number; detail: string | null }>();
      const agent = new Agent({
        initialState: { model, systemPrompt, tools: activeSecretaryTools },
        steeringMode: "all",
        toolExecution: "sequential",
        streamFn,
      });

      let steerOpen = true;
      input.setSteerHandler?.((steerText) => {
        if (!steerOpen || input.signal.aborted) return false;
        if (faux) {
          faux.appendResponses([fauxAssistantMessage(`秘书已收到中途插话：${steerText}`)]);
        }
        agent.steer({
          role: "user",
          content: [{ type: "text", text: `<steer>${escapePromptData(steerText)}</steer>` }],
          timestamp: Date.now(),
        });
        return true;
      });

      const unsubscribe = agent.subscribe((event) => {
        if (event.type === "tool_execution_start") {
          const detail = formatToolDetail(event.toolName, event.args);
          toolCallsMeta.set(event.toolCallId, { startedAt: performance.now(), detail });
          input.onToolActivity?.({
            phase: "started",
            toolName: event.toolName,
            phrase: toolProgressPhrase(event.toolName),
            detail,
          });
        } else if (event.type === "tool_execution_end") {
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
          if (event.toolName === "dispatch_worker" && faux) {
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
              faux.appendResponses([fauxAssistantMessage(`已直派给${label}的 Worker 后台执行。`)]);
            }
          }
        } else if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta"
        ) {
          replyText += event.assistantMessageEvent.delta;
          input.onTextDelta?.(event.assistantMessageEvent.delta);
        }
      });

      const onAbort = () => agent.abort();
      input.signal.addEventListener("abort", onAbort, { once: true });
      try {
        await agent.prompt(assembled.userPrompt);
      } finally {
        steerOpen = false;
        input.setSteerHandler?.(undefined);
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
          systemPromptHash,
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
          hasDynamicSituation: true,
          hasUntrustedWrapper: assembled.hasUntrustedWrapper,
          isCallbackTurn: Boolean(input.isCallbackTurn),
        }),
      );

      return {
        replyText: replyText.trim() || "已处理请求。",
        blockedToolAttempts,
        ...(dispatchedTopicId ? { dispatchedTopicId } : {}),
        ...(dispatchedBrief ? { dispatchedBrief } : {}),
        ...(dispatchedPrompt ? { dispatchedPrompt } : {}),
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
        } else if (isMockMissingPage) {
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
        const mockStreamDelayMs = Number(env.DESK_MOCK_STREAM_MS ?? 0);
        streamFn = async (m, ctx, opts) => {
          if (mockStreamDelayMs > 0) {
            await sleep(mockStreamDelayMs, opts?.signal ?? input.signal).catch(() => undefined);
          }
          return scripted.streamSimple(m, ctx, opts);
        };
      }

      let finalTurnText = "";
      let lastAnyTurnText = "";
      let currentTurnText = "";
      let lastTurnStopReason: string | null = null;
      let lastTurnErrorMessage: string | null = null;
      let truncationNudgeCount = 0;
      const mounted = new Set(capabilityRegistry.resolveTopicPacks(input.topic.id));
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
          const nudgeText = [
            "你刚刚只输出了文字而未实际调用 write_page，本主题活 Page 尚未更新。",
            shapeHint,
            "请立刻执行 write_page 落页后再输出简短总结。",
          ].join("\n");
          agent.followUp({
            role: "user",
            content: [{ type: "text", text: nudgeText }],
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

      let pendingRevisionWrites = 0;
      let totalRevisionWrites = 0;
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
          if (!faux || input.isHumanTakeover) return;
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
        throw input.signal.reason instanceof Error
          ? input.signal.reason
          : new Error("worker_aborted");
      }

      if (lastTurnStopReason === "error" || agent.state.errorMessage) {
        const msg =
          lastTurnErrorMessage || String(agent.state.errorMessage ?? "upstream_model_error");
        throw new Error(`model_error: ${msg}`);
      }

      const pendingDecision = decisionRequest as {
        question: string;
        options: string[];
        summary?: string;
      } | null;

      const missingRequiredPage =
        shouldRequirePageWrite && !pendingDecision && !pageCreatedOrUpdated;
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
        console.log(
          JSON.stringify({
            type: "desk_turn",
            role: "worker",
            mode: liveModel ? "live" : "stub",
            paidLlmCalls,
            topicId: input.topic.id,
            receiptStatus: receipt.status,
            pageCreatedOrUpdated,
            pageNudgeCount,
            truncationNudgeCount,
            historyTotal: workerPrompt.historyTotal,
            historyIncluded: workerPrompt.historyIncluded,
            historyOmitted: workerPrompt.historyOmitted,
            hasPageOutline: input.topicPageSkeletons.length > 0,
          }),
        );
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

      console.log(
        JSON.stringify({
          type: "desk_turn",
          role: "worker",
          mode: liveModel ? "live" : "stub",
          paidLlmCalls,
          topicId: input.topic.id,
          receiptStatus: receipt.status,
          pageCreatedOrUpdated,
          pageNudgeCount,
          truncationNudgeCount,
          historyTotal: workerPrompt.historyTotal,
          historyIncluded: workerPrompt.historyIncluded,
          historyOmitted: workerPrompt.historyOmitted,
          hasPageOutline: input.topicPageSkeletons.length > 0,
        }),
      );

      return {
        replyText: finalReply,
        receipt,
        blockedToolAttempts,
        pageId: currentPage?.id ?? null,
        ...(currentPage ? { blockCount: currentPage.blocks.length } : {}),
        ...(pendingDecision ? { decisionOptions: pendingDecision.options } : {}),
      };
    },
  };
}

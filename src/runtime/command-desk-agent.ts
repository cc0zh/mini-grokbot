import { createHash } from "node:crypto";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  type Api,
  createModels,
  createProvider,
  fauxAssistantMessage,
  type fauxProvider,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { DeskBlockedToolAttempt } from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import { createToolGate, wrapToolsWithGate } from "../governance/tool-gate.js";
import type {
  DeskAgentRunner,
  DeskQueuedUpdate,
  SecretaryTurnInput,
  SecretaryTurnOutput,
  WorkerTurnInput,
} from "../orchestration/desk-coordinator.js";
import {
  buildSecretaryUserPrompt,
  formatDeskDispatchEnvelope,
  formatDeskUpdatesEnvelope,
  SECRETARY_SYSTEM_PROMPT,
} from "./desk-context.js";
import { formatToolDetail } from "./desk-mock-helpers.js";
import {
  appendSecretaryDispatchAck,
  configureSecretaryMockResponses,
  createMockFauxRuntime,
} from "./desk-mock-script.js";
import { executeWorkerTurn } from "./desk-worker-turn.js";
import { resolveModelConfig } from "./model-config.js";
import { escapePromptData } from "./prompt-data.js";
import { bindSecretaryTools, toolProgressPhrase, toolRisk } from "./tools.js";
import { createWebCapabilityProvider } from "./web-capabilities.js";

const DEFAULT_CONTEXT_WINDOW = 273_000;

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
        const mock = createMockFauxRuntime(env, input.signal);
        faux = mock.faux;
        model = mock.model;
        streamFn = mock.streamFn;
        configureSecretaryMockResponses({
          faux,
          turn: input,
          secretaryGate,
          blockedToolAttempts,
        });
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
            appendSecretaryDispatchAck({
              faux,
              turn: input,
              ...(dispatchedTopicId !== undefined ? { dispatchedTopicId } : {}),
              ...(dispatchResultCode !== undefined ? { dispatchResultCode } : {}),
            });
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

    runWorkerTurn: (input: WorkerTurnInput) =>
      executeWorkerTurn({
        input,
        env,
        capabilityRegistry,
        webProvider,
        resolveOptionalLiveModel,
        getPaidLlmCallCount: () => paidLlmCalls,
      }),
  };
}

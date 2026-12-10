import { createHash } from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { type Api, createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  type DeskAgentRunner,
  type DeskQueuedUpdate,
  SECRETARY_TOOL_SET,
  type SecretaryTurnInput,
  type SecretaryTurnOutput,
  type WorkerTurnInput,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import { createToolGate, wrapToolsWithGate } from "../governance/tool-gate.js";
import {
  buildSecretaryUserPrompt,
  formatDeskDispatchEnvelope,
  formatDeskUpdatesEnvelope,
  SECRETARY_SYSTEM_PROMPT,
} from "./desk-context.js";
import { executeWorkerTurn, type WorkspaceToolHooks } from "./desk-worker-turn.js";
import { DEFAULT_CONTEXT_WINDOW, resolveModelConfig } from "./model-config.js";
import { runSessionLoop } from "./session-loop.js";
import { bindSecretaryTools, toolRisk } from "./tools.js";
import { createWebCapabilityProvider } from "./web-capabilities.js";

export { runSessionLoop };

type DispatchedWorkerRecord = {
  topicId: string;
  workerSessionId?: string;
  attentionItemId?: string;
  brief?: string;
  prompt: string;
};

function buildSecretaryDispatchFields(
  replyText: string,
  blockedToolAttempts: SecretaryTurnOutput["blockedToolAttempts"],
  dispatchedWorkers: DispatchedWorkerRecord[],
  lastDispatched: DispatchedWorkerRecord | undefined,
): SecretaryTurnOutput {
  return {
    replyText,
    blockedToolAttempts,
    ...(dispatchedWorkers.length > 0 ? { dispatchedWorkers } : {}),
    ...(lastDispatched?.topicId ? { dispatchedTopicId: lastDispatched.topicId } : {}),
    ...(lastDispatched?.brief ? { dispatchedBrief: lastDispatched.brief } : {}),
    ...(lastDispatched?.prompt ? { dispatchedPrompt: lastDispatched.prompt } : {}),
    ...(lastDispatched?.workerSessionId ? { workerSessionId: lastDispatched.workerSessionId } : {}),
    ...(lastDispatched?.attentionItemId ? { attentionItemId: lastDispatched.attentionItemId } : {}),
  };
}

function finalizeSecretaryTurnResult(
  loopResult: Awaited<ReturnType<typeof runSessionLoop>>,
  signal: AbortSignal,
  dispatchedWorkers: DispatchedWorkerRecord[],
): SecretaryTurnOutput {
  if (loopResult.status === "aborted") {
    if (signal.aborted && signal.reason instanceof Error) throw signal.reason;
    throw new Error(loopResult.errorMessage || "secretary_aborted");
  }
  if (loopResult.status === "truncated") {
    throw new Error(
      loopResult.errorMessage
        ? `model_output_truncated: ${loopResult.errorMessage}`
        : "model_output_truncated",
    );
  }
  if (loopResult.status === "error") {
    throw new Error(`model_error: ${loopResult.errorMessage ?? "upstream_model_error"}`);
  }
  const rawReply = loopResult.finalTurnText || loopResult.lastAnyTurnText;
  const lastDispatched = dispatchedWorkers.at(-1);
  if (!rawReply && dispatchedWorkers.length === 0) {
    throw new Error("model_error: empty_model_response");
  }
  const replyText =
    rawReply ||
    (lastDispatched?.attentionItemId && !lastDispatched.workerSessionId
      ? `已提交派发审批：${lastDispatched.brief ?? lastDispatched.topicId}`
      : `已派发任务：${lastDispatched?.brief ?? lastDispatched?.topicId ?? ""}`);
  return buildSecretaryDispatchFields(
    replyText,
    loopResult.blockedToolAttempts,
    dispatchedWorkers,
    lastDispatched,
  );
}

export function createDeskAgentRunner({
  env,
  capabilityRegistry,
  workspaceHooks,
}: {
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  workspaceHooks?: WorkspaceToolHooks;
}): DeskAgentRunner {
  const webProvider = createWebCapabilityProvider(env);
  let paidLlmCalls = 0;

  async function resolveLiveModel(): Promise<{
    liveModel: Model<Api>;
    liveStreamFn: StreamFn;
  }> {
    const config = await resolveModelConfig(env);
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
      maxTokens: config.explicitMaxTokens ?? Math.max(config.maxTokens, 16_384),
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
      const dispatchedWorkers: Array<{
        topicId: string;
        workerSessionId?: string;
        attentionItemId?: string;
        brief?: string;
        prompt: string;
      }> = [];

      const secretaryGate = createToolGate({
        runId: input.runId,
        threadId: input.threadId,
        botId: "desk-secretary",
        hop: 0,
        tainted: false,
        sessionKind: input.sessionKind ?? "secretary",
        ...(input.actorTopicId !== undefined ? { actorTopicId: input.actorTopicId } : {}),
      });

      const trackedTools = bindSecretaryTools({
        ...input.tools,
        dispatchWorker: (args) => {
          const { requiresApproval, ...rest } = args;
          const res = input.tools.dispatchWorker({
            ...rest,
            ...(requiresApproval !== undefined ? { requiresApproval } : {}),
          });
          dispatchedWorkers.push({
            topicId: args.topicId,
            ...(args.brief ? { brief: args.brief } : {}),
            prompt: args.prompt || args.task,
            ...(res.accepted
              ? { workerSessionId: res.workerSessionId }
              : res.code === "approval_required"
                ? { attentionItemId: res.attentionItemId }
                : {}),
          });
          return res;
        },
      });
      const gatedTools = wrapToolsWithGate(trackedTools, secretaryGate, toolRisk);

      const { liveModel: model, liveStreamFn: streamFn } = await resolveLiveModel();
      const systemPrompt = SECRETARY_SYSTEM_PROMPT;
      const systemPromptHash = createHash("sha256").update(systemPrompt).digest("hex");

      const activeSecretaryTools =
        input.isCallbackTurn && !input.allowCallbackDispatch
          ? gatedTools.filter((tool) => tool.name !== "dispatch_worker")
          : gatedTools;

      const assembled = buildSecretaryUserPrompt({
        history: input.history,
        situation: input.situation,
        ...(input.handoffSummary ? { handoffSummary: input.handoffSummary } : {}),
        ...(input.hardRules ? { hardRules: input.hardRules } : {}),
        ...(input.silentUpdates ? { silentUpdates: input.silentUpdates } : {}),
        currentText: input.inputText,
        ...(input.isCallbackTurn ? { isCallbackTurn: true } : {}),
        systemPrompt,
        tools: activeSecretaryTools,
        contextWindow: model.contextWindow,
        model: { api: model.api, provider: model.provider, id: model.id },
      });

      const loopResult = await runSessionLoop({
        model,
        streamFn,
        systemPrompt,
        historyMessages: assembled.historyMessages,
        promptMessage: assembled.promptMessage,
        tools: activeSecretaryTools,
        gate: secretaryGate,
        allowedToolNames: SECRETARY_TOOL_SET,
        sessionId:
          input.threadId === "secretary" ? "desk:secretary" : `desk:standalone:${input.threadId}`,
        signal: input.signal,
        ...(input.setSteerHandler ? { setSteerHandler: input.setSteerHandler } : {}),
        ...(input.onActivity ? { onActivity: input.onActivity } : {}),
        ...(input.onTextDelta ? { onTextDelta: input.onTextDelta } : {}),
        ...(input.onToolActivity ? { onToolActivity: input.onToolActivity } : {}),
      });

      console.log(
        JSON.stringify({
          type: "desk_turn",
          role: "secretary",
          mode: "live",
          paidLlmCalls,
          blockedCount: loopResult.blockedToolAttempts.length,
          systemPromptHash,
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
          hasDynamicSituation: true,
          hasUntrustedWrapper: assembled.hasUntrustedWrapper,
          isCallbackTurn: Boolean(input.isCallbackTurn),
          outcomeStatus: loopResult.status,
          stopReason: loopResult.stopReason,
          llmTurnCount: loopResult.llmTurnCount,
          toolCallCount: loopResult.toolCallCount,
        }),
      );

      return finalizeSecretaryTurnResult(loopResult, input.signal, dispatchedWorkers);
    },

    runWorkerTurn: (input: WorkerTurnInput) =>
      executeWorkerTurn({
        input,
        env,
        capabilityRegistry,
        webProvider,
        ...(workspaceHooks ? { workspaceHooks } : {}),
        resolveLiveModel,
        getPaidLlmCallCount: () => paidLlmCalls,
      }),
  };
}

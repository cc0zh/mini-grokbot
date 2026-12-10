import { createHash } from "node:crypto";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { type Api, createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  type AgentTurnDriver,
  type AgentTurnExecutionRequest,
  type AgentTurnExecutionResult,
  type DeskQueuedUpdate,
  type DispatchedWorkerRecord,
  type EmpiricalTurnEvidence,
  type ExternalTapeResolver,
  SECRETARY_TOOL_SET,
  type TurnPromptContextSpec,
  type TurnToolBindingSpec,
  type TurnTraceCollector,
  type WorkspaceToolHooks,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import { createToolGate, type ToolGate, wrapToolsWithGate } from "../governance/tool-gate.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatDeskDispatchEnvelope,
  formatDeskUpdatesEnvelope,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "./desk-context.js";
import { DEFAULT_CONTEXT_WINDOW, resolveModelConfig } from "./model-config.js";
import { runSessionLoop } from "./session-loop.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type ToolContext,
  toolRisk,
} from "./tools.js";
import {
  runTappedProjectScript,
  runTappedWebFetch,
  runTappedWebSearch,
  wrapStreamFnWithTraceTap,
} from "./trace-tap.js";
import { createWebCapabilityProvider, type WebCapabilityProvider } from "./web-capabilities.js";

export { runSessionLoop };

interface MutableEvidenceCollector {
  dispatchedWorkers: DispatchedWorkerRecord[];
  changedFiles: Set<string>;
  verificationNotes: string[];
  askRequest: {
    question: string;
    options: string[];
    receiptIds: string[];
    mustAskHuman: boolean;
    askId?: string;
    route?: "secretary_relay" | "human_attention";
  } | null;
}

function recordObservedFileChange(
  changedFiles: Set<string>,
  fallbackPath: string,
  result: unknown,
): void {
  if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) return;
  const rawPath = (result as { path?: unknown }).path;
  const relPath = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : fallbackPath;
  if (relPath.length > 0 && relPath.length <= 260 && !relPath.includes("\0")) {
    changedFiles.add(relPath);
  }
}

function recordObservedScriptRun(notes: string[], command: string, result: unknown): void {
  if (!result || typeof result !== "object") return;
  const rec = result as {
    ok?: unknown;
    exitCode?: unknown;
    timedOut?: unknown;
    code?: unknown;
  };
  const label = command.trim().slice(0, 60) || "script";
  if (rec.ok === true) {
    notes.push(`${label}: ok (exit 0)`);
    return;
  }
  if (rec.timedOut === true) {
    notes.push(`${label}: timeout`);
    return;
  }
  if (typeof rec.code === "string") {
    notes.push(`${label}: blocked (${rec.code})`);
    return;
  }
  const codeText = typeof rec.exitCode === "number" ? String(rec.exitCode) : "error";
  notes.push(`${label}: failed (exit ${codeText})`);
}

function buildWorkspaceToolContext(
  topicId: string,
  workspacePath: string | null,
  signal: AbortSignal,
  livenessCheck: (() => boolean) | undefined,
  workspaceHooks: WorkspaceToolHooks | undefined,
  collector: MutableEvidenceCollector,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
): Partial<ToolContext> {
  const unbound = { ok: false, code: "workspace_not_bound" };
  const stale = { ok: false, code: "stale_epoch" };
  const isTurnStale = () => signal.aborted || (livenessCheck !== undefined && !livenessCheck());
  return {
    listProjectFiles: () =>
      workspaceHooks ? workspaceHooks.listProjectFiles(topicId, workspacePath) : unbound,
    readProjectFile: (relPath, options) =>
      workspaceHooks
        ? workspaceHooks.readProjectFile(topicId, workspacePath, relPath, options)
        : unbound,
    writeProjectFile: (relPath, content) => {
      if (isTurnStale()) return stale;
      const res = workspaceHooks
        ? workspaceHooks.writeProjectFile(topicId, workspacePath, relPath, content)
        : unbound;
      recordObservedFileChange(collector.changedFiles, relPath, res);
      return res;
    },
    editProjectFile: (editInput) => {
      if (isTurnStale()) return stale;
      const res = workspaceHooks?.editProjectFile
        ? workspaceHooks.editProjectFile(topicId, workspacePath, editInput)
        : unbound;
      recordObservedFileChange(collector.changedFiles, editInput.path, res);
      return res;
    },
    grepProjectFiles: (grepInput) =>
      workspaceHooks?.grepProjectFiles
        ? workspaceHooks.grepProjectFiles(topicId, workspacePath, grepInput)
        : unbound,
    findProjectFiles: (findInput) =>
      workspaceHooks?.findProjectFiles
        ? workspaceHooks.findProjectFiles(topicId, workspacePath, findInput)
        : unbound,
    runProjectScript: async (args) => {
      if (isTurnStale()) return stale;
      const res = await runTappedProjectScript(
        args,
        async () =>
          workspaceHooks
            ? workspaceHooks.runProjectScript(workspacePath, { ...args, signal })
            : unbound,
        externalTape,
        traceCollector,
      );
      recordObservedScriptRun(collector.verificationNotes, args.command, res);
      return res;
    },
  };
}

function bindGatedTurnTools(params: {
  request: AgentTurnExecutionRequest;
  toolSpec: TurnToolBindingSpec;
  capabilityRegistry: TopicCapabilityRegistry;
  webProvider: WebCapabilityProvider;
  workspaceHooks: WorkspaceToolHooks | undefined;
  collector: MutableEvidenceCollector;
  externalTape: ExternalTapeResolver | undefined;
}): { tools: AgentTool[]; gate: ToolGate; allowedToolNames?: ReadonlySet<string> } {
  const {
    request,
    toolSpec,
    capabilityRegistry,
    webProvider,
    workspaceHooks,
    collector,
    externalTape,
  } = params;
  if (toolSpec.plane === "control") {
    const gate = createToolGate({
      runId: request.runId,
      threadId: request.threadId,
      trustLevel: request.trustLevel,
      sessionKind: toolSpec.sessionKind,
      actorTopicId: toolSpec.actorTopicId,
    });
    const bound = bindSecretaryTools({
      ...toolSpec.handlers,
      dispatchWorker: (args) => {
        if (!toolSpec.allowDispatch) {
          return { accepted: false, code: "worker_running" };
        }
        const { requiresApproval, ...rest } = args;
        const res = toolSpec.handlers.dispatchWorker({
          ...rest,
          ...(requiresApproval !== undefined ? { requiresApproval } : {}),
        });
        if (res.accepted || res.code !== "stale_epoch") {
          collector.dispatchedWorkers.push({
            topicId: args.topicId,
            ...(args.brief ? { brief: args.brief } : {}),
            prompt: args.prompt || args.task,
            ...(res.accepted
              ? { workerSessionId: res.workerSessionId }
              : res.code === "approval_required"
                ? { attentionItemId: res.attentionItemId }
                : {}),
          });
        }
        return res;
      },
    });
    return {
      tools: wrapToolsWithGate(bound, gate, toolRisk),
      gate,
      allowedToolNames: SECRETARY_TOOL_SET,
    };
  }

  const gate = createToolGate({
    runId: request.runId,
    threadId: request.threadId,
    trustLevel: request.trustLevel,
    sessionKind: "worker",
    topicId: toolSpec.topic.id,
    capabilityRegistry,
    resolveTargetTopicId: toolSpec.handlers.resolveTargetTopicId,
  });
  const dataContext: ToolContext = {
    memorySearch: (s) => toolSpec.handlers.memorySearch(s),
    memoryRead: (r) => toolSpec.handlers.memoryRead(r),
    memoryUpsert: (u) => toolSpec.handlers.memoryUpsert(u),
    webSearch: (query) =>
      runTappedWebSearch(
        query,
        (q) => webProvider.webSearch(q),
        externalTape,
        request.traceCollector,
      ),
    webFetch: (url) =>
      runTappedWebFetch(url, (u) => webProvider.webFetch(u), externalTape, request.traceCollector),
    ...buildWorkspaceToolContext(
      toolSpec.topic.id,
      toolSpec.topic.workspacePath,
      request.signal,
      request.livenessCheck,
      workspaceHooks,
      collector,
      externalTape,
      request.traceCollector,
    ),
    updateTaskProgress: (args) =>
      toolSpec.handlers.updateTaskProgress
        ? toolSpec.handlers.updateTaskProgress({
            ...(args.stage !== undefined ? { stage: args.stage } : {}),
            ...(args.bounce !== undefined ? { bounce: args.bounce } : {}),
            ...(args.todos !== undefined ? { todos: args.todos } : {}),
            ...(args.lifecycleMode !== undefined ? { lifecycleMode: args.lifecycleMode } : {}),
          })
        : { ok: false, code: "unavailable" },
    ...(toolSpec.handlers.onExecStart
      ? { onExecStart: () => toolSpec.handlers.onExecStart?.() }
      : {}),
    ...(toolSpec.handlers.onExecEnd ? { onExecEnd: () => toolSpec.handlers.onExecEnd?.() } : {}),
    ...(toolSpec.handlers.inspectReceipt
      ? { inspectReceipt: (args) => toolSpec.handlers.inspectReceipt?.(args) }
      : {}),
    ask: (args) => {
      if (
        request.signal.aborted ||
        (request.livenessCheck !== undefined && !request.livenessCheck())
      ) {
        return { accepted: false, code: "stale_epoch" };
      }
      const res = toolSpec.handlers.ask
        ? toolSpec.handlers.ask(args)
        : { accepted: false, route: "human_attention" as const };
      if (res.accepted) {
        collector.askRequest = {
          question: args.question,
          options: [...(args.options ?? [])],
          receiptIds: [...(args.receiptIds ?? [])],
          mustAskHuman: Boolean(args.mustAskHuman),
          ...(res.askId ? { askId: res.askId } : {}),
          ...(res.route ? { route: res.route } : {}),
        };
      }
      return res;
    },
  };
  const bound = bindWorkerToolsForTopic(
    toolSpec.topic.id,
    capabilityRegistry,
    dataContext,
    toolSpec.contextPolicy ?? request.contextPolicy,
  );
  return { tools: wrapToolsWithGate(bound, gate, toolRisk), gate };
}

function assembleEnvelopeForSpec(params: {
  request: AgentTurnExecutionRequest;
  promptSpec: TurnPromptContextSpec;
  tools: readonly AgentTool[];
  model: Model<Api>;
}) {
  const { request, promptSpec, tools, model } = params;
  const modelMeta = { api: model.api, provider: model.provider, id: model.id };
  if (promptSpec.plane === "control") {
    const systemPrompt = SECRETARY_SYSTEM_PROMPT;
    const assembled = buildSecretaryUserPrompt({
      history: request.history,
      situation: promptSpec.situation,
      ...(request.handoffSummary ? { handoffSummary: request.handoffSummary } : {}),
      hardRules: request.hardRules,
      ...(promptSpec.silentUpdates.length > 0 ? { silentUpdates: promptSpec.silentUpdates } : {}),
      currentText: promptSpec.inputText,
      isUpdatesTurn: promptSpec.isUpdatesTurn,
      systemPrompt,
      tools,
      contextWindow: model.contextWindow,
      model: modelMeta,
    });
    return {
      roleTag: promptSpec.sessionKind,
      sessionId:
        promptSpec.sessionKind === "secretary"
          ? "desk:secretary"
          : `desk:standalone:${request.threadId}`,
      systemPrompt,
      ...assembled,
    };
  }

  const systemPrompt = WORKER_SYSTEM_PROMPT;
  const assembled = buildWorkerUserPrompt({
    history: request.history,
    ...(request.contextPolicy ? { contextPolicy: request.contextPolicy } : {}),
    ...(request.replayReceipts ? { replayReceipts: request.replayReceipts } : {}),
    ...(promptSpec.staleReads && promptSpec.staleReads.length > 0
      ? { staleReads: promptSpec.staleReads }
      : {}),
    ...(request.handoffSummary ? { handoffSummary: request.handoffSummary } : {}),
    hardRules: request.hardRules,
    ...(promptSpec.memoryIndex.length > 0 ? { memoryIndex: promptSpec.memoryIndex } : {}),
    ...(promptSpec.recentCheckpoints.length > 0
      ? { recentCheckpoints: promptSpec.recentCheckpoints }
      : {}),
    currentTask: promptSpec.inputText,
    topicMeta: {
      topicId: promptSpec.topic.id,
      topicTitle: promptSpec.topic.title,
      workerName: promptSpec.workerName,
      stages: promptSpec.topic.stages,
      isHumanTurn: promptSpec.isHumanTurn,
    },
    systemPrompt,
    tools,
    contextWindow: model.contextWindow,
    model: modelMeta,
  });
  return {
    roleTag: "worker" as const,
    sessionId: `desk:worker:${request.threadId}`,
    systemPrompt,
    ...assembled,
  };
}

export function createAgentTurnDriver({
  env,
  capabilityRegistry,
  workspaceHooks,
  externalTape,
}: {
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  workspaceHooks?: WorkspaceToolHooks;
  externalTape?: ExternalTapeResolver;
}): AgentTurnDriver {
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
    formatDeskUpdates: (updates: readonly DeskQueuedUpdate[]) => formatDeskUpdatesEnvelope(updates),
    formatDeskDispatch: (info) => formatDeskDispatchEnvelope(info),

    async executeTurn(request: AgentTurnExecutionRequest): Promise<AgentTurnExecutionResult> {
      const collector: MutableEvidenceCollector = {
        dispatchedWorkers: [],
        changedFiles: new Set<string>(),
        verificationNotes: [],
        askRequest: null,
      };
      const { tools, gate, allowedToolNames } = bindGatedTurnTools({
        request,
        toolSpec: request.toolSpec,
        capabilityRegistry,
        webProvider,
        workspaceHooks,
        collector,
        externalTape,
      });
      const { liveModel: model, liveStreamFn } = await resolveLiveModel();
      const assembled = assembleEnvelopeForSpec({
        request,
        promptSpec: request.promptSpec,
        tools,
        model,
      });
      const systemPromptHash = createHash("sha256").update(assembled.systemPrompt).digest("hex");
      const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
        traceCollector: request.traceCollector,
        systemPromptHash,
        historyStats: {
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
        },
      });

      const loopResult = await runSessionLoop({
        model,
        streamFn,
        systemPrompt: assembled.systemPrompt,
        historyMessages: assembled.historyMessages,
        promptMessage: assembled.promptMessage,
        tools,
        gate,
        ...(allowedToolNames ? { allowedToolNames } : {}),
        sessionId: assembled.sessionId,
        signal: request.signal,
        ...(request.maxLlmTurns !== undefined ? { maxLlmTurns: request.maxLlmTurns } : {}),
        ...(request.maxToolCalls !== undefined ? { maxToolCalls: request.maxToolCalls } : {}),
        ...(request.livenessCheck ? { livenessCheck: request.livenessCheck } : {}),
        ...(request.setSteerHandler ? { setSteerHandler: request.setSteerHandler } : {}),
        ...(request.onActivity ? { onActivity: request.onActivity } : {}),
        ...(request.onTextDelta ? { onTextDelta: request.onTextDelta } : {}),
        ...(request.onToolActivity ? { onToolActivity: request.onToolActivity } : {}),
        ...(request.traceCollector ? { traceCollector: request.traceCollector } : {}),
      });

      const promptSpec = request.promptSpec;
      const isControl = promptSpec.plane === "control";
      const hasUntrusted =
        "hasUntrustedWrapper" in assembled ? assembled.hasUntrustedWrapper : false;
      console.log(
        JSON.stringify({
          type: "desk_turn",
          role: isControl ? "secretary" : "worker",
          sessionKind: assembled.roleTag,
          mode: "live",
          paidLlmCalls,
          ...(promptSpec.plane === "data" ? { topicId: promptSpec.topic.id } : {}),
          blockedCount: loopResult.blockedToolAttempts.length,
          systemPromptHash,
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
          hasDynamicSituation: isControl,
          hasUntrustedWrapper: hasUntrusted,
          isUpdatesTurn: promptSpec.plane === "control" ? promptSpec.isUpdatesTurn : false,
          outcomeStatus: loopResult.status,
          stopReason: loopResult.stopReason,
          llmTurnCount: loopResult.llmTurnCount,
          toolCallCount: loopResult.toolCallCount,
        }),
      );

      const evidence: EmpiricalTurnEvidence = {
        dispatchedWorkers: collector.dispatchedWorkers,
        changedFiles: [...collector.changedFiles].slice(0, 32),
        verificationNotes: collector.verificationNotes,
        askRequest: collector.askRequest,
      };

      return {
        status: loopResult.status,
        finalTurnText: loopResult.finalTurnText,
        lastAnyTurnText: loopResult.lastAnyTurnText,
        stopReason: loopResult.stopReason,
        errorMessage: loopResult.errorMessage,
        blockedToolAttempts: loopResult.blockedToolAttempts,
        llmTurnCount: loopResult.llmTurnCount,
        toolCallCount: loopResult.toolCallCount,
        historyStats: {
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
        },
        evidence,
        toolExecutions: loopResult.toolExecutions,
      };
    },
  };
}

import { createHash } from "node:crypto";
import type { AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { type Api, createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { resolveLlmStreamRetryPolicyFromEnv } from "../infra/llm-stream-retry.js";
import { DEFAULT_CONTEXT_WINDOW, resolveModelConfig } from "../infra/model-config.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import type { ExternalTapeResolver, TurnTraceCollector } from "../infra/trace-store.js";
import { MemoryCompactionPrompt } from "../memory/memory-compaction-policy.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  formatDeskDispatchEnvelope,
  formatDeskUpdatesEnvelope,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "../session/desk-context.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  MemoryCompactionDistillRequest,
  MemoryCompactionDistillResult,
  TurnPromptContextSpec,
  TurnToolBindingSpec,
} from "../session/driver-port.js";
import type {
  EmpiricalTurnEvidence,
  ObservedFileMutation,
  ObservedScriptRun,
  ToolExecutionCapture,
} from "../session/receipt-schemas.js";
import type { PromptVisionLookup as VisionHydrationOptions } from "../session/replay-messages.js";
import type {
  TopicCapabilityRegistry,
  WorkerToolResolutionOptions,
} from "../tools/capabilities.js";
import {
  bindSecretaryTools,
  bindWorkerToolsForTopic,
  type DefinedTool,
  type ToolContext,
} from "../tools/define-tool.js";
import { createToolGate, type ToolGate, wrapToolsWithGate } from "../tools/tool-gate.js";
import {
  createWebCapabilityProvider,
  type WebCapabilityProvider,
  type WebCapabilityProviderOptions,
} from "../tools/web-capabilities.js";
import type { WorkspaceToolHooks } from "../workspace/workspace-port.js";
import { runSessionLoop } from "./session-loop.js";
import {
  createUsageAccumulator,
  enrichSingleToolExecution,
  enrichToolExecutions,
  runTappedProjectScript,
  runTappedWebFetch,
  runTappedWebSearch,
  wrapStreamFnWithTraceTap,
} from "./trace-tap.js";

export { runSessionLoop };

interface WorkspaceObservationCollector {
  opSeq: number;
  changedFiles: Set<string>;
  fileMutations: ObservedFileMutation[];
  verificationNotes: string[];
  scriptRuns: ObservedScriptRun[];
}

function recordObservedFileChange(
  collector: WorkspaceObservationCollector,
  fallbackPath: string,
  result: unknown,
): void {
  if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) return;
  const rawPath = (result as { path?: unknown }).path;
  const relPath = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : fallbackPath;
  if (relPath.length > 0 && relPath.length <= 260 && !relPath.includes("\0")) {
    collector.opSeq += 1;
    collector.changedFiles.add(relPath);
    collector.fileMutations.push({ path: relPath, seq: collector.opSeq });
  }
}

function recordObservedScriptRun(
  collector: WorkspaceObservationCollector,
  command: string,
  scriptArgs: readonly string[] | undefined,
  result: unknown,
): void {
  if (!result || typeof result !== "object") return;
  const rec = result as {
    ok?: unknown;
    exitCode?: unknown;
    timedOut?: unknown;
    code?: unknown;
    postExecTreeSha256?: unknown;
  };
  const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
  const timedOut = rec.timedOut === true;
  const blockedCode = typeof rec.code === "string" ? rec.code : undefined;
  const ok = rec.ok === true && !timedOut && !blockedCode;
  const postExecTreeSha256 =
    typeof rec.postExecTreeSha256 === "string" && rec.postExecTreeSha256.length > 0
      ? rec.postExecTreeSha256
      : undefined;
  collector.opSeq += 1;
  collector.scriptRuns.push({
    command,
    ...(scriptArgs && scriptArgs.length > 0 ? { args: [...scriptArgs] } : {}),
    ok,
    exitCode,
    timedOut,
    ...(blockedCode ? { blockedCode } : {}),
    seq: collector.opSeq,
    ...(postExecTreeSha256 ? { postExecTreeSha256 } : {}),
  });
  const fullCmd =
    scriptArgs && scriptArgs.length > 0 ? `${command.trim()} ${scriptArgs.join(" ")}` : command;
  const label = fullCmd.replace(/\s+/g, " ").trim().slice(0, 60) || "script";
  if (ok) {
    collector.verificationNotes.push(`${label}: ok (exit 0)`);
    return;
  }
  if (timedOut) {
    collector.verificationNotes.push(`${label}: timeout`);
    return;
  }
  if (blockedCode) {
    collector.verificationNotes.push(`${label}: blocked (${blockedCode})`);
    return;
  }
  collector.verificationNotes.push(`${label}: failed (exit ${exitCode ?? "error"})`);
}

function resolveMagpieHeadersForRequest(
  request: AgentTurnExecutionRequest,
): Record<string, string> {
  const sessionPrefix =
    request.promptSpec.plane === "control"
      ? "desk:secretary"
      : `desk:${request.promptSpec.sessionKind ?? "coworker"}:${request.threadId}`;
  const isSubagentLike =
    request.promptSpec.plane === "data" &&
    (request.promptSpec.sessionKind === "subagent" ||
      Boolean(request.toolSpec.plane === "data" && request.toolSpec.workflowRunId));
  return {
    "X-Magpie-Session": sessionPrefix,
    ...(isSubagentLike ? { "X-Magpie-Subagent": request.runId } : {}),
  };
}

function buildWorkspaceToolContext(
  topicId: string,
  executionRootDir: string | null,
  signal: AbortSignal,
  livenessCheck: (() => boolean) | undefined,
  workspaceHooks: WorkspaceToolHooks | undefined,
  collector: WorkspaceObservationCollector,
  externalTape: ExternalTapeResolver | undefined,
  traceCollector: TurnTraceCollector | undefined,
  supportsVision: boolean,
  activatedGlobalSkillDirs?: Set<string>,
  checkFileWriteFreshness?: Extract<
    TurnToolBindingSpec,
    { plane: "data" }
  >["checkFileWriteFreshness"],
  readonlyMounts?: Extract<TurnToolBindingSpec, { plane: "data" }>["readonlyMounts"],
  scriptReadReconciler?: {
    readonly capturePreScriptReadState?: (() => unknown) | undefined;
    readonly reconcilePostScriptReadState?: ((preState: unknown) => readonly string[]) | undefined;
  },
): Partial<ToolContext> {
  const unbound = { ok: false, code: "workspace_not_bound" };
  const stale = { ok: false, code: "stale_epoch" };
  const isTurnStale = () => signal.aborted || (livenessCheck !== undefined && !livenessCheck());
  const guardFileMutation = (relPath: string) => {
    if (isTurnStale()) return stale;
    const f = checkFileWriteFreshness?.(relPath);
    return f && !f.ok
      ? {
          ok: false,
          code: f.code,
          path: f.path,
          reason: f.reason,
          receiptId: f.receiptId,
          error: f.message,
        }
      : null;
  };
  return {
    executionRootDir,
    ...(readonlyMounts ? { readonlyMounts } : {}),
    supportsVision,
    listProjectFiles: () =>
      workspaceHooks ? workspaceHooks.listProjectFiles(topicId, executionRootDir) : unbound,
    readProjectFile: (relPath, options) =>
      workspaceHooks
        ? workspaceHooks.readProjectFile(topicId, executionRootDir, relPath, {
            ...options,
            supportsVision: options?.supportsVision ?? supportsVision,
          })
        : unbound,
    writeProjectFile: (relPath, content) => {
      const blocked = guardFileMutation(relPath);
      if (blocked) return blocked;
      const res = workspaceHooks
        ? workspaceHooks.writeProjectFile(topicId, executionRootDir, relPath, content)
        : unbound;
      recordObservedFileChange(collector, relPath, res);
      return res;
    },
    editProjectFile: (editInput) => {
      const blocked = guardFileMutation(editInput.path);
      if (blocked) return blocked;
      const res = workspaceHooks?.editProjectFile
        ? workspaceHooks.editProjectFile(topicId, executionRootDir, editInput)
        : unbound;
      recordObservedFileChange(collector, editInput.path, res);
      return res;
    },
    grepProjectFiles: (grepInput) =>
      workspaceHooks?.grepProjectFiles
        ? workspaceHooks.grepProjectFiles(topicId, executionRootDir, grepInput)
        : unbound,
    findProjectFiles: (findInput) =>
      workspaceHooks?.findProjectFiles
        ? workspaceHooks.findProjectFiles(topicId, executionRootDir, findInput)
        : unbound,
    runProjectScript: async (args) => {
      if (isTurnStale()) return stale;
      const scriptRoot =
        args.executionRootDir && args.executionRootDir.length > 0
          ? args.executionRootDir
          : executionRootDir;
      const scriptInput = {
        command: args.command,
        ...(args.args ? { args: args.args } : {}),
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      };
      const res = await runTappedProjectScript(
        scriptInput,
        async () => {
          if (!workspaceHooks) return unbound;
          const skillDirs = activatedGlobalSkillDirs?.size
            ? [...activatedGlobalSkillDirs]
            : undefined;
          const effectiveMounts = args.readonlyMounts ?? readonlyMounts;
          return workspaceHooks.runProjectScript(scriptRoot, {
            ...scriptInput,
            signal,
            ...(effectiveMounts ? { readonlyMounts: effectiveMounts } : {}),
            ...(skillDirs ? { activatedGlobalSkillDirs: skillDirs } : {}),
          });
        },
        externalTape,
        traceCollector,
        { ...scriptReadReconciler, isStale: isTurnStale },
      );
      recordObservedScriptRun(collector, args.command, args.args, res);
      return res;
    },
  };
}

function bindGatedTurnTools(params: {
  request: AgentTurnExecutionRequest;
  toolSpec: TurnToolBindingSpec;
  definedTools: readonly DefinedTool[];
  capabilityRegistry: TopicCapabilityRegistry;
  webProvider: WebCapabilityProvider;
  workspaceHooks: WorkspaceToolHooks | undefined;
  collector: WorkspaceObservationCollector;
  externalTape: ExternalTapeResolver | undefined;
  supportsVision: boolean;
}): {
  tools: AgentTool[];
  gate: ToolGate;
  allowedToolNames?: ReadonlySet<string>;
} {
  const {
    request,
    toolSpec,
    definedTools,
    capabilityRegistry,
    webProvider,
    workspaceHooks,
    collector,
    externalTape,
    supportsVision,
  } = params;
  const policyView = capabilityRegistry.policyView;
  const riskOf = (name: string) => policyView.get(name)?.risk ?? "write";
  if (toolSpec.plane === "control") {
    const gate = createToolGate({
      runId: request.runId,
      threadId: request.threadId,
      trustLevel: request.trustLevel,
      sessionKind: toolSpec.sessionKind,
      actorTopicId: toolSpec.actorTopicId,
      policyView,
      onDecisionLog: (line) => console.log(line),
    });
    const bound = bindSecretaryTools(definedTools, {
      toolHandlers: toolSpec.toolHandlers,
    });
    return {
      tools: wrapToolsWithGate(bound, gate, riskOf),
      gate,
      allowedToolNames: policyView.secretaryToolSet,
    };
  }

  const executionRootDir =
    toolSpec.executionRootDir && toolSpec.executionRootDir.length > 0
      ? toolSpec.executionRootDir
      : toolSpec.topic.workspacePath;
  const toolOptions: WorkerToolResolutionOptions = {
    ...(toolSpec.sessionKind !== undefined ? { sessionKind: toolSpec.sessionKind } : {}),
    ...(toolSpec.sandboxMode !== undefined ? { sandboxMode: toolSpec.sandboxMode } : {}),
    ...(toolSpec.callerDepth !== undefined ? { callerDepth: toolSpec.callerDepth } : {}),
    ...(toolSpec.allowedPacks !== undefined ? { allowedPacks: toolSpec.allowedPacks } : {}),
    agentType: toolSpec.agentType,
    ...(toolSpec.workflowRunId !== undefined ? { workflowRunId: toolSpec.workflowRunId } : {}),
  };
  const gate = createToolGate({
    runId: request.runId,
    threadId: request.threadId,
    trustLevel: request.trustLevel,
    sessionKind: toolSpec.sessionKind,
    ...(toolSpec.writeScope !== undefined ? { writeScope: toolSpec.writeScope } : {}),
    topicId: toolSpec.topic.id,
    capabilityRegistry,
    resolveTargetTopicId: toolSpec.resolveTargetTopicId,
    onDecisionLog: (line) => console.log(line),
    ...toolOptions,
  });
  const dataContext: ToolContext = {
    toolHandlers: toolSpec.toolHandlers,
    ...(toolSpec.listSnapshotFiles
      ? { listSnapshotFiles: (sid: string) => toolSpec.listSnapshotFiles?.(sid) }
      : {}),
    ...(toolSpec.readSnapshotFile
      ? {
          readSnapshotFile: (inp: {
            readonly snapshotId: string;
            readonly path: string;
            readonly offset?: number | undefined;
            readonly limit?: number | undefined;
          }) => toolSpec.readSnapshotFile?.(inp),
        }
      : {}),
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
      executionRootDir,
      request.signal,
      request.livenessCheck,
      workspaceHooks,
      collector,
      externalTape,
      request.traceCollector,
      supportsVision,
      toolSpec.activatedGlobalSkillDirs,
      toolSpec.checkFileWriteFreshness,
      toolSpec.readonlyMounts,
      {
        capturePreScriptReadState: toolSpec.capturePreScriptReadState,
        reconcilePostScriptReadState: toolSpec.reconcilePostScriptReadState,
      },
    ),
    ...(toolSpec.onExecStart ? { onExecStart: () => toolSpec.onExecStart?.() } : {}),
    ...(toolSpec.onExecEnd ? { onExecEnd: () => toolSpec.onExecEnd?.() } : {}),
  };
  const bound = bindWorkerToolsForTopic(
    definedTools,
    toolSpec.topic.id,
    capabilityRegistry,
    dataContext,
    toolOptions,
  );
  return { tools: wrapToolsWithGate(bound, gate, riskOf), gate };
}

function assembleEnvelopeForSpec(params: {
  request: AgentTurnExecutionRequest;
  promptSpec: TurnPromptContextSpec;
  tools: readonly AgentTool[];
  model: Model<Api>;
  vision: VisionHydrationOptions;
}) {
  const { request, promptSpec, tools, model, vision } = params;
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
      ...(promptSpec.availableSkillsXml
        ? { availableSkillsXml: promptSpec.availableSkillsXml }
        : {}),
      ...(promptSpec.loadedSkills ? { loadedSkills: promptSpec.loadedSkills } : {}),
      systemPrompt,
      tools,
      contextWindow: model.contextWindow,
      model: modelMeta,
      vision,
    });
    return {
      roleTag: promptSpec.sessionKind,
      sessionId: "desk:secretary",
      systemPrompt,
      ...assembled,
    };
  }

  const systemPrompt = WORKER_SYSTEM_PROMPT;
  const assembled = buildWorkerUserPrompt({
    history: request.history,
    ...(request.replayReceipts ? { replayReceipts: request.replayReceipts } : {}),
    ...(promptSpec.staleReads && promptSpec.staleReads.length > 0
      ? { staleReads: promptSpec.staleReads }
      : {}),
    ...(request.handoffSummary ? { handoffSummary: request.handoffSummary } : {}),
    hardRules: request.hardRules,
    ...(promptSpec.memoryIndex.length > 0 ? { memoryIndex: promptSpec.memoryIndex } : {}),
    ...(promptSpec.l2RemainingCount ? { l2RemainingCount: promptSpec.l2RemainingCount } : {}),
    ...(promptSpec.recentCheckpoints.length > 0
      ? { recentCheckpoints: promptSpec.recentCheckpoints }
      : {}),
    currentTask: promptSpec.inputText,
    ...(promptSpec.availableSkillsXml ? { availableSkillsXml: promptSpec.availableSkillsXml } : {}),
    ...(promptSpec.loadedSkills ? { loadedSkills: promptSpec.loadedSkills } : {}),
    ...(promptSpec.activatedGlobalSkillDirs
      ? { activatedGlobalSkillDirs: promptSpec.activatedGlobalSkillDirs }
      : {}),
    topicMeta: {
      topicId: promptSpec.topic.id,
      topicTitle: promptSpec.topic.title,
      workerName: promptSpec.workerName,
      isHumanTurn: promptSpec.isHumanTurn,
    },
    systemPrompt,
    tools,
    contextWindow: model.contextWindow,
    model: modelMeta,
    vision,
  });
  return {
    roleTag: promptSpec.sessionKind,
    sessionId: `desk:${promptSpec.sessionKind}:${request.threadId}`,
    systemPrompt,
    ...assembled,
  };
}

export function createAgentTurnDriver({
  env,
  capabilityRegistry,
  tools: definedTools = [],
  workspaceHooks,
  attachmentCas,
  externalTape,
  webCapabilityOptions,
}: {
  env: NodeJS.ProcessEnv;
  capabilityRegistry: TopicCapabilityRegistry;
  tools?: readonly DefinedTool[] | undefined;
  workspaceHooks?: WorkspaceToolHooks;
  attachmentCas?: VisionHydrationOptions["attachmentCas"];
  externalTape?: ExternalTapeResolver;
  webCapabilityOptions?: WebCapabilityProviderOptions;
}): AgentTurnDriver {
  const webProvider = createWebCapabilityProvider(env, webCapabilityOptions);
  let paidLlmCalls = 0;

  async function resolveLiveModel(options?: {
    readonly useBackgroundModel?: boolean;
    readonly extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<{
    liveModel: Model<Api>;
    liveStreamFn: StreamFn;
  }> {
    const config = await resolveModelConfig(env);
    const activeModelId = options?.useBackgroundModel ? config.backgroundModelId : config.modelId;
    const provider = "openai-compatible";
    const model: Model<Api> = {
      id: activeModelId,
      name: activeModelId,
      provider,
      baseUrl: config.baseUrl,
      api: "openai-completions",
      reasoning: false,
      input: config.supportsVision ? ["text", "image"] : ["text"],
      contextWindow: config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: config.explicitMaxTokens ?? Math.max(config.maxTokens, 16_384),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(options?.extraHeaders ? { headers: { ...options.extraHeaders } } : {}),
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

    async distillTopicMemory(
      request: MemoryCompactionDistillRequest,
    ): Promise<MemoryCompactionDistillResult> {
      try {
        const compactionSessionId = `desk:compaction:${request.topicId}`;
        const magpieHeaders = {
          "X-Magpie-Session": compactionSessionId,
          "X-Magpie-Subagent": `mem-compact-${request.topicId}`,
        };
        const { liveModel: model, liveStreamFn } = await resolveLiveModel({
          useBackgroundModel: true,
          extraHeaders: magpieHeaders,
        });
        const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
          traceCollector: undefined,
          systemPromptHash: "",
          historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
          extraHeaders: magpieHeaders,
        });
        const gate = createToolGate({
          runId: `mem-compact-${request.topicId}`,
          threadId: compactionSessionId,
          trustLevel: "delegated",
          sessionKind: "coworker",
          onDecisionLog: (line) => console.log(line),
        });
        const loopResult = await runSessionLoop({
          model,
          streamFn,
          systemPrompt: MemoryCompactionPrompt.SYSTEM_PROMPT,
          historyMessages: [],
          promptMessage: MemoryCompactionPrompt.buildUserPrompt(request),
          tools: [],
          gate,
          allowedToolNames: new Set(),
          sessionId: compactionSessionId,
          signal: request.signal,
          maxLlmTurns: 1,
          maxToolCalls: 0,
          retryPolicy: resolveLlmStreamRetryPolicyFromEnv(env),
        });
        if (loopResult.status === "aborted" || loopResult.status === "error") {
          const msg = loopResult.errorMessage ?? loopResult.status;
          return {
            ok: false,
            errorKind: MemoryCompactionPrompt.isTransientError(msg) ? "transient_network" : "fatal",
            errorMessage: msg,
          };
        }
        const rawText = loopResult.finalTurnText || loopResult.lastAnyTurnText;
        const parsed = MemoryCompactionPrompt.parseReply(rawText);
        if (!parsed.ok) {
          return {
            ok: false,
            errorKind: "invalid_output",
            errorMessage: parsed.errorMessage,
            rawText,
          };
        }
        return {
          ok: true,
          rawText,
          noop: parsed.noop,
          candidates: parsed.candidates,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          errorKind: MemoryCompactionPrompt.isTransientError(msg) ? "transient_network" : "fatal",
          errorMessage: msg,
        };
      }
    },

    async executeTurn(request: AgentTurnExecutionRequest): Promise<AgentTurnExecutionResult> {
      const collector: WorkspaceObservationCollector = {
        opSeq: 0,
        changedFiles: new Set<string>(),
        fileMutations: [],
        verificationNotes: [],
        scriptRuns: [],
      };
      const magpieHeaders = resolveMagpieHeadersForRequest(request);
      const { liveModel: model, liveStreamFn } = await resolveLiveModel({
        extraHeaders: magpieHeaders,
      });
      const supportsVision = model.input.includes("image");
      const vision: VisionHydrationOptions = {
        supportsVision,
        ...(attachmentCas ? { attachmentCas } : {}),
      };
      const { tools, gate, allowedToolNames } = bindGatedTurnTools({
        request,
        toolSpec: request.toolSpec,
        definedTools,
        capabilityRegistry,
        webProvider,
        workspaceHooks,
        collector,
        externalTape,
        supportsVision,
      });
      const assembled = assembleEnvelopeForSpec({
        request,
        promptSpec: request.promptSpec,
        tools,
        model,
        vision,
      });
      const systemPromptHash = createHash("sha256").update(assembled.systemPrompt).digest("hex");
      const usageAcc = createUsageAccumulator();
      const streamFn = wrapStreamFnWithTraceTap(liveStreamFn, {
        traceCollector: request.traceCollector,
        systemPromptHash,
        historyStats: {
          historyTotal: assembled.historyTotal,
          historyIncluded: assembled.historyIncluded,
          historyOmitted: assembled.historyOmitted,
        },
        extraHeaders: magpieHeaders,
        onUsage: usageAcc.record,
      });

      const loopResult = await runSessionLoop({
        model,
        streamFn,
        systemPrompt: assembled.systemPrompt,
        historyMessages: assembled.historyMessages,
        promptMessage: assembled.promptMessage,
        vision,
        tools,
        gate,
        policyView: capabilityRegistry.policyView,
        allowedToolNames,
        sessionId: assembled.sessionId,
        signal: request.signal,
        maxLlmTurns: request.maxLlmTurns,
        maxToolCalls: request.maxToolCalls,
        livenessCheck: request.livenessCheck,
        setSteerHandler: request.setSteerHandler,
        onActivity: request.onActivity,
        onTextDelta: request.onTextDelta,
        onThinkingDelta: request.onThinkingDelta,
        onToolActivity: request.onToolActivity,
        onToolExecution: request.onToolExecution
          ? (cap: ToolExecutionCapture) => request.onToolExecution?.(enrichSingleToolExecution(cap))
          : undefined,
        traceCollector: request.traceCollector,
        retryPolicy: resolveLlmStreamRetryPolicyFromEnv(env),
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
        dispatchedWorkers: [],
        changedFiles: [...collector.changedFiles].slice(0, 32),
        fileMutations: collector.fileMutations,
        verificationNotes: collector.verificationNotes,
        scriptRuns: collector.scriptRuns,
        askRequest: null,
      };

      const usage = usageAcc.snapshot();
      return {
        status: loopResult.status,
        finalTurnText: loopResult.finalTurnText,
        lastAnyTurnText: loopResult.lastAnyTurnText,
        thinkingText: loopResult.thinkingText,
        thinkingDurationMs: loopResult.thinkingDurationMs,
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
        ...(usage ? { usage } : {}),
        toolExecutions: enrichToolExecutions(loopResult.toolExecutions),
      };
    },
  };
}

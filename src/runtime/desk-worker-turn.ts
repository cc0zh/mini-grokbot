import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type DeskBlockedToolAttempt,
  type WorkerReceipt,
  workerReceiptSchema,
} from "../contracts/index.js";
import type { TopicCapabilityRegistry } from "../governance/capabilities.js";
import {
  createToolGate,
  extractToolGateDenialCode,
  wrapToolsWithGate,
} from "../governance/tool-gate.js";
import type { WorkerTurnInput, WorkerTurnOutput } from "../orchestration/desk-coordinator.js";
import { buildWorkerUserPrompt } from "./desk-context.js";
import { formatToolDetail, sanitizePlainSummary } from "./desk-formatters.js";
import { buildWorkerSystemPromptText } from "./desk-prompt-parts.js";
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
  readProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    options?: { offset?: number; limit?: number },
  ): unknown;
  writeProjectFile(
    topicId: string,
    workspacePath: string | null,
    relPath: string,
    content: string,
  ): unknown;
  editProjectFile?(
    topicId: string,
    workspacePath: string | null,
    input: { path: string; oldText: string; newText: string; replaceAll?: boolean },
  ): unknown;
  grepProjectFiles?(
    topicId: string,
    workspacePath: string | null,
    input: {
      pattern: string;
      path?: string;
      glob?: string;
      caseSensitive?: boolean;
      maxResults?: number;
    },
  ): unknown;
  findProjectFiles?(
    topicId: string,
    workspacePath: string | null,
    input: { pattern?: string; path?: string; maxResults?: number },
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

  let decisionRequest: { question: string; options: string[]; summary?: string } | null = null;
  let escalationRequest: { reason: string; suggestedAction?: string } | null = null;
  const observedChangedFiles = new Set<string>();
  const verificationNotes: string[] = [];

  const recordChangedFile = (fallbackPath: string, result: unknown) => {
    if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) return;
    const rawPath = (result as { path?: unknown }).path;
    const relPath = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : fallbackPath;
    if (relPath.length > 0 && relPath.length <= 260 && !relPath.includes("\0")) {
      observedChangedFiles.add(relPath);
    }
  };

  const recordScriptVerification = (command: string, result: unknown) => {
    if (!result || typeof result !== "object") return;
    const rec = result as {
      ok?: unknown;
      exitCode?: unknown;
      timedOut?: unknown;
      code?: unknown;
    };
    const label = command.trim().slice(0, 60) || "script";
    if (rec.ok === true) {
      verificationNotes.push(`${label}: ok (exit 0)`);
    } else if (rec.timedOut === true) {
      verificationNotes.push(`${label}: timeout`);
    } else if (typeof rec.code === "string") {
      verificationNotes.push(`${label}: blocked (${rec.code})`);
    } else {
      const codeText = typeof rec.exitCode === "number" ? String(rec.exitCode) : "error";
      verificationNotes.push(`${label}: failed (exit ${codeText})`);
    }
  };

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
    readProjectFile: (relPath, options) =>
      workspaceHooks
        ? workspaceHooks.readProjectFile(
            input.topic.id,
            input.topic.workspacePath,
            relPath,
            options,
          )
        : { ok: false, code: "workspace_not_bound" },
    writeProjectFile: (relPath, content) => {
      const res = workspaceHooks
        ? workspaceHooks.writeProjectFile(
            input.topic.id,
            input.topic.workspacePath,
            relPath,
            content,
          )
        : { ok: false, code: "workspace_not_bound" };
      recordChangedFile(relPath, res);
      return res;
    },
    editProjectFile: (editInput) => {
      const res = workspaceHooks?.editProjectFile
        ? workspaceHooks.editProjectFile(input.topic.id, input.topic.workspacePath, editInput)
        : { ok: false, code: "workspace_not_bound" };
      recordChangedFile(editInput.path, res);
      return res;
    },
    grepProjectFiles: (grepInput) =>
      workspaceHooks?.grepProjectFiles
        ? workspaceHooks.grepProjectFiles(input.topic.id, input.topic.workspacePath, grepInput)
        : { ok: false, code: "workspace_not_bound" },
    findProjectFiles: (findInput) =>
      workspaceHooks?.findProjectFiles
        ? workspaceHooks.findProjectFiles(input.topic.id, input.topic.workspacePath, findInput)
        : { ok: false, code: "workspace_not_bound" },
    runProjectScript: async (args) => {
      const res = workspaceHooks
        ? await workspaceHooks.runProjectScript(input.topic.workspacePath, args)
        : { ok: false, code: "workspace_not_bound" };
      recordScriptVerification(args.command, res);
      return res;
    },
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
  const systemPrompt = buildWorkerSystemPromptText({
    topicTitle: input.topic.title,
    topicId: input.topic.id,
    workerName: input.worker.name,
    stages: input.topic.stages,
    isHumanTakeover: input.isHumanTakeover,
  });

  let finalTurnText = "";
  let lastAnyTurnText = "";
  let currentTurnText = "";
  let lastTurnStopReason: string | null = null;
  let lastTurnErrorMessage: string | null = null;

  const workerPrompt = buildWorkerUserPrompt({
    history: input.history,
    ...(input.hardRules ? { hardRules: input.hardRules } : {}),
    ...(input.memoryIndex ? { memoryIndex: input.memoryIndex } : {}),
    ...(input.recentCheckpoints ? { recentCheckpoints: input.recentCheckpoints } : {}),
    currentTask: input.inputText,
    systemPrompt,
    tools: gatedTools,
    contextWindow: model.contextWindow,
    model: { api: model.api, provider: model.provider, id: model.id },
  });

  const agent = new Agent({
    initialState: {
      model,
      systemPrompt,
      tools: gatedTools,
      messages: workerPrompt.historyMessages,
    },
    sessionId: `desk:worker:${input.worker.id}`,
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
      const rawDetail = formatToolDetail(event.toolName, event.args);
      const argsRec =
        event.args && typeof event.args === "object"
          ? (event.args as Record<string, unknown>)
          : null;
      const detail =
        rawDetail ??
        (typeof argsRec?.path === "string"
          ? argsRec.path.trim().slice(0, 42) || null
          : typeof argsRec?.pattern === "string"
            ? argsRec.pattern.trim().slice(0, 42) || null
            : null);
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

  const onAbort = () => agent.abort();
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt(workerPrompt.promptMessage);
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
  const changedFiles = [...observedChangedFiles].slice(0, 32);
  const verification =
    verificationNotes.length > 0 ? sanitizePlainSummary(verificationNotes.join("; ")) : undefined;
  const receiptEvidence = {
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(verification ? { verification } : {}),
  };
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
        ...receiptEvidence,
      })
    : pendingEscalation
      ? workerReceiptSchema.parse({
          status: "waiting_user",
          summary: sanitizePlainSummary(`[${input.topic.title}] ${pendingEscalation.reason}`),
          needs_user_input: sanitizePlainSummary(
            pendingEscalation.suggestedAction ?? pendingEscalation.reason,
          ),
          ...receiptEvidence,
        })
      : workerReceiptSchema.parse({
          status: "done",
          summary: sanitizePlainSummary(`[${input.topic.title}] ${finalReply}`),
          ...receiptEvidence,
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

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import type {
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
  TypedToolHandlerMap,
} from "../session/driver-port.js";
import { createSessionStore } from "../session/session-store.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { type DefinedTool, defineToolSet } from "../tools/define-tool.js";

export function createDriverTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mgb-driver-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function createDriverWorker(
  definitions: readonly DefinedTool[],
  {
    dbPath = ":memory:",
    workspacePath = null,
  }: { dbPath?: string; workspacePath?: string | null } = {},
) {
  const db = openDatabase(dbPath);
  onTestFinished(() => db.close());
  const store = createSessionStore(db);
  store.ensureSecretarySession();
  const topic = store.createTopic({
    title: "驱动协议测试",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    autoDispatch: false,
    memoryDoc: "",
    workspacePath,
  });
  const worker = store.createWorkerSession({ topicId: topic.id, name: "驻场同事" });
  const { tools, policyView } = defineToolSet(definitions);
  const capabilityRegistry = createTopicCapabilityRegistry(
    (id) => store.getTopicCapabilityPackIds(id),
    policyView,
  );

  const threadId = worker.id;
  function workerTurn(
    inputText: string,
    trustLevel: "human" | "delegated",
    toolHandlers: TypedToolHandlerMap = {},
  ): AgentTurnExecutionRequest {
    const role = { plane: "data", sessionKind: "coworker", agentType: "general", topic } as const;
    // Capture replay history before startRun appends the new user message.
    const history = store.listMessages(threadId);
    const replayReceipts = store.receipts.listReplayReceipts(threadId);
    const runId =
      trustLevel === "delegated"
        ? store.startRun({
            threadId,
            submissionId: randomUUID(),
            userText: inputText,
            ownerKind: "secretary",
          }).runId
        : randomUUID();
    return {
      threadId,
      runId,
      trustLevel,
      history,
      replayReceipts,
      handoffSummary: null,
      hardRules: { global: [], topic: [] },
      promptSpec: {
        ...role,
        workerName: worker.name,
        isHumanTurn: trustLevel === "human",
        memoryIndex: [],
        recentCheckpoints: [],
        inputText,
      },
      toolSpec: { ...role, toolHandlers, executionRootDir: workspacePath },
      signal: new AbortController().signal,
    };
  }

  function completeRun(runId: string, result: AgentTurnExecutionResult) {
    store.receipts.recordTurnExecutions({
      threadId,
      runId,
      workspacePath,
      executionRootDir: workspacePath,
      executions: result.toolExecutions ?? [],
    });
    store.completeRun({
      threadId,
      runId,
      replyText: result.finalTurnText,
      ...(result.thinkingText ? { thinkingText: result.thinkingText } : {}),
    });
  }

  return {
    store,
    topic,
    threadId,
    binding: { tools, capabilityRegistry },
    completeRun,
    startDelegatedTurn: (inputText: string, handlers?: TypedToolHandlerMap) =>
      workerTurn(inputText, "delegated", handlers),
    humanTurn: (inputText: string, handlers?: TypedToolHandlerMap) =>
      workerTurn(inputText, "human", handlers),
  };
}

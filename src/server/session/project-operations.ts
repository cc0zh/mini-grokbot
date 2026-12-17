import { randomUUID } from "node:crypto";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type {
  CreateTopicBody,
  DeskCreateSessionBody,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  SessionHandoffResult,
  StageLoopView,
  UpdateTopicBody,
} from "../../shared/http.js";
import type {
  DeskWorkerSummary,
  SecretarySession,
  TaskMeta,
  Topic,
  WorkerSession,
} from "../../shared/session-protocol.js";
import { MAX_ACTIVE_COWORKERS } from "../infra/agent-catalog.js";
import { ImagePolicy } from "../infra/image-policy.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import { provisionManagedWorkspaceDir } from "../workspace/workspace-fs.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { resolveSessionRollThreshold, rollSessionIfNeeded } from "./session-handoff.js";
import type { SessionStore } from "./session-store.js";
import type { DeskUpdateTaskMetaBody } from "./session-types.js";
import { buildStageLoopView } from "./stage-loop-view.js";
import { validateTaskStage } from "./task-meta.js";

export function buildTopicView(
  store: SessionStore,
  topic: Topic,
  workflows?: WorkflowStore,
): DeskTopicView {
  const workers = store
    .listWorkerSessions(topic.id)
    .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
  const workerSummaries: DeskWorkerSummary[] = workers.map((worker) => ({
    ...worker,
    activeRunId: store.getActiveRunId(worker.id),
  }));
  return {
    ...topic,
    workers: workerSummaries,
    workflowRuns: workflows?.listSummariesByTopic(topic.id) ?? [],
  };
}

export function createTopicOp(
  ctx: Pick<
    DeskRuntimeContext,
    "defaultWorkspacesDir" | "store" | "memory" | "workflows" | "emitUpdate"
  >,
  input: CreateTopicBody,
): DeskTopicView {
  const topicId = randomUUID();
  const explicitWorkspace = input.workspacePath?.trim();
  const resolvedWorkspace = explicitWorkspace
    ? explicitWorkspace
    : ctx.defaultWorkspacesDir
      ? provisionManagedWorkspaceDir(ctx.defaultWorkspacesDir, topicId, input.title)
      : null;

  const view = ctx.store.transaction(() => {
    ctx.store.ensureSecretarySession();
    const topic = ctx.store.createTopic({
      id: topicId,
      title: input.title,
      capabilityPackIds: input.capabilityPackIds ?? [...CAPABILITY_PACK_IDS],
      autoDispatch: input.autoDispatch ?? true,
      memoryDoc: input.memoryDoc ?? "",
      workspacePath: resolvedWorkspace,
    });
    if (input.memoryDoc?.trim()) {
      ctx.memory?.seedInitialTopicMemory({
        topicId: topic.id,
        memoryDoc: input.memoryDoc,
        createdAt: topic.createdAt,
      });
    }
    return buildTopicView(ctx.store, topic, ctx.workflows);
  });
  if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
  ctx.emitUpdate("topic_created", { topicId: view.id });
  return view;
}

export function createCoworkerSessionOp(
  ctx: Pick<DeskRuntimeContext, "store" | "emitUpdate">,
  body: DeskCreateSessionBody,
):
  | { status: 201; data: WorkerSession }
  | { status: 404; code: "topic_not_found" }
  | { status: 409; code: "coworker_cap_exceeded" } {
  const created = ctx.store.transaction<
    | { status: 201; data: WorkerSession }
    | { status: 404; code: "topic_not_found" }
    | { status: 409; code: "coworker_cap_exceeded" }
  >(() => {
    const topic = ctx.store.getTopic(body.topicId);
    if (!topic) return { status: 404, code: "topic_not_found" };
    if (ctx.store.countActiveCoworkers(topic.id) >= MAX_ACTIVE_COWORKERS) {
      return { status: 409, code: "coworker_cap_exceeded" };
    }
    const secretary = ctx.store.ensureSecretarySession();
    const activeCount = ctx.store.countActiveCoworkers(topic.id);
    const worker = ctx.store.createWorkerSession({
      topicId: topic.id,
      sessionKind: "coworker",
      ...(body.agentType ? { agentType: body.agentType } : {}),
      name: body.name?.trim() || `${topic.title}-同事#${activeCount + 1}`,
      parentThreadId: secretary.id,
      workerState: "idle",
    });
    ctx.store.tasks.ensure({
      taskId: worker.id,
      stage: null,
      originSessionId: secretary.id,
      originMessageId: null,
      originText: worker.name,
    });
    return { status: 201, data: worker };
  });
  if (created.status === 201) {
    ctx.emitUpdate("worker_updated", {
      topicId: created.data.topicId,
      threadId: created.data.id,
      workerSessionId: created.data.id,
    });
  }
  return created;
}

export function handoffSessionOp(
  ctx: Pick<DeskRuntimeContext, "store" | "env" | "memory" | "emitUpdate">,
  threadId: string,
  reason?: string,
):
  | { status: 200; data: SessionHandoffResult }
  | { status: 404; code: "thread_not_found" }
  | { status: 409; code: "handoff_not_supported" } {
  const kind = ctx.store.transaction(() => ctx.store.getThreadKind(threadId), "BEGIN");
  if (!kind) return { status: 404, code: "thread_not_found" };
  const rolled = rollSessionIfNeeded(ctx.store, threadId, {
    thresholdTokens: resolveSessionRollThreshold(ctx.env),
    force: true,
    ...(reason ? { reason } : {}),
    ...(ctx.memory ? { memory: ctx.memory } : {}),
  });
  if (!rolled) return { status: 404, code: "thread_not_found" };
  if (rolled.rolled) {
    ctx.emitUpdate("session_handoff", {
      threadId: rolled.activeSessionId,
      ...(kind !== "secretary" ? { workerSessionId: threadId } : {}),
    });
  }
  return { status: 200, data: rolled };
}

export function getStageLoopViewOp(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows">,
  topicId: string,
): { status: 200; data: StageLoopView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(
    () =>
      buildStageLoopView(
        ctx.store.executor.db,
        topicId,
        ctx.workflows?.listSummariesByTopic(topicId) ?? [],
      ),
    "BEGIN",
  );
  if (!view) return { status: 404, code: "topic_not_found" };
  return { status: 200, data: view };
}

export function updateTaskMetaOp(
  ctx: Pick<DeskRuntimeContext, "store" | "emitUpdate">,
  taskId: string,
  body: DeskUpdateTaskMetaBody,
):
  | { status: 200; data: TaskMeta }
  | { status: 400; code: "invalid_request" }
  | { status: 404; code: "task_not_found" } {
  const res = ctx.store.transaction<
    | { status: 200; data: TaskMeta }
    | { status: 400; code: "invalid_request" }
    | { status: 404; code: "task_not_found" }
  >(() => {
    const worker = ctx.store.getWorkerSession(taskId);
    if (!worker) return { status: 404, code: "task_not_found" };
    const topic = ctx.store.getTopic(worker.topicId);
    if (!topic) return { status: 404, code: "task_not_found" };
    if (!ctx.store.tasks.get(taskId)) return { status: 404, code: "task_not_found" };
    if (body.stage !== undefined) {
      const check = validateTaskStage([], body.stage);
      if (!check.ok) return { status: 400, code: "invalid_request" };
    }
    const updated = ctx.store.tasks.update([], taskId, {
      ...(body.stage !== undefined ? { stage: body.stage } : {}),
      ...(body.bounce !== undefined ? { bounce: body.bounce } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(body.todos !== undefined ? { todos: body.todos } : {}),
      ...(body.lifecycleMode !== undefined ? { lifecycleMode: body.lifecycleMode } : {}),
    });
    return updated ? { status: 200, data: updated } : { status: 404, code: "task_not_found" };
  });
  if (res.status === 200) {
    ctx.emitUpdate("worker_updated", { threadId: taskId, workerSessionId: taskId });
  }
  return res;
}

export function updateTopicOp(
  ctx: Pick<DeskRuntimeContext, "store" | "memory" | "workflows" | "emitUpdate">,
  topicId: string,
  body: UpdateTopicBody,
): { status: 200; data: DeskTopicView } | { status: 404; code: "topic_not_found" } {
  const view = ctx.store.transaction(() => {
    const updated = ctx.store.updateTopic(topicId, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.autoDispatch !== undefined ? { autoDispatch: body.autoDispatch } : {}),
      ...(body.capabilityPackIds !== undefined
        ? { capabilityPackIds: body.capabilityPackIds }
        : {}),
      ...(body.memoryDoc !== undefined ? { memoryDoc: body.memoryDoc } : {}),
      ...(body.workspacePath !== undefined ? { workspacePath: body.workspacePath } : {}),
      ...(body.archived !== undefined ? { archived: body.archived } : {}),
    });
    if (updated && body.memoryDoc?.trim()) {
      ctx.memory?.seedInitialTopicMemory({
        topicId: updated.id,
        memoryDoc: body.memoryDoc,
        createdAt: updated.updatedAt,
      });
    }
    return updated ? buildTopicView(ctx.store, updated, ctx.workflows) : null;
  });
  if (!view) return { status: 404, code: "topic_not_found" };
  if (view.workspacePath) ctx.memory?.syncTopicMirrors(view.id, view.title, view.workspacePath);
  ctx.emitUpdate("topic_updated", { topicId: view.id });
  return { status: 200, data: view };
}

export function getDeskSnapshotOp(
  ctx: Pick<DeskRuntimeContext, "store" | "workflows" | "schedules" | "events" | "env">,
): DeskSnapshot {
  return ctx.store.transaction(() => {
    const secretary: SecretarySession = ctx.store.ensureSecretarySession();
    const topics = ctx.store
      .listTopics()
      .map((topic) => buildTopicView(ctx.store, topic, ctx.workflows));
    const attentionItems = ctx.store.listAttentionItems({ status: "open" });
    return {
      secretary,
      topics,
      attentionItems,
      schedules: ctx.schedules?.list() ?? [],
      runtime: { aiMode: "live", modelId: ctx.env.OPENAI_MODEL?.trim() || null },
      supportsVision: ImagePolicy.resolveVisionSupport(ctx.env),
      eventCursor: ctx.events.cursor(),
      eventEpoch: ctx.events.eventEpoch,
    };
  }, "BEGIN");
}

export function getSessionSnapshotOp(
  ctx: Pick<DeskRuntimeContext, "store" | "events" | "skillSessions">,
  threadId: string,
): DeskSessionSnapshot | null {
  const base = ctx.store.transaction(() => {
    if (threadId === "secretary") {
      const secretary = ctx.store.ensureSecretarySession();
      return {
        plane: "control" as const,
        workspaceRoot: null,
        snapshot: {
          session: secretary,
          topic: null,
          messages: ctx.store.listMessages(secretary.id),
          runs: ctx.store.listRuns(secretary.id),
          toolReceipts: ctx.store.receipts.listTurnReceipts({
            threadId: secretary.id,
            workspacePath: null,
          }),
          subagents: [],
          attentionItems: ctx.store.listAttentionItems({ status: "open" }),
          latestRun: ctx.store.getLatestRun(secretary.id),
          eventCursor: ctx.events.cursor(),
          eventEpoch: ctx.events.eventEpoch,
        },
      };
    }
    const worker = ctx.store.getWorkerSession(threadId);
    if (!worker) return null;
    const topic = ctx.store.getTopic(worker.topicId);
    const attentionItems = ctx.store
      .listAttentionItems({ status: "open", topicId: worker.topicId })
      .filter((item) => item.workerSessionId === worker.id || item.workerSessionId === null);
    const childSubagents = ctx.store.listSubagentSessionsByParent(worker.id).map((sub) => {
      const subMsgs = ctx.store.listMessages(sub.id);
      const lastAssistant = [...subMsgs].reverse().find((m) => m.author === "assistant");
      const subReceipts = ctx.store.receipts.listTurnReceipts({
        threadId: sub.id,
        workspacePath: topic?.workspacePath ?? null,
      });
      return {
        threadId: sub.id,
        name: sub.name,
        agentType: sub.agentType,
        mode:
          sub.agentType === "scout" || sub.agentType === "reviewer"
            ? ("scout" as const)
            : ("subworker" as const),
        status: sub.workerState,
        snapshotId: sub.activeSnapshotId,
        summary: sub.lastReceipt?.summary ?? lastAssistant?.text.slice(0, 200) ?? "",
        blocker: sub.lastReceipt?.blocker ?? null,
        thinkingText: lastAssistant?.thinkingText ?? null,
        receiptIds: subReceipts.map((r) => r.receiptId),
        toolReceipts: subReceipts,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      };
    });
    return {
      plane: "data" as const,
      workspaceRoot: topic?.workspacePath ?? null,
      snapshot: {
        session: worker,
        topic,
        messages: ctx.store.listMessages(worker.id),
        runs: ctx.store.listRuns(worker.id),
        toolReceipts: ctx.store.receipts.listTurnReceipts({
          threadId: worker.id,
          workspacePath: topic?.workspacePath ?? null,
        }),
        subagents: childSubagents,
        attentionItems,
        latestRun: ctx.store.getLatestRun(worker.id),
        eventCursor: ctx.events.cursor(),
        eventEpoch: ctx.events.eventEpoch,
      },
    };
  }, "BEGIN");
  if (!base) return null;
  const availableSkills = ctx.skillSessions?.listSessionSkills
    ? [
        ...ctx.skillSessions.listSessionSkills({
          plane: base.plane,
          workspaceRoot: base.workspaceRoot,
        }),
      ]
    : [];
  return { ...base.snapshot, availableSkills };
}

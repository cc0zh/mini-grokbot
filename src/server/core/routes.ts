import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import type {
  DecisionCard,
  DecisionRecord,
  MessageAttachmentRef,
  ModelOverride,
  RewindMode,
  Run,
  RunPolicy,
  SseEvent,
  Thread,
  Topic,
} from "../../shared/protocol.js";
import type { KernelDb } from "../db.js";
import {
  modelOverrideSchema,
  optionalModelSchema,
  readValidatedJson,
  runPolicySchema,
} from "../infra/http-json.js";
import { type Clock, createKeyedAsyncMutex } from "../infra/timers.js";
import {
  createIsolatedWorktree,
  createSnapshot,
  diffRefs,
  ensureWorkspaceRepo,
  listWorkspaceRelativeFiles,
  resolveSafeWorkspacePath,
  rewindWorkspace,
  withTempSnapshotRef,
} from "../workspace.js";
import type { DecisionResolver } from "./module.js";
import { intersectRunPolicy } from "./policy.js";
import type {
  CoreRunTurnRequest,
  CoreRunTurnResult,
  SideQueryRequest,
  SideQueryResult,
} from "./session.js";
import type { DecisionResolveContext, DecisionResolveOutcome, ToolCallResult } from "./tools.js";

const DEFAULT_PROTECTED_THREAD_IDS = ["global"] as const;
const MAX_PREVIEW_BYTES = 256 * 1024;

const createTopicSchema = z.object({
  title: z.string().optional(),
  workspacePath: z.string().optional(),
  defaultPolicy: runPolicySchema.optional(),
});

const patchTopicSchema = z.object({
  title: z.string().optional(),
  defaultPolicy: runPolicySchema.optional(),
});

const patchThreadSchema = z.object({
  title: z.string().optional(),
  model: optionalModelSchema,
});

const createThreadSchema = z.object({
  topicId: z.string().nullable().optional(),
  parentThreadId: z.string().nullable().optional(),
  title: z.string().optional(),
  defaultPolicy: runPolicySchema.optional(),
  model: optionalModelSchema,
});

const sendMessageSchema = z.object({
  text: z.string().optional().default(""),
  attachments: z.array(z.unknown()).optional().default([]),
  policy: runPolicySchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  modelOverride: modelOverrideSchema.optional(),
});

const sideQuerySchema = z.object({
  prompt: z.string().optional().default(""),
  systemPrompt: z.string().optional(),
  upToMessageId: z.coerce.number().int().positive().optional(),
  model: z.string().trim().min(1).max(200).optional(),
  modelOverride: modelOverrideSchema.optional(),
});

const injectMessageSchema = z.object({
  text: z.string().optional().default(""),
});

const forkThreadSchema = z.object({
  fromMessageId: z.coerce.number().int().positive().optional(),
  title: z.string().optional(),
  isolated: z.boolean().optional().default(false),
  defaultPolicy: runPolicySchema.optional(),
  model: optionalModelSchema,
});

function resolveRequestModelOverride(
  model?: string,
  modelOverride?: ModelOverride,
): ModelOverride | undefined {
  if (!model && !modelOverride) return undefined;
  const merged: ModelOverride = {
    ...(model ? { model } : {}),
    ...(modelOverride ?? {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

const rewindSchema = z.object({
  messageId: z.coerce.number().finite(),
  mode: z.enum(["files_and_context", "files_only"]).optional().default("files_and_context"),
});

const resolveDecisionSchema = z.object({
  optionId: z.string().optional(),
  text: z.string().optional(),
  answeredBy: z.string().optional(),
});

export interface CoreRouteEngine {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
  runWithThreadLock<T>(threadId: string, fn: () => Promise<T>): Promise<T>;
  resetThreadPrefix(threadId: string): void;
  injectMessage?(threadId: string, text: string): boolean;
  invokeLlmSideQuery?(req: SideQueryRequest): Promise<SideQueryResult>;
  executeApprovedTool?(params: {
    readonly threadId: string;
    readonly runId: string;
    readonly workspacePath: string;
    readonly policy: RunPolicy;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }): Promise<ToolCallResult>;
}

export interface CoreRoutesDeps {
  readonly db: KernelDb;
  readonly engine: CoreRouteEngine;
  readonly clock: Clock;
  readonly defaultWorkspacePath: string;
  readonly protectedThreadIds?: readonly string[];
  readonly listeners: Set<(event: SseEvent) => void>;
  readonly emit: (event: SseEvent) => void;
  readonly canContinueTurn: boolean;
  readonly registerThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly unregisterThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly abortThreadRuns: (threadId: string, reason: string) => number;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
  readonly resolveDecision: (ctx: DecisionResolveContext) => Promise<DecisionResolveOutcome>;
  readonly decisionResolvers?: readonly DecisionResolver[];
  readonly validateAttachments?: (params: {
    workspacePath: string;
    rawAttachments: readonly unknown[];
  }) =>
    | { readonly ok: true; readonly attachments: MessageAttachmentRef[] }
    | {
        readonly ok: false;
        readonly status: 400 | 403;
        readonly error: string;
        readonly message?: string;
      };
  readonly getExtraState?: () => Record<string, unknown>;
}

/**
 * Business-agnostic core kernel HTTP routes (state, SSE events, inbox, topics, threads,
 * fork, messages, in-flight inject, rewind, universal decision resolution, and workspace inspector).
 */
export function createCoreRoutes(deps: CoreRoutesDeps) {
  const routes = new Hono();
  const decisionMutex = createKeyedAsyncMutex();
  const protectedThreads = new Set(deps.protectedThreadIds ?? DEFAULT_PROTECTED_THREAD_IDS);

  const resolveThreadWorkspacePath = (thread: Thread): string => {
    const topic = thread.topicId ? deps.db.getTopic(thread.topicId) : null;
    return thread.worktreePath ?? topic?.workspacePath ?? deps.defaultWorkspacePath;
  };

  const dispatchDecisionResolver = async (
    ctx: DecisionResolveContext,
  ): Promise<DecisionResolveOutcome> => {
    for (const resolver of deps.decisionResolvers ?? []) {
      if (resolver.canResolve(ctx.decision.meta)) {
        return await resolver.resolve(ctx);
      }
    }
    return await deps.resolveDecision(ctx);
  };

  const settleDecisionAndMaybeContinue = async (params: {
    decisionRecord: DecisionRecord;
    run: Run | null;
    optionId?: string;
    text?: string;
    answeredBy?: string;
  }): Promise<
    | {
        ok: false;
        status: 409;
        body: { error: string; conflicts?: string[] };
      }
    | {
        ok: true;
        body: {
          ok: true;
          decision: DecisionRecord;
          run: Run | null;
          applyResult: Record<string, unknown> | null;
          continuedRun: Run | null;
          replyText: string | null;
        };
      }
  > => {
    const now = deps.clock.nowMs();
    const { decisionRecord, run, optionId, text, answeredBy } = params;

    if (
      decisionRecord.status === "pending" &&
      decisionRecord.expiresAt !== null &&
      decisionRecord.expiresAt <= now
    ) {
      const expired = deps.db.upsertDecision({
        ...decisionRecord,
        status: "expired",
        updatedAt: now,
      });
      deps.emit({ type: "decision.upsert", decision: expired });
      return { ok: false, status: 409, body: { error: "decision_expired" } };
    }

    if (decisionRecord.status !== "pending") {
      return { ok: false, status: 409, body: { error: "decision_already_resolved" } };
    }
    if (run && run.status !== "waiting_decision") {
      return { ok: false, status: 409, body: { error: "decision_already_resolved" } };
    }

    const card: DecisionCard = run?.decision ?? {
      id: decisionRecord.id,
      title: decisionRecord.title,
      blocks: decisionRecord.blocks,
      options: decisionRecord.options,
      ...(decisionRecord.allowFreeText !== undefined
        ? { allowFreeText: decisionRecord.allowFreeText }
        : {}),
      status: decisionRecord.status,
      ...(decisionRecord.resolution ? { resolution: decisionRecord.resolution } : {}),
      ...(decisionRecord.meta ? { meta: decisionRecord.meta } : {}),
    };

    const thread =
      run?.threadId !== undefined
        ? deps.db.getThread(run.threadId)
        : decisionRecord.threadId
          ? deps.db.getThread(decisionRecord.threadId)
          : null;
    const executeApprovedToolFn = deps.engine.executeApprovedTool;
    const executeApprovedTool =
      run && thread && executeApprovedToolFn
        ? (toolParams: { toolName: string; args: Record<string, unknown> }) =>
            executeApprovedToolFn.call(deps.engine, {
              threadId: run.threadId,
              runId: run.id,
              workspacePath: resolveThreadWorkspacePath(thread),
              policy: run.policy,
              toolName: toolParams.toolName,
              args: toolParams.args,
            })
        : undefined;

    const outcome = await dispatchDecisionResolver({
      run,
      decisionRecord,
      decision: card,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(answeredBy !== undefined ? { answeredBy } : {}),
      now,
      ...(executeApprovedTool ? { executeApprovedTool } : {}),
    });

    if (outcome.kind === "conflict") {
      return {
        ok: false,
        status: outcome.status,
        body: { error: outcome.error, conflicts: outcome.conflicts },
      };
    }

    const resolution = {
      ...(optionId ? { optionId } : {}),
      ...(text ? { text } : {}),
      ...(answeredBy ? { answeredBy } : {}),
      resolvedAt: now,
    };

    const updatedDecision = deps.db.upsertDecision({
      ...decisionRecord,
      status: outcome.decisionStatus,
      resolution,
      updatedAt: now,
    });
    deps.emit({ type: "decision.upsert", decision: updatedDecision });

    let updatedRun: Run | null = null;
    if (run) {
      updatedRun = deps.db.updateRun(run.id, {
        status: "completed",
        decisionId: updatedDecision.id,
        finishedAt: now,
      });
      if (updatedRun) deps.emit({ type: "run.upsert", run: updatedRun });
    }

    let continuedRun: Run | null = null;
    let continuedReplyText: string | null = null;
    if (outcome.kind === "continue_turn" && run && deps.canContinueTurn) {
      const targetThread = deps.db.getThread(run.threadId);
      if (targetThread) {
        const workspacePath = resolveThreadWorkspacePath(targetThread);
        const abortController = new AbortController();
        deps.registerThreadAbort(run.threadId, abortController);
        try {
          const contRes = await deps.trackInFlight(
            deps.engine.runTurn({
              threadId: run.threadId,
              workspacePath,
              inputText: outcome.inputText,
              policy: run.policy,
              signal: abortController.signal,
              takeCheckpoint: true,
            }),
          );
          continuedRun = contRes.run;
          continuedReplyText = contRes.replyText;
        } finally {
          deps.unregisterThreadAbort(run.threadId, abortController);
        }
      }
    }

    return {
      ok: true,
      body: {
        ok: true,
        decision: updatedDecision,
        run: updatedRun,
        applyResult: outcome.applyResult ?? null,
        continuedRun,
        replyText: continuedReplyText,
      },
    };
  };

  routes.get("/state", (c) => {
    const topics = deps.db.listTopics();
    const threads = deps.db.listThreads();
    const activeRuns = threads
      .map((th) => deps.db.getActiveRunForThread(th.id))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    const decisions = deps.db.listPendingDecisions(deps.clock.nowMs());
    return c.json({
      topics,
      threads,
      activeRuns,
      decisions,
      ...(deps.getExtraState ? deps.getExtraState() : {}),
    });
  });

  // Global Inbox of pending decisions across all topics & threads
  routes.get("/inbox", (c) => {
    const decisions = deps.db.listPendingDecisions(deps.clock.nowMs());
    return c.json({ decisions });
  });

  routes.get("/events", (c) => {
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (evt: SseEvent) => {
          try {
            controller.enqueue(
              encoder.encode(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`),
            );
          } catch {
            cleanup?.();
          }
        };
        const heartbeat = deps.clock.interval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup?.();
          }
        }, 25_000);
        deps.listeners.add(send);
        controller.enqueue(encoder.encode(": connected\n\n"));
        cleanup = () => {
          heartbeat.clear();
          deps.listeners.delete(send);
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        c.req.raw.signal.addEventListener("abort", cleanup, { once: true });
      },
      cancel() {
        cleanup?.();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      },
    });
  });

  // Topics
  routes.get("/topics", (c) => c.json({ topics: deps.db.listTopics() }));
  routes.post("/topics", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, createTopicSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const title = (parsed.data.title ?? "").trim() || "New Topic";
    const workspacePath = (parsed.data.workspacePath ?? "").trim() || deps.defaultWorkspacePath;
    await ensureWorkspaceRepo(workspacePath);
    const now = deps.clock.nowMs();
    const topic: Topic = {
      id: `topic_${randomUUID().slice(0, 8)}`,
      title,
      workspacePath: path.resolve(workspacePath),
      ...(parsed.data.defaultPolicy && Object.keys(parsed.data.defaultPolicy).length > 0
        ? { defaultPolicy: parsed.data.defaultPolicy }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    deps.db.upsertTopic(topic);
    deps.emit({ type: "topic.upsert", topic });

    const mainThread: Thread = {
      id: `th_${randomUUID().slice(0, 8)}`,
      topicId: topic.id,
      parentThreadId: null,
      title: `${title} — Main`,
      defaultPolicy: {},
      model: null,
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: now,
      updatedAt: now,
    };
    deps.db.upsertThread(mainThread);
    deps.emit({ type: "thread.upsert", thread: mainThread });
    return c.json({ topic, thread: mainThread }, 201);
  });
  routes.patch("/topics/:id", async (c) => {
    const id = c.req.param("id");
    const existing = deps.db.getTopic(id);
    if (!existing) return c.json({ error: "Topic not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, patchTopicSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    let nextTitle = existing.title;
    if (parsed.data.title !== undefined) {
      const trimmed = parsed.data.title.trim();
      if (!trimmed) return c.json({ error: "Title cannot be empty" }, 400);
      nextTitle = trimmed;
    } else if (parsed.data.defaultPolicy === undefined) {
      return c.json({ error: "Title cannot be empty" }, 400);
    }
    const nextPolicy =
      parsed.data.defaultPolicy !== undefined ? parsed.data.defaultPolicy : existing.defaultPolicy;
    const updated: Topic = {
      ...existing,
      title: nextTitle,
      ...(nextPolicy && Object.keys(nextPolicy).length > 0 ? { defaultPolicy: nextPolicy } : {}),
      updatedAt: deps.clock.nowMs(),
    };
    if (
      parsed.data.defaultPolicy !== undefined &&
      Object.keys(parsed.data.defaultPolicy).length === 0
    ) {
      delete updated.defaultPolicy;
    }
    deps.db.upsertTopic(updated);
    deps.emit({ type: "topic.upsert", topic: updated });
    return c.json({ topic: updated });
  });
  routes.delete("/topics/:id", (c) => {
    const id = c.req.param("id");
    deps.db.deleteTopic(id);
    deps.emit({ type: "topic.deleted", topicId: id });
    return c.json({ ok: true });
  });

  // Threads
  routes.get("/threads", (c) => {
    const topicId = c.req.query("topicId");
    return c.json({ threads: topicId ? deps.db.listThreads({ topicId }) : deps.db.listThreads() });
  });
  routes.post("/threads", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, createThreadSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const now = deps.clock.nowMs();
    const thread: Thread = {
      id: `th_${randomUUID().slice(0, 8)}`,
      topicId: parsed.data.topicId ?? null,
      parentThreadId: parsed.data.parentThreadId ?? null,
      title: (parsed.data.title ?? "").trim() || "New Thread",
      defaultPolicy: parsed.data.defaultPolicy ?? {},
      model: parsed.data.model ?? null,
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: now,
      updatedAt: now,
    };
    deps.db.upsertThread(thread);
    deps.emit({ type: "thread.upsert", thread });
    return c.json({ thread }, 201);
  });
  routes.patch("/threads/:id", async (c) => {
    const id = c.req.param("id");
    const existing = deps.db.getThread(id);
    if (!existing) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, patchThreadSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    let nextTitle = existing.title;
    if (parsed.data.title !== undefined) {
      const trimmed = parsed.data.title.trim();
      if (!trimmed) return c.json({ error: "Title cannot be empty" }, 400);
      nextTitle = trimmed;
    } else if (parsed.data.model === undefined) {
      return c.json({ error: "Title cannot be empty" }, 400);
    }
    const nextModel =
      parsed.data.model !== undefined ? parsed.data.model : (existing.model ?? null);
    const updated: Thread = {
      ...existing,
      title: nextTitle,
      model: nextModel,
      updatedAt: deps.clock.nowMs(),
    };
    deps.db.upsertThread(updated);
    deps.emit({ type: "thread.upsert", thread: updated });
    return c.json({ thread: updated });
  });
  routes.delete("/threads/:id", (c) => {
    const id = c.req.param("id");
    if (protectedThreads.has(id)) {
      return c.json({ error: "Cannot delete protected thread" }, 400);
    }
    deps.db.deleteThread(id);
    deps.emit({ type: "thread.deleted", threadId: id });
    return c.json({ ok: true });
  });

  // Messages & turns
  routes.get("/threads/:id/messages", (c) => {
    const threadId = c.req.param("id");
    return c.json({
      messages: deps.db.listActiveMessages(threadId),
      runs: deps.db.listRunsForThread(threadId),
    });
  });

  routes.post("/threads/:id/messages", async (c) => {
    const threadId = c.req.param("id");
    const thread = deps.db.getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, sendMessageSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const text = parsed.data.text.trim();
    const rawAttachments = parsed.data.attachments;
    if (!text && rawAttachments.length === 0) {
      return c.json({ error: "text or attachments required" }, 400);
    }

    const topic = thread.topicId ? deps.db.getTopic(thread.topicId) : null;
    const workspacePath = thread.worktreePath ?? topic?.workspacePath ?? deps.defaultWorkspacePath;

    let validatedAttachments: MessageAttachmentRef[] = [];
    if (rawAttachments.length > 0 && deps.validateAttachments) {
      const checked = deps.validateAttachments({
        workspacePath: topic?.workspacePath ?? workspacePath,
        rawAttachments,
      });
      if (!checked.ok) {
        return c.json(
          { error: checked.error, ...(checked.message ? { message: checked.message } : {}) },
          checked.status,
        );
      }
      validatedAttachments = checked.attachments;
    }

    const modelOverride = resolveRequestModelOverride(parsed.data.model, parsed.data.modelOverride);
    const abortController = new AbortController();
    const runId = `run_${randomUUID().slice(0, 12)}`;
    deps.registerThreadAbort(threadId, abortController);
    try {
      const result = await deps.trackInFlight(
        deps.engine.runTurn({
          threadId,
          workspacePath,
          inputText: text,
          runId,
          takeCheckpoint: true,
          signal: abortController.signal,
          ...(validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}),
          ...(parsed.data.policy ? { policy: parsed.data.policy } : {}),
          ...(modelOverride ? { modelOverride } : {}),
        }),
      );
      return c.json({
        run: result.run,
        replyText: result.replyText,
        decisionCard: result.decisionCard,
      });
    } finally {
      deps.unregisterThreadAbort(threadId, abortController);
    }
  });

  routes.post("/threads/:id/side-query", async (c) => {
    const threadId = c.req.param("id");
    const thread = deps.db.getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, sideQuerySchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const prompt = parsed.data.prompt.trim();
    if (!prompt) return c.json({ error: "prompt required" }, 400);
    const invokeSideQuery = deps.engine.invokeLlmSideQuery;
    if (!invokeSideQuery) {
      return c.json({ error: "side_query_not_supported" }, 501);
    }
    const modelOverride = resolveRequestModelOverride(parsed.data.model, parsed.data.modelOverride);
    const result = await deps.trackInFlight(
      invokeSideQuery.call(deps.engine, {
        threadId,
        prompt,
        ...(parsed.data.systemPrompt !== undefined
          ? { systemPrompt: parsed.data.systemPrompt }
          : {}),
        ...(parsed.data.upToMessageId !== undefined
          ? { upToMessageId: parsed.data.upToMessageId }
          : {}),
        ...(modelOverride ? { modelOverride } : {}),
        signal: c.req.raw.signal,
      }),
    );
    return c.json(result, 200);
  });

  routes.post("/threads/:id/inject", async (c) => {
    const threadId = c.req.param("id");
    const thread = deps.db.getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, injectMessageSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const text = parsed.data.text.trim();
    if (!text) return c.json({ error: "text required" }, 400);
    const queued = deps.engine.injectMessage?.(threadId, text) ?? false;
    if (!queued) {
      return c.json({ error: "no_active_run" }, 409);
    }
    return c.json({ ok: true, threadId, queued: true });
  });

  routes.post("/threads/:id/fork", async (c) => {
    const threadId = c.req.param("id");
    const sourceThread = deps.db.getThread(threadId);
    if (!sourceThread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, forkThreadSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const topic = sourceThread.topicId ? deps.db.getTopic(sourceThread.topicId) : null;
    const sourceWorkspace = resolveThreadWorkspacePath(sourceThread);
    const activeMessages = deps.db.listActiveMessages(threadId);

    let messagesToCopy = activeMessages;
    let baseRef: string | null = sourceThread.headRef;

    if (parsed.data.fromMessageId !== undefined) {
      const targetIdx = activeMessages.findIndex((m) => m.id === parsed.data.fromMessageId);
      if (targetIdx < 0) {
        return c.json({ error: "Message not found in active thread history" }, 404);
      }
      messagesToCopy = activeMessages.slice(0, targetIdx + 1);
      const targetMsg = activeMessages[targetIdx];
      baseRef = targetMsg?.checkpointRef ?? null;
      if (!baseRef) {
        for (let i = targetIdx - 1; i >= 0; i -= 1) {
          const prevRef = activeMessages[i]?.checkpointRef;
          if (prevRef) {
            baseRef = prevRef;
            break;
          }
        }
      }
    }

    if (!baseRef && existsSync(sourceWorkspace)) {
      const snap = await createSnapshot(
        sourceWorkspace,
        threadId,
        `fork-base-${randomUUID().slice(0, 8)}`,
        "fork base snapshot",
      );
      baseRef = snap.ref;
    }

    let worktreePath: string | null = null;
    if (parsed.data.isolated) {
      if (!baseRef) {
        const snap = await createSnapshot(
          sourceWorkspace,
          threadId,
          `fork-base-${randomUUID().slice(0, 8)}`,
          "fork base snapshot",
        );
        baseRef = snap.ref;
      }
      const repoRoot = topic?.workspacePath ?? sourceWorkspace;
      worktreePath = await createIsolatedWorktree(repoRoot, baseRef);
    }

    const now = deps.clock.nowMs();
    const forkedPolicy = intersectRunPolicy(sourceThread.defaultPolicy, parsed.data.defaultPolicy);
    const forkedModel =
      parsed.data.model !== undefined ? parsed.data.model : (sourceThread.model ?? null);
    const forkedThread: Thread = {
      id: `th_${randomUUID().slice(0, 8)}`,
      topicId: sourceThread.topicId,
      parentThreadId: sourceThread.id,
      title: parsed.data.title?.trim() || `${sourceThread.title} (Fork)`,
      defaultPolicy: forkedPolicy,
      model: forkedModel,
      worktreePath,
      baseRef,
      headRef: baseRef,
      compactedSummary: sourceThread.compactedSummary,
      compactedBeforeId: null,
      todos: [...sourceThread.todos],
      createdAt: now,
      updatedAt: now,
    };
    deps.db.upsertThread(forkedThread);

    for (const msg of messagesToCopy) {
      deps.db.appendMessage({
        threadId: forkedThread.id,
        runId: null,
        role: msg.role,
        content: msg.content,
        checkpointRef: msg.checkpointRef,
        createdAt: msg.createdAt,
      });
    }

    deps.emit({ type: "thread.upsert", thread: forkedThread });
    return c.json({ thread: forkedThread, copiedMessageCount: messagesToCopy.length }, 201);
  });

  routes.post("/threads/:id/stop", (c) => {
    const threadId = c.req.param("id");
    const abortedCount = deps.abortThreadRuns(threadId, "user_stopped");
    return c.json({ ok: true, aborted: abortedCount > 0, abortedCount });
  });

  routes.post("/threads/:id/reset", (c) => {
    const threadId = c.req.param("id");
    deps.engine.resetThreadPrefix(threadId);
    deps.db.updateThreadCompaction(threadId, null, null, deps.clock.nowMs());
    const thread = deps.db.getThread(threadId);
    if (thread) deps.emit({ type: "thread.upsert", thread });
    return c.json({ ok: true, thread });
  });

  routes.post("/threads/:id/rewind", async (c) => {
    const threadId = c.req.param("id");
    const thread = deps.db.getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, rewindSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const mode: RewindMode = parsed.data.mode;
    const msg = deps.db.getMessage(parsed.data.messageId);
    if (!msg || msg.threadId !== threadId || !msg.checkpointRef) {
      return c.json({ error: "Message with checkpoint_ref not found" }, 404);
    }
    const topic = thread.topicId ? deps.db.getTopic(thread.topicId) : null;
    const workspacePath = thread.worktreePath ?? topic?.workspacePath ?? deps.defaultWorkspacePath;

    deps.abortThreadRuns(threadId, "user_rewound");
    const now = deps.clock.nowMs();
    const res = await deps.trackInFlight(
      deps.engine.runWithThreadLock(threadId, async () => {
        const out = await rewindWorkspace({
          workspacePath,
          threadId,
          targetCheckpointRef: msg.checkpointRef!,
          mode,
          db: deps.db,
          fromMessageId: msg.id,
          nowMs: now,
        });
        deps.engine.resetThreadPrefix(threadId);
        return out;
      }),
    );
    if (res.rewoundMessageCount > 0) {
      deps.emit({ type: "messages.rewound", threadId, fromMessageId: msg.id, rewoundAt: now });
    }
    return c.json({ ok: true, result: res });
  });

  // Universal DecisionCard resolution (by decision ID — supports both run-bound and standalone decisions)
  routes.post("/decisions/:id/resolve", async (c) => {
    const decisionId = c.req.param("id");
    const parsed = await readValidatedJson(c.req.raw, resolveDecisionSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const initial = deps.db.getDecision(decisionId);
    if (!initial) return c.json({ error: "Pending decision not found" }, 404);
    const lockKey = initial.runId ?? initial.id;

    return decisionMutex.withLock(lockKey, async () => {
      const record = deps.db.getDecision(decisionId);
      if (!record) return c.json({ error: "Pending decision not found" }, 404);
      const run = record.runId ? deps.db.getRun(record.runId) : null;
      const res = await settleDecisionAndMaybeContinue({
        decisionRecord: record,
        run,
        ...(parsed.data.optionId !== undefined ? { optionId: parsed.data.optionId } : {}),
        ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
        ...(parsed.data.answeredBy !== undefined ? { answeredBy: parsed.data.answeredBy } : {}),
      });
      if (!res.ok) return c.json(res.body, res.status);
      return c.json(res.body);
    });
  });

  // Universal DecisionCard resolution (by run ID — backwards-compatible endpoint)
  routes.post("/runs/:id/decision", async (c) => {
    const runId = c.req.param("id");
    const parsed = await readValidatedJson(c.req.raw, resolveDecisionSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    return decisionMutex.withLock(runId, async () => {
      const run = deps.db.getRun(runId);
      if (!run?.decision) return c.json({ error: "Pending decision not found" }, 404);
      const existingRecord = deps.db.getDecision(run.decision.id);
      const thread = deps.db.getThread(run.threadId);
      const decisionRecord: DecisionRecord = existingRecord ?? {
        ...run.decision,
        runId: run.id,
        threadId: run.threadId,
        topicId: thread?.topicId ?? null,
        owner: { kind: "run", id: run.id },
        expiresAt:
          typeof run.decision.meta?.expiresAt === "number" ? run.decision.meta.expiresAt : null,
        createdAt: run.startedAt,
        updatedAt: run.finishedAt ?? run.startedAt,
      };
      const res = await settleDecisionAndMaybeContinue({
        decisionRecord,
        run,
        ...(parsed.data.optionId !== undefined ? { optionId: parsed.data.optionId } : {}),
        ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
        ...(parsed.data.answeredBy !== undefined ? { answeredBy: parsed.data.answeredBy } : {}),
      });
      if (!res.ok) return c.json(res.body, res.status);
      return c.json(res.body);
    });
  });

  // Workspace inspector (uses single authoritative workspace traversal & path guard)
  routes.get("/topics/:id/files", (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    return c.json({ files: listWorkspaceRelativeFiles(topic.workspacePath) });
  });
  routes.get("/topics/:id/file", (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const relPath = c.req.query("path") ?? "";
    try {
      const abs = resolveSafeWorkspacePath(topic.workspacePath, relPath);
      if (!existsSync(abs)) return c.json({ error: "File not found or forbidden" }, 404);
      const st = statSync(abs);
      if (!st.isFile()) return c.json({ error: "File not found or forbidden" }, 404);
      if (st.size > MAX_PREVIEW_BYTES) {
        return c.json({ path: relPath, tooLarge: true, sizeBytes: st.size, content: "" });
      }
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8192).includes(0)) {
        return c.json({ path: relPath, binary: true, sizeBytes: st.size, content: "" });
      }
      return c.json({ path: relPath, content: buf.toString("utf8"), sizeBytes: st.size });
    } catch {
      return c.json({ error: "File not found or forbidden" }, 404);
    }
  });
  routes.get("/topics/:id/diff", async (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const baseRef = c.req.query("baseRef") || "HEAD";
    try {
      const diffRes = await withTempSnapshotRef(topic.workspacePath, "inspector-diff", (snap) =>
        diffRefs(topic.workspacePath, baseRef, snap.commitSha),
      );
      return c.json(diffRes);
    } catch {
      return c.json({
        diff: "",
        stats: { files: 0, insertions: 0, deletions: 0 },
        changedFiles: [],
      });
    }
  });
  routes.get("/topics/:id/checkpoints", (c) => {
    const topicId = c.req.param("id");
    const threads = deps.db.listThreads({ topicId });
    const checkpoints = threads.flatMap((th) =>
      deps.db
        .listActiveMessages(th.id)
        .filter((m) => m.checkpointRef)
        .map((m) => ({
          messageId: m.id,
          threadId: th.id,
          checkpointRef: m.checkpointRef,
          createdAt: m.createdAt,
          preview: (m.content.text ?? "").slice(0, 80),
        })),
    );
    return c.json({ checkpoints });
  });

  return routes;
}

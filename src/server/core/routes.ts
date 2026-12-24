import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type {
  CoreSseEvent,
  Message,
  MessageAttachmentRef,
  ModelOverride,
  RewindMode,
  Thread,
  Topic,
} from "../../shared/core.js";
import type { ExecutionJobStatus } from "../../shared/jobs.js";
import type { KernelDb } from "../db.js";
import {
  modelOverrideSchema,
  optionalModelSchema,
  readValidatedJson,
  runPolicySchema,
} from "../infra/http-json.js";
import type { Clock } from "../infra/timers.js";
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
import type {
  DecisionService,
  ExecuteApprovedToolParams,
  SettleDecisionResult,
} from "./decisions.js";
import { executeTrackedTurn } from "./execution.js";
import type { ExecutionJobListFilter, JobRunner } from "./jobs.js";

import { intersectRunPolicy } from "./policy.js";

import type {
  CoreRunTurnRequest,
  CoreRunTurnResult,
  SideQueryRequest,
  SideQueryResult,
} from "./session.js";
import type { ToolCallResult } from "./tools.js";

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
  executeApprovedTool?(params: ExecuteApprovedToolParams): Promise<ToolCallResult>;
}

export interface CoreRoutesDeps<TExtraEvent extends { readonly type: string } = never> {
  readonly db: KernelDb;
  readonly engine: CoreRouteEngine;
  readonly clock: Clock;
  readonly defaultWorkspacePath: string;
  readonly defaultThreadId?: string;
  readonly protectedThreadIds?: readonly string[];
  readonly listeners: Set<(event: CoreSseEvent | TExtraEvent) => void>;
  readonly emit: (event: CoreSseEvent) => void;

  readonly registerThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly unregisterThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly abortThreadRuns: (threadId: string, reason: string) => number;
  readonly cancelThreadPendingDecisions?: (threadId: string, reason: string) => number;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
  readonly decisionService: DecisionService;
  readonly jobs?: JobRunner;
  readonly validateAttachments?: (params: {
    workspacePath: string;
    rawAttachments: readonly unknown[];
    topicId?: string;
  }) =>
    | { readonly ok: true; readonly attachments: MessageAttachmentRef[] }
    | {
        readonly ok: false;
        readonly status: 400 | 403;
        readonly error: string;
        readonly message?: string;
      };
  readonly resolveAttachmentUrl?: (params: {
    readonly topicId: string;
    readonly attachment: MessageAttachmentRef;
  }) => string | undefined;
  readonly getExtraState?: () => Record<string, unknown>;
}

/**
 * Business-agnostic core kernel HTTP routes (state, SSE events, inbox, topics, threads,
 * fork, messages, in-flight inject, rewind, universal decision resolution, and workspace inspector).
 */
export function createCoreRoutes<TExtraEvent extends { readonly type: string } = never>(
  deps: CoreRoutesDeps<TExtraEvent>,
) {
  const routes = new Hono();
  const protectedThreads = new Set(deps.protectedThreadIds ?? []);

  const resolveThreadWorkspacePath = (thread: Thread): string => {
    const topic = thread.topicId ? deps.db.getTopic(thread.topicId) : null;
    return thread.worktreePath ?? topic?.workspacePath ?? deps.defaultWorkspacePath;
  };

  const { decisionService } = deps;

  const formatSettleResponse = (c: Context, res: SettleDecisionResult) => {
    if (!res.ok) {
      return c.json(
        { error: res.error, ...(res.conflicts !== undefined ? { conflicts: res.conflicts } : {}) },
        res.status,
      );
    }
    const applyResult = res.continuationResult
      ? { ...(res.applyResult ?? {}), ...res.continuationResult }
      : res.applyResult;
    return c.json({
      ok: true,
      decision: res.decision,
      run: res.run,
      applyResult,
      continuedRun: res.continuedRun,
      replyText: res.replyText,
    });
  };

  routes.get("/state", (c) => {
    const topics = deps.db.listTopics();
    const threads = deps.db.listThreads();
    const activeRuns = threads
      .map((th) => deps.db.getActiveRunForThread(th.id))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    const decisions = deps.db.listPendingDecisions(deps.clock.nowMs());
    const protectedThreadIds = [...protectedThreads];
    const defaultThreadId =
      deps.defaultThreadId ??
      threads.find((th) => protectedThreads.has(th.id))?.id ??
      threads[0]?.id ??
      null;
    return c.json({
      topics,
      threads,
      activeRuns,
      decisions,
      defaultThreadId,
      protectedThreadIds,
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
        const send = (evt: CoreSseEvent | TExtraEvent) => {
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
  const createThreadRecord = (
    fields: Pick<Thread, "topicId" | "parentThreadId" | "title" | "defaultPolicy" | "model">,
  ): Thread => {
    const now = deps.clock.nowMs();
    const thread: Thread = {
      id: `th_${randomUUID().slice(0, 8)}`,
      ...fields,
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
    return thread;
  };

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

    const mainThread = createThreadRecord({
      topicId: topic.id,
      parentThreadId: null,
      title: `${title} — Main`,
      defaultPolicy: {},
      model: null,
    });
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
    const thread = createThreadRecord({
      topicId: parsed.data.topicId ?? null,
      parentThreadId: parsed.data.parentThreadId ?? null,
      title: (parsed.data.title ?? "").trim() || "New Thread",
      defaultPolicy: parsed.data.defaultPolicy ?? {},
      model: parsed.data.model ?? null,
    });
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

  const hydrateMessageAttachments = (messages: Message[], topicId: string | null): Message[] => {
    const resolveUrl = deps.resolveAttachmentUrl;
    if (!topicId || !resolveUrl) return messages;
    const hydrateRef = (att: MessageAttachmentRef): MessageAttachmentRef => {
      if (att.url) return att;
      const url = resolveUrl({ topicId, attachment: att });
      return url ? { ...att, url } : att;
    };
    return messages.map((msg) => {
      const hasAttachments =
        Array.isArray(msg.content.attachments) && msg.content.attachments.some((att) => !att.url);
      const hasImageParts =
        Array.isArray(msg.content.parts) &&
        msg.content.parts.some((part) => part.type === "image" && !part.attachment.url);
      if (!hasAttachments && !hasImageParts) return msg;
      return {
        ...msg,
        content: {
          ...msg.content,
          ...(hasAttachments && msg.content.attachments
            ? { attachments: msg.content.attachments.map(hydrateRef) }
            : {}),
          ...(hasImageParts && msg.content.parts
            ? {
                parts: msg.content.parts.map((part) =>
                  part.type === "image"
                    ? { ...part, attachment: hydrateRef(part.attachment) }
                    : part,
                ),
              }
            : {}),
        },
      };
    });
  };

  // Messages & turns
  routes.get("/threads/:id/messages", (c) => {
    const threadId = c.req.param("id");
    const thread = deps.db.getThread(threadId);
    const messages = hydrateMessageAttachments(
      deps.db.listActiveMessages(threadId),
      thread?.topicId ?? null,
    );
    return c.json({
      messages,
      runs: deps.db.listRunsForThread(threadId),
    });
  });

  const requireThread = (c: {
    req: { param: (k: string) => string };
    json: (b: unknown, s: 404) => Response;
  }) => {
    const thread = deps.db.getThread(c.req.param("id"));
    return thread ? { thread } : { res: c.json({ error: "Thread not found" }, 404) };
  };

  routes.post("/threads/:id/messages", async (c) => {
    const found = requireThread(c);
    if ("res" in found) return found.res;
    const { thread } = found;
    const threadId = thread.id;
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
        ...(thread.topicId ? { topicId: thread.topicId } : {}),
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
    const result = await executeTrackedTurn(deps, deps.engine, {
      threadId,
      workspacePath,
      inputText: text,
      takeCheckpoint: true,
      ...(validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}),
      ...(parsed.data.policy ? { policy: parsed.data.policy } : {}),
      ...(modelOverride ? { modelOverride } : {}),
    });
    return c.json({
      run: result.run,
      replyText: result.replyText,
      decisionCard: result.decisionCard,
      ...(result.traceId ? { traceId: result.traceId } : {}),
    });
  });

  routes.post("/threads/:id/side-query", async (c) => {
    const found = requireThread(c);
    if ("res" in found) return found.res;
    const threadId = found.thread.id;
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
    const found = requireThread(c);
    if ("res" in found) return found.res;
    const threadId = found.thread.id;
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
    const found = requireThread(c);
    if ("res" in found) return found.res;
    const sourceThread = found.thread;
    const threadId = sourceThread.id;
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
    const canceledDecisions = deps.cancelThreadPendingDecisions?.(threadId, "user_stopped") ?? 0;
    return c.json({
      ok: true,
      aborted: abortedCount > 0 || canceledDecisions > 0,
      abortedCount,
      canceledDecisions,
    });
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
    const found = requireThread(c);
    if (found.res) return found.res;
    const thread = found.thread;
    const threadId = thread.id;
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
    deps.cancelThreadPendingDecisions?.(threadId, "user_rewound");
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

  const settleFields = (data: {
    optionId?: string | undefined;
    text?: string | undefined;
    answeredBy?: string | undefined;
  }) => ({
    ...(data.optionId !== undefined ? { optionId: data.optionId } : {}),
    ...(data.text !== undefined ? { text: data.text } : {}),
    ...(data.answeredBy !== undefined ? { answeredBy: data.answeredBy } : {}),
  });

  // Universal DecisionCard resolution (by decision ID — supports both run-bound and standalone decisions)
  routes.post("/decisions/:id/resolve", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, resolveDecisionSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    return formatSettleResponse(
      c,
      await decisionService.settle({ decisionId: c.req.param("id"), ...settleFields(parsed.data) }),
    );
  });

  // Universal DecisionCard resolution (by run ID — backwards-compatible endpoint)
  routes.post("/runs/:id/decision", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, resolveDecisionSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    return formatSettleResponse(
      c,
      await decisionService.settleByRunId({
        runId: c.req.param("id"),
        ...settleFields(parsed.data),
      }),
    );
  });

  // Read-only execution trace diagnostics
  const traceResponse = (
    c: { json: (body: unknown, status?: 404) => Response },
    traceId: string | null,
  ) => {
    const summary = traceId ? deps.db.trace.getTrace(traceId) : null;
    return summary ? c.json(summary) : c.json({ error: "Trace not found" }, 404);
  };
  routes.get("/traces/:traceId", (c) => traceResponse(c, c.req.param("traceId")));
  routes.get("/runs/:id/trace", (c) =>
    traceResponse(c, deps.db.trace.findTraceIdByRunId(c.req.param("id"))),
  );

  // Execution job inspection & cancellation endpoints
  const VALID_JOB_STATUSES = new Set<ExecutionJobStatus>([
    "queued",
    "running",
    "waiting_decision",
    "completed",
    "failed",
    "canceled",
  ]);
  routes.get("/jobs", (c) => {
    if (!deps.jobs) return c.json({ jobs: [] });
    const executionId = c.req.query("executionId")?.trim();
    const rawStatus = c.req.query("status")?.trim();
    const traceId = c.req.query("traceId")?.trim();
    const kind = c.req.query("kind")?.trim();
    const rawLimit = c.req.query("limit")?.trim();

    let statusFilter: ExecutionJobStatus | ExecutionJobStatus[] | undefined;
    if (rawStatus) {
      const parts = rawStatus
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (const part of parts) {
        if (!VALID_JOB_STATUSES.has(part as ExecutionJobStatus)) {
          return c.json({ error: "Invalid job status" }, 400);
        }
      }
      statusFilter =
        parts.length === 1 ? (parts[0] as ExecutionJobStatus) : (parts as ExecutionJobStatus[]);
    }

    let limit: number | undefined;
    if (rawLimit) {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 0) {
        return c.json({ error: "Invalid limit" }, 400);
      }
      limit = parsedLimit;
    }

    const filter: ExecutionJobListFilter = {
      ...(executionId ? { executionId } : {}),
      ...(statusFilter !== undefined ? { status: statusFilter } : {}),
      ...(traceId ? { traceId } : {}),
      ...(kind ? { kind } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    return c.json({ jobs: deps.jobs.list(filter) });
  });

  routes.get("/jobs/:id", (c) => {
    const job = deps.jobs?.inspect(c.req.param("id")) ?? null;
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json({ job });
  });

  routes.post("/jobs/:id/cancel", (c) => {
    const job = deps.jobs?.cancel(c.req.param("id"), "user_canceled") ?? null;
    if (!job) return c.json({ error: "Job not found" }, 404);
    return c.json({ ok: true, job });
  });

  const requireTopic = (c: Context) => {
    const topic = deps.db.getTopic(c.req.param("id") ?? "");
    return topic ? { topic } : { res: c.json({ error: "Topic not found" }, 404) };
  };

  // Workspace inspector (uses single authoritative workspace traversal & path guard)
  routes.get("/topics/:id/files", (c) => {
    const found = requireTopic(c);
    if (found.res) return found.res;
    return c.json({ files: listWorkspaceRelativeFiles(found.topic.workspacePath) });
  });
  routes.get("/topics/:id/file", (c) => {
    const found = requireTopic(c);
    if (found.res) return found.res;
    const relPath = c.req.query("path") ?? "";
    try {
      const abs = resolveSafeWorkspacePath(found.topic.workspacePath, relPath);
      const st = statSync(abs, { throwIfNoEntry: false });
      if (!st?.isFile()) return c.json({ error: "File not found or forbidden" }, 404);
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
    const found = requireTopic(c);
    if (found.res) return found.res;
    const baseRef = c.req.query("baseRef") || "HEAD";
    try {
      return c.json(
        await withTempSnapshotRef(found.topic.workspacePath, "inspector-diff", (snap) =>
          diffRefs(found.topic.workspacePath, baseRef, snap.commitSha),
        ),
      );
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

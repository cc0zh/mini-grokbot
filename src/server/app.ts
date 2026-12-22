import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import type {
  MessageAttachmentRef,
  RewindMode,
  RunPolicy,
  SseEvent,
  Thread,
  Topic,
} from "../shared/protocol.js";
import { AttachmentValidationError, storeImageAttachment } from "./attachments.js";
import { type KernelDb, openKernelDb } from "./db.js";
import { compareCandidates, delegateTask } from "./delegation.js";
import { ImagePolicy } from "./infra/image-policy.js";
import { type Clock, createKeyedAsyncMutex, systemClock } from "./infra/timers.js";
import type { WebFetchDnsLookup, WebFetchFn } from "./infra/web-fetch-guard.js";
import { readMemorySnapshot, writeMemoryFileForAgent, writeRulesFileHumanOnly } from "./memory.js";
import { ScheduleManager } from "./schedules.js";
import { SessionEngine } from "./session.js";
import { listSkills } from "./skills.js";
import { resolveToolDecision, type WebSearchImpl } from "./tools.js";
import {
  diffRefs,
  ensureWorkspaceRepo,
  resolveSafeWorkspacePath,
  rewindWorkspace,
  withTempSnapshotRef,
} from "./workspace.js";

const GLOBAL_THREAD_ID = "global";
// Matches NUL byte or any lone UTF-16 surrogate
const MALFORMED_UNICODE_RE =
  /\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain; charset=utf-8",
};

export interface CreateKernelAppOptions {
  readonly dbPath: string;
  readonly accessToken: string;
  readonly defaultWorkspacePath: string;
  readonly globalDataDir?: string;
  readonly builtinSkillsDir?: string;
  readonly webUiDir?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly clock?: Clock;
  readonly llmFetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly webSearch?: WebSearchImpl;
  readonly webFetchImpl?: WebFetchFn;
  readonly webLookupImpl?: WebFetchDnsLookup;
  readonly disableScheduleRunner?: boolean;
}

export interface KernelAppInstance {
  readonly app: Hono;
  readonly db: KernelDb;
  readonly engine: SessionEngine;
  readonly schedules: ScheduleManager;
  emit(event: SseEvent): void;
  close(): Promise<void>;
}

async function readSafeJson(
  req: Request,
): Promise<
  { ok: true; body: Record<string, unknown> } | { ok: false; status: 400; error: string }
> {
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return { ok: false, status: 400, error: "Unreadable request body" };
  }
  if (!raw.trim()) return { ok: true, body: {} };
  if (MALFORMED_UNICODE_RE.test(raw)) {
    return {
      ok: false,
      status: 400,
      error: "Malformed JSON: NUL byte or lone surrogate forbidden",
    };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "JSON body must be an object" };
    }
    const stack: unknown[] = [parsed];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (typeof cur === "string") {
        if (MALFORMED_UNICODE_RE.test(cur)) {
          return {
            ok: false,
            status: 400,
            error: "Malformed JSON: NUL byte or lone surrogate forbidden",
          };
        }
      } else if (Array.isArray(cur)) {
        for (const item of cur) stack.push(item);
      } else if (cur && typeof cur === "object") {
        for (const [k, v] of Object.entries(cur)) {
          stack.push(k, v);
        }
      }
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON payload" };
  }
}

function listWorkspaceFiles(workspacePath: string, maxFiles = 500): string[] {
  const root = path.resolve(workspacePath);
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop();
    if (!dir) break;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name === ".git" || name === ".desk" || name === "node_modules" || name === ".mgb-tmp") {
        continue;
      }
      const abs = path.join(dir, name);
      try {
        const st = statSync(abs);
        if (st.isDirectory()) {
          stack.push(abs);
        } else if (st.isFile()) {
          const rel = path.relative(root, abs).replaceAll("\\", "/");
          results.push(rel);
        }
      } catch {
        // skip unreadable entry
      }
    }
  }
  return results.sort();
}

export function createKernelApp(opts: CreateKernelAppOptions): KernelAppInstance {
  const clock = opts.clock ?? systemClock;
  const db = openKernelDb(opts.dbPath);
  db.recoverOrphanRuns(clock.nowMs());

  const defaultWs = path.resolve(opts.defaultWorkspacePath);
  const globalDataDir = opts.globalDataDir
    ? path.resolve(opts.globalDataDir)
    : path.join(defaultWs, ".desk");
  const webUiDir = opts.webUiDir ? path.resolve(opts.webUiDir) : path.resolve("dist/web-ui");

  // Ensure the isomorphic global orchestrator thread exists
  if (!db.getThread(GLOBAL_THREAD_ID)) {
    const now = clock.nowMs();
    db.upsertThread({
      id: GLOBAL_THREAD_ID,
      title: "Global Orchestrator",
      defaultPolicy: { orchestrator: true, readOnly: true },
      createdAt: now,
      updatedAt: now,
    });
  }

  // Entity-incremental SSE fanout
  const listeners = new Set<(event: SseEvent) => void>();
  const activeThreadAborts = new Map<string, Set<AbortController>>();
  const inFlightRuns = new Set<Promise<unknown>>();
  const decisionMutex = createKeyedAsyncMutex();

  const registerThreadAbort = (threadId: string, controller: AbortController) => {
    let set = activeThreadAborts.get(threadId);
    if (!set) {
      set = new Set();
      activeThreadAborts.set(threadId, set);
    }
    set.add(controller);
  };
  const unregisterThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) activeThreadAborts.delete(threadId);
  };
  const abortThreadRuns = (threadId: string, reason: string): number => {
    const set = activeThreadAborts.get(threadId);
    if (!set || set.size === 0) return 0;
    let count = 0;
    for (const controller of [...set]) {
      controller.abort(new Error(reason));
      count += 1;
    }
    return count;
  };
  const trackInFlight = <T>(promise: Promise<T>): Promise<T> => {
    inFlightRuns.add(promise);
    void promise.finally(() => {
      inFlightRuns.delete(promise);
    });
    return promise;
  };

  const emit = (event: SseEvent) => {
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // ignore broken listener
      }
    }
  };

  const model = opts.model ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini";
  const parsedMaxTokens = Number.parseInt(process.env.OPENAI_MAX_TOKENS ?? "", 10);
  const maxTokens =
    Number.isFinite(parsedMaxTokens) && parsedMaxTokens > 0 ? parsedMaxTokens : 16_384;
  const parsedCtxWin = Number.parseInt(process.env.OPENAI_CONTEXT_WINDOW ?? "", 10);
  const contextWindow = Number.isFinite(parsedCtxWin) && parsedCtxWin > 0 ? parsedCtxWin : 273_000;
  const reasoningEffort = (process.env.OPENAI_REASONING_EFFORT ?? "").trim() || undefined;
  const envVision = (process.env.OPENAI_SUPPORTS_VISION ?? "").trim().toLowerCase();
  const supportsVision =
    envVision === "true" || envVision === "1"
      ? true
      : envVision === "false" || envVision === "0"
        ? false
        : /gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|gemini|grok-2-vision|vision|vl\b/i.test(model);

  const modelInfo = {
    model,
    contextWindow,
    maxTokens,
    reasoningEffort: reasoningEffort ?? null,
    supportsVision,
  };

  let engine!: SessionEngine;
  engine = new SessionEngine({
    db,
    baseUrl: opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    apiKey: opts.apiKey ?? process.env.OPENAI_API_KEY ?? "",
    model,
    maxTokens,
    contextWindow,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    globalDataDir,
    skills: {
      workspacePath: defaultWs,
      globalSkillsDir: path.join(globalDataDir, "skills"),
      builtinSkillsDir: opts.builtinSkillsDir ?? path.resolve("skills"),
    },
    clock,
    ...(opts.llmFetch ? { llmFetch: opts.llmFetch } : {}),
    ...(opts.webSearch ? { webSearch: opts.webSearch } : {}),
    ...(opts.webFetchImpl ? { webFetchImpl: opts.webFetchImpl } : {}),
    ...(opts.webLookupImpl ? { webLookupImpl: opts.webLookupImpl } : {}),
    onDelegateTask: async (input) => {
      const parentThread = db.getThread(input.parentThreadId);
      if (!parentThread) {
        return { content: `Parent thread not found: ${input.parentThreadId}`, isError: true };
      }
      const res = await delegateTask({
        db,
        engine,
        parentThread,
        parentPolicy: input.parentPolicy,
        workspacePath: input.workspacePath,
        title: input.title,
        prompt: input.prompt,
        policy: {
          ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        ...(input.isolatedWorktree !== undefined ? { isolated: input.isolatedWorktree } : {}),
        signal: input.signal,
        onEvent: emit,
      });
      return {
        content: JSON.stringify({
          threadId: res.thread.id,
          status: res.status,
          replyText: res.replyText,
          changedFiles: res.changedFiles,
          stats: res.stats,
          diff: res.diff,
        }),
        isError: res.status === "failed",
      };
    },
    onCompareCandidates: async (input) => {
      const parentThread = db.getThread(input.parentThreadId);
      if (!parentThread) {
        return { content: `Parent thread not found: ${input.parentThreadId}`, isError: true };
      }
      const verifyCmd =
        input.verifyCommand && input.verifyCommand.length > 0
          ? { command: input.verifyCommand[0]!, args: input.verifyCommand.slice(1) }
          : undefined;
      const res = await compareCandidates({
        db,
        engine,
        parentThread,
        parentPolicy: input.parentPolicy,
        workspacePath: input.workspacePath,
        title: input.title,
        candidates: input.candidates,
        ...(verifyCmd ? { verifyCommand: verifyCmd } : {}),
        ...(input.timeoutMs !== undefined ? { policy: { timeoutMs: input.timeoutMs } } : {}),
        signal: input.signal,
        onEvent: emit,
      });
      return {
        content: JSON.stringify({ waitingDecision: true, decisionId: res.decisionCard.id }),
        isError: false,
        decisionCard: res.decisionCard,
      };
    },
    onEvent: emit,
  });

  const schedules = new ScheduleManager({
    db,
    engine,
    clock,
    onEvent: emit,
  });
  if (!opts.disableScheduleRunner) {
    schedules.start();
  }

  const app = new Hono();

  const expectedTokenHash = opts.accessToken
    ? createHash("sha256").update(opts.accessToken).digest()
    : null;

  // Global security headers & constant-time Bearer auth for /api/*
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const authHeader = c.req.header("authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryToken = c.req.path === "/api/events" ? (c.req.query("token") ?? "") : "";
    const provided = bearer || queryToken;
    if (!expectedTokenHash || !provided) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const providedHash = createHash("sha256").update(provided).digest();
    if (!timingSafeEqual(expectedTokenHash, providedHash)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });

  // Bootstrap snapshot (single round-trip on load; incremental updates arrive via SSE)
  app.get("/api/state", (c) => {
    const topics = db.listTopics();
    const threads = db.listThreads();
    const scheduleList = schedules ? db.listSchedules() : [];
    const activeRuns = threads
      .map((th) => db.getActiveRunForThread(th.id))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    return c.json({
      topics,
      threads,
      schedules: scheduleList,
      activeRuns,
      modelInfo,
      globalMemory: readMemorySnapshot(defaultWs, globalDataDir),
    });
  });

  // Entity-incremental SSE stream
  app.get("/api/events", (c) => {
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
        const heartbeat = clock.interval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            cleanup?.();
          }
        }, 25_000);
        listeners.add(send);
        controller.enqueue(encoder.encode(": connected\n\n"));
        cleanup = () => {
          heartbeat.clear();
          listeners.delete(send);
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
  app.get("/api/topics", (c) => c.json({ topics: db.listTopics() }));
  app.post("/api/topics", async (c) => {
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const title = String(parsed.body.title ?? "").trim() || "New Topic";
    const workspacePath = String(parsed.body.workspacePath ?? "").trim() || defaultWs;
    await ensureWorkspaceRepo(workspacePath);
    const now = clock.nowMs();
    const topic: Topic = {
      id: `topic_${randomUUID().slice(0, 8)}`,
      title,
      workspacePath: path.resolve(workspacePath),
      createdAt: now,
      updatedAt: now,
    };
    db.upsertTopic(topic);
    emit({ type: "topic.upsert", topic });

    const mainThread: Thread = {
      id: `th_${randomUUID().slice(0, 8)}`,
      topicId: topic.id,
      parentThreadId: null,
      title: `${title} — Main`,
      defaultPolicy: {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: now,
      updatedAt: now,
    };
    db.upsertThread(mainThread);
    emit({ type: "thread.upsert", thread: mainThread });
    return c.json({ topic, thread: mainThread }, 201);
  });
  app.patch("/api/topics/:id", async (c) => {
    const id = c.req.param("id");
    const existing = db.getTopic(id);
    if (!existing) return c.json({ error: "Topic not found" }, 404);
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const title = String(parsed.body.title ?? "").trim();
    if (!title) return c.json({ error: "Title cannot be empty" }, 400);
    const updated: Topic = { ...existing, title, updatedAt: clock.nowMs() };
    db.upsertTopic(updated);
    emit({ type: "topic.upsert", topic: updated });
    return c.json({ topic: updated });
  });
  app.delete("/api/topics/:id", (c) => {
    const id = c.req.param("id");
    db.deleteTopic(id);
    emit({ type: "topic.deleted", topicId: id });
    return c.json({ ok: true });
  });

  // Threads
  app.get("/api/threads", (c) => {
    const topicId = c.req.query("topicId");
    return c.json({ threads: topicId ? db.listThreads({ topicId }) : db.listThreads() });
  });
  app.post("/api/threads", async (c) => {
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const now = clock.nowMs();
    const thread: Thread = {
      id: `th_${randomUUID().slice(0, 8)}`,
      topicId: typeof parsed.body.topicId === "string" ? parsed.body.topicId : null,
      parentThreadId:
        typeof parsed.body.parentThreadId === "string" ? parsed.body.parentThreadId : null,
      title: String(parsed.body.title ?? "").trim() || "New Thread",
      defaultPolicy:
        parsed.body.defaultPolicy && typeof parsed.body.defaultPolicy === "object"
          ? (parsed.body.defaultPolicy as RunPolicy)
          : {},
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: now,
      updatedAt: now,
    };
    db.upsertThread(thread);
    emit({ type: "thread.upsert", thread });
    return c.json({ thread }, 201);
  });
  app.patch("/api/threads/:id", async (c) => {
    const id = c.req.param("id");
    const existing = db.getThread(id);
    if (!existing) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const title = String(parsed.body.title ?? "").trim();
    if (!title) return c.json({ error: "Title cannot be empty" }, 400);
    const updated: Thread = { ...existing, title, updatedAt: clock.nowMs() };
    db.upsertThread(updated);
    emit({ type: "thread.upsert", thread: updated });
    return c.json({ thread: updated });
  });
  app.delete("/api/threads/:id", (c) => {
    const id = c.req.param("id");
    if (id === GLOBAL_THREAD_ID) {
      return c.json({ error: "Cannot delete global orchestrator thread" }, 400);
    }
    db.deleteThread(id);
    emit({ type: "thread.deleted", threadId: id });
    return c.json({ ok: true });
  });

  // Messages & turns
  app.get("/api/threads/:id/messages", (c) => {
    const threadId = c.req.param("id");
    return c.json({
      messages: db.listActiveMessages(threadId),
      runs: db.listRunsForThread(threadId),
    });
  });

  app.post("/api/threads/:id/messages", async (c) => {
    const threadId = c.req.param("id");
    const thread = db.getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const text = String(parsed.body.text ?? "").trim();
    const rawAttachments = Array.isArray(parsed.body.attachments) ? parsed.body.attachments : [];
    if (!text && rawAttachments.length === 0) {
      return c.json({ error: "text or attachments required" }, 400);
    }

    const topic = thread.topicId ? db.getTopic(thread.topicId) : null;
    const workspacePath = thread.worktreePath ?? topic?.workspacePath ?? defaultWs;

    const validatedAttachments: MessageAttachmentRef[] = [];
    if (rawAttachments.length > 0) {
      if (!modelInfo.supportsVision) {
        return c.json(
          {
            error: "vision_not_supported",
            message: `Current model "${modelInfo.model}" does not support image attachments.`,
          },
          400,
        );
      }
      const attachDir = path.join(
        path.resolve(topic?.workspacePath ?? workspacePath),
        ".desk",
        "attachments",
      );
      for (const item of rawAttachments) {
        if (!item || typeof item !== "object") {
          return c.json({ error: "invalid_attachment" }, 400);
        }
        const att = item as Partial<MessageAttachmentRef>;
        const fileName = path.basename(String(att.relPath ?? ""));
        if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) {
          return c.json({ error: "invalid_attachment_path" }, 400);
        }
        const abs = path.join(attachDir, fileName);
        if (!existsSync(abs) || !existsSync(attachDir)) {
          return c.json({ error: "attachment_not_found" }, 400);
        }
        const attachDirReal = realpathSync.native(attachDir);
        const absReal = realpathSync.native(abs);
        const attachRel = path.relative(attachDirReal, absReal);
        if (attachRel.startsWith("..") || path.isAbsolute(attachRel)) {
          return c.json({ error: "attachment_forbidden" }, 403);
        }
        const bytes = readFileSync(absReal);
        const inspection = ImagePolicy.inspectRasterImage(bytes);
        if (!inspection.ok) {
          return c.json({ error: inspection.code, message: inspection.reason }, 400);
        }
        validatedAttachments.push({
          sha256: createHash("sha256").update(bytes).digest("hex"),
          mimeType: inspection.mimeType,
          name: String(att.name ?? fileName),
          width: inspection.width,
          height: inspection.height,
          bytes: inspection.bytes,
          relPath: `.desk/attachments/${fileName}`,
        });
      }
    }

    const policy =
      parsed.body.policy && typeof parsed.body.policy === "object"
        ? (parsed.body.policy as RunPolicy)
        : undefined;

    const abortController = new AbortController();
    const runId = `run_${randomUUID().slice(0, 12)}`;
    registerThreadAbort(threadId, abortController);
    try {
      const result = await trackInFlight(
        engine.runTurn({
          threadId,
          workspacePath,
          inputText: text,
          runId,
          takeCheckpoint: true,
          signal: abortController.signal,
          ...(validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}),
          ...(policy ? { policy } : {}),
        }),
      );
      return c.json({
        run: result.run,
        replyText: result.replyText,
        decisionCard: result.decisionCard,
      });
    } finally {
      unregisterThreadAbort(threadId, abortController);
    }
  });

  app.post("/api/threads/:id/stop", (c) => {
    const threadId = c.req.param("id");
    const abortedCount = abortThreadRuns(threadId, "user_stopped");
    return c.json({ ok: true, aborted: abortedCount > 0, abortedCount });
  });

  app.post("/api/threads/:id/reset", (c) => {
    const threadId = c.req.param("id");
    engine.resetThreadPrefix(threadId);
    db.updateThreadCompaction(threadId, null, null, clock.nowMs());
    const thread = db.getThread(threadId);
    if (thread) emit({ type: "thread.upsert", thread });
    return c.json({ ok: true, thread });
  });

  app.post("/api/threads/:id/rewind", async (c) => {
    const threadId = c.req.param("id");
    const thread = db.getThread(threadId);
    if (!thread) return c.json({ error: "Thread not found" }, 404);
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const messageId = Number(parsed.body.messageId);
    const mode: RewindMode = parsed.body.mode === "files_only" ? "files_only" : "files_and_context";
    const msg = Number.isFinite(messageId) ? db.getMessage(messageId) : null;
    if (!msg || msg.threadId !== threadId || !msg.checkpointRef) {
      return c.json({ error: "Message with checkpoint_ref not found" }, 404);
    }
    const topic = thread.topicId ? db.getTopic(thread.topicId) : null;
    const workspacePath = thread.worktreePath ?? topic?.workspacePath ?? defaultWs;

    abortThreadRuns(threadId, "user_rewound");
    const now = clock.nowMs();
    const res = await trackInFlight(
      engine.runWithThreadLock(threadId, async () => {
        const out = await rewindWorkspace({
          workspacePath,
          threadId,
          targetCheckpointRef: msg.checkpointRef!,
          mode,
          db,
          fromMessageId: msg.id,
          nowMs: now,
        });
        engine.resetThreadPrefix(threadId);
        return out;
      }),
    );
    if (res.rewoundMessageCount > 0) {
      emit({ type: "messages.rewound", threadId, fromMessageId: msg.id, rewoundAt: now });
    }
    return c.json({ ok: true, result: res });
  });

  // Universal DecisionCard resolution (100% tool-agnostic idempotent dispatcher)
  app.post("/api/runs/:id/decision", async (c) => {
    const runId = c.req.param("id");
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    const optionId = typeof parsed.body.optionId === "string" ? parsed.body.optionId : undefined;
    const text = typeof parsed.body.text === "string" ? parsed.body.text : undefined;

    return decisionMutex.withLock(runId, async () => {
      const run = db.getRun(runId);
      if (!run || !run.decision) return c.json({ error: "Pending decision not found" }, 404);
      if (run.status !== "waiting_decision" || run.decision.status !== "pending") {
        return c.json({ error: "decision_already_resolved" }, 409);
      }

      const now = clock.nowMs();
      const outcome = await resolveToolDecision({
        run,
        decision: run.decision,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(text !== undefined ? { text } : {}),
        now,
      });

      if (outcome.kind === "conflict") {
        return c.json({ error: outcome.error, conflicts: outcome.conflicts }, outcome.status);
      }

      const updatedCard = {
        ...run.decision,
        status: outcome.decisionStatus,
        resolution: {
          ...(optionId ? { optionId } : {}),
          ...(text ? { text } : {}),
          resolvedAt: now,
        },
      };
      const updatedRun = db.updateRun(runId, {
        status: "completed",
        decision: updatedCard,
        finishedAt: now,
      });
      if (updatedRun) emit({ type: "run.upsert", run: updatedRun });

      let continuedRun: typeof updatedRun = null;
      let continuedReplyText: string | null = null;
      if (outcome.kind === "continue_turn" && opts.llmFetch) {
        const thread = db.getThread(run.threadId);
        if (thread) {
          const workspacePath =
            thread.worktreePath ??
            (thread.topicId
              ? (db.getTopic(thread.topicId)?.workspacePath ?? defaultWs)
              : defaultWs);
          const abortController = new AbortController();
          registerThreadAbort(run.threadId, abortController);
          try {
            const contRes = await trackInFlight(
              engine.runTurn({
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
            unregisterThreadAbort(run.threadId, abortController);
          }
        }
      }

      return c.json({
        ok: true,
        run: updatedRun,
        applyResult: outcome.applyResult ?? null,
        continuedRun,
        replyText: continuedReplyText,
      });
    });
  });

  // Workspace inspector
  app.get("/api/topics/:id/files", (c) => {
    const topic = db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    return c.json({ files: listWorkspaceFiles(topic.workspacePath) });
  });
  app.get("/api/topics/:id/file", (c) => {
    const MAX_PREVIEW_BYTES = 256 * 1024;
    const topic = db.getTopic(c.req.param("id"));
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
  app.get("/api/topics/:id/diff", async (c) => {
    const topic = db.getTopic(c.req.param("id"));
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
  app.get("/api/topics/:id/checkpoints", (c) => {
    const topicId = c.req.param("id");
    const threads = db.listThreads({ topicId });
    const checkpoints = threads.flatMap((th) =>
      db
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

  // Memory & Human-only RULES.md
  app.get("/api/topics/:id/memory", (c) => {
    const topic = db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    return c.json(readMemorySnapshot(topic.workspacePath, globalDataDir));
  });
  app.put("/api/topics/:id/rules", async (c) => {
    const topic = db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const scope = parsed.body.scope === "global" ? "global" : "workspace";
    const content = String(parsed.body.content ?? "");
    writeRulesFileHumanOnly({
      scope,
      workspacePath: topic.workspacePath,
      globalDataDir,
      content,
    });
    return c.json(readMemorySnapshot(topic.workspacePath, globalDataDir));
  });
  app.put("/api/topics/:id/memory", async (c) => {
    const topic = db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const scope = parsed.body.scope === "global" ? "global" : "workspace";
    const content = String(parsed.body.content ?? "");
    writeMemoryFileForAgent({
      scope,
      workspacePath: topic.workspacePath,
      globalDataDir,
      content,
      mode: "replace",
    });
    return c.json(readMemorySnapshot(topic.workspacePath, globalDataDir));
  });

  // Skills
  app.get("/api/skills", (c) => {
    const topicId = c.req.query("topicId");
    const topic = topicId ? db.getTopic(topicId) : null;
    const skills = listSkills({
      workspacePath: topic?.workspacePath ?? defaultWs,
      globalSkillsDir: path.join(globalDataDir, "skills"),
      builtinSkillsDir: opts.builtinSkillsDir ?? path.resolve("skills"),
    });
    return c.json({ skills });
  });

  // Attachments
  app.post("/api/topics/:id/attachments", async (c) => {
    const topic = db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "file field required" }, 400);
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const ref = storeImageAttachment({
        workspacePath: topic.workspacePath,
        name: file.name,
        bytes,
      });
      return c.json({ attachment: ref }, 201);
    } catch (err) {
      if (err instanceof AttachmentValidationError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  });
  app.get("/api/topics/:id/attachments/:filename", (c) => {
    const topic = db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const fileName = path.basename(c.req.param("filename"));
    if (!/^[a-f0-9]{64}\.(png|jpg|webp|gif)$/i.test(fileName)) {
      return c.json({ error: "invalid_filename" }, 400);
    }
    const attachDir = path.join(topic.workspacePath, ".desk", "attachments");
    const abs = path.join(attachDir, fileName);
    if (!existsSync(abs)) return c.json({ error: "not_found" }, 404);
    const attachDirReal = realpathSync.native(attachDir);
    const absReal = realpathSync.native(abs);
    const attachRel = path.relative(attachDirReal, absReal);
    if (attachRel.startsWith("..") || path.isAbsolute(attachRel)) {
      return c.json({ error: "forbidden" }, 403);
    }
    const ext = path.extname(fileName).toLowerCase();
    return new Response(readFileSync(absReal), {
      headers: { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" },
    });
  });

  // Schedules
  app.get("/api/schedules", (c) => {
    const topicId = c.req.query("topicId");
    return c.json({ schedules: db.listSchedules(topicId || undefined) });
  });
  app.post("/api/schedules", async (c) => {
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const topicId = String(parsed.body.topicId ?? "");
    if (!topicId || !db.getTopic(topicId)) return c.json({ error: "Topic not found" }, 404);
    const rawKind = String(parsed.body.kind ?? "interval");
    const kind: "once" | "interval" | "cron" =
      rawKind === "once" ? "once" : rawKind === "cron" ? "cron" : "interval";
    const rawNextRunAt =
      typeof parsed.body.nextRunAt === "number"
        ? parsed.body.nextRunAt
        : typeof parsed.body.runAt === "number"
          ? parsed.body.runAt
          : undefined;
    try {
      const schedule = schedules.create({
        topicId,
        threadId: typeof parsed.body.threadId === "string" ? parsed.body.threadId : null,
        title: String(parsed.body.title ?? "Scheduled Task"),
        prompt: String(parsed.body.prompt ?? ""),
        kind,
        intervalMs: typeof parsed.body.intervalMs === "number" ? parsed.body.intervalMs : null,
        cronExpr: typeof parsed.body.cronExpr === "string" ? parsed.body.cronExpr : null,
        ...(rawNextRunAt !== undefined ? { nextRunAt: rawNextRunAt } : {}),
        ...(typeof parsed.body.onlyOnWorkspaceChange === "boolean"
          ? { onlyOnWorkspaceChange: parsed.body.onlyOnWorkspaceChange }
          : {}),
        policy:
          parsed.body.policy && typeof parsed.body.policy === "object"
            ? (parsed.body.policy as RunPolicy)
            : {},
      });
      return c.json({ schedule }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
  app.patch("/api/schedules/:id", async (c) => {
    const parsed = await readSafeJson(c.req.raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const rawKind = parsed.body.kind;
    const validKind =
      rawKind === "once" || rawKind === "interval" || rawKind === "cron" ? rawKind : undefined;
    try {
      const updated = schedules.update(c.req.param("id"), {
        ...(typeof parsed.body.enabled === "boolean" ? { enabled: parsed.body.enabled } : {}),
        ...(typeof parsed.body.title === "string" ? { title: parsed.body.title } : {}),
        ...(typeof parsed.body.prompt === "string" ? { prompt: parsed.body.prompt } : {}),
        ...(validKind ? { kind: validKind } : {}),
        ...(typeof parsed.body.intervalMs === "number"
          ? { intervalMs: parsed.body.intervalMs }
          : {}),
        ...(typeof parsed.body.cronExpr === "string" ? { cronExpr: parsed.body.cronExpr } : {}),
        ...(typeof parsed.body.nextRunAt === "number" ? { nextRunAt: parsed.body.nextRunAt } : {}),
        ...(typeof parsed.body.onlyOnWorkspaceChange === "boolean"
          ? { onlyOnWorkspaceChange: parsed.body.onlyOnWorkspaceChange }
          : {}),
      });
      if (!updated) return c.json({ error: "Schedule not found" }, 404);
      return c.json({ schedule: updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
  app.post("/api/schedules/:id/run", async (c) => {
    const res = await trackInFlight(schedules.runNow(c.req.param("id"), { dedupeByDigest: false }));
    return c.json(res);
  });
  app.delete("/api/schedules/:id", (c) => {
    schedules.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  // Static web-ui assets & SPA fallback (with realpath escape guard)
  app.get("*", (c) => {
    const reqPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
    const candidate = path.resolve(webUiDir, reqPath);
    const relCheck = path.relative(webUiDir, candidate);
    if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck) && existsSync(candidate)) {
      const rootReal = realpathSync.native(webUiDir);
      const candReal = realpathSync.native(candidate);
      const realRel = path.relative(rootReal, candReal);
      if (!realRel.startsWith("..") && !path.isAbsolute(realRel) && statSync(candReal).isFile()) {
        const ext = path.extname(candReal).toLowerCase();
        return new Response(readFileSync(candReal), {
          headers: { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" },
        });
      }
    }
    const indexPath = path.join(webUiDir, "index.html");
    if (existsSync(indexPath)) {
      return new Response(readFileSync(indexPath), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return c.text("Web UI not built yet. Run pnpm run build.", 404);
  });

  return {
    app,
    db,
    engine,
    schedules,
    emit,
    async close() {
      for (const set of activeThreadAborts.values()) {
        for (const controller of set) {
          controller.abort(new Error("server_shutdown"));
        }
      }
      activeThreadAborts.clear();
      schedules.close();
      if (inFlightRuns.size > 0) {
        await Promise.allSettled([...inFlightRuns]);
      }
      listeners.clear();
      db.close();
    },
  };
}

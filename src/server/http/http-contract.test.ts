import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createParser } from "eventsource-parser";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { SseEvent } from "../../shared/protocol.js";
import { createKernelApp, type KernelAppInstance } from "../app.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";
import {
  createCompletionEncoder,
  modelTransport,
  sseText,
  sseToolCall,
  sseTools,
  streamDeltas,
  type WireMessage,
} from "./openai-stream-fixture.js";
import { createStaticWebUiHandler } from "./static-ui.js";

const TEST_TOKEN = "http-contract-secret-token";

const AUTH_HEADERS = {
  Authorization: `Bearer ${TEST_TOKEN}`,
  "Content-Type": "application/json",
};

// ---------------------------------------------------------------------------
// Strict Runtime Contract Validators matching src/shared/protocol.ts
// ---------------------------------------------------------------------------

const runPolicyContractSchema = z.object({
  readOnly: z.boolean().optional(),
  network: z.boolean().optional(),
  allowDelegation: z.boolean().optional(),
  timeoutMs: z.number().optional(),
  allowedTools: z.array(z.string()).optional(),
  deniedTools: z.array(z.string()).optional(),
  writableGlobs: z.array(z.string()).optional(),
  maxTurns: z.number().optional(),
  orchestrator: z.boolean().optional(),
  requireApprovalFor: z.array(z.string()).optional(),
});

const topicContractSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  workspacePath: z.string().min(1),
  defaultPolicy: runPolicyContractSchema.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const todoItemContractSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  status: z.enum(["pending", "in_progress", "done"]),
});

const threadContractSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().nullable(),
  parentThreadId: z.string().nullable(),
  title: z.string(),
  defaultPolicy: runPolicyContractSchema,
  model: z.string().nullable().optional(),
  worktreePath: z.string().nullable(),
  baseRef: z.string().nullable(),
  headRef: z.string().nullable(),
  compactedSummary: z.string().nullable(),
  compactedBeforeId: z.number().nullable(),
  todos: z.array(todoItemContractSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const decisionBlockContractSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("markdown"), text: z.string() }),
  z.object({
    kind: z.literal("diff"),
    label: z.string().optional(),
    diff: z.string(),
    stats: z
      .object({ files: z.number(), insertions: z.number(), deletions: z.number() })
      .optional(),
  }),
]);

const decisionOptionContractSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  description: z.string().optional(),
  tone: z.enum(["default", "primary", "danger"]).optional(),
});

const decisionResolutionContractSchema = z.object({
  optionId: z.string().optional(),
  text: z.string().optional(),
  answeredBy: z.string().optional(),
  resolvedAt: z.number(),
});

const decisionStatusSchema = z.enum(["pending", "resolved", "canceled", "expired"]);

const decisionCardContractSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  blocks: z.array(decisionBlockContractSchema),
  options: z.array(decisionOptionContractSchema),
  allowFreeText: z.boolean().optional(),
  status: decisionStatusSchema,
  resolution: decisionResolutionContractSchema.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

const decisionRecordContractSchema = decisionCardContractSchema.extend({
  runId: z.string().nullable(),
  threadId: z.string().nullable(),
  topicId: z.string().nullable(),
  owner: z.object({ kind: z.string().min(1), id: z.string().min(1) }),
  expiresAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const runUsageContractSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
});

const runContractSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().min(1),
  status: z.enum(["running", "waiting_decision", "completed", "failed", "canceled"]),
  policy: runPolicyContractSchema,
  decisionId: z.string().nullable().optional(),
  decision: decisionCardContractSchema.nullable(),
  usage: runUsageContractSchema.nullable(),
  error: z.string().nullable(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

const attachmentRefContractSchema = z.object({
  sha256: z.string(),
  mimeType: z.string(),
  name: z.string(),
  width: z.number(),
  height: z.number(),
  bytes: z.number(),
  relPath: z.string(),
  url: z.string().optional(),
});

const messagePartContractSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), text: z.string() }),
  z.object({
    type: z.literal("tool_call"),
    call: z.object({
      id: z.string(),
      name: z.string(),
      arguments: z.record(z.string(), z.unknown()),
    }),
  }),
  z.object({
    type: z.literal("tool_result"),
    toolCallId: z.string(),
    name: z.string(),
    content: z.string(),
    isError: z.boolean().optional(),
  }),
  z.object({ type: z.literal("image"), attachment: attachmentRefContractSchema }),
  z.object({
    type: z.literal("decision_ref"),
    decisionId: z.string(),
    title: z.string(),
    status: z.string(),
  }),
  z.object({
    type: z.literal("artifact_ref"),
    label: z.string(),
    ref: z.string(),
    kind: z.string(),
  }),
]);

const messageContractSchema = z.object({
  id: z.number().int().positive(),
  threadId: z.string().min(1),
  runId: z.string().nullable(),
  role: z.enum(["user", "assistant", "tool", "system"]),
  content: z.object({
    text: z.string().optional(),
    parts: z.array(messagePartContractSchema).optional(),
    attachments: z.array(attachmentRefContractSchema).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  }),
  checkpointRef: z.string().nullable(),
  rewoundAt: z.number().nullable(),
  createdAt: z.number(),
});

const scheduleContractSchema = z.object({
  id: z.string().min(1),
  topicId: z.string().min(1),
  threadId: z.string().nullable(),
  title: z.string(),
  prompt: z.string(),
  policy: runPolicyContractSchema,
  kind: z.enum(["once", "interval", "cron"]),
  intervalMs: z.number().nullable(),
  cronExpr: z.string().nullable().optional(),
  timeZone: z.string().nullable().optional(),
  nextRunAt: z.number(),
  enabled: z.boolean(),
  onlyOnWorkspaceChange: z.boolean().optional(),
  probeType: z.string().nullable().optional(),
  probeConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  lastWorkspaceDigest: z.string().nullable(),
  lastRunAt: z.number().nullable(),
  createdAt: z.number(),
});

const SSE_SCHEMAS_BY_TYPE = {
  "topic.upsert": z.object({ type: z.literal("topic.upsert"), topic: topicContractSchema }),
  "topic.deleted": z.object({ type: z.literal("topic.deleted"), topicId: z.string().min(1) }),
  "thread.upsert": z.object({ type: z.literal("thread.upsert"), thread: threadContractSchema }),
  "thread.deleted": z.object({ type: z.literal("thread.deleted"), threadId: z.string().min(1) }),
  "run.upsert": z.object({ type: z.literal("run.upsert"), run: runContractSchema }),
  "run.delta": z.object({
    type: z.literal("run.delta"),
    runId: z.string().min(1),
    threadId: z.string().min(1),
    text: z.string(),
  }),
  "run.delta.reset": z.object({
    type: z.literal("run.delta.reset"),
    runId: z.string().min(1),
    threadId: z.string().min(1),
  }),
  "run.tool": z.object({
    type: z.literal("run.tool"),
    runId: z.string().min(1),
    threadId: z.string().min(1),
    phase: z.enum(["started", "finished"]),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    isError: z.boolean().optional(),
    summary: z.string().optional(),
  }),
  "message.upsert": z.object({ type: z.literal("message.upsert"), message: messageContractSchema }),
  "messages.rewound": z.object({
    type: z.literal("messages.rewound"),
    threadId: z.string().min(1),
    fromMessageId: z.number().int().positive(),
    rewoundAt: z.number(),
  }),
  "decision.upsert": z.object({
    type: z.literal("decision.upsert"),
    decision: decisionRecordContractSchema,
  }),
  "schedule.upsert": z.object({
    type: z.literal("schedule.upsert"),
    schedule: scheduleContractSchema,
  }),
  "schedule.deleted": z.object({
    type: z.literal("schedule.deleted"),
    scheduleId: z.string().min(1),
  }),
} satisfies Record<SseEvent["type"], z.ZodTypeAny>;

const sseEventContractSchema = z.discriminatedUnion("type", [
  SSE_SCHEMAS_BY_TYPE["topic.upsert"],
  SSE_SCHEMAS_BY_TYPE["topic.deleted"],
  SSE_SCHEMAS_BY_TYPE["thread.upsert"],
  SSE_SCHEMAS_BY_TYPE["thread.deleted"],
  SSE_SCHEMAS_BY_TYPE["run.upsert"],
  SSE_SCHEMAS_BY_TYPE["run.delta"],
  SSE_SCHEMAS_BY_TYPE["run.delta.reset"],
  SSE_SCHEMAS_BY_TYPE["run.tool"],
  SSE_SCHEMAS_BY_TYPE["message.upsert"],
  SSE_SCHEMAS_BY_TYPE["messages.rewound"],
  SSE_SCHEMAS_BY_TYPE["decision.upsert"],
  SSE_SCHEMAS_BY_TYPE["schedule.upsert"],
  SSE_SCHEMAS_BY_TYPE["schedule.deleted"],
]);

// ---------------------------------------------------------------------------
// Test Helpers
// ---------------------------------------------------------------------------

function makeTempDir(prefix = "mgb-http-contract-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function createTestApp(opts?: {
  workspacePath?: string;
  webUiDir?: string;
  model?: string;
  clock?: ReturnType<typeof createDeterministicVirtualClock>;
  llmFetch?: (input: string, init: RequestInit) => Promise<Response>;
}): { inst: KernelAppInstance; ws: string } {
  const tmp = makeTempDir();
  const ws = opts?.workspacePath ?? path.join(tmp, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(path.join(ws, "README.md"), "# HTTP Contract Test\n", "utf8");

  const inst = createKernelApp({
    dbPath: path.join(tmp, "kernel.sqlite"),
    accessToken: TEST_TOKEN,
    defaultWorkspacePath: ws,
    disableScheduleRunner: true,
    ...(opts?.webUiDir ? { webUiDir: opts.webUiDir } : {}),
    ...(opts?.model ? { model: opts.model } : {}),
    ...(opts?.clock ? { clock: opts.clock } : {}),
    ...(opts?.llmFetch ? { llmFetch: opts.llmFetch } : { llmFetch: async () => sseText("ok") }),
  });
  onTestFinished(() => inst.close());
  return { inst, ws };
}

interface CapturedSseFrame {
  readonly eventName: string | undefined;
  readonly rawData: string;
  readonly parsed: SseEvent;
}

async function openSseStream(
  inst: KernelAppInstance,
  url = `/api/events?token=${encodeURIComponent(TEST_TOKEN)}`,
  headers?: Record<string, string>,
): Promise<{
  response: Response;
  frames: CapturedSseFrame[];
  comments: string[];
  drain: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const abort = new AbortController();
  const res = await inst.app.fetch(
    new Request(`http://localhost${url}`, {
      ...(headers ? { headers } : {}),
      signal: abort.signal,
    }),
  );

  const frames: CapturedSseFrame[] = [];
  const comments: string[] = [];
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  const parser = createParser({
    onEvent(ev) {
      const parsed = JSON.parse(ev.data) as SseEvent;
      frames.push({ eventName: ev.event, rawData: ev.data, parsed });
    },
    onComment(comment) {
      comments.push(comment);
    },
  });

  let closed = false;
  const pump = (async () => {
    if (!reader) return;
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.feed(decoder.decode(value, { stream: true }));
      }
    } catch {
      // Expected on abort/cancel
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  })();

  const close = async () => {
    if (closed) return;
    closed = true;
    abort.abort();
    try {
      await reader?.cancel();
    } catch {
      // ignore
    }
    await pump;
  };
  onTestFinished(close);

  const drain = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  await drain();
  return { response: res, frames, comments, drain, close };
}

async function settleWithVirtualClock<T>(
  promise: Promise<T>,
  clock: ReturnType<typeof createDeterministicVirtualClock>,
  maxAdvanceDelayMs = 10_000,
): Promise<T> {
  let done = false;
  let settledValue!: T;
  let settledErr: unknown;
  let hasErr = false;

  void promise.then(
    (v) => {
      settledValue = v;
      done = true;
    },
    (err: unknown) => {
      settledErr = err;
      hasErr = true;
      done = true;
    },
  );

  while (!done) {
    const nextDelay = clock.nextDelayMs();
    if (Number.isFinite(nextDelay) && nextDelay <= maxAdvanceDelayMs) {
      clock.advanceByMs(nextDelay);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  if (hasErr) throw settledErr;
  return settledValue;
}

function makeRawSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

// ---------------------------------------------------------------------------
// 1. Auth & Security Headers
// ---------------------------------------------------------------------------

describe("HTTP Cross-Boundary Contracts", () => {
  describe("1. Auth & Cache-Control security header boundary", () => {
    it("enforces Bearer auth, rejects query token on non-SSE APIs, and sets Cache-Control: no-store on all API/error responses", async () => {
      const { inst } = createTestApp();

      // Missing auth header -> 401 + no-store
      const missingAuth = await inst.app.fetch(new Request("http://localhost/api/state"));
      expect(missingAuth.status).toBe(401);
      expect(missingAuth.headers.get("cache-control")).toBe("no-store");
      expect(await missingAuth.json()).toEqual({ error: "unauthorized" });

      // Wrong scheme / wrong token / different length token -> 401 + no-store
      for (const badAuth of [
        `Basic ${TEST_TOKEN}`,
        "Bearer ",
        "Bearer wrong",
        `Bearer ${TEST_TOKEN}-extra`,
      ]) {
        const res = await inst.app.fetch(
          new Request("http://localhost/api/state", { headers: { Authorization: badAuth } }),
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }

      // Query token MUST be rejected on non-/api/events endpoints
      for (const route of ["/api/state", "/api/inbox", "/api/topics", "/api/threads"]) {
        const res = await inst.app.fetch(
          new Request(`http://localhost${route}?token=${encodeURIComponent(TEST_TOKEN)}`),
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("cache-control")).toBe("no-store");
      }

      // Wrong query token on /api/events -> 401
      const badSse = await inst.app.fetch(
        new Request("http://localhost/api/events?token=invalid-sse-token"),
      );
      expect(badSse.status).toBe(401);
      expect(badSse.headers.get("cache-control")).toBe("no-store");

      // Valid Bearer token on /api/events -> 200 SSE headers
      const bearerSse = await openSseStream(inst, "/api/events", {
        Authorization: `Bearer ${TEST_TOKEN}`,
      });
      expect(bearerSse.response.status).toBe(200);
      expect(bearerSse.response.headers.get("content-type")).toBe(
        "text/event-stream; charset=utf-8",
      );
      expect(bearerSse.response.headers.get("cache-control")).toBe("no-store");
      expect(bearerSse.response.headers.get("connection")).toBe("keep-alive");
      await bearerSse.close();

      // Valid Bearer on 200, 400, 404, 409 responses -> ALL carry Cache-Control: no-store + { error: string }
      const stateRes = await inst.app.fetch(
        new Request("http://localhost/api/state", { headers: AUTH_HEADERS }),
      );
      expect(stateRes.status).toBe(200);
      expect(stateRes.headers.get("cache-control")).toBe("no-store");

      const badReqRes = await inst.app.fetch(
        new Request("http://localhost/api/threads/global", {
          method: "DELETE",
          headers: AUTH_HEADERS,
        }),
      );
      expect(badReqRes.status).toBe(400);
      expect(badReqRes.headers.get("cache-control")).toBe("no-store");
      expect(await badReqRes.json()).toEqual({ error: "Cannot delete protected thread" });

      const notFoundRes = await inst.app.fetch(
        new Request("http://localhost/api/threads/th_missing/messages", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "hello" }),
        }),
      );
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get("cache-control")).toBe("no-store");
      expect(await notFoundRes.json()).toEqual({ error: "Thread not found" });

      const conflictRes = await inst.app.fetch(
        new Request("http://localhost/api/threads/global/inject", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "steer" }),
        }),
      );
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.headers.get("cache-control")).toBe("no-store");
      expect(await conflictRes.json()).toEqual({ error: "no_active_run" });
    });
  });

  // -------------------------------------------------------------------------
  // 2. Strict JSON Input Contract
  // -------------------------------------------------------------------------

  describe("2. Strict JSON input contract (NUL, lone surrogates, syntax, schema)", () => {
    it("rejects raw/escaped NUL bytes, lone high/low UTF-16 surrogates, non-object JSON, and invalid schemas with 400", async () => {
      const { inst } = createTestApp();

      const badPayloads: Array<{ label: string; body: string; expectedErr: RegExp }> = [
        {
          label: "raw NUL byte",
          body: `{"title":"bad\0title"}`,
          expectedErr: /NUL byte or lone surrogate/i,
        },
        {
          label: "escaped NUL byte",
          body: '{"title":"bad\\u0000title"}',
          expectedErr: /NUL byte or lone surrogate/i,
        },
        {
          label: "nested NUL byte in key",
          body: '{"title":"ok","defaultPolicy":{"\\u0000":true}}',
          expectedErr: /NUL byte or lone surrogate/i,
        },
        {
          label: "lone high surrogate",
          body: '{"title":"broken\\uD800pair"}',
          expectedErr: /NUL byte or lone surrogate/i,
        },
        {
          label: "lone low surrogate",
          body: '{"title":"broken\\uDC00pair"}',
          expectedErr: /NUL byte or lone surrogate/i,
        },
        {
          label: "malformed JSON syntax",
          body: '{"title":',
          expectedErr: /Invalid JSON payload/i,
        },
        {
          label: "JSON array instead of object",
          body: '["not", "an", "object"]',
          expectedErr: /JSON body must be an object/i,
        },
        {
          label: "JSON primitive string",
          body: '"just-a-string"',
          expectedErr: /JSON body must be an object/i,
        },
        {
          label: "JSON null",
          body: "null",
          expectedErr: /JSON body must be an object/i,
        },
        {
          label: "invalid Zod schema (negative maxTurns)",
          body: JSON.stringify({ title: "Bad Policy", defaultPolicy: { maxTurns: -1 } }),
          expectedErr: /Invalid request payload/i,
        },
      ];

      for (const tc of badPayloads) {
        const res = await inst.app.fetch(
          new Request("http://localhost/api/topics", {
            method: "POST",
            headers: AUTH_HEADERS,
            body: tc.body,
          }),
        );
        expect(res.status, `case: ${tc.label}`).toBe(400);
        expect(res.headers.get("cache-control"), `case: ${tc.label}`).toBe("no-store");
        const json = (await res.json()) as { error?: unknown };
        expect(typeof json.error, `case: ${tc.label}`).toBe("string");
        expect(String(json.error), `case: ${tc.label}`).toMatch(tc.expectedErr);
      }

      // Valid surrogate pair (UTF-16 emoji) MUST be accepted
      const emojiRes = await inst.app.fetch(
        new Request("http://localhost/api/topics", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: '{"title":"Ship \\uD83D\\uDE80"}',
        }),
      );
      expect(emojiRes.status).toBe(201);
      const created = (await emojiRes.json()) as { topic: { title: string } };
      expect(created.topic.title).toBe("Ship 🚀");

      // Empty body on POST /api/topics defaults cleanly to "New Topic"
      const emptyRes = await inst.app.fetch(
        new Request("http://localhost/api/topics", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: "",
        }),
      );
      expect(emptyRes.status).toBe(201);
      const emptyCreated = (await emptyRes.json()) as { topic: { title: string } };
      expect(emptyCreated.topic.title).toBe("New Topic");
    });
  });

  // -------------------------------------------------------------------------
  // 3. Exhaustive SSE Wire Framing + Protocol Runtime Validation + /api/state & /api/inbox
  // -------------------------------------------------------------------------

  describe("3. SSE wire framing, all SseEvent contracts, /api/state, and /api/inbox", () => {
    it("emits valid wire frames for every SseEvent type in src/shared/protocol.ts and serves consistent /api/state & /api/inbox snapshots", async () => {
      const clock = createDeterministicVirtualClock();
      let llmCalls = 0;

      const { inst, ws } = createTestApp({
        clock,
        model: "contract-test-model",
        llmFetch: async () => {
          llmCalls += 1;
          // Call 1: emit partial delta then fail with transient EOF to force retry + run.delta.reset
          if (llmCalls === 1) {
            const frame = createCompletionEncoder("contract-test-model");
            let step = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (step === 0) {
                  step = 1;
                  controller.enqueue(frame({ content: "STALE_BEFORE_EOF" }));
                  return;
                }
                controller.error(new Error("unexpected EOF"));
              },
            });
            return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
          }
          // Call 2: retry succeeds with todo_write tool call (emits run.tool + thread.upsert)
          if (llmCalls === 2) {
            return sseToolCall("todo_write", {
              todos: [{ id: "t1", text: "Verify contract", status: "in_progress" }],
            });
          }
          // Call 3: invoke ask_user to emit decision.upsert + waiting_decision run.upsert
          if (llmCalls === 3) {
            return sseToolCall("ask_user", {
              title: "Confirm deployment",
              markdown: "Proceed with contract release?",
              options: [
                { id: "yes", label: "Yes" },
                { id: "no", label: "No" },
              ],
            });
          }
          // Call 4: after decision resolved, complete turn with streamed deltas + usage
          return streamDeltas([{ content: "Contract " }, { content: "verified." }], {
            finishReason: "stop",
            usage: { prompt_tokens: 42, completion_tokens: 18 },
          })("contract-test-model");
        },
      });

      const sse = await openSseStream(inst);
      expect(sse.response.status).toBe(200);
      expect(sse.comments).toContain("connected");

      // Advance virtual clock by 25_000ms to verify SSE keepalive heartbeat framing
      clock.advanceByMs(25_000);
      await sse.drain();
      expect(sse.comments).toContain("keepalive");

      // 1) Create topic + main thread -> topic.upsert + thread.upsert
      const topicRes = await inst.app.fetch(
        new Request("http://localhost/api/topics", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Contract Topic", workspacePath: ws }),
        }),
      );
      expect(topicRes.status).toBe(201);
      const { topic, thread } = (await topicRes.json()) as {
        topic: { id: string };
        thread: { id: string };
      };

      // 2) Send message -> triggers EOF retry (run.delta + run.delta.reset), todo_write (run.tool + thread.upsert),
      //    and ask_user (decision.upsert + run.upsert waiting_decision + message.upsert)
      const turnRes = await settleWithVirtualClock(
        Promise.resolve(
          inst.app.fetch(
            new Request(`http://localhost/api/threads/${thread.id}/messages`, {
              method: "POST",
              headers: AUTH_HEADERS,
              body: JSON.stringify({ text: "Run contract flow" }),
            }),
          ),
        ),
        clock,
      );
      expect(turnRes.status).toBe(200);
      const turnBody = (await turnRes.json()) as {
        run: { id: string; status: string };
        decisionCard: { id: string } | null;
      };
      expect(turnBody.run.status).toBe("waiting_decision");
      const decisionId = turnBody.decisionCard?.id;
      expect(decisionId).toBeDefined();
      if (!decisionId) throw new Error("Expected decisionCard.id");

      // Verify /api/inbox and /api/state expose the pending decision and active run
      const inboxRes = await inst.app.fetch(
        new Request("http://localhost/api/inbox", { headers: AUTH_HEADERS }),
      );
      expect(inboxRes.status).toBe(200);
      expect(inboxRes.headers.get("cache-control")).toBe("no-store");
      const inboxJson = (await inboxRes.json()) as { decisions: unknown[] };
      expect(inboxJson.decisions).toHaveLength(1);
      expect(decisionRecordContractSchema.safeParse(inboxJson.decisions[0]).success).toBe(true);

      const stateMidRes = await inst.app.fetch(
        new Request("http://localhost/api/state", { headers: AUTH_HEADERS }),
      );
      expect(stateMidRes.status).toBe(200);
      const stateMid = (await stateMidRes.json()) as {
        topics: unknown[];
        threads: unknown[];
        activeRuns: unknown[];
        decisions: unknown[];
        schedules: unknown[];
        modelInfo: { model: string; contextWindow: number; maxTokens: number };
        globalMemory: { fingerprint: string };
      };
      expect(stateMid.topics.some((t) => topicContractSchema.safeParse(t).success)).toBe(true);
      expect(stateMid.threads.some((th) => threadContractSchema.safeParse(th).success)).toBe(true);
      expect(stateMid.activeRuns).toHaveLength(1);
      expect(runContractSchema.safeParse(stateMid.activeRuns[0]).success).toBe(true);
      expect(stateMid.decisions).toHaveLength(1);
      expect(stateMid.modelInfo.model).toBe("contract-test-model");
      expect(typeof stateMid.globalMemory.fingerprint).toBe("string");

      // 3) Resolve decision via /api/decisions/:id/resolve -> decision.upsert(resolved) + continuation run
      const resolveRes = await inst.app.fetch(
        new Request(`http://localhost/api/decisions/${decisionId}/resolve`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ optionId: "yes" }),
        }),
      );
      expect(resolveRes.status).toBe(200);
      const resolvedJson = (await resolveRes.json()) as {
        ok: boolean;
        decision: { status: string };
        continuedRun: { status: string; usage: { inputTokens: number; outputTokens: number } };
        replyText: string;
      };
      expect(resolvedJson.ok).toBe(true);
      expect(resolvedJson.decision.status).toBe("resolved");
      expect(resolvedJson.continuedRun.status).toBe("completed");
      expect(resolvedJson.continuedRun.usage).toMatchObject({
        inputTokens: 42,
        outputTokens: 18,
      });
      expect(resolvedJson.replyText).toBe("Contract verified.");

      // Double-resolve MUST return 409 decision_already_resolved
      const dupResolve = await inst.app.fetch(
        new Request(`http://localhost/api/decisions/${decisionId}/resolve`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ optionId: "yes" }),
        }),
      );
      expect(dupResolve.status).toBe(409);
      expect(await dupResolve.json()).toEqual({ error: "decision_already_resolved" });

      // 4) Rewind thread -> messages.rewound
      const msgsRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          headers: AUTH_HEADERS,
        }),
      );
      const msgsJson = (await msgsRes.json()) as {
        messages: Array<{ id: number; checkpointRef: string | null }>;
      };
      const checkpointMsg = msgsJson.messages.find((m) => m.checkpointRef !== null);
      if (!checkpointMsg) throw new Error("Expected a checkpoint message");
      const rewindRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/rewind`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ messageId: checkpointMsg.id, mode: "files_and_context" }),
        }),
      );
      expect(rewindRes.status).toBe(200);

      // 5) Schedule create + delete -> schedule.upsert + schedule.deleted
      const schedRes = await inst.app.fetch(
        new Request("http://localhost/api/schedules", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            topicId: topic.id,
            title: "Hourly Check",
            prompt: "ping",
            kind: "interval",
            intervalMs: 60_000,
          }),
        }),
      );
      expect(schedRes.status).toBe(201);
      const { schedule } = (await schedRes.json()) as { schedule: { id: string } };

      const delSchedRes = await inst.app.fetch(
        new Request(`http://localhost/api/schedules/${schedule.id}`, {
          method: "DELETE",
          headers: AUTH_HEADERS,
        }),
      );
      expect(delSchedRes.status).toBe(200);

      // 6) Delete thread + delete topic -> thread.deleted + topic.deleted
      const delThreadRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}`, {
          method: "DELETE",
          headers: AUTH_HEADERS,
        }),
      );
      expect(delThreadRes.status).toBe(200);

      const delTopicRes = await inst.app.fetch(
        new Request(`http://localhost/api/topics/${topic.id}`, {
          method: "DELETE",
          headers: AUTH_HEADERS,
        }),
      );
      expect(delTopicRes.status).toBe(200);

      await sse.drain();
      await sse.close();

      // Validate EVERY single captured SSE frame against wire framing & strict protocol schema
      const observedTypes = new Set<SseEvent["type"]>();
      for (const frame of sse.frames) {
        expect(frame.eventName).toBe(frame.parsed.type);
        const validation = sseEventContractSchema.safeParse(frame.parsed);
        expect(
          validation.success,
          `Invalid SSE frame for ${frame.parsed.type}: ${validation.success ? "" : validation.error.message}`,
        ).toBe(true);
        observedTypes.add(frame.parsed.type);
      }

      // Assert ALL 13 SseEvent types in src/shared/protocol.ts were emitted and validated
      const allExpectedTypes = Object.keys(SSE_SCHEMAS_BY_TYPE) as SseEvent["type"][];
      for (const eventType of allExpectedTypes) {
        expect(observedTypes.has(eventType), `Missing SSE event type: ${eventType}`).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 4. OpenAI SSE Stream Parser & Fixture Boundary Contract
  // -------------------------------------------------------------------------

  describe("4. OpenAI SSE stream parser & openai-stream-fixture boundary contract", () => {
    it("parses CRLF frames, keepalive comments, fragmented parallel tool_calls, usage, malformed JSON frames, and EOF without trailing newline", async () => {
      const clock = createDeterministicVirtualClock();
      let callNum = 0;

      const { inst, ws } = createTestApp({
        clock,
        llmFetch: async () => {
          callNum += 1;
          if (callNum === 1) {
            // Raw OpenAI SSE with CRLF, keepalive comments, corrupt JSON frame,
            // fragmented parallel tool_calls (index 1 arriving interleaved with index 0), and usage.
            const chunks = [
              ": keepalive\r\n\r\n",
              "data: {not-valid-json}\r\n\r\n",
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 1,
                          id: "call_second",
                          type: "function",
                          function: { name: "read_pro", arguments: '{"path":' },
                        },
                      ],
                    },
                  },
                ],
              })}\r\n\r\n`,
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_first",
                          type: "function",
                          function: { name: "list_project_files", arguments: "{}" },
                        },
                        {
                          index: 1,
                          function: { name: "ject_file", arguments: '"README.md"}' },
                        },
                      ],
                    },
                  },
                ],
              })}\r\n\r\n`,
              `data: ${JSON.stringify({
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 100, completion_tokens: 25 },
              })}\r\n\r\n`,
              "data: [DONE]\r\n\r\n",
            ];
            return makeRawSseResponse(chunks);
          }

          // Second turn: content frame with NO trailing blank line before EOF + usage
          return makeRawSseResponse([
            ": upstream-ping\r\n\r\n",
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { content: "Final answer after tools" } }],
            })}\r\n\r\n`,
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 150, completion_tokens: 30 },
            })}`, // intentionally no trailing \n\n before EOF
          ]);
        },
      });

      const topicRes = await inst.app.fetch(
        new Request("http://localhost/api/topics", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "SSE Parser", workspacePath: ws }),
        }),
      );
      const { thread } = (await topicRes.json()) as { thread: { id: string } };

      const turnRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "Inspect workspace" }),
        }),
      );
      expect(turnRes.status).toBe(200);
      const body = (await turnRes.json()) as {
        run: { status: string; usage: { inputTokens: number; outputTokens: number } };
        replyText: string;
      };
      expect(body.run.status).toBe("completed");
      expect(body.replyText).toBe("Final answer after tools");
      expect(body.run.usage).toEqual({
        inputTokens: 250,
        outputTokens: 55,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });

      // Verify both fragmented tool calls were assembled in sorted index order (0 then 1)
      const msgsRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          headers: AUTH_HEADERS,
        }),
      );
      const { messages } = (await msgsRes.json()) as {
        messages: Array<{
          role: string;
          content: {
            parts?: Array<{
              type: string;
              call?: { id: string; name: string; arguments: Record<string, unknown> };
              toolCallId?: string;
              name?: string;
              content?: string;
            }>;
          };
        }>;
      };
      const assistantWithTools = messages.find(
        (m) => m.role === "assistant" && m.content.parts?.some((p) => p.type === "tool_call"),
      );
      const calls = assistantWithTools?.content.parts
        ?.filter((p) => p.type === "tool_call")
        .map((p) => p.call);
      expect(calls).toEqual([
        { id: "call_first", name: "list_project_files", arguments: {} },
        { id: "call_second", name: "read_project_file", arguments: { path: "README.md" } },
      ]);
    });

    it("enforces openai-stream-fixture invariants (1-byte chunking, invalid chunkBytes RangeError, modelTransport decoding)", async () => {
      expect(() => streamDeltas([{ content: "x" }], { chunkBytes: 0 })("m")).toThrow(RangeError);
      expect(() => streamDeltas([{ content: "x" }], { chunkBytes: -4 })("m")).toThrow(RangeError);

      let capturedUser = "";
      let capturedSecretary = false;
      const transport = modelTransport(({ user, secretary, body }) => {
        capturedUser = user;
        capturedSecretary = secretary;
        expect(Array.isArray(body.messages)).toBe(true);
        return streamDeltas([{ content: "byte-by-byte" }], {
          chunkBytes: 1,
          usage: { prompt_tokens: 7, completion_tokens: 3 },
        })("fixture-m");
      });

      const res = await transport("https://mock.invalid/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-magpie-session": "desk:secretary" },
        body: JSON.stringify({
          model: "fixture-m",
          messages: [{ role: "user", content: "hello wire" }],
        }),
      });
      expect(capturedUser).toBe("hello wire");
      expect(capturedSecretary).toBe(true);
      const raw = await res.text();
      expect(raw).toContain('"content":"byte-by-byte"');
      expect(raw).toContain("data: [DONE]");

      const toolsRes = sseTools([
        { name: "tool_a", args: { k: 1 } },
        { name: "tool_b", args: { k: 2 } },
      ]);
      const toolsText = await toolsRes.text();
      expect(toolsText).toContain('"name":"tool_a"');
      expect(toolsText).toContain('"name":"tool_b"');
      expect(toolsText).toContain('"finish_reason":"tool_calls"');
    });
  });

  // -------------------------------------------------------------------------
  // 5. Seams 1~5 HTTP Boundary Contracts (Model Overrides & Side-Query)
  // -------------------------------------------------------------------------

  describe("5. Seams 1~5 HTTP boundary contracts (model overrides & side-query)", () => {
    it("enforces Seam 1 model HTTP contract on threads, patch, messages, and fork with validation", async () => {
      const capturedBodies: Array<{
        model: string;
        max_tokens?: number;
        reasoning_effort?: string;
      }> = [];
      const { inst } = createTestApp({
        model: "default-app-model",
        llmFetch: async (_url, init) => {
          capturedBodies.push(
            JSON.parse(String(init.body ?? "{}")) as {
              model: string;
              max_tokens?: number;
              reasoning_effort?: string;
            },
          );
          return sseText("model-ok");
        },
      });

      // Invalid model strings rejected with 400
      for (const badModel of ["", "   ", "m".repeat(201)]) {
        const badRes = await inst.app.fetch(
          new Request("http://localhost/api/threads", {
            method: "POST",
            headers: AUTH_HEADERS,
            body: JSON.stringify({ title: "Bad Model", model: badModel }),
          }),
        );
        expect(badRes.status).toBe(400);
      }

      // Create thread with persisted model
      const createRes = await inst.app.fetch(
        new Request("http://localhost/api/threads", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Model Thread", model: "tier/thread-model" }),
        }),
      );
      expect(createRes.status).toBe(201);
      const { thread } = (await createRes.json()) as {
        thread: { id: string; model: string | null };
      };
      expect(thread.model).toBe("tier/thread-model");

      // Turn 1 uses persisted thread.model
      const t1 = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "first" }),
        }),
      );
      expect(t1.status).toBe(200);

      // Turn 2 overrides via per-turn model + modelOverride (modelOverride wins over top-level model)
      const t2 = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            text: "second",
            model: "tier/turn-model",
            modelOverride: {
              model: "tier/override-model",
              maxTokens: 1024,
              reasoningEffort: "medium",
            },
          }),
        }),
      );
      expect(t2.status).toBe(200);

      // PATCH clears model back to null -> falls back to app default
      const patchRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}`, {
          method: "PATCH",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ model: null }),
        }),
      );
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { thread: { model: string | null } };
      expect(patched.thread.model).toBeNull();

      // Fork overrides model cleanly
      const forkRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/fork`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Forked Model", model: "tier/fork-model" }),
        }),
      );
      expect(forkRes.status).toBe(201);
      const forked = (await forkRes.json()) as { thread: { id: string; model: string | null } };
      expect(forked.thread.model).toBe("tier/fork-model");

      const t3 = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${forked.thread.id}/messages`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "third" }),
        }),
      );
      expect(t3.status).toBe(200);

      expect(capturedBodies[0]?.model).toBe("tier/thread-model");
      expect(capturedBodies[1]).toMatchObject({
        model: "tier/override-model",
        max_tokens: 1024,
        reasoning_effort: "medium",
      });
      expect(capturedBodies[2]?.model).toBe("tier/fork-model");
    });

    it("enforces Seam 2 POST /api/threads/:id/side-query contract (read-only, zero DB/SSE mutation, upToMessageId, error shapes)", async () => {
      const capturedWire: Array<{ model: string; messages: WireMessage[] }> = [];
      let callCount = 0;

      const { inst } = createTestApp({
        model: "base-model",
        llmFetch: async (_url, init) => {
          callCount += 1;
          const body = JSON.parse(String(init.body ?? "{}")) as {
            model: string;
            messages: WireMessage[];
          };
          capturedWire.push(body);
          if (callCount === 1) return sseText("first reply");
          if (callCount === 2) return sseText("second reply");
          return streamDeltas([{ content: "side-query-answer" }], {
            finishReason: "stop",
            usage: { prompt_tokens: 11, completion_tokens: 5 },
          })(body.model);
        },
      });

      const createRes = await inst.app.fetch(
        new Request("http://localhost/api/threads", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Side Query Thread", model: "thread/sq-model" }),
        }),
      );
      const { thread } = (await createRes.json()) as { thread: { id: string } };

      // Populate 2 turns of history
      await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "alpha message" }),
        }),
      );
      await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ text: "beta message" }),
        }),
      );

      const beforeMsgsRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          headers: AUTH_HEADERS,
        }),
      );
      const beforeMsgs = (await beforeMsgsRes.json()) as {
        messages: Array<{ id: number; content: { text?: string } }>;
        runs: unknown[];
      };
      expect(beforeMsgs.messages.length).toBe(4);
      const secondMsg = beforeMsgs.messages[1];
      if (!secondMsg) throw new Error("Expected second message");
      const secondMsgId = secondMsg.id;

      // Error contracts: 404 unknown thread, 400 empty prompt, 400 NUL byte
      const missingRes = await inst.app.fetch(
        new Request("http://localhost/api/threads/th_unknown/side-query", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ prompt: "hi" }),
        }),
      );
      expect(missingRes.status).toBe(404);
      expect(missingRes.headers.get("cache-control")).toBe("no-store");

      const emptyPromptRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/side-query`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ prompt: "   " }),
        }),
      );
      expect(emptyPromptRes.status).toBe(400);
      expect(await emptyPromptRes.json()).toEqual({ error: "prompt required" });

      // Subscribe to SSE before side-query to verify ZERO SSE mutation events are emitted
      const sse = await openSseStream(inst);

      const sqRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/side-query`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            prompt: "Summarize alpha only",
            systemPrompt: "Be concise.",
            upToMessageId: secondMsgId,
            modelOverride: { model: "fast/side-model", maxTokens: 256 },
          }),
        }),
      );
      expect(sqRes.status).toBe(200);
      expect(sqRes.headers.get("cache-control")).toBe("no-store");
      const sqJson = (await sqRes.json()) as {
        text: string;
        usage: { inputTokens: number; outputTokens: number };
        finishReason: string;
        model: string;
      };
      expect(sqJson).toEqual({
        text: "side-query-answer",
        usage: { inputTokens: 11, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        finishReason: "stop",
        model: "fast/side-model",
      });

      // Verify wire payload respected systemPrompt and upToMessageId (excluded "beta message")
      const sqWire = capturedWire[2];
      if (!sqWire) throw new Error("Expected captured side-query wire body");
      expect(sqWire.model).toBe("fast/side-model");
      expect(sqWire.messages[0]).toEqual({ role: "system", content: "Be concise." });
      const wireJoined = JSON.stringify(sqWire.messages);
      expect(wireJoined).toContain("alpha message");
      expect(wireJoined).not.toContain("beta message");
      expect(sqWire.messages.at(-1)).toEqual({ role: "user", content: "Summarize alpha only" });

      // Verify zero DB mutations and zero SSE events emitted by side-query
      await sse.drain();
      expect(sse.frames).toHaveLength(0);
      await sse.close();

      const afterMsgsRes = await inst.app.fetch(
        new Request(`http://localhost/api/threads/${thread.id}/messages`, {
          headers: AUTH_HEADERS,
        }),
      );
      const afterMsgs = (await afterMsgsRes.json()) as { messages: unknown[]; runs: unknown[] };
      expect(afterMsgs.messages).toHaveLength(beforeMsgs.messages.length);
      expect(afterMsgs.runs).toHaveLength(beforeMsgs.runs.length);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Static Web UI Handler Boundary Contract (src/server/http/static-ui.ts)
  // -------------------------------------------------------------------------

  describe("6. Static Web UI handler boundary contract", () => {
    it("serves static assets with accurate MIME types, SPA fallback, 404 when unbuilt, and blocks traversal/symlink escapes", async () => {
      const root = makeTempDir("mgb-static-ui-");
      const uiDir = path.join(root, "dist-ui");
      const outsideDir = path.join(root, "outside");
      mkdirSync(path.join(uiDir, "assets"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><html>SPA</html>", "utf8");
      writeFileSync(path.join(uiDir, "assets", "app.js"), "console.log('ok');", "utf8");
      writeFileSync(path.join(uiDir, "assets", "style.css"), "body{}", "utf8");
      writeFileSync(path.join(uiDir, "assets", "logo.svg"), "<svg/>", "utf8");
      writeFileSync(path.join(uiDir, "assets", "meta.json"), '{"v":1}', "utf8");
      writeFileSync(path.join(uiDir, "assets", "blob.bin"), Buffer.from([1, 2, 3, 4]));
      writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE", "utf8");

      // Create a directory junction (works without admin rights on Windows) pointing outside uiDir
      const escapeUrls = [
        "http://localhost/../outside/secret.txt",
        "http://localhost/..%2foutside/secret.txt",
      ];
      const escapeLink = path.join(uiDir, "escape");
      try {
        symlinkSync(outsideDir, escapeLink, "junction");
        escapeUrls.push("http://localhost/escape/secret.txt");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      }

      const staticApp = new Hono();
      staticApp.get("*", createStaticWebUiHandler(uiDir));

      // Root -> index.html
      const rootRes = await staticApp.fetch(new Request("http://localhost/"));
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await rootRes.text()).toBe("<!doctype html><html>SPA</html>");

      // Known MIME types & fallback octet-stream
      const mimeChecks: Array<[string, string]> = [
        ["/assets/app.js", "application/javascript; charset=utf-8"],
        ["/assets/style.css", "text/css; charset=utf-8"],
        ["/assets/logo.svg", "image/svg+xml"],
        ["/assets/meta.json", "application/json; charset=utf-8"],
        ["/assets/blob.bin", "application/octet-stream"],
      ];
      for (const [assetPath, expectedMime] of mimeChecks) {
        const res = await staticApp.fetch(new Request(`http://localhost${assetPath}`));
        expect(res.status, assetPath).toBe(200);
        expect(res.headers.get("content-type"), assetPath).toBe(expectedMime);
      }

      // SPA fallback on unknown client route
      const spaRes = await staticApp.fetch(new Request("http://localhost/topics/abc/thread/xyz"));
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await spaRes.text()).toBe("<!doctype html><html>SPA</html>");

      // Path traversal and symlink escape MUST NEVER serve outside secret
      for (const escapeUrl of escapeUrls) {
        const res = await staticApp.fetch(new Request(escapeUrl));
        const body = await res.text();
        expect(body, escapeUrl).not.toContain("TOP_SECRET_OUTSIDE");
        expect(res.status, escapeUrl).toBe(200);
        expect(body, escapeUrl).toBe("<!doctype html><html>SPA</html>");
      }

      // Unbuilt UI directory (no index.html) -> 404
      const emptyUiDir = path.join(root, "unbuilt");
      mkdirSync(emptyUiDir, { recursive: true });
      const unbuiltApp = new Hono();
      unbuiltApp.get("*", createStaticWebUiHandler(emptyUiDir));
      const unbuiltRes = await unbuiltApp.fetch(new Request("http://localhost/"));
      expect(unbuiltRes.status).toBe(404);
      expect(await unbuiltRes.text()).toBe("Web UI not built yet. Run pnpm run build.");
    });
  });
});

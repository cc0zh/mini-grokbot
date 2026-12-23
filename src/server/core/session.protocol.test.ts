import { channel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { DecisionCard, Message, Run, SseEvent } from "../../shared/protocol.js";
import { createKernelApp } from "../app.js";
import { type KernelDb, openKernelDb } from "../db.js";
import {
  createCompletionEncoder,
  sseText,
  sseTools,
  type WireMessage,
} from "../http/openai-stream-fixture.js";
import {
  createDeterministicGate,
  createFaultInjector,
  createInterleavingScheduler,
  createSeededRng,
  exploreBoundedModel,
  flushMicrotasks,
  resolveFormalBounds,
  runPropertyTraces,
} from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { testRoutes as createCoreRoutes } from "../routes-fixture.js";
import { computeWorkspaceTreeSha256, rewindWorkspace, rmSafeSync } from "../workspace.js";
import { CoreSessionEngine, findSafeCompactionCutoff } from "./session.js";
import { createToolRegistry, type KernelToolDefinition } from "./tools.js";

const TERMINAL_RUN_STATUSES = new Set<Run["status"]>(["completed", "failed", "canceled"]);

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function createAbortAwareStream(
  signal: AbortSignal | undefined,
  driver: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const onAbort = () => {
        if (closed) return;
        closed = true;
        try {
          controller.error(signal?.reason ?? new Error("aborted"));
        } catch {
          // already closed/errored
        }
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const wrapped: ReadableStreamDefaultController<Uint8Array> = {
        get desiredSize() {
          return controller.desiredSize;
        },
        enqueue(chunk) {
          if (closed) return;
          controller.enqueue(chunk);
        },
        close() {
          if (closed) return;
          closed = true;
          signal?.removeEventListener("abort", onAbort);
          controller.close();
        },
        error(err) {
          if (closed) return;
          closed = true;
          signal?.removeEventListener("abort", onAbort);
          controller.error(err);
        },
      };

      void Promise.resolve(driver(wrapped)).catch((err) => {
        wrapped.error(err);
      });
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

function makeProtocolTools(opts?: {
  readonly onToolRun?: (name: string, args: Record<string, unknown>) => Promise<void> | void;
}): readonly KernelToolDefinition[] {
  let decisionSeq = 0;
  return [
    {
      declaration: {
        name: "echo_probe",
        description: "Deterministic non-mutating probe tool.",
        mutates: false,
        parameters: {
          type: "object",
          properties: { tag: { type: "string" } },
        },
      },
      async execute(args) {
        await opts?.onToolRun?.("echo_probe", args);
        return { content: `probe:${String(args.tag ?? "ok")}`, isError: false };
      },
    },
    {
      declaration: {
        name: "ask_gate",
        description: "Pauses the run with a universal DecisionCard.",
        mutates: false,
        parameters: {
          type: "object",
          properties: { prompt: { type: "string" } },
        },
      },
      async execute(args, ctx) {
        await opts?.onToolRun?.("ask_gate", args);
        decisionSeq += 1;
        const card: DecisionCard = {
          id: `dec_proto_${decisionSeq}`,
          title: String(args.prompt ?? "Confirm action"),
          blocks: [{ kind: "markdown", text: "Protocol confirmation gate" }],
          options: [
            { id: "approve", label: "Approve", tone: "primary" },
            { id: "reject", label: "Reject", tone: "danger" },
          ],
          status: "pending",
          meta: { kind: "protocol_gate", seq: decisionSeq },
        };
        ctx.onDecisionRequested?.(card);
        return {
          content: JSON.stringify({ waitingDecision: true, decisionId: card.id }),
          isError: false,
          decisionCard: card,
        };
      },
      canResolveDecision(meta) {
        return meta?.kind === "protocol_gate";
      },
      async resolveDecision(ctx) {
        if (ctx.optionId === "reject") {
          return { kind: "settled", decisionStatus: "canceled" };
        }
        return {
          kind: "continue_turn",
          decisionStatus: "resolved",
          inputText: `Gate approved (${ctx.optionId ?? "approve"})`,
        };
      },
    },
    {
      declaration: {
        name: "fail_tool",
        description: "Tool that throws an unhandled error for fault injection.",
        mutates: false,
        parameters: { type: "object", properties: {} },
      },
      async execute() {
        throw new Error("simulated_tool_crash");
      },
    },
  ];
}

function assertToolPairingOnMessages(
  messages: readonly Pick<Message, "role" | "content">[],
): string | null {
  if (messages[0]?.role === "tool") {
    return "retained tail starts with orphaned tool message";
  }
  const openCalls = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant") {
      if (openCalls.size > 0) {
        return `unmatched tool calls [${[...openCalls].join(",")}] before assistant#${i}`;
      }
      for (const p of m.content.parts ?? []) {
        if (p.type === "tool_call") openCalls.add(p.call.id);
      }
    } else if (m.role === "tool") {
      const part = (m.content.parts ?? []).find((p) => p.type === "tool_result");
      if (part?.type !== "tool_result") {
        return `tool message at index ${i} missing tool_result part`;
      }
      if (!openCalls.has(part.toolCallId)) {
        return `orphaned tool_result(${part.toolCallId}) at index ${i}`;
      }
      openCalls.delete(part.toolCallId);
    } else if (openCalls.size > 0) {
      return `unmatched tool calls [${[...openCalls].join(",")}] before ${m.role}#${i}`;
    }
  }
  if (openCalls.size > 0) {
    return `dangling assistant tool calls [${[...openCalls].join(",")}] at end of message list`;
  }
  return null;
}

function assertWireToolPairing(messages: readonly WireMessage[]): string | null {
  let pendingIds = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant") {
      if (pendingIds.size > 0) return `wire assistant#${i} appeared with unresolved tool_calls`;
      const calls = (m.tool_calls ?? []) as Array<{ id?: string }>;
      pendingIds = new Set(calls.map((c) => c.id ?? "").filter(Boolean));
    } else if (m.role === "tool") {
      const id = (m as unknown as { tool_call_id?: string }).tool_call_id ?? "";
      if (!pendingIds.has(id)) return `wire tool#${i} (${id}) has no matching preceding tool_call`;
      pendingIds.delete(id);
    } else if (pendingIds.size > 0) {
      return `wire ${m.role}#${i} interrupted pending tool_calls`;
    }
  }
  return pendingIds.size > 0 ? "wire history ends with unresolved tool_calls" : null;
}

describe("Core Protocol #1: Session Lifecycle (BMC, Compaction Pairing & Side-Query Isolation)", () => {
  it("BMC verifies run terminal uniqueness, frozen systemPromptHash, decision coherence, and zero leaked timers", async () => {
    const ws = makeTempDir("mgb-proto-bmc-");
    type BmcAction =
      | "turn_reply"
      | "turn_tool_ok"
      | "turn_decision"
      | "resolve_decision"
      | "turn_abort"
      | "turn_error"
      | "mutate_context";

    interface BmcState {
      readonly db: KernelDb;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      readonly engine: CoreSessionEngine;
      readonly routes: Hono;
      readonly threadId: string;
      readonly observedTerminalStatuses: Map<string, Run["status"]>;
      readonly systemPromptHashes: Set<string>;
      contextVersion: number;
      nextMode: "reply" | "tool_ok" | "decision" | "error";
    }

    const res = await exploreBoundedModel<BmcState, BmcAction>({
      name: "session-lifecycle-bmc",
      replayFromInitial: true,
      initialState() {
        const clock = createDeterministicVirtualClock(10_000, 1_760_000_000_000);
        const db = openKernelDb(":memory:", { clock });
        const threadId = "th_bmc";
        db.upsertTopic({ id: "top_bmc", title: "BMC", workspacePath: ws });
        db.upsertThread({ id: threadId, topicId: "top_bmc", title: "BMC Thread" });

        const stateBox: { ref: BmcState | null } = { ref: null };
        const toolRegistry = createToolRegistry(makeProtocolTools());
        let stepCount = 0;

        const engine = new CoreSessionEngine({
          db,
          baseUrl: "https://mock.invalid/v1",
          apiKey: "k",
          model: "proto-model",
          clock,
          retryRandom: () => 0.5,
          maxRetries: 0,
          toolRegistry,
          contextContributors: [
            {
              id: "rules",
              readSystemFragment() {
                const ver = stateBox.ref?.contextVersion ?? 1;
                return { content: `Rule v${ver}`, fingerprint: `fp-v${ver}` };
              },
              formatChangedNotice: () => "[Notice: rules updated]",
            },
          ],
          llmFetch: async (_url, init) => {
            const mode = stateBox.ref?.nextMode ?? "reply";
            if (init.signal?.aborted) throw new Error("aborted");
            const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
            const msgs = body.messages ?? [];
            const lastRole = msgs[msgs.length - 1]?.role;
            stepCount += 1;

            if (mode === "error") {
              return new Response("bad request", { status: 400 });
            }
            if (mode === "tool_ok" && lastRole !== "tool") {
              return sseTools([{ name: "echo_probe", args: { tag: `s${stepCount}` } }]);
            }
            if (mode === "decision" && lastRole !== "tool") {
              return sseTools([{ name: "ask_gate", args: { prompt: `Approve #${stepCount}` } }]);
            }
            return sseText(`ok-${stepCount}`);
          },
        });

        const routes = new Hono();
        routes.route(
          "/api",
          createCoreRoutes({
            db,
            engine,
            clock,
            defaultWorkspacePath: ws,
            protectedThreadIds: [],
            listeners: new Set(),
            emit() {},
            canContinueTurn: true,
            registerThreadAbort() {},
            unregisterThreadAbort() {},
            abortThreadRuns: () => 0,
            trackInFlight: (p) => p,
            resolveDecision: (ctx) => toolRegistry.resolveDecision(ctx),
          }),
        );

        const state: BmcState = {
          db,
          clock,
          engine,
          routes,
          threadId,
          observedTerminalStatuses: new Map(),
          systemPromptHashes: new Set(),
          contextVersion: 1,
          nextMode: "reply",
        };
        stateBox.ref = state;
        return state;
      },
      teardown(s) {
        s.db.close();
      },
      stateKey(s) {
        const runs = s.db.listRunsForThread(s.threadId);
        const lastStatus = runs[runs.length - 1]?.status ?? "none";
        const pendingDecs = s.db.listPendingDecisions(s.clock.nowMs()).length;
        return `${lastStatus}|pending=${pendingDecs}|ctx=${s.contextVersion}|hashes=${s.systemPromptHashes.size}`;
      },
      actions(s) {
        const pending = s.db.listPendingDecisions(s.clock.nowMs());
        if (pending.length > 0) {
          return ["resolve_decision", "mutate_context"];
        }
        return [
          "turn_reply",
          "turn_tool_ok",
          "turn_decision",
          "turn_abort",
          "turn_error",
          "mutate_context",
        ];
      },
      async apply(s, action) {
        s.clock.advanceByMs(10);
        if (action === "mutate_context") {
          s.contextVersion += 1;
          return s;
        }
        if (action === "resolve_decision") {
          const pending = s.db.listPendingDecisions(s.clock.nowMs());
          const target = pending[0];
          if (target) {
            s.nextMode = "reply";
            const resp = await s.routes.request(`/api/decisions/${target.id}/resolve`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ optionId: "approve" }),
            });
            expect(resp.status).toBe(200);
            // Let background continuation turn finish inside threadMutex
            await s.engine.runWithThreadLock(s.threadId, async () => {});
          }
          return s;
        }
        if (action === "turn_abort") {
          const ac = new AbortController();
          ac.abort(new Error("user_abort"));
          s.nextMode = "reply";
          const res = await s.engine.runTurn({
            threadId: s.threadId,
            workspacePath: ws,
            inputText: "abort me",
            signal: ac.signal,
          });
          s.systemPromptHashes.add(res.systemPromptHash);
          return s;
        }
        s.nextMode =
          action === "turn_tool_ok"
            ? "tool_ok"
            : action === "turn_decision"
              ? "decision"
              : action === "turn_error"
                ? "error"
                : "reply";
        const res = await s.engine.runTurn({
          threadId: s.threadId,
          workspacePath: ws,
          inputText: `run:${action}`,
        });
        s.systemPromptHashes.add(res.systemPromptHash);
        return s;
      },
      invariants: [
        {
          name: "unique_terminal_run_state",
          check(s) {
            for (const run of s.db.listRunsForThread(s.threadId)) {
              const prev = s.observedTerminalStatuses.get(run.id);
              if (prev && prev !== run.status) {
                return `run ${run.id} mutated terminal status ${prev} -> ${run.status}`;
              }
              if (TERMINAL_RUN_STATUSES.has(run.status)) {
                if (run.finishedAt === null || run.finishedAt < run.startedAt) {
                  return `terminal run ${run.id} has invalid finishedAt=${run.finishedAt}`;
                }
                s.observedTerminalStatuses.set(run.id, run.status);
              }
            }
            return true;
          },
        },
        {
          name: "frozen_system_prompt_hash_immutable",
          check(s) {
            if (s.systemPromptHashes.size > 1) {
              return `systemPromptHash drifted across turns: ${[...s.systemPromptHashes].join(", ")}`;
            }
            return true;
          },
        },
        {
          name: "decision_and_active_run_coherence",
          check(s) {
            if (s.engine.hasActiveRun(s.threadId)) {
              return "engine still holds activeRuns entry after turn settled";
            }
            for (const run of s.db.listRunsForThread(s.threadId)) {
              if (run.status === "waiting_decision") {
                const dec = run.decision ? s.db.getDecision(run.decision.id) : null;
                if (dec?.status !== "pending") {
                  return `waiting_decision run ${run.id} lacks pending decision record`;
                }
              }
            }
            return true;
          },
        },
        {
          name: "zero_leaked_virtual_timers",
          check(s) {
            const pending = s.clock.pendingDelays();
            return pending.length === 0 ? true : `leaked timers: [${pending.join(", ")}]`;
          },
        },
      ],
      liveness: [
        {
          name: "quiescent_thread_has_no_running_orphan",
          check(s) {
            const active = s.db.getActiveRunForThread(s.threadId);
            return active === null || active.status === "waiting_decision";
          },
        },
      ],
      bounds: { maxDepth: 3, maxStates: 24 },
      fullBounds: { maxDepth: 4, maxStates: 60 },
    });

    expect(res.statesExplored).toBeGreaterThanOrEqual(6);
    expect(res.transitionsExplored).toBeGreaterThanOrEqual(10);
  });

  it("property traces verify atomic assistant(tool_calls)+tool pairing across compaction and overflow", async () => {
    const ws = makeTempDir("mgb-proto-compact-");
    type HistAction = "plain_turn" | "single_tool" | "multi_tool" | "overflow_turn";

    interface CompactState {
      readonly db: KernelDb;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      readonly engine: CoreSessionEngine;
      readonly threadId: string;
      readonly wireSnapshots: WireMessage[][];
      nextAction: HistAction;
      callSeq: number;
    }

    const bounds = resolveFormalBounds({ runs: 10, maxSteps: 10 }, { runs: 35, maxSteps: 16 });
    const result = await runPropertyTraces<CompactState, HistAction>({
      name: "compaction-atomic-pairing",
      baseSeed: 202601,
      bounds,
      setup() {
        const clock = createDeterministicVirtualClock(1_000, 1_760_100_000_000);
        const db = openKernelDb(":memory:", { clock });
        const threadId = "th_compact";
        db.upsertThread({ id: threadId, title: "Compaction Protocol" });

        const wireSnapshots: WireMessage[][] = [];
        const box: { ref: CompactState | null } = { ref: null };
        let overflowPending = false;
        const toolRegistry = createToolRegistry(makeProtocolTools());

        const engine = new CoreSessionEngine({
          db,
          baseUrl: "https://mock.invalid/v1",
          apiKey: "k",
          model: "compact-model",
          clock,
          maxRetries: 1,
          retryRandom: () => 0.5,
          compactCharThreshold: 600,
          toolRegistry,
          llmFetch: async (_url, init) => {
            const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
            const wire = body.messages ?? [];
            wireSnapshots.push(wire);
            const st = box.ref;
            if (!st) return sseText("fallback");

            if (st.nextAction === "overflow_turn" && !overflowPending) {
              overflowPending = true;
              return new Response("context_length_exceeded", { status: 400 });
            }
            overflowPending = false;

            const lastRole = wire[wire.length - 1]?.role;
            if (st.nextAction === "single_tool" && lastRole !== "tool") {
              st.callSeq += 1;
              return sseTools([{ name: "echo_probe", args: { tag: `p${st.callSeq}`.repeat(18) } }]);
            }
            if (st.nextAction === "multi_tool" && lastRole !== "tool") {
              st.callSeq += 1;
              return sseTools([
                { name: "echo_probe", args: { tag: `a${st.callSeq}`.repeat(12) } },
                { name: "echo_probe", args: { tag: `b${st.callSeq}`.repeat(12) } },
              ]);
            }
            return sseText(`reply-${st.callSeq}-${"x".repeat(90)}`);
          },
        });

        const state: CompactState = {
          db,
          clock,
          engine,
          threadId,
          wireSnapshots,
          nextAction: "plain_turn",
          callSeq: 0,
        };
        box.ref = state;
        return state;
      },
      teardown(s) {
        s.db.close();
      },
      actions: () => ["plain_turn", "single_tool", "multi_tool", "overflow_turn"],
      async apply(s, action) {
        s.nextAction = action;
        s.clock.advanceByMs(100);
        await s.engine.runTurn({
          threadId: s.threadId,
          workspacePath: ws,
          inputText: `msg-${action}-${"y".repeat(80)}`,
        });
        return s;
      },
      invariants: [
        {
          name: "retained_tail_preserves_tool_pairing",
          check(s) {
            const thread = s.db.getThread(s.threadId);
            const active = s.db.listActiveMessages(s.threadId, {
              afterId: thread?.compactedBeforeId ?? 0,
            });
            const err = assertToolPairingOnMessages(active);
            return err ?? true;
          },
        },
        {
          name: "findSafeCompactionCutoff_never_splits_tool_group",
          check(s) {
            const all = s.db.listActiveMessages(s.threadId);
            for (let target = 0; target <= all.length; target += 1) {
              const cutoff = findSafeCompactionCutoff(all, target);
              const tailErr = assertToolPairingOnMessages(all.slice(cutoff));
              if (tailErr) return `cutoff=${cutoff} (target=${target}) tail: ${tailErr}`;
              const prefixErr = assertToolPairingOnMessages(all.slice(0, cutoff));
              if (prefixErr) return `cutoff=${cutoff} (target=${target}) prefix: ${prefixErr}`;
            }
            return true;
          },
        },
        {
          name: "wire_messages_preserve_openai_tool_pairing",
          check(s) {
            const lastWire = s.wireSnapshots[s.wireSnapshots.length - 1];
            if (!lastWire) return true;
            const err = assertWireToolPairing(lastWire);
            return err ?? true;
          },
        },
      ],
    });

    expect(result.runsExecuted).toBe(bounds.runs);
  });

  it("interleaves lock-free invokeLlmSideQuery with an active turn with zero deadlock and zero DB mutation", async () => {
    const ws = makeTempDir("mgb-proto-side-");
    const clock = createDeterministicVirtualClock(5_000, 1_760_200_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "top_sq", title: "SQ", workspacePath: ws });
    db.upsertThread({ id: "th_sq", topicId: "top_sq", title: "Side Query Thread" });
    const seedMsg = db.appendMessage({
      threadId: "th_sq",
      role: "user",
      content: { text: "seeded history" },
    });

    const scheduler = createInterleavingScheduler({ rng: createSeededRng(17) });
    let sideAttempts = 0;

    const engine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "sq-model",
      clock,
      retryBaseMs: 200,
      retryRandom: () => 0.5,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
        const last = body.messages?.[body.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        if (text.startsWith("SIDE:")) {
          const attempt = ++sideAttempts;
          await scheduler.pause(`side:${attempt}`);
          if (attempt === 1) {
            return new Response("upstream 503", { status: 503 });
          }
          return sseText(`side-answer-${attempt}`);
        }
        await scheduler.pause("main:stream");
        return sseText("main-done");
      },
    });

    const mainPromise = engine.runTurn({
      threadId: "th_sq",
      workspacePath: ws,
      inputText: "MAIN:long-turn",
    });
    await scheduler.waitFor("main:stream");
    expect(engine.hasActiveRun("th_sq")).toBe(true);

    const runsBeforeSide = db.listRunsForThread("th_sq").length;
    const msgsBeforeSide = db.listAllMessages("th_sq").length;

    // Fire two concurrent side queries while main turn holds threadMutex
    const side1 = engine.invokeLlmSideQuery({
      threadId: "th_sq",
      upToMessageId: seedMsg.id,
      prompt: "SIDE:with-retry",
    });
    const side2 = engine.invokeLlmSideQuery({
      threadId: "th_sq",
      prompt: "SIDE:fast",
    });

    await scheduler.waitFor("side:1");
    await scheduler.waitFor("side:2");

    // Release side:2 first (completes immediately), then side:1 (hits 503 -> sleeps on virtual clock)
    await scheduler.step("side:2");
    await expect(side2).resolves.toMatchObject({ text: "side-answer-2" });

    await scheduler.step("side:1");
    await flushMicrotasks();
    expect(clock.nextDelayMs()).toBeLessThan(Infinity);
    clock.advanceByMs(clock.nextDelayMs());
    await scheduler.waitFor("side:3");
    await scheduler.step("side:3");
    await expect(side1).resolves.toMatchObject({ text: "side-answer-3" });

    // Main turn is STILL parked, and side queries caused ZERO DB mutations
    expect(engine.hasActiveRun("th_sq")).toBe(true);
    expect(db.listRunsForThread("th_sq")).toHaveLength(runsBeforeSide);
    expect(db.listAllMessages("th_sq")).toHaveLength(msgsBeforeSide);

    // Finish main turn
    await scheduler.step("main:stream");
    const mainRes = await mainPromise;
    expect(mainRes.run.status).toBe("completed");
    expect(mainRes.replyText).toBe("main-done");
    expect(engine.hasActiveRun("th_sq")).toBe(false);
    expect(clock.pendingDelays()).toEqual([]);
  });
});

describe("Core Protocol #4: Message Delivery, Fork & Rewind (Interleaving & Tree/FTS5 Invariants)", () => {
  it("interleaves rapid in-flight injectMessage with completion and abort without leaks or reordering", async () => {
    const ws = makeTempDir("mgb-proto-inject-");
    const clock = createDeterministicVirtualClock(1_000, 1_760_300_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.upsertThread({ id: "th_inj", title: "Inject Race" });
    const scheduler = createInterleavingScheduler({ rng: createSeededRng(31) });
    const seenUserSequence: string[][] = [];
    let callIdx = 0;

    const engine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "inj-model",
      clock,
      llmFetch: async (_url, init) => {
        callIdx += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
        const users = (body.messages ?? [])
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : ""));
        seenUserSequence.push(users);
        await scheduler.pause(`llm:${callIdx}`);
        if (init.signal?.aborted) throw new Error("aborted");
        return sseText(`reply-${callIdx}`);
      },
    });

    // 1. Rapid inject during active turn -> drained in strict FIFO order before run exits
    const turn1 = engine.runTurn({
      threadId: "th_inj",
      workspacePath: ws,
      inputText: "initial-prompt",
    });
    await scheduler.waitFor("llm:1");
    expect(engine.injectMessage("th_inj", "steer-1")).toBe(true);
    expect(engine.injectMessage("th_inj", "steer-2")).toBe(true);
    expect(engine.injectMessage("th_inj", "   ")).toBe(false);

    await scheduler.step("llm:1");
    // Draining steer-1 + steer-2 triggers a 2nd LLM turn on the SAME run
    await scheduler.waitFor("llm:2");
    expect(seenUserSequence[1]).toEqual(["initial-prompt", "steer-1", "steer-2"]);
    await scheduler.step("llm:2");

    const r1 = await turn1;
    expect(r1.run.status).toBe("completed");
    expect(r1.llmTurnCount).toBe(2);
    expect(engine.injectMessage("th_inj", "after-complete")).toBe(false);

    // 2. Inject racing with abort: aborted run must purge injected queue so next run never sees stale messages
    const ac = new AbortController();
    const turn2 = engine.runTurn({
      threadId: "th_inj",
      workspacePath: ws,
      inputText: "will-abort",
      signal: ac.signal,
    });
    await scheduler.waitFor("llm:3");
    expect(engine.injectMessage("th_inj", "stale-steer-on-aborted-run")).toBe(true);
    ac.abort(new Error("user_cancelled"));
    await scheduler.step("llm:3");

    const r2 = await turn2;
    expect(r2.run.status).toBe("canceled");
    expect(engine.injectMessage("th_inj", "post-abort")).toBe(false);

    // 3. Fresh turn after abort must NOT see stale-steer-on-aborted-run
    const turn3 = engine.runTurn({
      threadId: "th_inj",
      workspacePath: ws,
      inputText: "fresh-turn",
    });
    await scheduler.waitFor("llm:4");
    await scheduler.step("llm:4");
    const r3 = await turn3;
    expect(r3.run.status).toBe("completed");
    expect(seenUserSequence[3]).not.toContain("stale-steer-on-aborted-run");
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("isolates concurrent writes between source and forked threads while tightening policy", async () => {
    const ws = makeTempDir("mgb-proto-fork-");
    const clock = createDeterministicVirtualClock(2_000, 1_760_400_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "top_fk", title: "Fork", workspacePath: ws });
    db.upsertThread({
      id: "th_src",
      topicId: "top_fk",
      title: "Source",
      defaultPolicy: { readOnly: false, maxTurns: 6, writableGlobs: ["src/**"] },
    });
    const m1 = db.appendMessage({ threadId: "th_src", role: "user", content: { text: "step-1" } });
    db.appendMessage({ threadId: "th_src", role: "assistant", content: { text: "ans-1" } });
    db.appendMessage({ threadId: "th_src", role: "user", content: { text: "step-2" } });

    const scheduler = createInterleavingScheduler({ rng: createSeededRng(77) });
    const engine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "fork-model",
      clock,
      llmFetch: async (_url, init) => {
        const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
        const last = body.messages?.[body.messages.length - 1];
        const tag = typeof last?.content === "string" ? last.content : "unknown";
        await scheduler.pause(`fork-llm:${tag}`);
        return sseText(`echo:${tag}`);
      },
    });

    const app = new Hono();
    app.route(
      "/api",
      createCoreRoutes({
        db,
        engine,
        clock,
        defaultWorkspacePath: ws,
        protectedThreadIds: [],
        listeners: new Set(),
        emit() {},
        canContinueTurn: true,
        registerThreadAbort() {},
        unregisterThreadAbort() {},
        abortThreadRuns: () => 0,
        trackInFlight: (p) => p,
        resolveDecision: async () => ({ kind: "settled", decisionStatus: "resolved" }),
      }),
    );

    const forkRes = await app.request("/api/threads/th_src/fork", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Forked Branch",
        fromMessageId: m1.id,
        defaultPolicy: { readOnly: true, maxTurns: 100, writableGlobs: ["**"] },
      }),
    });
    expect(forkRes.status).toBe(201);
    const { thread: forked } = (await forkRes.json()) as {
      thread: { id: string; defaultPolicy: { readOnly?: boolean; maxTurns?: number } };
    };
    expect(forked.defaultPolicy.readOnly).toBe(true);
    expect(forked.defaultPolicy.maxTurns).toBe(6);
    expect(db.listActiveMessages(forked.id).map((m) => m.content.text)).toEqual(["step-1"]);

    // Interleave concurrent turns on source and fork (independent threadMutex keys)
    const pSrc = engine.runTurn({ threadId: "th_src", workspacePath: ws, inputText: "SRC_WRITE" });
    const pFork = engine.runTurn({
      threadId: forked.id,
      workspacePath: ws,
      inputText: "FORK_WRITE",
    });
    await scheduler.waitForCount(2);

    // Step in reverse order to prove no deadlock or cross-contamination
    await scheduler.step(/^fork-llm:FORK_WRITE/);
    await scheduler.step(/^fork-llm:SRC_WRITE/);
    const [rSrc, rFork] = await Promise.all([pSrc, pFork]);

    expect(rSrc.run.status).toBe("completed");
    expect(rFork.run.status).toBe("completed");

    const srcTexts = db.listActiveMessages("th_src").map((m) => m.content.text ?? "");
    const forkTexts = db.listActiveMessages(forked.id).map((m) => m.content.text ?? "");
    expect(srcTexts.some((t) => t.startsWith("SRC_WRITE"))).toBe(true);
    expect(srcTexts.some((t) => t.includes("FORK_WRITE"))).toBe(false);
    expect(forkTexts.some((t) => t.startsWith("FORK_WRITE"))).toBe(true);
    expect(forkTexts.some((t) => t.includes("SRC_WRITE"))).toBe(false);
    expect(forkTexts).not.toContain("step-2");
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("property traces verify rewind (files_only vs files_and_context) preserves Git tree-hash and FTS5 invariants", async () => {
    type RewindAction =
      | { readonly kind: "write_turn"; readonly seq: number }
      | {
          readonly kind: "rewind";
          readonly mode: "files_only" | "files_and_context";
          readonly targetIdx: number;
        };

    interface CheckpointRecord {
      readonly messageId: number;
      readonly checkpointRef: string;
      readonly treeDigest: string;
      readonly fileContent: string;
      readonly token: string;
    }

    interface RewindState {
      readonly ws: string;
      readonly db: KernelDb;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      readonly engine: CoreSessionEngine;
      readonly threadId: string;
      readonly checkpoints: CheckpointRecord[];
      readonly rewoundTokens: Set<string>;
      readonly activeTokens: Set<string>;
      seq: number;
    }

    const bounds = resolveFormalBounds({ runs: 3, maxSteps: 6 }, { runs: 8, maxSteps: 8 });
    const res = await runPropertyTraces<RewindState, RewindAction>({
      name: "rewind-git-fts5-protocol",
      baseSeed: 9001,
      bounds,
      setup() {
        const ws = mkdtempSync(path.join(os.tmpdir(), "mgb-proto-rw-"));
        const clock = createDeterministicVirtualClock(1_000, 1_760_500_000_000);
        const db = openKernelDb(":memory:", { clock });
        const threadId = "th_rw";
        db.upsertTopic({ id: "top_rw", title: "RW", workspacePath: ws });
        db.upsertThread({ id: threadId, topicId: "top_rw", title: "RW Thread" });
        writeFileSync(path.join(ws, "state.txt"), "init-0\n", "utf8");

        const engine = new CoreSessionEngine({
          db,
          baseUrl: "https://mock.invalid/v1",
          apiKey: "k",
          model: "rw-model",
          clock,
          llmFetch: async () => sseText("noted"),
        });

        return {
          ws,
          db,
          clock,
          engine,
          threadId,
          checkpoints: [],
          rewoundTokens: new Set(),
          activeTokens: new Set(),
          seq: 0,
        };
      },
      teardown(s) {
        s.db.close();
        rmSafeSync(s.ws, true);
      },
      nextAction(s, rng) {
        if (s.checkpoints.length === 0 || rng.bool(0.6)) {
          s.seq += 1;
          return { kind: "write_turn", seq: s.seq };
        }
        const targetIdx = rng.int(0, s.checkpoints.length - 1);
        const mode = rng.bool(0.5) ? "files_and_context" : "files_only";
        return { kind: "rewind", mode, targetIdx };
      },
      async apply(s, action) {
        s.clock.advanceByMs(250);
        if (action.kind === "write_turn") {
          const preDigest = await computeWorkspaceTreeSha256(s.ws);
          const preContent = readFileSync(path.join(s.ws, "state.txt"), "utf8");
          const token = `tok_unique_${action.seq}_${s.clock.nowMs()}`;
          await s.engine.runTurn({
            threadId: s.threadId,
            workspacePath: s.ws,
            inputText: `update ${token}`,
            takeCheckpoint: true,
          });
          const msgs = s.db.listActiveMessages(s.threadId);
          const userMsg = [...msgs].reverse().find((m) => m.role === "user" && m.checkpointRef);
          expect(userMsg?.checkpointRef).toBeTruthy();
          if (userMsg?.checkpointRef) {
            s.checkpoints.push({
              messageId: userMsg.id,
              checkpointRef: userMsg.checkpointRef,
              treeDigest: preDigest,
              fileContent: preContent,
              token,
            });
            s.activeTokens.add(token);
          }
          // Mutate workspace AFTER checkpoint was taken
          writeFileSync(path.join(s.ws, "state.txt"), `version-${action.seq}\n`, "utf8");
          return s;
        }

        const target = s.checkpoints[action.targetIdx];
        if (!target) return s;
        const out = await rewindWorkspace({
          workspacePath: s.ws,
          threadId: s.threadId,
          targetCheckpointRef: target.checkpointRef,
          mode: action.mode,
          db: s.db,
          fromMessageId: target.messageId,
          clock: s.clock,
        });
        expect(out.preRewindRef).toContain(`pre-rewind-${s.clock.nowMs()}-`);

        // Verify workspace digest restored identically to target checkpoint
        const restoredDigest = await computeWorkspaceTreeSha256(s.ws);
        expect(restoredDigest).toBe(target.treeDigest);
        expect(readFileSync(path.join(s.ws, "state.txt"), "utf8")).toBe(target.fileContent);

        if (action.mode === "files_and_context") {
          const removed = s.checkpoints.splice(action.targetIdx);
          for (const cp of removed) {
            s.activeTokens.delete(cp.token);
            s.rewoundTokens.add(cp.token);
          }
        }
        return s;
      },
      invariants: [
        {
          name: "fts5_excludes_rewound_and_keeps_active",
          check(s) {
            for (const tok of s.rewoundTokens) {
              const hits = s.db.searchMessages(tok, { threadId: s.threadId });
              if (hits.length > 0) {
                return `rewound token "${tok}" leaked into FTS5 search results`;
              }
            }
            for (const tok of s.activeTokens) {
              const hits = s.db.searchMessages(tok, { threadId: s.threadId });
              if (hits.length === 0) {
                return `active token "${tok}" missing from FTS5 search results`;
              }
            }
            return true;
          },
        },
        {
          name: "rewound_messages_have_timestamps_and_not_in_active",
          check(s) {
            const activeIds = new Set(s.db.listActiveMessages(s.threadId).map((m) => m.id));
            for (const msg of s.db.listAllMessages(s.threadId)) {
              if (msg.rewoundAt !== null && activeIds.has(msg.id)) {
                return `rewound message #${msg.id} appeared in listActiveMessages`;
              }
            }
            return true;
          },
        },
      ],
    });

    expect(res.runsExecuted).toBe(bounds.runs);
  });
});

describe("Core Protocol #5: Interrupts, Cancel & Retry (Fault Injection + Virtual Clock)", () => {
  it("handles mid-stream EOF reset, watchdog keepalive reset + timeout, backoff abort, and tool faults deterministically", async () => {
    const ws = makeTempDir("mgb-proto-faults-");
    const clock = createDeterministicVirtualClock(10_000, 1_760_600_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.upsertThread({ id: "th_flt", title: "Fault Injection" });
    const events: SseEvent[] = [];
    const encoder = createCompletionEncoder("flt-model");

    // 1. Mid-stream TCP EOF -> run.delta.reset -> clean retry via virtual clock (zero real sleeps)
    let eofAttempts = 0;
    const eofEngine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "flt-model",
      clock,
      retryBaseMs: 400,
      maxRetries: 2,
      retryRandom: () => 0.5,
      onEvent: (e) => events.push(e),
      llmFetch: async (_url, init) => {
        eofAttempts += 1;
        if (eofAttempts === 1) {
          return createAbortAwareStream(init.signal ?? undefined, (c) => {
            c.enqueue(encoder({ role: "assistant" }));
            c.enqueue(encoder({ content: "STALE_PARTIAL_" }));
            c.error(new Error("unexpected EOF mid-stream"));
          });
        }
        return sseText("CLEAN_FINAL_TEXT");
      },
    });

    const eofPromise = eofEngine.runTurn({
      threadId: "th_flt",
      workspacePath: ws,
      inputText: "trigger eof",
    });
    await flushMicrotasks(16);
    // Backoff timer (400ms * 1.0 = 400ms) is queued on virtual clock
    expect(clock.nextDelayMs()).toBe(400);
    clock.advanceByMs(400);
    const eofRes = await eofPromise;

    expect(eofRes.run.status).toBe("completed");
    expect(eofRes.replyText).toBe("CLEAN_FINAL_TEXT");
    expect(eofAttempts).toBe(2);
    const resetIdx = events.findIndex((e) => e.type === "run.delta.reset");
    expect(resetIdx).toBeGreaterThan(-1);
    const deltasAfterReset = events
      .slice(resetIdx + 1)
      .filter((e): e is Extract<SseEvent, { type: "run.delta" }> => e.type === "run.delta")
      .map((e) => e.text)
      .join("");
    expect(deltasAfterReset).toBe("CLEAN_FINAL_TEXT");
    expect(deltasAfterReset).not.toContain("STALE_PARTIAL_");
    expect(clock.pendingDelays()).toEqual([]);

    // 2. Watchdog resets on SSE keepalive comments, then fires deterministically on stall
    const keepaliveGate = createDeterministicGate<void>();
    const wdEngine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "wd-model",
      clock,
      idleTimeoutMs: 5_000,
      maxRetries: 0,
      llmFetch: async (_url, init) =>
        createAbortAwareStream(init.signal ?? undefined, async (c) => {
          await keepaliveGate.wait();
          c.enqueue(new TextEncoder().encode(": keepalive\n\n"));
          // Stall indefinitely until watchdog aborts init.signal
        }),
    });

    const wdPromise = wdEngine.runTurn({
      threadId: "th_flt",
      workspacePath: ws,
      inputText: "stall after keepalive",
    });
    await keepaliveGate.arrived;
    // Advance 4000ms (< 5000ms) -> still alive
    clock.advanceByMs(4_000);
    await flushMicrotasks();
    expect(wdEngine.hasActiveRun("th_flt")).toBe(true);

    // Deliver keepalive -> watchdog resets to full 5000ms
    keepaliveGate.resolve();
    await flushMicrotasks(16);
    clock.advanceByMs(4_000);
    await flushMicrotasks();
    expect(wdEngine.hasActiveRun("th_flt")).toBe(true);

    // Advance remaining 1000ms -> watchdog fires!
    clock.advanceByMs(1_000);
    const wdRes = await wdPromise;
    expect(wdRes.run.status).toBe("failed");
    expect(wdRes.failureCode).toBe("timeout");
    expect(wdRes.livenessReason).toBe("watchdog_idle_model");
    expect(clock.pendingDelays()).toEqual([]);

    // 3. Caller abort during retry backoff cancels immediately with zero leaked timers
    const abortCtrl = new AbortController();
    const backoffEngine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "backoff-model",
      clock,
      retryBaseMs: 2_000,
      maxRetries: 2,
      retryRandom: () => 0.5,
      llmFetch: async () => new Response("503 unavailable", { status: 503 }),
    });
    const backoffPromise = backoffEngine.runTurn({
      threadId: "th_flt",
      workspacePath: ws,
      inputText: "abort during sleep",
      signal: abortCtrl.signal,
    });
    await flushMicrotasks(16);
    expect(clock.nextDelayMs()).toBe(2_000);
    abortCtrl.abort(new Error("user_stop"));
    const backoffRes = await backoffPromise;
    expect(backoffRes.run.status).toBe("canceled");
    expect(backoffRes.failureCode).toBe("aborted");
    expect(clock.pendingDelays()).toEqual([]);

    // 4. FaultInjector on tool execution records error cleanly and converges
    const faults = createFaultInjector({
      rules: [
        {
          point: "tool.echo_probe",
          onHit: 1,
          action: { kind: "throw", error: new Error("injected_io_fault") },
        },
      ],
    });
    const toolReg = createToolRegistry(
      makeProtocolTools({
        async onToolRun(name) {
          await faults.checkpoint(`tool.${name}`);
        },
      }),
    );
    let toolTurn = 0;
    const toolEvents: SseEvent[] = [];
    const toolFaultEngine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "tool-fault-model",
      clock,
      toolRegistry: toolReg,
      onEvent: (e) => toolEvents.push(e),
      llmFetch: async () => {
        toolTurn += 1;
        if (toolTurn === 1) return sseTools([{ name: "echo_probe", args: { tag: "f1" } }]);
        return sseText("recovered-after-tool-fault");
      },
    });
    const tfRes = await toolFaultEngine.runTurn({
      threadId: "th_flt",
      workspacePath: ws,
      inputText: "run flaky tool",
    });
    expect(tfRes.run.status).toBe("completed");
    expect(tfRes.replyText).toBe("recovered-after-tool-fault");
    expect(faults.hitCount("tool.echo_probe")).toBe(1);
    expect(assertToolPairingOnMessages(db.listActiveMessages("th_flt"))).toBeNull();
    const startedTools = toolEvents.filter(
      (e) => e.type === "run.tool" && e.phase === "started",
    ).length;
    const finishedTools = toolEvents.filter(
      (e) => e.type === "run.tool" && e.phase === "finished",
    ).length;
    expect(startedTools).toBe(1);
    expect(finishedTools).toBe(1);

    // 5. Unexpected runtime throw inside runTurn lifecycle hook settles run as failed (never orphan running)
    const hookThrowEngine = new CoreSessionEngine({
      db,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "hook-throw-model",
      clock,
      llmFetch: async () => sseText("unreachable"),
    });
    const hookThrowRes = await hookThrowEngine.runTurn({
      threadId: "th_flt",
      workspacePath: ws,
      inputText: "trigger hook crash",
      lifecycleHooks: [
        {
          beforeLlmStep() {
            throw new Error("unexpected_hook_boom");
          },
        },
      ],
    });
    expect(hookThrowRes.run.status).toBe("failed");
    expect(hookThrowRes.failureCode).toBe("error");
    expect(hookThrowRes.run.error).toContain("unexpected_hook_boom");
    expect(db.getRun(hookThrowRes.run.id)?.status).toBe("failed");
    expect(hookThrowEngine.hasActiveRun("th_flt")).toBe(false);
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("property traces verify safety and liveness across randomized fault scenarios under virtual clock", async () => {
    const ws = makeTempDir("mgb-proto-fault-prop-");
    type FaultScenario =
      | "ok"
      | "pre_byte_503_recover"
      | "pre_byte_503_exhaust"
      | "mid_stream_eof_recover"
      | "watchdog_timeout"
      | "policy_timeout"
      | "abort_in_backoff"
      | "tool_crash_recover"
      | "decision_pause";

    interface FaultSimState {
      readonly db: KernelDb;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      readonly engine: CoreSessionEngine;
      readonly threadId: string;
      readonly events: SseEvent[];
      scenario: FaultScenario;
      attemptInTurn: number;
      lastRunStatus: Run["status"] | null;
    }

    const bounds = resolveFormalBounds({ runs: 10, maxSteps: 6 }, { runs: 35, maxSteps: 10 });
    const res = await runPropertyTraces<FaultSimState, FaultScenario>({
      name: "interrupt-retry-fault-traces",
      baseSeed: 7777,
      bounds,
      setup() {
        const clock = createDeterministicVirtualClock(5_000, 1_760_700_000_000);
        const db = openKernelDb(":memory:", { clock });
        const threadId = "th_fsim";
        db.upsertThread({ id: threadId, title: "Fault Sim" });
        const events: SseEvent[] = [];
        const encoder = createCompletionEncoder("fsim-model");
        const toolRegistry = createToolRegistry(makeProtocolTools());
        const box: { ref: FaultSimState | null } = { ref: null };

        const engine = new CoreSessionEngine({
          db,
          baseUrl: "https://mock.invalid/v1",
          apiKey: "k",
          model: "fsim-model",
          clock,
          idleTimeoutMs: 1_000,
          retryBaseMs: 200,
          maxRetries: 2,
          retryRandom: () => 0.5,
          toolRegistry,
          onEvent: (e) => events.push(e),
          llmFetch: async (_url, init) => {
            const st = box.ref;
            if (!st) return sseText("fallback");
            st.attemptInTurn += 1;
            const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
            const lastRole = body.messages?.[body.messages.length - 1]?.role;

            switch (st.scenario) {
              case "ok":
                return sseText("ok");
              case "pre_byte_503_recover":
                if (st.attemptInTurn === 1) return new Response("503", { status: 503 });
                return sseText("recovered-503");
              case "pre_byte_503_exhaust":
                return new Response("503", { status: 503 });
              case "mid_stream_eof_recover":
                if (st.attemptInTurn === 1) {
                  return createAbortAwareStream(init.signal ?? undefined, (c) => {
                    c.enqueue(encoder({ role: "assistant" }));
                    c.enqueue(encoder({ content: "CORRUPT_FRAGMENT_" }));
                    c.error(new Error("unexpected EOF"));
                  });
                }
                return sseText("CLEAN_RETRY_OK");
              case "watchdog_timeout":
              case "policy_timeout":
                return createAbortAwareStream(init.signal ?? undefined, () => {
                  // Never emit bytes; wait for virtual clock timeout abort
                });
              case "abort_in_backoff":
                return new Response("429 rate limited", { status: 429 });
              case "tool_crash_recover":
                if (lastRole !== "tool") return sseTools([{ name: "fail_tool", args: {} }]);
                return sseText("tool-error-handled");
              case "decision_pause":
                if (lastRole !== "tool")
                  return sseTools([{ name: "ask_gate", args: { prompt: "p" } }]);
                return sseText("done");
            }
          },
        });

        const state: FaultSimState = {
          db,
          clock,
          engine,
          threadId,
          events,
          scenario: "ok",
          attemptInTurn: 0,
          lastRunStatus: null,
        };
        box.ref = state;
        return state;
      },
      teardown(s) {
        s.db.close();
      },
      actions: () => [
        "ok",
        "pre_byte_503_recover",
        "pre_byte_503_exhaust",
        "mid_stream_eof_recover",
        "watchdog_timeout",
        "policy_timeout",
        "abort_in_backoff",
        "tool_crash_recover",
        "decision_pause",
      ],
      async apply(s, scenario) {
        s.scenario = scenario;
        s.attemptInTurn = 0;
        const ac = new AbortController();
        let settled = false;
        const turnPromise = s.engine
          .runTurn({
            threadId: s.threadId,
            workspacePath: ws,
            inputText: `scenario:${scenario}`,
            ...(scenario === "policy_timeout" ? { policy: { timeoutMs: 400 } } : {}),
            signal: ac.signal,
          })
          .finally(() => {
            settled = true;
          });

        // Drive virtual clock deterministically until the turn converges (bounded steps)
        for (let tick = 0; tick < 20 && !settled; tick += 1) {
          await flushMicrotasks(16);
          if (settled) break;
          if (scenario === "abort_in_backoff" && s.clock.nextDelayMs() < Infinity) {
            ac.abort(new Error("cancel_in_backoff"));
            continue;
          }
          const nextMs = s.clock.nextDelayMs();
          if (nextMs < Infinity) {
            s.clock.advanceByMs(nextMs);
          }
        }

        const out = await turnPromise;
        s.lastRunStatus = out.run.status;
        return s;
      },
      invariants: [
        {
          name: "valid_settled_status",
          check(s) {
            if (s.lastRunStatus === null) return true;
            return s.lastRunStatus !== "running"
              ? true
              : "run remained in running status after runTurn returned";
          },
        },
        {
          name: "no_corrupt_partial_fragment_persisted",
          check(s) {
            for (const m of s.db.listAllMessages(s.threadId)) {
              if ((m.content.text ?? "").includes("CORRUPT_FRAGMENT_")) {
                return `corrupt pre-EOF fragment leaked into persisted message #${m.id}`;
              }
            }
            return true;
          },
        },
        {
          name: "no_active_run_or_timer_leak",
          check(s) {
            if (s.engine.hasActiveRun(s.threadId)) return "active run leaked";
            const pending = s.clock.pendingDelays();
            return pending.length === 0 ? true : `leaked timers: [${pending.join(", ")}]`;
          },
        },
      ],
      liveness: [
        {
          name: "all_runs_converged",
          check(s) {
            return s.db.listRunsForThread(s.threadId).every((r) => r.status !== "running");
          },
        },
      ],
    });

    expect(res.runsExecuted).toBe(bounds.runs);
  });
});

describe("Core Protocol #6: Crash Recovery & Resume (Disk SQLite Restart)", () => {
  it("recovers running orphans, preserves pending DecisionCards across restart, and resumes post-tool crashes", async () => {
    const tmp = makeTempDir("mgb-proto-crash-");
    const dbPath = path.join(tmp, "kernel.sqlite");
    const clock = createDeterministicVirtualClock(1_000, 1_760_800_000_000);

    // Phase 1: create 3 crash states on disk SQLite
    {
      const db1 = openKernelDb(dbPath, { clock });
      try {
        db1.upsertTopic({ id: "top_cr", title: "Crash", workspacePath: tmp });
        db1.upsertThread({ id: "th_orphan", topicId: "top_cr", title: "Orphan" });
        db1.upsertThread({ id: "th_dec", topicId: "top_cr", title: "Decision" });
        db1.upsertThread({ id: "th_post_tool", topicId: "top_cr", title: "Post Tool" });

        // (a) Mid-turn running orphan
        db1.insertRun({
          id: "run_orphan_1",
          threadId: "th_orphan",
          status: "running",
          policy: {},
          decision: null,
          usage: null,
          error: null,
          startedAt: clock.nowMs(),
          finishedAt: null,
        });
        db1.appendMessage({
          threadId: "th_orphan",
          runId: "run_orphan_1",
          role: "user",
          content: { text: "interrupted mid-turn" },
        });

        // (b) Pending DecisionCard via real CoreSessionEngine
        const reg1 = createToolRegistry(makeProtocolTools());
        const eng1 = new CoreSessionEngine({
          db: db1,
          baseUrl: "https://mock.invalid/v1",
          apiKey: "k",
          model: "cr-model",
          clock,
          toolRegistry: reg1,
          llmFetch: async () => sseTools([{ name: "ask_gate", args: { prompt: "Deploy?" } }]),
        });
        const decTurn = await eng1.runTurn({
          threadId: "th_dec",
          workspacePath: tmp,
          inputText: "deploy now",
        });
        expect(decTurn.run.status).toBe("waiting_decision");

        // (c) Post-tool-call crash before final assistant reply
        db1.insertRun({
          id: "run_post_tool_1",
          threadId: "th_post_tool",
          status: "running",
          policy: {},
          decision: null,
          usage: null,
          error: null,
          startedAt: clock.nowMs(),
          finishedAt: null,
        });
        db1.appendMessage({
          threadId: "th_post_tool",
          runId: "run_post_tool_1",
          role: "user",
          content: { text: "run tool then crash" },
        });
        db1.appendMessage({
          threadId: "th_post_tool",
          runId: "run_post_tool_1",
          role: "assistant",
          content: {
            text: "",
            parts: [{ type: "tool_call", call: { id: "c1", name: "echo_probe", arguments: {} } }],
          },
        });
        db1.appendMessage({
          threadId: "th_post_tool",
          runId: "run_post_tool_1",
          role: "tool",
          content: {
            parts: [
              {
                type: "tool_result",
                toolCallId: "c1",
                name: "echo_probe",
                content: "probe:ok",
                isError: false,
              },
            ],
          },
        });
      } finally {
        db1.close();
      }
    }

    // Phase 2: Reopen disk DB + fresh engine + fresh routes
    clock.advanceByMs(60_000);
    const db2 = openKernelDb(dbPath, { clock });
    onTestFinished(() => db2.close());

    const recovered = db2.recoverOrphanRuns(clock.nowMs());
    expect(recovered).toBe(2);

    // Safety: orphans marked failed with deterministic timestamp; waiting_decision untouched
    const orphanRun = db2.getRun("run_orphan_1");
    expect(orphanRun?.status).toBe("failed");
    expect(orphanRun?.error).toBe("interrupted_by_restart");
    expect(orphanRun?.finishedAt).toBe(clock.nowMs());

    const postToolRun = db2.getRun("run_post_tool_1");
    expect(postToolRun?.status).toBe("failed");
    expect(postToolRun?.error).toBe("interrupted_by_restart");

    const pendingAfterRestart = db2.listPendingDecisions(clock.nowMs());
    expect(pendingAfterRestart).toHaveLength(1);
    const dec = pendingAfterRestart[0];
    expect(dec?.status).toBe("pending");
    expect(dec?.runId ? db2.getRun(dec.runId)?.status : null).toBe("waiting_decision");

    // Liveness: pending decision resolves and continues cleanly after restart
    const reg2 = createToolRegistry(makeProtocolTools());
    const eng2 = new CoreSessionEngine({
      db: db2,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "cr-model",
      clock,
      toolRegistry: reg2,
      llmFetch: async () => sseText("resumed-after-crash"),
    });
    const app2 = new Hono();
    app2.route(
      "/api",
      createCoreRoutes({
        db: db2,
        engine: eng2,
        clock,
        defaultWorkspacePath: tmp,
        protectedThreadIds: [],
        listeners: new Set(),
        emit() {},
        canContinueTurn: true,
        registerThreadAbort() {},
        unregisterThreadAbort() {},
        abortThreadRuns: () => 0,
        trackInFlight: (p) => p,
        resolveDecision: (ctx) => reg2.resolveDecision(ctx),
      }),
    );

    const resolveRes = await app2.request(`/api/decisions/${dec?.id}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ optionId: "approve" }),
    });
    expect(resolveRes.status).toBe(200);
    await eng2.runWithThreadLock("th_dec", async () => {});

    expect(db2.listPendingDecisions(clock.nowMs())).toHaveLength(0);
    expect(db2.getDecision(dec?.id ?? "")?.status).toBe("resolved");
    const decRuns = db2.listRunsForThread("th_dec");
    expect(decRuns.some((r) => r.status === "completed")).toBe(true);

    // Post-tool crashed thread resumes cleanly with intact tool history
    const resumedPostTool = await eng2.runTurn({
      threadId: "th_post_tool",
      workspacePath: tmp,
      inputText: "continue after restart",
    });
    expect(resumedPostTool.run.status).toBe("completed");
    expect(resumedPostTool.replyText).toBe("resumed-after-crash");
    expect(assertToolPairingOnMessages(db2.listActiveMessages("th_post_tool"))).toBeNull();
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("property traces verify crash/restart recovery invariants across randomized disk SQLite lifecycles", async () => {
    type CrashAction =
      | "turn_ok"
      | "pause_decision"
      | "inject_orphan"
      | "crash_restart"
      | "resolve_pending";

    interface CrashTraceState {
      readonly tmp: string;
      readonly dbPath: string;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      readonly threadId: string;
      db: KernelDb;
      engine: CoreSessionEngine;
      toolRegistry: ReturnType<typeof createToolRegistry>;
      orphanSeq: number;
      nextMode: "ok" | "decision";
    }

    const buildRuntime = (
      dbPath: string,
      clock: ReturnType<typeof createDeterministicVirtualClock>,
      getMode: () => "ok" | "decision",
    ) => {
      const db = openKernelDb(dbPath, { clock });
      const toolRegistry = createToolRegistry(makeProtocolTools());
      const engine = new CoreSessionEngine({
        db,
        baseUrl: "https://mock.invalid/v1",
        apiKey: "k",
        model: "cr-trace",
        clock,
        toolRegistry,
        llmFetch: async (_url, init) => {
          const body = JSON.parse(String(init.body ?? "{}")) as { messages?: WireMessage[] };
          const lastRole = body.messages?.[body.messages.length - 1]?.role;
          if (getMode() === "decision" && lastRole !== "tool") {
            return sseTools([{ name: "ask_gate", args: { prompt: "confirm" } }]);
          }
          return sseText("recovered-ok");
        },
      });
      return { db, engine, toolRegistry };
    };

    const bounds = resolveFormalBounds({ runs: 4, maxSteps: 6 }, { runs: 12, maxSteps: 10 });
    const res = await runPropertyTraces<CrashTraceState, CrashAction>({
      name: "disk-crash-recovery-traces",
      baseSeed: 4242,
      bounds,
      setup() {
        const tmp = mkdtempSync(path.join(os.tmpdir(), "mgb-proto-crtrace-"));
        const dbPath = path.join(tmp, "state.sqlite");
        const clock = createDeterministicVirtualClock(2_000, 1_760_900_000_000);
        const box: { ref: CrashTraceState | null } = { ref: null };
        const rt = buildRuntime(dbPath, clock, () => box.ref?.nextMode ?? "ok");
        rt.db.upsertTopic({ id: "top_ct", title: "CT", workspacePath: tmp });
        rt.db.upsertThread({ id: "th_ct", topicId: "top_ct", title: "CT" });
        const state: CrashTraceState = {
          tmp,
          dbPath,
          clock,
          threadId: "th_ct",
          ...rt,
          orphanSeq: 0,
          nextMode: "ok",
        };
        box.ref = state;
        return state;
      },
      teardown(s) {
        s.db.close();
        rmSafeSync(s.tmp, true);
      },
      actions(s) {
        const pending = s.db.listPendingDecisions(s.clock.nowMs());
        const opts: CrashAction[] = ["turn_ok", "inject_orphan", "crash_restart"];
        if (pending.length === 0) opts.push("pause_decision");
        else opts.push("resolve_pending");
        return opts;
      },
      async apply(s, action) {
        s.clock.advanceByMs(500);
        if (action === "turn_ok") {
          s.nextMode = "ok";
          await s.engine.runTurn({ threadId: s.threadId, workspacePath: s.tmp, inputText: "ping" });
        } else if (action === "pause_decision") {
          s.nextMode = "decision";
          await s.engine.runTurn({ threadId: s.threadId, workspacePath: s.tmp, inputText: "gate" });
        } else if (action === "inject_orphan") {
          s.orphanSeq += 1;
          s.db.insertRun({
            id: `run_orph_${s.orphanSeq}`,
            threadId: s.threadId,
            status: "running",
            policy: {},
            decision: null,
            usage: null,
            error: null,
            startedAt: s.clock.nowMs(),
            finishedAt: null,
          });
        } else if (action === "crash_restart") {
          s.db.close();
          const rt = buildRuntime(s.dbPath, s.clock, () => s.nextMode);
          s.db = rt.db;
          s.engine = rt.engine;
          s.toolRegistry = rt.toolRegistry;
          s.db.recoverOrphanRuns(s.clock.nowMs());
        } else if (action === "resolve_pending") {
          const pending = s.db.listPendingDecisions(s.clock.nowMs());
          const dec = pending[0];
          if (dec) {
            const run = dec.runId ? s.db.getRun(dec.runId) : null;
            const outcome = await s.toolRegistry.resolveDecision({
              decision: dec,
              decisionRecord: dec,
              run,
              optionId: "approve",
              now: s.clock.nowMs(),
            });
            if (outcome.kind !== "conflict") {
              s.db.upsertDecision({
                ...dec,
                status: outcome.decisionStatus,
                resolution: {
                  optionId: "approve",
                  answeredBy: "user",
                  resolvedAt: s.clock.nowMs(),
                },
                updatedAt: s.clock.nowMs(),
              });
              if (run) {
                s.db.updateRun(run.id, { status: "completed", finishedAt: s.clock.nowMs() });
              }
            }
          }
        }
        return s;
      },
      quiesce(s) {
        // Final restart + recovery must leave zero running orphans
        s.db.close();
        const rt = buildRuntime(s.dbPath, s.clock, () => s.nextMode);
        s.db = rt.db;
        s.engine = rt.engine;
        s.toolRegistry = rt.toolRegistry;
        s.db.recoverOrphanRuns(s.clock.nowMs());
        return s;
      },
      invariants: [
        {
          name: "waiting_decisions_always_linked_to_pending_records",
          check(s) {
            for (const run of s.db.listRunsForThread(s.threadId)) {
              if (run.status === "waiting_decision") {
                const dec = run.decision ? s.db.getDecision(run.decision.id) : null;
                if (dec?.status !== "pending") {
                  return `waiting_decision run ${run.id} missing pending decision`;
                }
              }
            }
            return true;
          },
        },
      ],
      liveness: [
        {
          name: "zero_running_orphans_after_final_restart",
          check(s) {
            return s.db.listRunsForThread(s.threadId).every((r) => r.status !== "running");
          },
        },
      ],
    });

    expect(res.runsExecuted).toBe(bounds.runs);
  });
});

describe("Core Protocol #7: Resource Ownership & Reclamation", () => {
  it("reclaims in-flight turns, timers, and DB/app handles cleanly on app.close() under service.created", async () => {
    const tmp = makeTempDir("mgb-proto-reclaim-");
    const clock = createDeterministicVirtualClock(10_000, 1_761_000_000_000);
    const llmGate = createDeterministicGate<void>();

    const created = channel("mini-grokbot.service.created");
    const activeSignals = new Set<AbortSignal>();
    const onCreated = (msg: unknown) => {
      const { signal } = msg as { signal: AbortSignal };
      activeSignals.add(signal);
      signal.addEventListener("abort", () => activeSignals.delete(signal), { once: true });
    };
    created.subscribe(onCreated);
    onTestFinished(() => created.unsubscribe(onCreated));

    const inst = createKernelApp({
      dbPath: path.join(tmp, "reclaim.sqlite"),
      accessToken: "proto-tok",
      defaultWorkspacePath: tmp,
      clock,
      disableScheduleRunner: true,
      llmFetch: async (_url, init) => {
        await llmGate.wait();
        if (init.signal?.aborted) throw new Error("aborted");
        return sseText("never-reached");
      },
    });
    expect(activeSignals.size).toBe(1);

    // Start an HTTP-dispatched turn so createKernelApp tracks its AbortController + inFlightRuns
    const topicRes = await inst.app.request("/api/topics", {
      method: "POST",
      headers: {
        authorization: "Bearer proto-tok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Reclaim", workspacePath: tmp }),
    });
    expect(topicRes.status).toBe(201);
    const { thread } = (await topicRes.json()) as { thread: { id: string } };

    // POST /messages awaits the turn synchronously, so fire without awaiting yet
    const msgPromise = inst.app.request(`/api/threads/${thread.id}/messages`, {
      method: "POST",
      headers: {
        authorization: "Bearer proto-tok",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "parked turn" }),
    });
    await llmGate.arrived;

    // Close app while turn is parked mid-stream -> must abort, drain, close DB, and clear timers
    const closePromise = inst.close();
    llmGate.resolve();
    await closePromise;
    const msgRes = await msgPromise;
    expect(msgRes.status).toBe(200);

    expect(activeSignals.size).toBe(0);
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("constructs ExecutionOutcome accurately for completed, waiting_decision, failed (retryable vs non-retryable), canceled, and stale_run_superseded", async () => {
    const tmp = makeTempDir("mgb-proto-outcome-");
    const clock = createDeterministicVirtualClock(10_000, 1_761_000_000_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    db.upsertThread({ id: "th_out", title: "Outcome Test" });
    const registry = createToolRegistry(makeProtocolTools());

    // 1. completed
    const engOk = new CoreSessionEngine({
      db,
      clock,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "m",
      toolRegistry: registry,
      llmFetch: async () => sseText("all good"),
    });
    const okRes = await engOk.runTurn({
      threadId: "th_out",
      workspacePath: tmp,
      inputText: "hi",
      traceId: "tr_1",
      parentSpanId: "sp_0",
    });
    expect(okRes.outcome.kind).toBe("completed");
    expect(okRes.outcome.replyText).toBe("all good");
    expect(okRes.outcome.evidence.runId).toBe(okRes.run.id);
    expect(okRes.outcome.evidence.threadId).toBe("th_out");
    expect(okRes.outcome.evidence.llmTurnCount).toBe(1);

    // 2. waiting_decision
    const engWait = new CoreSessionEngine({
      db,
      clock,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "m",
      toolRegistry: registry,
      llmFetch: async () => sseTools([{ name: "ask_gate", args: { prompt: "confirm?" } }]),
    });
    const waitRes = await engWait.runTurn({
      threadId: "th_out",
      workspacePath: tmp,
      inputText: "pause",
    });
    expect(waitRes.outcome.kind).toBe("waiting_decision");
    if (waitRes.outcome.kind === "waiting_decision") {
      expect(waitRes.outcome.decisionId).toBe(waitRes.decisionCard?.id);
      expect(waitRes.outcome.decision.id).toBe(waitRes.decisionCard?.id);
    }

    // 3. failed: retryable=true for context_overflow, retryable=false for max_turns
    const engOverflow = new CoreSessionEngine({
      db,
      clock,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "m",
      maxRetries: 0,
      toolRegistry: registry,
      llmFetch: async () => new Response("context_length_exceeded", { status: 400 }),
    });
    const ovRes = await engOverflow.runTurn({
      threadId: "th_out",
      workspacePath: tmp,
      inputText: "too big",
    });
    expect(ovRes.outcome.kind).toBe("failed");
    if (ovRes.outcome.kind === "failed") {
      expect(ovRes.outcome.failureCode).toBe("context_overflow");
      expect(ovRes.outcome.retryable).toBe(true);
    }

    const engMaxTurns = new CoreSessionEngine({
      db,
      clock,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "m",
      toolRegistry: registry,
      llmFetch: async () => sseTools([{ name: "echo_probe", args: { tag: "loop" } }]),
    });
    const maxRes = await engMaxTurns.runTurn({
      threadId: "th_out",
      workspacePath: tmp,
      inputText: "loop",
      policy: { maxTurns: 1 },
    });
    expect(maxRes.outcome.kind).toBe("failed");
    if (maxRes.outcome.kind === "failed") {
      expect(maxRes.outcome.failureCode).toBe("max_turns");
      expect(maxRes.outcome.retryable).toBe(false);
    }

    // 4. canceled via pre-aborted semaphore acquisition
    const preAborted = new AbortController();
    preAborted.abort(new Error("user_canceled"));
    const cancelRes = await engOk.runTurn({
      threadId: "th_out",
      workspacePath: tmp,
      inputText: "aborted",
      signal: preAborted.signal,
    });
    expect(cancelRes.outcome.kind).toBe("canceled");
    if (cancelRes.outcome.kind === "canceled") {
      expect(cancelRes.outcome.reason).toBe("aborted");
    }

    // 5. stale_run_superseded when run is externally terminated before writeback
    const engStale = new CoreSessionEngine({
      db,
      clock,
      baseUrl: "https://mock.invalid/v1",
      apiKey: "k",
      model: "m",
      toolRegistry: registry,
      llmFetch: async () => {
        const active = db.getActiveRunForThread("th_out");
        if (active) {
          db.updateRun(active.id, {
            status: "canceled",
            error: "superseded_externally",
            finishedAt: clock.nowMs(),
          });
        }
        return sseText("late response");
      },
    });
    const staleRes = await engStale.runTurn({
      threadId: "th_out",
      workspacePath: tmp,
      inputText: "stale",
    });
    expect(staleRes.outcome.kind).toBe("canceled");
    if (staleRes.outcome.kind === "canceled") {
      expect(staleRes.outcome.reason).toBe("stale_run_superseded");
    }
  });
});

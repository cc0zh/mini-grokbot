import { channel } from "node:diagnostics_channel";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createKernelApp } from "../app.js";
import { type KernelDb, openKernelDb } from "../db.js";
import { createSnapshot, rewindWorkspace, rmSafeSync } from "../workspace.js";
import {
  createDeterministicGate,
  createFaultInjector,
  createInterleavingScheduler,
  createSeededRng,
  exploreBoundedModel,
  flushMicrotasks,
  hashSeed,
  isFormalFull,
  resolveFormalBounds,
  runPropertyTraces,
  SimulationFailureError,
} from "./sim-harness.js";
import { onTestFinished } from "./test-scope-fixture.js";
import { createDeterministicVirtualClock } from "./virtual-clock.js";

describe("sim-harness: SeededRng", () => {
  it("produces identical sequences for the same seed and diverges for different seeds", () => {
    const a = createSeededRng(42);
    const b = createSeededRng(42);
    const c = createSeededRng(43);

    const seqA = Array.from({ length: 12 }, () => a.next());
    const seqB = Array.from({ length: 12 }, () => b.next());
    const seqC = Array.from({ length: 12 }, () => c.next());

    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqC);
    expect(a.seed).toBe(42);
    expect(hashSeed("protocol-seed")).toBe(hashSeed("protocol-seed"));
    expect(hashSeed("protocol-seed")).not.toBe(hashSeed("other-seed"));
  });

  it("supports int, bool, pick, pickWeighted, shuffle, fork, and nextId deterministically", () => {
    const rng = createSeededRng("deterministic-suite");
    const clone = createSeededRng("deterministic-suite");

    for (let i = 0; i < 30; i++) {
      const v = rng.int(-3, 5);
      expect(v).toBeGreaterThanOrEqual(-3);
      expect(v).toBeLessThanOrEqual(5);
      expect(v).toBe(clone.int(-3, 5));
    }

    expect(rng.bool(0)).toBe(false);
    expect(rng.bool(1)).toBe(true);
    expect(clone.bool(0)).toBe(false);
    expect(clone.bool(1)).toBe(true);

    const items = ["a", "b", "c", "d"] as const;
    expect(rng.shuffle(items)).toEqual(clone.shuffle(items));
    expect(items).toEqual(["a", "b", "c", "d"]);

    const weighted = [
      { value: "rare", weight: 1 },
      { value: "common", weight: 9 },
    ] as const;
    let commonCount = 0;
    for (let i = 0; i < 100; i++) {
      const chosen = rng.pickWeighted(weighted);
      expect(chosen).toBe(clone.pickWeighted(weighted));
      if (chosen === "common") commonCount += 1;
    }
    expect(commonCount).toBeGreaterThan(70);

    const f1 = rng.fork("child-a");
    const f2 = clone.fork("child-a");
    expect(f1.nextId("run")).toBe(f2.nextId("run"));
    expect(f1.nextId("run")).not.toBe(rng.fork("child-b").nextId("run"));
  });
});

describe("sim-harness: DeterministicGate, InterleavingScheduler & FaultInjector", () => {
  it("coordinates rendezvous and idempotent settlement via DeterministicGate", async () => {
    const gate = createDeterministicGate<string>();
    expect(gate.status).toBe("pending");
    expect(gate.settled).toBe(false);
    expect(gate.waiterCount).toBe(0);

    const waiter = gate.wait();
    await gate.arrived;
    expect(gate.waiterCount).toBe(1);

    gate.resolve("ok");
    gate.resolve("ignored");
    gate.reject(new Error("also ignored"));

    await expect(waiter).resolves.toBe("ok");
    expect(gate.status).toBe("resolved");
    expect(gate.settled).toBe(true);
  });

  it("deterministically controls concurrent interleavings and injects faults", async () => {
    const scheduler = createInterleavingScheduler({ rng: createSeededRng(7) });
    const log: string[] = [];

    const taskA = (async () => {
      log.push("A:start");
      await scheduler.pause("A:before-cas");
      log.push("A:cas");
      await scheduler.pause("A:after-cas");
      log.push("A:end");
    })();

    const taskB = (async () => {
      log.push("B:start");
      try {
        await scheduler.pause("B:abort");
        log.push("B:aborted");
      } catch (err) {
        log.push(`B:fault:${err instanceof Error ? err.message : String(err)}`);
      }
    })();

    await scheduler.waitForCount(2);
    expect(scheduler.pending()).toEqual(["A:before-cas", "B:abort"]);

    // Inject fault on B first, then step A to completion
    await scheduler.stepWithFault("B:abort", new Error("injected_network_drop"));
    await expect(scheduler.waitFor("A:before-cas")).resolves.toBe("A:before-cas");
    await scheduler.step("A:before-cas");
    await scheduler.waitFor("A:after-cas");
    const drained = await scheduler.drain();

    await Promise.all([taskA, taskB]);
    expect(drained).toEqual(["A:after-cas"]);
    expect(log).toEqual(["A:start", "B:start", "B:fault:injected_network_drop", "A:cas", "A:end"]);
    expect(scheduler.history).toEqual(["!fault:B:abort", "A:before-cas", "A:after-cas"]);
  });

  it("supports fault injection plans with hit counts and scheduler pauses", async () => {
    const scheduler = createInterleavingScheduler();
    const faults = createFaultInjector({
      scheduler,
      rules: [
        { point: "llm.chunk", onHit: 2, action: "pause" },
        {
          point: /^tool\./,
          onHit: 1,
          action: { kind: "throw", error: () => new Error("boom_tool") },
        },
      ],
    });

    await faults.checkpoint("llm.chunk"); // hit 1: passes immediately
    expect(faults.hitCount("llm.chunk")).toBe(1);

    let chunk2Done = false;
    const paused = faults.checkpoint("llm.chunk").then(() => {
      chunk2Done = true;
    });
    await flushMicrotasks();
    expect(chunk2Done).toBe(false);
    expect(scheduler.pending()).toEqual(["llm.chunk#2"]);

    await scheduler.step("llm.chunk#2");
    await paused;
    expect(chunk2Done).toBe(true);

    await expect(faults.checkpoint("tool.write")).rejects.toThrow("boom_tool");
    await expect(faults.checkpoint("tool.write")).resolves.toBeUndefined();
    expect(faults.hits).toEqual(["llm.chunk#1", "llm.chunk#2", "tool.write#1", "tool.write#2"]);
  });
});

describe("sim-harness: exploreBoundedModel (BMC)", () => {
  type RunState = {
    readonly status: "idle" | "running" | "waiting_decision" | "completed" | "canceled";
    readonly pendingDecision: boolean;
  };
  type RunAction = "start" | "request_decision" | "resolve_decision" | "complete" | "cancel";

  it("explores reachable state space, checks safety + liveness, and respects stateKey deduplication", async () => {
    const res = await exploreBoundedModel<RunState, RunAction>({
      name: "valid-run-fsm",
      initialState: () => ({ status: "idle", pendingDecision: false }),
      stateKey: (s) => `${s.status}:${s.pendingDecision}`,
      actions(s) {
        if (s.status === "idle") return ["start"];
        if (s.status === "running") return ["request_decision", "complete", "cancel"];
        if (s.status === "waiting_decision") return ["resolve_decision", "cancel"];
        return [];
      },
      apply(_s, action) {
        switch (action) {
          case "start":
            return { status: "running", pendingDecision: false };
          case "request_decision":
            return { status: "waiting_decision", pendingDecision: true };
          case "resolve_decision":
            return { status: "running", pendingDecision: false };
          case "complete":
            return { status: "completed", pendingDecision: false };
          case "cancel":
            return { status: "canceled", pendingDecision: false };
        }
      },
      invariants: [
        {
          name: "decision_only_when_waiting",
          check: (s) => s.pendingDecision === (s.status === "waiting_decision"),
        },
      ],
      liveness: [
        {
          name: "terminal_quiescence",
          check: (s) => s.status === "completed" || s.status === "canceled",
        },
      ],
      bounds: { maxDepth: 6, maxStates: 50 },
    });

    expect(res.statesExplored).toBe(5);
    expect(res.quiescentStatesChecked).toBe(2);
    expect(res.truncated).toBe(false);
    expect(res.formalFull).toBe(isFormalFull());
  });

  it("finds shortest counterexample on safety violation in BFS", async () => {
    let caught: unknown;
    try {
      await exploreBoundedModel<{ count: number; poisoned: boolean }, "inc" | "poison" | "noop">({
        name: "poison-model",
        initialState: () => ({ count: 0, poisoned: false }),
        stateKey: (s) => `${s.count}:${s.poisoned}`,
        actions: () => ["noop", "inc", "poison"],
        apply(s, a) {
          if (a === "inc") return { ...s, count: s.count + 1 };
          if (a === "poison") return { ...s, poisoned: s.count >= 2 };
          return s;
        },
        formatState: (s) => JSON.stringify(s),
        invariants: [
          {
            name: "never_poisoned",
            check: (s) => (s.poisoned ? "state became poisoned" : true),
          },
        ],
        bounds: { maxDepth: 5, maxStates: 100 },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SimulationFailureError);
    const failure = caught as SimulationFailureError;
    expect(failure.details.kind).toBe("invariant");
    expect(failure.details.propertyName).toBe("never_poisoned");
    expect(failure.details.trace).toEqual(["inc", "inc", "poison"]);
    expect(failure.details.step).toBe(3);
    expect(failure.message).toContain("poison-model");
    expect(failure.message).toContain("0: inc");
  });

  it("supports replayFromInitial + teardown with real KernelDb and virtual clock", async () => {
    type DbState = {
      readonly db: KernelDb;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
    };
    type DbAction = "upsert_topic" | "advance_1000" | "upsert_thread";

    let created = 0;
    let tornDown = 0;

    const res = await exploreBoundedModel<DbState, DbAction>({
      name: "db-replay-bmc",
      replayFromInitial: true,
      initialState() {
        created += 1;
        const clock = createDeterministicVirtualClock(1000, 1_700_000_000_000);
        const db = openKernelDb(":memory:", { clock });
        return { db, clock };
      },
      teardown(s) {
        tornDown += 1;
        s.db.close();
      },
      stateKey(s) {
        return `${s.db.listTopics().length}:${s.db.listThreads().length}:${s.clock.nowMs()}`;
      },
      actions(s) {
        if (s.db.listTopics().length === 0) return ["upsert_topic", "advance_1000"];
        if (s.db.listThreads().length === 0) return ["upsert_thread"];
        return [];
      },
      apply(s, action) {
        if (action === "advance_1000") {
          s.clock.advanceByMs(1000);
        } else if (action === "upsert_topic") {
          s.db.upsertTopic({ id: "t1", title: "Topic 1", workspacePath: "/ws" });
        } else if (action === "upsert_thread") {
          s.db.upsertThread({ id: "th1", topicId: "t1", title: "Thread 1" });
        }
        return s;
      },
      invariants: [
        {
          name: "deterministic_timestamps",
          check(s) {
            const topic = s.db.getTopic("t1");
            if (topic && topic.createdAt < 1_700_000_000_000) {
              return `unexpected topic createdAt=${topic.createdAt}`;
            }
            const thread = s.db.getThread("th1");
            if (thread && topic && thread.createdAt < topic.createdAt) {
              return "thread timestamp predates topic";
            }
            return true;
          },
        },
      ],
      bounds: { maxDepth: 3, maxStates: 20 },
    });

    expect(res.statesExplored).toBeGreaterThan(2);
    expect(tornDown).toBe(created);
  });
});

describe("sim-harness: runPropertyTraces & FORMAL_FULL bounds", () => {
  it("reports reproducible seed and shrinks failing counterexample traces", async () => {
    let caught: unknown;
    let teardowns = 0;

    try {
      await runPropertyTraces<
        { value: number; flagged: boolean },
        "noop" | "add1" | "add2" | "trip"
      >({
        name: "shrink-demo",
        baseSeed: 999,
        setup: () => ({ value: 0, flagged: false }),
        actions: () => ["noop", "add1", "add2", "trip"],
        apply(s, action) {
          if (action === "add1") return { ...s, value: s.value + 1 };
          if (action === "add2") return { ...s, value: s.value + 2 };
          if (action === "trip") return { ...s, flagged: s.value >= 3 };
          return s;
        },
        teardown() {
          teardowns += 1;
        },
        invariants: [
          {
            name: "not_flagged",
            check: (s) => !s.flagged,
          },
        ],
        bounds: { runs: 10, maxSteps: 20 },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SimulationFailureError);
    const failure = caught as SimulationFailureError;
    expect(failure.details.seed).toBeTypeOf("number");
    expect(failure.details.propertyName).toBe("not_flagged");
    // Minimal sequence to reach value >= 3 and trip is 3 steps (e.g. add2, add1, trip or add2, add2, trip)
    expect(failure.details.trace.length).toBeLessThanOrEqual(3);
    expect(failure.details.trace.at(-1)).toBe("trip");
    expect(failure.message).toContain(`SIM_SEED=${failure.details.seed}`);
    expect(teardowns).toBeGreaterThan(1);

    // Verify SIM_SEED reproduces the exact same seed in a single run
    const prevSimSeed = process.env.SIM_SEED;
    try {
      process.env.SIM_SEED = String(failure.details.seed);
      let repro: unknown;
      try {
        await runPropertyTraces<
          { value: number; flagged: boolean },
          "noop" | "add1" | "add2" | "trip"
        >({
          name: "shrink-demo",
          baseSeed: 1,
          setup: () => ({ value: 0, flagged: false }),
          actions: () => ["noop", "add1", "add2", "trip"],
          apply(s, action) {
            if (action === "add1") return { ...s, value: s.value + 1 };
            if (action === "add2") return { ...s, value: s.value + 2 };
            if (action === "trip") return { ...s, flagged: s.value >= 3 };
            return s;
          },
          invariants: [{ name: "not_flagged", check: (s) => !s.flagged }],
          bounds: { runs: 10, maxSteps: 20 },
        });
      } catch (err) {
        repro = err;
      }
      expect(repro).toBeInstanceOf(SimulationFailureError);
      expect((repro as SimulationFailureError).details.seed).toBe(failure.details.seed);
    } finally {
      if (prevSimSeed === undefined) delete process.env.SIM_SEED;
      else process.env.SIM_SEED = prevSimSeed;
    }
  });

  it("checks liveness after quiescence and scales bounds with FORMAL_FULL", async () => {
    const prevFormal = process.env.FORMAL_FULL;
    try {
      process.env.FORMAL_FULL = "1";
      expect(isFormalFull()).toBe(true);
      expect(resolveFormalBounds(5, 50)).toBe(50);

      const res = await runPropertyTraces<{ pending: number }, "enqueue" | "drain_one">({
        name: "liveness-queue",
        baseSeed: 123,
        setup: () => ({ pending: 0 }),
        actions: (s) => (s.pending > 0 ? ["enqueue", "drain_one"] : ["enqueue"]),
        apply: (s, a) => ({
          pending: a === "enqueue" ? s.pending + 1 : Math.max(0, s.pending - 1),
        }),
        quiesce: () => ({ pending: 0 }),
        invariants: [{ name: "non_negative", check: (s) => s.pending >= 0 }],
        liveness: [{ name: "empty_at_quiescence", check: (s) => s.pending === 0 }],
        bounds: { runs: 2, maxSteps: 5 },
        fullBounds: { runs: 6, maxSteps: 8 },
      });
      expect(res.formalFull).toBe(true);
      expect(res.runsExecuted).toBe(6);
    } finally {
      if (prevFormal === undefined) delete process.env.FORMAL_FULL;
      else process.env.FORMAL_FULL = prevFormal;
    }
  });
});

describe("infra wiring: diagnostics_channel lifecycle & deterministic clock", () => {
  it("publishes service.created and fires abort signal on close for KernelDb and KernelApp", async () => {
    const created = channel("mini-grokbot.service.created");
    const observed: Array<{ label?: string; aborted: boolean; signal: AbortSignal }> = [];
    const listener = (message: unknown) => {
      const msg = message as {
        close: () => void | Promise<void>;
        signal: AbortSignal;
        label?: string;
      };
      const rec = {
        ...(msg.label ? { label: msg.label } : {}),
        aborted: msg.signal.aborted,
        signal: msg.signal,
      };
      msg.signal.addEventListener(
        "abort",
        () => {
          rec.aborted = true;
        },
        { once: true },
      );
      observed.push(rec);
    };

    created.subscribe(listener);
    onTestFinished(() => {
      created.unsubscribe(listener);
    });

    const db = openKernelDb(":memory:");
    expect(observed).toHaveLength(1);
    expect(observed[0]?.label).toBe("KernelDb(:memory:)");
    expect(observed[0]?.aborted).toBe(false);
    db.close();
    db.close(); // idempotent
    expect(observed[0]?.aborted).toBe(true);

    const tmp = mkdtempSync(path.join(os.tmpdir(), "mgb-infra-app-"));
    onTestFinished(() => rmSafeSync(tmp, true));
    const clock = createDeterministicVirtualClock(5_000, 1_750_000_000_000);
    const inst = createKernelApp({
      dbPath: path.join(tmp, "kernel.sqlite"),
      accessToken: "test-token",
      defaultWorkspacePath: tmp,
      clock,
      disableScheduleRunner: true,
    });
    // createKernelApp tracks itself as 1 service (not double-counted with internal db)
    expect(observed).toHaveLength(2);
    expect(observed[1]?.label).toContain("KernelApp(");
    expect(observed[1]?.aborted).toBe(false);

    // Verify clock propagated into inst.db
    const topic = inst.db.upsertTopic({ id: "t_clock", title: "Clock Topic", workspacePath: tmp });
    expect(topic.createdAt).toBe(1_750_000_000_000);
    clock.advanceByMs(2_500);
    const msg = inst.db.appendMessage({
      threadId: inst.db.upsertThread({ id: "th_clock", topicId: "t_clock", title: "Thread" }).id,
      role: "user",
      content: { text: "hello" },
    });
    expect(msg.createdAt).toBe(1_750_000_002_500);

    await inst.close();
    await inst.close(); // idempotent
    expect(observed[1]?.aborted).toBe(true);
  });

  it("uses injected virtual clock in workspace snapshots and rewinds", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "mgb-infra-ws-"));
    onTestFinished(() => rmSafeSync(tmp, true));

    const clock = createDeterministicVirtualClock(1_000, 1_760_000_123_000);
    const db = openKernelDb(":memory:", { clock });
    onTestFinished(() => db.close());

    writeFileSync(path.join(tmp, "note.txt"), "v1\n", "utf8");
    const snap = await createSnapshot(tmp, "th_ws", undefined, "v1 snap", clock);
    expect(snap.ref).toContain("1760000123000-");

    db.upsertThread({ id: "th_ws", title: "WS Thread" });
    const m1 = db.appendMessage({
      threadId: "th_ws",
      role: "user",
      content: { text: "change" },
      checkpointRef: snap.ref,
    });

    writeFileSync(path.join(tmp, "note.txt"), "v2\n", "utf8");
    clock.advanceByMs(4_000);
    const rewound = await rewindWorkspace({
      workspacePath: tmp,
      threadId: "th_ws",
      targetCheckpointRef: snap.ref,
      mode: "files_and_context",
      db,
      fromMessageId: m1.id,
      clock,
    });
    expect(rewound.preRewindRef).toContain("pre-rewind-1760000127000-");
    expect(db.getMessage(m1.id)?.rewoundAt).toBe(1_760_000_127_000);
  });
});

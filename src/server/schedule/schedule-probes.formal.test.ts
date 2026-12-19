import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { modelTransport, sseText } from "../http/openai-stream-fixture.js";
import { createTurnService } from "../http/turn-service-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { SchedulePolicy, type ScheduleProbeFn } from "./schedule-probes.js";
import { createScheduleRunner, getScheduleStore } from "./schedule-runner.js";

function delayedProbe() {
  let resolve!: (value: Record<string, string>) => void;
  const promise = new Promise<Record<string, string>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Event = "A" | "B" | "pause" | "cancelA" | "manual";

function* orders<T>(prefix: T[], remaining: T[], length: number): Generator<T[]> {
  if (prefix.length === length) {
    yield prefix;
    return;
  }
  for (const e of remaining)
    yield* orders(
      [...prefix, e],
      remaining.filter((r) => r !== e),
      length,
    );
}

function pollingModel() {
  const clock = createDeterministicVirtualClock();
  const fx = createTurnService(
    modelTransport(() => sseText("ok")),
    { clock },
  );
  const runner = (externalProbe?: ScheduleProbeFn, signal?: AbortSignal) =>
    createScheduleRunner(
      {
        store: fx.store,
        emitUpdate: fx.events.emitUpdate,
        isClosed: fx.desk.isClosed,
        externalProbe,
      },
      { clock, signal },
    );
  return { clock, fx, runner };
}

// Two polls have read the same due row. Deliver each probe exactly once in
// either order. The user can pause, cancel poll A, or explicitly run once.
async function replay(trace: Event[]) {
  const { clock, fx, runner } = pollingModel();
  try {
    const topic = fx.desk.createTopic({ title: "poll", autoDispatch: false });
    const schedules = getScheduleStore(fx.store);
    const task = schedules.create({
      topicId: topic.id,
      taskPrompt: "inspect",
      kind: "recurring",
      cronExpr: "every:1h",
      nextRunAt: new Date(clock.nowMs()).toISOString(),
    });
    const cancel = new AbortController();
    function poll(signal?: AbortSignal) {
      const response = delayedProbe();
      const done = runner(() => response.promise, signal).runDue();
      return async (source: string) => {
        response.resolve({ source });
        await done;
      };
    }
    const manual = runner();
    const finish = { A: poll(cancel.signal), B: poll() };
    let active = true,
      consumed = false,
      cancelledA = false,
      commits = 0;
    for (const event of trace) {
      clock.advanceByMs(5);
      if (event === "pause") {
        active = false;
        schedules.updateStatus(task.id, "paused");
      } else if (event === "cancelA") {
        cancelledA = true;
        cancel.abort();
      } else if (event === "manual") {
        if (active) {
          commits++;
          consumed = true;
        }
        await manual.runSchedule(task.id, "explicit run");
      } else {
        if (active && !consumed && !(event === "A" && cancelledA)) {
          commits++;
          consumed = true;
        }
        await finish[event](event);
      }
      assert.equal(fx.store.listAttentionItems({ topicId: topic.id }).length, commits);
      const current = schedules.getById(task.id);
      assert.equal(current?.status, active ? "active" : "paused");
      assert.equal(current?.lastRunAt !== null, consumed);
    }
  } catch (cause) {
    throw new Error(`poll A + B → ${trace.join(" → ")}`, { cause });
  } finally {
    fx.close();
  }
}

describe("schedule probe ordering", () => {
  it("commits at most one poll per due slot, and keeps explicit runs independent", async () => {
    const alphabet: Event[] = ["A", "B", "pause", "cancelA", "manual"];
    const bound = process.env.FORMAL_FULL === "1" ? 5 : 3;
    for (let n = 2; n <= bound; n++)
      for (const trace of orders([], alphabet, n))
        if (trace.includes("A") && trace.includes("B")) await replay(trace);
  });

  it("never touches a closed connection after awaiting an external probe", async () => {
    const { fx, runner } = pollingModel();
    const topic = fx.desk.createTopic({ title: "shutdown" });
    const schedules = getScheduleStore(fx.store);
    schedules.create({
      topicId: topic.id,
      taskPrompt: "late",
      kind: "once",
      runAt: "2020-01-01T00:00:00.000Z",
    });
    const response = delayedProbe();
    const poll = runner(() => response.promise).runDue();
    const cursor = fx.events.cursor();
    fx.close();
    response.resolve({ source: "late" });
    await expect(poll).resolves.toBeUndefined();
    expect(fx.events.cursor()).toEqual(cursor);
  });
});

it("keeps the digest independent of probe order, self reports and inferred memory", () => {
  const entries: [string, string][] = [
    [" collision ", "padded"],
    ["collision", "exact"],
    ["probe_Ａ", "fullwidth"],
    ["probe_🚀", "astral"],
    ["probe_z", "z"],
    ["probe_a", "a"],
  ];
  const schedule = {
    topicId: "t",
    workerSessionId: "patrol",
    taskPrompt: "poll",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  const digest = (keys: [string, string][], self: string, noise: boolean, owner = "owner rule") =>
    SchedulePolicy.serializeDigestInput({
      schedule,
      topicTitle: "Ops",
      rules: [
        { source: "owner", summary: owner },
        ...(noise ? [{ source: "compaction", summary: "inferred" }] : []),
      ],
      experiences: [
        { source: "owner", summary: "owner exp" },
        ...(noise ? [{ source: "agent", summary: "ignored agent" }] : []),
      ],
      workers: [
        { id: "patrol", workerState: "done", lastReceipt: { summary: self } },
        { id: "peer", workerState: "done", lastReceipt: { summary: "peer receipt" } },
      ],
      externalDigests: Object.fromEntries(keys),
    });
  const baseline = digest(entries, "self patrol", true);
  expect(baseline).toContain("peer receipt");
  expect(baseline).not.toMatch(/self patrol|ignored agent|inferred/);
  expect(digest(entries, "self patrol", false, "new owner rule")).not.toBe(baseline);
  const bound = process.env.FORMAL_FULL === "1" ? 6 : 4;
  for (const order of orders([], entries.slice(0, bound), bound)) {
    assert.equal(digest([...order, ...entries.slice(bound)], "changed self", false), baseline);
  }
});

it("prioritizes inactive schedules, focus leases and human turns over digest changes", () => {
  expect(SchedulePolicy.parseCadence("every:15m")).toEqual({
    type: "interval",
    intervalMs: 900_000,
  });
  expect(SchedulePolicy.parseCadence("30 9 * * *")).toEqual({ type: "daily", hour: 9, minute: 30 });
  for (const status of ["active", "paused", "completed"] as const)
    for (const focus of [false, true])
      for (const human of [false, true])
        for (const changed of [false, true]) {
          const result = SchedulePolicy.evaluateTick({
            schedule: {
              id: "s",
              topicId: "t",
              workerSessionId: "w",
              kind: "recurring",
              cronExpr: "every:10m",
              status,
              lastDigestHash: "a",
            },
            topic: { id: "t", autoDispatch: true },
            topicWorkers: [{ id: "w", workerState: "done" }],
            digestHash: changed ? "b" : "a",
            nowMs: 50,
            focusLeaseExpiresAtMs: focus ? 51 : 50,
            activeHumanTurnWorkerIds: new Set(human ? ["w"] : []),
          });
          const skip =
            status !== "active"
              ? "schedule_not_active"
              : focus
                ? "focus_lease_active"
                : human
                  ? "worker_human_busy"
                  : null;
          if (skip) expect(result).toMatchObject({ action: "skip", reason: skip });
          else expect(result.action).toBe(changed ? "fire" : "noop");
        }
});

import { expect, it } from "vitest";
import { PtcSubcallScheduler } from "./subcall-scheduler.js";

function latch() {
  let release: () => void = () => {
    throw new Error("Latch not ready");
  };
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

it("preserves the FIFO writer barrier under concurrent reads and a later read", async () => {
  const q = new PtcSubcallScheduler();
  const trace: string[] = [];
  const reads = [latch(), latch()];
  const writer = latch();
  const ready = latch();
  const submit = (
    id: string,
    mode: "parallel" | "sequential" | undefined,
    gate?: ReturnType<typeof latch>,
  ) =>
    q.run(mode, async () => {
      trace.push(`start ${id}`);
      if (id === "write1") ready.release();
      if (gate) await gate.promise;
      trace.push(`end ${id}`);
      return id;
    });
  const calls = [
    submit("read1", "parallel", reads[0]),
    submit("read2", "parallel", reads[1]),
    submit("write1", "sequential", writer),
    submit("read3", "parallel"),
  ];
  const all = Promise.all(calls);
  expect(trace).toEqual(["start read1", "start read2"]);
  reads[1]?.release();
  await calls[1];
  expect(trace).toEqual(["start read1", "start read2", "end read2"]);
  reads[0]?.release();
  await ready.promise;
  expect(trace).toEqual(["start read1", "start read2", "end read2", "end read1", "start write1"]);
  writer.release();
  expect(await all).toEqual(["read1", "read2", "write1", "read3"]);
  await q.drain();
  expect(trace.slice(-3)).toEqual(["end write1", "start read3", "end read3"]);
});

it("defaults to exclusive, caps parallel calls at 16, and drains cancellation without admitting queued work", async () => {
  const q = new PtcSubcallScheduler();
  const gate = latch();
  const active = new Set<number>();
  const first = q.run(undefined, async () => gate.promise);
  const reads = Array.from({ length: 24 }, (_, i) =>
    q.run(
      "parallel",
      (signal) =>
        new Promise<void>((resolve) => {
          active.add(i);
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    ),
  );
  const results = Promise.allSettled(reads);
  expect(active.size).toBe(0);
  gate.release();
  await first;
  expect(active.size).toBe(16);
  q.stop();
  await q.drain();
  const done = await results;
  expect(done.filter((row) => row.status === "rejected")).toHaveLength(8);
  expect(active.size).toBe(16);
  await expect(q.run("parallel", async () => 1)).rejects.toThrow("stopped");
});

it("wakes later reads when a waiting writer is withdrawn", async () => {
  const q = new PtcSubcallScheduler(2);
  const gate = latch();
  const first = q.run("parallel", async () => gate.promise);
  const controller = new AbortController();
  const second = q.run(undefined, async () => 2, controller.signal);
  const third = q.run("parallel", async () => 3);
  controller.abort(new Error("withdrawn"));
  await expect(second).rejects.toThrow("withdrawn");
  expect(await third).toBe(3);
  gate.release();
  await first;
  await q.drain();
});

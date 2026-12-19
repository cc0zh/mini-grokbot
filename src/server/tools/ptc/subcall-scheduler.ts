import { PTC_LIMITS, type PtcMode } from "./contracts.js";

interface Waiting {
  readonly mode: PtcMode;
  readonly controller: AbortController;
  start(): Promise<void>;
  cancel(reason: unknown): void;
}

/** Admit the head only. A waiting writer fences even reads that could start immediately. */
export class PtcSubcallScheduler {
  private readonly queue: Waiting[] = [];
  private readonly active = new Set<Waiting>();
  private readonly waiters = new Set<() => void>();
  private readonly maxConcurrent: number;
  private closed = false;

  constructor(maxConcurrent: number = PTC_LIMITS.maxConcurrentToolCalls) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
      throw new RangeError("Invalid PTC concurrency");
    this.maxConcurrent = maxConcurrent;
  }
  run<T>(
    mode: PtcMode | undefined,
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed || signal?.aborted)
      return Promise.reject(signal?.reason ?? new Error("PTC scheduler stopped"));
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const detach = () => signal?.removeEventListener("abort", abort);
      const abort = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) controller.abort(signal?.reason);
        else {
          this.queue.splice(index, 1);
          entry.cancel(signal?.reason);
          this.pump();
        }
      };
      const entry: Waiting = {
        mode: mode ?? "sequential",
        controller,
        cancel(reason) {
          detach();
          controller.abort(reason);
          reject(reason);
        },
        start: async () => {
          try {
            controller.signal.throwIfAborted();
            resolve(await work(controller.signal));
          } catch (error) {
            reject(error);
          } finally {
            detach();
            this.active.delete(entry);
            this.pump();
          }
        },
      };
      this.queue.push(entry);
      signal?.addEventListener("abort", abort, { once: true });
      this.pump();
    });
  }
  stop(reason: unknown = new Error("PTC program stopped")) {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.queue.splice(0)) item.cancel(reason);
    for (const item of this.active) item.controller.abort(reason);
    this.pump();
  }
  async drain() {
    if (this.active.size || this.queue.length)
      await new Promise<void>((resolve) => this.waiters.add(resolve));
  }
  private pump() {
    if (!this.active.size && !this.queue.length) {
      for (const resolve of this.waiters) resolve();
      this.waiters.clear();
      return;
    }
    if (this.closed || this.active.values().next().value?.mode === "sequential") return;
    while (this.queue.length && this.active.size < this.maxConcurrent) {
      const next = this.queue[0];
      if (!next || (next.mode === "sequential" && this.active.size > 0)) return;
      this.queue.shift();
      this.active.add(next);
      void next.start();
      if (next.mode === "sequential") return;
    }
  }
}

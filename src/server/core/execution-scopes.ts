import { createKeyedAsyncMutex } from "../infra/timers.js";

/** Serialize work by resource and own cancellation for its whole lifetime. */
export class ExecutionScopes {
  private readonly mutex = createKeyedAsyncMutex();
  private readonly active = new Map<string, AbortController>();
  private closed = false;
  constructor(private readonly track: <T>(task: Promise<T>) => Promise<T> = (p) => p) {}
  run<T>(id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.track(
      this.mutex.withLock(id, async () => {
        if (this.closed) throw Error("Execution scope closed");
        const controller = new AbortController();
        this.active.set(id, controller);
        try {
          return await work(controller.signal);
        } finally {
          this.active.delete(id);
        }
      }),
    );
  }
  cancel(id: string, reason: string) {
    this.active.get(id)?.abort(new Error(reason));
  }
  close() {
    this.closed = true;
    for (const id of this.active.keys()) this.cancel(id, "shutdown");
  }
}

export interface UnrefTimer {
  clear(): void;
}

function unrefHandle(handle: unknown): void {
  if (handle && typeof handle === "object" && "unref" in handle) {
    const fn = (handle as { unref?: unknown }).unref;
    if (typeof fn === "function") {
      fn.call(handle);
    }
  }
}

export function startUnrefTimer(callback: () => void, delayMs: number): UnrefTimer {
  // biome-ignore lint/nursery/noJsRestrictedProperties: timers.ts is the canonical timer adapter
  const handle = globalThis.setTimeout(callback, delayMs);
  unrefHandle(handle);
  return {
    clear() {
      globalThis.clearTimeout(handle);
    },
  };
}

function startUnrefInterval(callback: () => void, intervalMs: number): UnrefTimer {
  // biome-ignore lint/nursery/noJsRestrictedProperties: timers.ts is the canonical interval adapter
  const handle = globalThis.setInterval(callback, intervalMs);
  unrefHandle(handle);
  return {
    clear() {
      globalThis.clearInterval(handle);
    },
  };
}

/** Deadlines use monotonic time. Persisted timestamps use the wall clock. */
export interface Clock {
  nowMs(): number;
  nowPerfMs(): number;
  timer(callback: () => void, delayMs: number): UnrefTimer;
  interval(callback: () => void, intervalMs: number): UnrefTimer;
  /** Resolves false if the caller cancels before the delay expires. */
  sleep(ms: number, signal: AbortSignal): Promise<boolean>;
}

export function createClock(source: Omit<Clock, "sleep">): Clock {
  return {
    ...source,
    sleep(ms, signal) {
      if (signal.aborted || ms <= 0) return Promise.resolve(!signal.aborted);
      return new Promise<boolean>((resolve) => {
        const abort = () => {
          timer.clear();
          resolve(false);
        };
        const timer = source.timer(() => {
          signal.removeEventListener("abort", abort);
          resolve(true);
        }, ms);
        signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}

export const systemClock = createClock({
  nowMs: Date.now,
  nowPerfMs: () => performance.now(),
  timer: startUnrefTimer,
  interval: startUnrefInterval,
});

interface KeyedAsyncMutex {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

export function createKeyedAsyncMutex(): KeyedAsyncMutex {
  const chains = new Map<string, Promise<void>>();
  return {
    async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = chains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = prev.then(() => gate);
      chains.set(key, next);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (chains.get(key) === next) chains.delete(key);
      }
    },
  };
}

export function forwardAbortSignals(...signals: (AbortSignal | undefined)[]): {
  readonly signal: AbortSignal;
  release(): void;
} {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  const release = () => {
    for (const fn of cleanups) fn();
    cleanups.length = 0;
  };
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      release();
      controller.abort(sig.reason);
      return { signal: controller.signal, release: () => {} };
    }
    const onAbort = () => {
      release();
      controller.abort(sig.reason);
    };
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }
  return { signal: controller.signal, release };
}

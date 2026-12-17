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
  const handle = globalThis.setTimeout(callback, delayMs);
  unrefHandle(handle);
  return {
    clear() {
      globalThis.clearTimeout(handle);
    },
  };
}

export function startUnrefInterval(callback: () => void, intervalMs: number): UnrefTimer {
  const handle = globalThis.setInterval(callback, intervalMs);
  unrefHandle(handle);
  return {
    clear() {
      globalThis.clearInterval(handle);
    },
  };
}

export interface KeyedAsyncMutex {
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

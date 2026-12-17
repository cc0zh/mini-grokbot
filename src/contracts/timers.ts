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

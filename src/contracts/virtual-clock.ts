interface ScheduledVirtualTimer {
  readonly id: number;
  readonly callback: (...args: unknown[]) => void;
  readonly args: readonly unknown[];
  readonly delayMs: number;
  readonly interval: boolean;
  dueAtMs: number;
  cleared: boolean;
}

export interface DeterministicVirtualClock {
  install(): void;
  uninstall(): void;
  nowPerfMs(): number;
  advanceByMs(deltaMs: number): void;
}

export function createDeterministicVirtualClock(
  initialPerfMs = 10_000,
  initialEpochMs = 1_765_800_000_000,
): DeterministicVirtualClock {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origPerfNow = performance.now.bind(performance);
  const origDateNow = Date.now.bind(Date);

  let perfMs = initialPerfMs;
  let epochMs = initialEpochMs;
  let nextId = 1;
  let installed = false;
  const timers = new Map<number, ScheduledVirtualTimer>();

  const schedule = (
    interval: boolean,
    cb: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const cleanDelay = Number.isFinite(Number(delay))
      ? Math.max(interval ? 1 : 0, Number(delay))
      : interval
        ? 1
        : 0;
    const id = nextId;
    nextId += 1;
    timers.set(id, {
      id,
      callback: cb,
      args,
      delayMs: cleanDelay,
      interval,
      dueAtMs: perfMs + cleanDelay,
      cleared: false,
    });
    return {
      __vcId: id,
      hasRef: () => false,
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    } as unknown as ReturnType<typeof globalThis.setTimeout>;
  };

  const cancel = (handle: unknown): void => {
    const raw = handle as { __vcId?: unknown } | null | undefined;
    if (raw && typeof raw === "object" && typeof raw.__vcId === "number") {
      const entry = timers.get(raw.__vcId);
      if (entry) entry.cleared = true;
      timers.delete(raw.__vcId);
    }
  };

  const pickEarliestDue = (maxDueMs: number): ScheduledVirtualTimer | null => {
    let best: ScheduledVirtualTimer | null = null;
    for (const entry of timers.values()) {
      if (entry.cleared || entry.dueAtMs > maxDueMs) continue;
      if (
        !best ||
        entry.dueAtMs < best.dueAtMs ||
        (entry.dueAtMs === best.dueAtMs && entry.id < best.id)
      ) {
        best = entry;
      }
    }
    return best;
  };

  return {
    install() {
      if (installed) return;
      installed = true;
      globalThis.setTimeout = ((cb: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) =>
        schedule(false, cb, ms, ...a)) as typeof globalThis.setTimeout;
      globalThis.clearTimeout = ((h: unknown) => cancel(h)) as typeof globalThis.clearTimeout;
      globalThis.setInterval = ((cb: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) =>
        schedule(true, cb, ms, ...a)) as typeof globalThis.setInterval;
      globalThis.clearInterval = ((h: unknown) => cancel(h)) as typeof globalThis.clearInterval;
      performance.now = () => perfMs;
      Date.now = () => Math.round(epochMs);
    },
    uninstall() {
      if (!installed) return;
      installed = false;
      timers.clear();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      performance.now = origPerfNow;
      Date.now = origDateNow;
    },
    nowPerfMs: () => perfMs,
    advanceByMs(deltaMs: number) {
      const target = perfMs + Math.max(0, deltaMs);
      for (let guard = 0; guard < 10_000; guard += 1) {
        const due = pickEarliestDue(target);
        if (!due) break;
        if (due.dueAtMs > perfMs) {
          const step = due.dueAtMs - perfMs;
          perfMs = due.dueAtMs;
          epochMs += step;
        }
        if (due.interval) {
          due.dueAtMs = perfMs + due.delayMs;
        } else {
          due.cleared = true;
          timers.delete(due.id);
        }
        due.callback(...due.args);
      }
      if (perfMs < target) {
        epochMs += target - perfMs;
        perfMs = target;
      }
    },
  };
}

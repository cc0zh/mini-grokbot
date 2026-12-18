export interface LiveHandleEntry {
  readonly threadId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly controller: AbortController;
  steerFn?: ((text: string) => boolean) | undefined;
  disposeTimer?: (() => void) | undefined;
}

/**
 * Purely derived in-memory runtime handle registry.
 * Never authoritative for occupancy or state — SQLite `runs` + `threads` is the single source of truth.
 */
const LIFECYCLE_ABORT_CAP = Symbol("lifecycleAbortCap");

/**
 * Narrowed runtime handle view exposed on DeskRuntimeContext.
 * Raw abort/abortAll methods are hidden so lifecycle fan-in goes exclusively through worker-lifecycle.ts.
 */
interface HandleStatus {
  readonly epoch: number;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly canSteer: boolean;
}

export interface ScopedLiveHandles {
  register(entry: LiveHandleEntry): void;
  get(threadId: string): HandleStatus | undefined;
  has(threadId: string): boolean;
  setSteerHandler(
    threadId: string,
    runId: string,
    steerFn: ((text: string) => boolean) | undefined,
  ): void;
  trySteer(threadId: string, runId: string, text: string): boolean;
  release(threadId: string, runId: string): void;
  readonly [LIFECYCLE_ABORT_CAP]: (threadId: string, reason?: unknown) => boolean;
}

export function abortLiveHandleFromLifecycle(
  handles: ScopedLiveHandles,
  threadId: string,
  reason?: unknown,
): boolean {
  return handles[LIFECYCLE_ABORT_CAP](threadId, reason);
}

export class LiveHandleRegistry implements ScopedLiveHandles {
  readonly [LIFECYCLE_ABORT_CAP] = (threadId: string, reason?: unknown): boolean =>
    this.abort(threadId, reason);
  private readonly entries = new Map<string, LiveHandleEntry>();

  register(entry: LiveHandleEntry): void {
    const prev = this.entries.get(entry.threadId);
    // Commit ownership before disposal and abort, both of which can re-enter.
    this.entries.set(entry.threadId, entry);
    if (prev && prev !== entry) {
      prev.disposeTimer?.();
      if (prev.runId !== entry.runId && !prev.controller.signal.aborted) {
        prev.controller.abort(new Error("superseded_by_newer_run"));
      }
    }
  }

  get(threadId: string): HandleStatus | undefined {
    const entry = this.entries.get(threadId);
    if (!entry) return;
    const { epoch, runId, controller, steerFn } = entry;
    return { epoch, runId, signal: controller.signal, canSteer: Boolean(steerFn) };
  }

  has(threadId: string): boolean {
    return this.entries.has(threadId);
  }

  setSteerHandler(
    threadId: string,
    runId: string,
    steerFn: ((text: string) => boolean) | undefined,
  ): void {
    const entry = this.entries.get(threadId);
    if (!entry || entry.runId !== runId) return;
    entry.steerFn = steerFn;
  }

  trySteer(threadId: string, runId: string, text: string): boolean {
    const entry = this.entries.get(threadId);
    if (!entry?.steerFn || entry.runId !== runId || entry.controller.signal.aborted) return false;
    return entry.steerFn(text);
  }

  abort(threadId: string, reason?: unknown): boolean {
    const entry = this.entries.get(threadId);
    if (!entry) return false;
    this.entries.delete(threadId);
    entry.disposeTimer?.();
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(reason);
    }
    return true;
  }

  release(threadId: string, runId: string): void {
    const entry = this.entries.get(threadId);
    if (!entry || entry.runId !== runId) return;
    this.entries.delete(threadId);
    entry.disposeTimer?.();
  }

  abortAll(reason?: unknown): void {
    const pending = [...this.entries.values()];
    this.entries.clear();
    for (const entry of pending) {
      entry.disposeTimer?.();
      entry.controller.abort(reason);
    }
  }
}

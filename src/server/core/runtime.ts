import type { SseEvent } from "../../shared/protocol.js";
import type { DecisionContinueTurnParams, DecisionContinueTurnResult } from "./decisions.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "./session.js";

export interface CoreRuntimeTracker {
  readonly listeners: Set<(event: SseEvent) => void>;
  readonly emit: (event: SseEvent) => void;
  readonly registerThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly unregisterThreadAbort: (threadId: string, controller: AbortController) => void;
  readonly abortThreadRuns: (threadId: string, reason: string) => number;
  readonly trackInFlight: <T>(promise: Promise<T>) => Promise<T>;
  readonly abortAll: (reason?: string) => void;
  readonly drain: () => Promise<void>;
}

/**
 * Manages SSE listener fan-out, per-thread abort controllers, and in-flight task draining
 * for the minimal execution kernel.
 */
export function createCoreRuntimeTracker(): CoreRuntimeTracker {
  const listeners = new Set<(event: SseEvent) => void>();
  const activeThreadAborts = new Map<string, Set<AbortController>>();
  const inFlightRuns = new Set<Promise<unknown>>();

  const registerThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId) ?? new Set<AbortController>();
    set.add(controller);
    activeThreadAborts.set(threadId, set);
  };

  const unregisterThreadAbort = (threadId: string, controller: AbortController) => {
    const set = activeThreadAborts.get(threadId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) activeThreadAborts.delete(threadId);
  };

  const abortThreadRuns = (threadId: string, reason: string): number => {
    const set = activeThreadAborts.get(threadId);
    if (!set || set.size === 0) return 0;
    for (const controller of [...set]) controller.abort(new Error(reason));
    return set.size;
  };

  const trackInFlight = <T>(promise: Promise<T>): Promise<T> => {
    inFlightRuns.add(promise);
    void promise.finally(() => inFlightRuns.delete(promise));
    return promise;
  };

  const emit = (event: SseEvent) => {
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // ignore broken listener
      }
    }
  };

  const abortAll = (reason = "server_shutdown") => {
    for (const set of activeThreadAborts.values()) {
      for (const controller of set) controller.abort(new Error(reason));
    }
    activeThreadAborts.clear();
  };

  const drain = async (): Promise<void> => {
    if (inFlightRuns.size > 0) await Promise.allSettled([...inFlightRuns]);
    listeners.clear();
  };

  return {
    listeners,
    emit,
    registerThreadAbort,
    unregisterThreadAbort,
    abortThreadRuns,
    trackInFlight,
    abortAll,
    drain,
  };
}

/**
 * Builds a tracked post-decision turn continuation callback bound to thread abort & in-flight tracking.
 */
export function createTrackedContinueTurn(
  runTurn: (req: CoreRunTurnRequest) => Promise<CoreRunTurnResult>,
  runtime: Pick<
    CoreRuntimeTracker,
    "registerThreadAbort" | "unregisterThreadAbort" | "trackInFlight"
  >,
): (params: DecisionContinueTurnParams) => Promise<DecisionContinueTurnResult | null> {
  return async ({ run, workspacePath, inputText, signal, traceId, parentSpanId }) => {
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) abortController.abort(signal.reason);
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    runtime.registerThreadAbort(run.threadId, abortController);
    try {
      const contRes = await runtime.trackInFlight(
        runTurn({
          threadId: run.threadId,
          workspacePath,
          inputText,
          policy: run.policy,
          signal: abortController.signal,
          takeCheckpoint: true,
          ...(traceId ? { traceId } : {}),
          ...(parentSpanId ? { parentSpanId } : {}),
        }),
      );
      return { run: contRes.run, replyText: contRes.replyText };
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      runtime.unregisterThreadAbort(run.threadId, abortController);
    }
  };
}

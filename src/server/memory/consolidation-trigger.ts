import type { MemoryConsolidationStatus } from "../../shared/memory-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import { stmt } from "../infra/sql-primitives.js";
import type { SqliteDatabase } from "../infra/sqlite-executor.js";
import type { Clock, UnrefTimer } from "../infra/timers.js";

export const IDLE_MS = 30 * 60_000;
const MIN_DELAY_MS = 5_000;
export const DAILY_CONSOLIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;

export type ConsolidationRunOptions = {
  readonly force?: boolean | undefined;
  readonly topicId?: string | undefined;
};
export interface ConsolidationCycle<T> {
  readonly status: MemoryConsolidationStatus;
  readonly lint: readonly T[];
  readonly afterLint: readonly T[];
}
interface Dependencies<T> {
  readonly db: SqliteDatabase;
  readonly events: DeskEventBus;
  readonly clock: Clock;
  readonly idleMs?: number | undefined;
  readonly runGuarded: (label: string, fn: () => Promise<unknown>) => void;
  readonly isClosed: () => boolean;
  readonly busy: () => boolean;
  readonly consolidate: (signal: AbortSignal, topicId?: string) => Promise<ConsolidationCycle<T>>;
}

/** A single service-wide deadline. Activity cancels every phase, including
 * parse repair. Successful batches are durable if a later scope yields. */
export function createConsolidationTrigger<T>(deps: Dependencies<T>) {
  const { clock, db } = deps;
  const idleMs = deps.idleMs ?? IDLE_MS;
  let timer: UnrefTimer | undefined;
  let running: AbortController | undefined;
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  const stopped = () => closed || deps.isClosed();
  function state() {
    const row = stmt(db, "SELECT * FROM memory_consolidation_state WHERE id=1").get();
    return {
      activity: Number(row?.last_activity_ms ?? clock.nowMs()),
      lastLint: row?.last_lint_ms == null ? null : Number(row.last_lint_ms),
      failures: Number(row?.failures ?? 0),
      retryAt: Number(row?.retry_at_ms ?? 0),
    };
  }
  function initialize() {
    stmt(
      db,
      "INSERT OR IGNORE INTO memory_consolidation_state(id,last_activity_ms) VALUES(1,?)",
    ).run(clock.nowMs());
  }
  function backOff() {
    const failures = state().failures;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures, 6));
    stmt(
      db,
      "UPDATE memory_consolidation_state SET failures=failures+1,retry_at_ms=? WHERE id=1",
    ).run(clock.nowMs() + delay);
  }
  function clear() {
    timer?.clear();
    timer = undefined;
  }
  function dueAt() {
    const s = state();
    return Math.max(
      s.activity + idleMs,
      s.retryAt,
      s.lastLint === null ? 0 : s.lastLint + DAILY_CONSOLIDATION_INTERVAL_MS,
    );
  }
  function arm() {
    clear();
    if (!unsubscribe || stopped() || running) return;
    timer = clock.timer(
      () => {
        timer = undefined;
        if (stopped() || deps.busy()) return;
        if (clock.nowMs() < dueAt()) {
          arm();
          return;
        }
        deps.runGuarded("idle_memory_consolidation", () => run({}, true));
      },
      Math.min(2_147_483_647, Math.max(MIN_DELAY_MS, dueAt() - clock.nowMs())),
    );
  }
  function activity() {
    if (stopped()) return;
    clear();
    running?.abort();
    stmt(db, "UPDATE memory_consolidation_state SET last_activity_ms=? WHERE id=1").run(
      clock.nowMs(),
    );
    arm();
  }
  function subscribe() {
    return deps.events.subscribe((frame) => {
      switch (frame.event) {
        case "desk.run_started":
        case "desk.run_finished":
          activity();
          break;
        case "desk.updated":
          if (frame.data.reason !== "memory_updated" && frame.data.reason !== "schedule_updated")
            activity();
          break;
      }
    });
  }
  async function run(
    options: ConsolidationRunOptions = {},
    automatic = false,
  ): Promise<ConsolidationCycle<T>> {
    const skip = (status: MemoryConsolidationStatus): ConsolidationCycle<T> => ({
      status,
      lint: [],
      afterLint: [],
    });
    if (stopped()) return skip("coordinator_closed");
    if (running) return skip("consolidation_running");
    if (deps.busy()) return skip("foreground_activity");
    initialize();
    const now = clock.nowMs(),
      s = state();
    if (!options.force) {
      if (s.lastLint !== null && now < s.lastLint + DAILY_CONSOLIDATION_INTERVAL_MS)
        return skip("already_linted");
      if (now < s.retryAt) return skip("model_backoff");
      if (automatic && now < s.activity + idleMs) {
        arm();
        return skip("foreground_activity");
      }
    }
    clear();
    let reschedule = true;
    const controller = new AbortController();
    running = controller;
    // Explicit maintenance also yields to a new turn when automatic runs are disabled.
    const release = unsubscribe ? undefined : subscribe();
    try {
      const cycle = await deps.consolidate(controller.signal, options.topicId);
      if (stopped()) return { ...cycle, status: "coordinator_closed" };
      if (controller.signal.aborted || deps.busy())
        return { ...cycle, status: "foreground_activity" };
      if (cycle.status === "completed") {
        // No polling. Only new activity or a failed pass needs another deadline.
        // An empty wake-up must leave today's one pass available for real work.
        reschedule = Boolean(options.topicId);
        if (!options.topicId) {
          const lintAt = cycle.lint.length || cycle.afterLint.length ? clock.nowMs() : s.lastLint;
          stmt(
            db,
            "UPDATE memory_consolidation_state SET last_lint_ms=?, failures=0,retry_at_ms=NULL WHERE id=1",
          ).run(lintAt);
        }
      } else if (cycle.status === "distill_failed") backOff();
      return cycle;
    } catch (error) {
      if (stopped()) return skip("coordinator_closed");
      if (controller.signal.aborted) return skip("foreground_activity");
      backOff();
      throw error;
    } finally {
      running = undefined;
      release?.();
      if (reschedule) arm();
    }
  }
  return {
    start() {
      if (stopped() || unsubscribe) return;
      initialize();
      unsubscribe = subscribe();
      arm();
    },
    stop() {
      closed = true;
      clear();
      unsubscribe?.();
      unsubscribe = undefined;
      running?.abort();
    },
    notifyInferenceChange() {
      // A checkpoint owns the model until it finishes. It is not new user input,
      // so resume from the original deadline even if checkpoint retries recur.
      if (stopped()) return;
      running?.abort();
      arm();
    },
    runConsolidationNow: (options?: ConsolidationRunOptions) => run(options),
  };
}

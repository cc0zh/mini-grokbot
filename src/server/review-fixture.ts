import type { DurableTurns } from "./core/durable-turns.js";
import type { BusinessModule } from "./core/module.js";

interface ReviewRepository {
  atomic<T>(fn: () => T): T;
  add(key: string, jobId: string): void;
  pending(): string[];
  finish(jobId: string, status: string, summary: string): void;
}

/** Acceptance fixture: no database handle, engine, decision writer or timers. */
export function reviewModule(turns: DurableTurns, store: ReviewRepository) {
  function refresh(id: string) {
    const job = turns.inspect(id);
    if (!job || job.finishedAt === null) return;
    store.finish(id, job.status, String(job.outcome?.replyText ?? ""));
  }
  let detach: (() => void) | undefined;
  return {
    id: "review",
    start() {
      detach = turns.subscribe((job) => refresh(job.id));
      for (const id of store.pending()) refresh(id);
    },
    close() {
      detach?.();
    },
    request(threadId: string, key: string) {
      return store.atomic(() => {
        const job = turns.submit(
          key,
          { threadId, inputText: "Review changes and ask before deciding." },
          { key },
        );
        if (job) store.add(key, job);
        return job;
      });
    },
    inspect: turns.inspect,
    wait: turns.wait,
    cancel: turns.cancel,
  } satisfies BusinessModule & Record<string, unknown>;
}

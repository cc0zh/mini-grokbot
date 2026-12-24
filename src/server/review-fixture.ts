import type { SpawnTurnCapability } from "./core/execution.js";
import type { BusinessModule } from "./core/module.js";

interface ReviewRepository {
  atomic<T>(fn: () => T): T;
  add(key: string, jobId: string): void;
  pending(): string[];
  finish(jobId: string, status: string, summary: string): void;
}

/** Acceptance fixture: no database handle, engine, decision writer or timers. */
export function reviewModule(spawnTurn: SpawnTurnCapability, store: ReviewRepository) {
  function refresh(id: string) {
    const job = spawnTurn.inspect(id);
    if (!job || job.finishedAt === null) return;
    store.finish(id, job.status, String(job.outcome?.replyText ?? ""));
  }
  let detach: (() => void) | undefined;
  return {
    id: "review",
    start() {
      detach?.();
      detach = spawnTurn.subscribe((job) => refresh(job.id));
      for (const id of store.pending()) refresh(id);
    },
    close() {
      detach?.();
      detach = undefined;
    },
    request(threadId: string, key: string) {
      return store.atomic(() => {
        const { jobId } = spawnTurn({
          mode: "durable",
          idempotencyKey: key,
          threadId,
          inputText: "Review changes and ask before deciding.",
          metadata: { key },
        });
        if (jobId) store.add(key, jobId);
        return jobId;
      });
    },
    inspect: spawnTurn.inspect,
    wait: spawnTurn.wait,
    cancel: spawnTurn.cancel,
  } satisfies BusinessModule & Record<string, unknown>;
}

import type { RunOwnerKind } from "../../shared/session-protocol.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { createKeyedAsyncMutex } from "../infra/timers.js";
import type { SessionEnvironment } from "../session/session-types.js";

// Owned by one mounted workflow store. A queued turn keeps the signal it
// received at admission, even after cancellation removes the map entry.
export class WorkflowQueue {
  readonly runs = createKeyedAsyncMutex();
  private readonly controllers = new Map<string, AbortController>();
  private readonly pending: Array<{ signal: AbortSignal; start: () => void }> = [];
  private limit = 0;
  private active = 0;

  signal(runId: string): AbortSignal {
    let controller = this.controllers.get(runId);
    if (!controller) {
      controller = new AbortController();
      this.controllers.set(runId, controller);
    }
    return controller.signal;
  }

  end(runId: string): void {
    const controller = this.controllers.get(runId);
    if (!controller) return;
    this.controllers.delete(runId);
    controller.abort(new Error("workflow_cancelled"));
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i]?.signal === controller.signal) this.pending.splice(i, 1);
    }
  }

  close(): void {
    for (const id of [...this.controllers.keys()]) this.end(id);
  }

  enqueue(
    ctx: {
      readonly env: SessionEnvironment;
      isClosed(): boolean;
      runGuarded(label: string, fn: () => Promise<unknown>): void;
      spawnDelegatedTurn(
        workerSessionId: string,
        task: string,
        ownerKind?: RunOwnerKind,
      ): Promise<void>;
    },
    runId: string,
    workerId: string,
    prompt: string,
  ): void {
    this.limit ||= parsePositiveIntEnv(ctx.env.DESK_MAX_CONCURRENT_WORKFLOW_TURNS) ?? 4;
    const signal = this.signal(runId);
    const start = () => {
      this.active++;
      ctx.runGuarded("workflow_worker_turn", async () => {
        try {
          if (!signal.aborted && !ctx.isClosed()) {
            await ctx.spawnDelegatedTurn(workerId, prompt, "system");
          }
        } finally {
          this.active--;
          this.pending.shift()?.start();
        }
      });
    };
    setImmediate(() => {
      if (signal.aborted || ctx.isClosed()) return;
      if (this.active < this.limit) start();
      else this.pending.push({ signal, start });
    });
  }
}

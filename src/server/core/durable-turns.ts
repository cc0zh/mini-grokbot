import type { ExecutionJob } from "../../shared/jobs.js";
import type { RunPolicy } from "../../shared/protocol.js";
import type { JobRunner } from "./jobs.js";
import { intersectRunPolicy } from "./policy.js";
import type { CoreRunTurnRequest } from "./session.js";

/** Producers submit only turns and observe only their own work. */
export function durableTurns(
  owner: string,
  getJobs: () => JobRunner,
  scope?: { readonly threadId: string; readonly policy: RunPolicy },
) {
  if (!/^[a-z][a-z0-9_-]*$/.test(owner) || owner === "decision_continue")
    throw Error("Invalid job owner");
  const owns = (job: ExecutionJob | null) =>
    job?.kind === "turn" &&
    job.payload.owner === owner &&
    (!scope || scope.threadId === job.targetThreadId);
  return {
    submit(
      key: string,
      req: Pick<CoreRunTurnRequest, "threadId" | "inputText" | "policy">,
      metadata: Record<string, unknown>,
    ) {
      if (scope && req.threadId !== scope.threadId) throw Error("Thread outside execution scope");
      const policy = intersectRunPolicy(scope?.policy ?? {}, req.policy, {
        stripOrchestrator: true,
      });
      const result = getJobs().submit({
        kind: "turn",
        idempotencyKey: `${owner}:${key}`,
        targetThreadId: req.threadId,
        payload: {
          threadId: req.threadId,
          inputText: req.inputText,
          policy,
          owner,
          metadata,
        },
      });
      return result.deduplicated ? null : result.job.id;
    },
    cancel(id: string) {
      const jobs = getJobs();
      return owns(jobs.inspect(id)) ? jobs.cancel(id) : null;
    },
    async wait(id: string) {
      if (owns(getJobs().inspect(id))) await getJobs().waitForJob(id);
    },
    inspect(id: string) {
      const job = getJobs().inspect(id);
      return owns(job) ? job : null;
    },
    subscribe(listener: (job: ExecutionJob) => void) {
      return getJobs().onJobSettled((job) => {
        if (owns(job)) listener(job);
      });
    },
  };
}
export type DurableTurns = ReturnType<typeof durableTurns>;

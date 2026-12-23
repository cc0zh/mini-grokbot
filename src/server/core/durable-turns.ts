import type { ExecutionJob } from "../../shared/jobs.js";
import type { JobRunner } from "./jobs.js";
import type { CoreRunTurnRequest } from "./session.js";

/** Producers submit only turns and observe only their own work. */
export function durableTurns(owner: string, getJobs: () => JobRunner) {
  const owns = (job: ExecutionJob | null) => job?.kind === "turn" && job.payload.owner === owner;
  return {
    submit(
      key: string,
      req: Pick<CoreRunTurnRequest, "threadId" | "workspacePath" | "inputText" | "policy">,
      metadata: Record<string, unknown>,
    ) {
      return getJobs().submit({
        kind: "turn",
        idempotencyKey: `${owner}:${key}`,
        targetThreadId: req.threadId,
        payload: {
          threadId: req.threadId,
          inputText: req.inputText,
          workspacePath: req.workspacePath,
          policy: req.policy,
          owner,
          metadata,
        },
      }).job.id;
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

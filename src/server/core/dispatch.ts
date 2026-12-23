import type { RunPolicy } from "../../shared/protocol.js";
import type { JobRunner } from "./jobs.js";
import type { KernelToolContext } from "./tools.js";

/** Bind a synchronous child to the caller's slot. Store its own durable
 * identity so a paused child can be resumed after the parent has returned. */
export function bindDispatch(getJobs: () => JobRunner) {
  return async (
    ctx: KernelToolContext,
    target: { threadId: string; inputText: string; policy: RunPolicy },
  ) => {
    if (!ctx.policy.orchestrator || target.threadId === ctx.threadId)
      throw Error("Project dispatch not permitted");
    const job = await getJobs().runChild(
      {
        kind: "turn",
        targetThreadId: target.threadId,
        ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
        payload: {
          threadId: target.threadId,
          inputText: target.inputText,
          policy: { ...target.policy, orchestrator: false },
          parentRunId: ctx.runId,
          parentSpanId: ctx.spanId,
          delegationDepth: (ctx.delegationDepth ?? 0) + 1,
        },
      },
      ctx.signal,
    );
    return {
      jobId: job.id,
      executionId: job.executionId,
      runId: job.runId,
      status: job.status,
      decisionId: job.decisionId,
      replyText: job.outcome?.replyText ?? null,
      effectivePolicy: job.outcome?.effectivePolicy ?? target.policy,
      changedFiles: job.outcome?.changedFiles ?? [],
      ...(job.error ? { error: job.error } : {}),
    };
  };
}
export type Dispatch = ReturnType<typeof bindDispatch>;

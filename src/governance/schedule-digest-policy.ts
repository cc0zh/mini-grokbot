import type { WorkerState } from "../contracts/index.js";

export interface ScheduleDigestPolicyInput {
  readonly schedule: {
    readonly topicId: string;
    readonly workerSessionId: string | null;
    readonly taskPrompt: string;
    readonly workflowPresetId?: string | null | undefined;
    readonly workflowArgs?: Record<string, unknown> | null | undefined;
    readonly nextRunAt?: string | null | undefined;
    readonly updatedAt: string;
  };
  readonly topicTitle: string;
  readonly rules: ReadonlyArray<{ readonly source: string; readonly summary: string }>;
  readonly experiences: ReadonlyArray<{ readonly source: string; readonly summary: string }>;
  readonly workers: ReadonlyArray<{
    readonly id: string;
    readonly workerState: WorkerState;
    readonly lastReceipt: { readonly summary: string } | null;
  }>;
  readonly workspaceDigest?: string | null | undefined;
}

/**
 * Builds deterministic digest input for schedule dedupe while excluding
 * self-produced patrol receipts and agent-inferred memories.
 */
export function serializeScheduleDigestInput(input: ScheduleDigestPolicyInput): string {
  return JSON.stringify({
    topicId: input.schedule.topicId,
    topicTitle: input.topicTitle,
    memoryRuleSummaries: input.rules.filter((r) => r.source === "owner").map((r) => r.summary),
    memoryExperienceSummaries: input.experiences
      .filter((item) => item.source === "owner")
      .map((item) => item.summary),
    taskPrompt: input.schedule.taskPrompt,
    ...(input.workspaceDigest ? { workspaceDigest: input.workspaceDigest } : {}),
    ...(input.schedule.workflowPresetId
      ? {
          workflowPresetId: input.schedule.workflowPresetId,
          workflowArgs: input.schedule.workflowArgs,
          scheduledSlot: input.schedule.nextRunAt ?? input.schedule.updatedAt,
        }
      : {}),
    workerReceipts: input.workers
      .filter((w) => w.lastReceipt !== null && w.id !== input.schedule.workerSessionId)
      .map((w) => ({ id: w.id, state: w.workerState, receipt: w.lastReceipt?.summary ?? null })),
  });
}

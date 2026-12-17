import type { WorkerState } from "../contracts/session-state.js";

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
  readonly rules: ReadonlyArray<{
    readonly source: string;
    readonly summary: string;
  }>;
  readonly experiences: ReadonlyArray<{
    readonly source: string;
    readonly summary: string;
  }>;
  readonly workers: ReadonlyArray<{
    readonly id: string;
    readonly workerState: WorkerState;
    readonly lastReceipt: { readonly summary: string } | null;
  }>;
  readonly workspaceDigest?: string | null | undefined;
  readonly externalDigests?: Readonly<Record<string, string | null | undefined>> | null | undefined;
}

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function normalizeExternalDigests(
  raw: Readonly<Record<string, string | null | undefined>> | null | undefined,
): ReadonlyArray<readonly [string, string]> | undefined {
  if (!raw) return undefined;
  const validRawEntries: Array<readonly [rawKey: string, trimmedKey: string, trimmedVal: string]> =
    [];
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawVal !== "string") continue;
    const trimmedKey = rawKey.trim();
    const trimmedVal = rawVal.trim();
    if (trimmedKey.length === 0 || trimmedVal.length === 0) continue;
    validRawEntries.push([rawKey, trimmedKey, trimmedVal]);
  }
  if (validRawEntries.length === 0) return undefined;
  validRawEntries.sort((a, b) => compareUtf16CodeUnits(a[0], b[0]));
  const converged = new Map<string, string>();
  for (const [, trimmedKey, trimmedVal] of validRawEntries) {
    converged.set(trimmedKey, trimmedVal);
  }
  return [...converged.entries()].sort((a, b) => compareUtf16CodeUnits(a[0], b[0]));
}

/**
 * Builds deterministic digest input for schedule dedupe while excluding
 * self-produced patrol receipts and agent-inferred memories.
 */
export function serializeScheduleDigestInput(input: ScheduleDigestPolicyInput): string {
  const externalDigests = normalizeExternalDigests(input.externalDigests);
  return JSON.stringify({
    topicId: input.schedule.topicId,
    topicTitle: input.topicTitle,
    memoryRuleSummaries: input.rules.filter((r) => r.source === "owner").map((r) => r.summary),
    memoryExperienceSummaries: input.experiences
      .filter((item) => item.source === "owner")
      .map((item) => item.summary),
    taskPrompt: input.schedule.taskPrompt,
    ...(input.workspaceDigest ? { workspaceDigest: input.workspaceDigest } : {}),
    ...(externalDigests ? { externalDigests } : {}),
    ...(input.schedule.workflowPresetId
      ? {
          workflowPresetId: input.schedule.workflowPresetId,
          workflowArgs: input.schedule.workflowArgs,
          scheduledSlot: input.schedule.nextRunAt ?? input.schedule.updatedAt,
        }
      : {}),
    workerReceipts: input.workers
      .filter((w) => w.lastReceipt !== null && w.id !== input.schedule.workerSessionId)
      .map((w) => ({
        id: w.id,
        state: w.workerState,
        receipt: w.lastReceipt?.summary ?? null,
      })),
  });
}

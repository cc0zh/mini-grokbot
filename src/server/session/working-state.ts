import { z } from "zod";

export const workingStateKinds = [
  "constraint",
  "correction",
  "open_question",
  "context_gap",
] as const;
export const closeReasons = ["done", "answered", "withdrawn", "expired"] as const;

const text = z.string().trim().min(1).max(4000);
const sourceMessageId = z.string().min(1);
const entryId = z.string().min(1).max(128);

export const workingStateOperation = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    kind: z.enum(workingStateKinds),
    text,
    replaces: z.string().max(4000).nullish(),
    supersedes: entryId.nullish(),
    sourceMessageId,
  }),
  z.object({
    op: z.literal("close"),
    entryId,
    reason: z.enum(closeReasons),
    note: z.string().trim().max(4000).nullish(),
    sourceMessageId,
  }),
]);

export type WorkingStateOperation = z.infer<typeof workingStateOperation>;
export interface WorkingStateEntry {
  readonly id: string;
  readonly kind: (typeof workingStateKinds)[number];
  readonly text: string;
  readonly replaces: string | null;
  readonly supersedes: string | null;
  readonly status: "active" | "done" | "superseded";
  readonly closeReason: (typeof closeReasons)[number] | null;
  readonly closeNote: string | null;
  readonly sourceMessageId: string;
  readonly author: "compactor" | "front" | "user";
  readonly inferred: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkingStateDelta {
  readonly threadId: string;
  readonly batchId: string;
  readonly coveredMessageIds: readonly string[];
  /** Preserve invalid slots. Filtering before validation would renumber replay keys. */
  readonly operations: readonly unknown[];
}

export type WorkingStateDrop =
  | "invalid"
  | "source-out-of-range"
  | "duplicate"
  | "target-not-active";

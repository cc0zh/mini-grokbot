import { z } from "zod";

export const MAX_TEXT_CHARS = 4_000;
export const stateKind = z.enum(["constraint", "correction", "open_question", "context_gap"]);
export const stateCloseReason = z.enum(["done", "answered", "withdrawn"]);
export const stateScope = z
  .string()
  .max(200)
  .regex(/^(?:global|topic:[\w.-]+)$/u);
export const stateText = z.string().max(MAX_TEXT_CHARS).trim().min(1);
export const stateEntryId = z.string().trim().min(1).max(128);

// A single object schema keeps the provider's function signature stable.
// Action-specific invariants are checked again by the transaction that owns the entry.
export const workingStateToolSchema = z.strictObject({
  action: z.enum(["add", "update", "close", "list"]),
  entry_id: stateEntryId.optional(),
  kind: stateKind.optional(),
  text: stateText.optional(),
  scope: stateScope.optional(),
  replaces: stateText.optional(),
  expires_at: z.union([z.iso.datetime({ offset: true }), z.literal("")]).optional(),
  reason: stateCloseReason.optional(),
  note: stateText.optional(),
  status: z.enum(["active", "done", "superseded"]).optional(),
});

export type WorkingStateCommand = z.infer<typeof workingStateToolSchema>;

/** A single live Secretary turn. The model cannot provide a thread, epoch or source ID. */
export interface WorkingStatePort {
  execute(command: WorkingStateCommand): {
    readonly ok: boolean;
    readonly code?: string;
    readonly [key: string]: unknown;
  };
}

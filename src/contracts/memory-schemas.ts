import { z } from "zod";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);

export const memoryScopeSchema = z.enum(["global", "topic"]);
export const memoryKindSchema = z.enum(["rule", "experience"]);
export const memorySourceSchema = z.enum(["owner", "agent_inferred"]);
export const memoryStatusSchema = z.enum(["active", "staged", "superseded", "dropped"]);
export const mainlineMemoryStatusSchema = z.enum(["active", "superseded"]);
export const memoryMirrorFileSchema = z.enum(["RULES.md", "MEMORY.md"]);

export const MAX_MEMORY_SUMMARY_CHARS = 80;
export const MAX_MEMORY_DETAIL_CHARS = 8_000;

export const memorySummaryTextSchema = z
  .string()
  .trim()
  .min(1)
  .refine((text) => [...text].length <= MAX_MEMORY_SUMMARY_CHARS && !text.includes("\0"), {
    message: `summary must be at most ${MAX_MEMORY_SUMMARY_CHARS} characters without NUL`,
  });

export const memoryDetailTextSchema = z
  .string()
  .refine((text) => [...text].length <= MAX_MEMORY_DETAIL_CHARS && !text.includes("\0"), {
    message: `detail must be at most ${MAX_MEMORY_DETAIL_CHARS} characters without NUL`,
  });

export const memoryItemSchema = z
  .strictObject({
    id,
    scope: memoryScopeSchema,
    topicId: id.nullable(),
    kind: memoryKindSchema,
    summary: memorySummaryTextSchema,
    detail: memoryDetailTextSchema,
    source: memorySourceSchema,
    checkpointId: id.nullable(),
    originMessageId: id.nullable(),
    status: memoryStatusSchema,
    supersededBy: id.nullable(),
    snapshotId: id.nullable().default(null),
    supersedesTargetId: id.nullable().default(null),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .refine(
    (item) =>
      (item.scope === "global" && item.topicId === null) ||
      (item.scope === "topic" && item.topicId !== null),
    { message: "global memory must have null topicId; topic memory requires topicId" },
  )
  .refine((item) => (item.status === "staged") === (item.snapshotId !== null), {
    message: "staged memory requires snapshotId; non-staged memory must have null snapshotId",
  })
  .refine((item) => item.supersedesTargetId === null || item.supersedesTargetId !== item.id, {
    message: "supersedesTargetId cannot reference the memory item itself",
  });

export const memorySummaryItemSchema = z.strictObject({
  id,
  scope: memoryScopeSchema,
  topicId: id.nullable(),
  kind: memoryKindSchema,
  summary: memorySummaryTextSchema,
  source: memorySourceSchema,
  status: memoryStatusSchema,
  checkpointId: id.nullable(),
  updatedAt: timestamp,
});

export const deskListMemoryResponseSchema = z.strictObject({
  items: z.array(memoryItemSchema),
});

export const deskCreateMemoryBodySchema = z
  .strictObject({
    scope: memoryScopeSchema,
    topicId: id.nullable().optional(),
    kind: memoryKindSchema.default("rule"),
    summary: memorySummaryTextSchema,
    detail: memoryDetailTextSchema,
    checkpointId: id.nullable().optional(),
    originMessageId: id.nullable().optional(),
  })
  .refine(
    (value) =>
      (value.scope === "global" && !value.topicId) ||
      (value.scope === "topic" && Boolean(value.topicId)),
    { message: "global scope forbids topicId; topic scope requires topicId" },
  );

export const deskUpdateMemoryBodySchema = z
  .strictObject({
    summary: memorySummaryTextSchema.optional(),
    detail: memoryDetailTextSchema.optional(),
    pinAsRule: z.boolean().optional(),
    status: mainlineMemoryStatusSchema.optional(),
  })
  .refine(
    (value) =>
      value.summary !== undefined ||
      value.detail !== undefined ||
      value.pinAsRule !== undefined ||
      value.status !== undefined,
    { message: "at least one field is required" },
  );

export const deskDeleteMemoryResponseSchema = z.strictObject({
  deleted: z.literal(true),
  memoryId: id,
  restoredIds: z.array(id),
});

export const deskOpenMemoryMirrorBodySchema = z
  .strictObject({
    scope: memoryScopeSchema,
    topicId: id.nullable().optional(),
    file: memoryMirrorFileSchema,
  })
  .refine(
    (value) =>
      (value.scope === "global" && !value.topicId) ||
      (value.scope === "topic" && Boolean(value.topicId)),
    { message: "topic mirror requires topicId" },
  );

export const deskOpenMemoryMirrorResponseSchema = z.strictObject({
  opened: z.literal(true),
  path: nonblankText,
});

export type MemoryScope = z.infer<typeof memoryScopeSchema>;
export type MemoryKind = z.infer<typeof memoryKindSchema>;
export type MemorySource = z.infer<typeof memorySourceSchema>;
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;
export type MemoryMirrorFile = z.infer<typeof memoryMirrorFileSchema>;
export type MemoryItem = z.infer<typeof memoryItemSchema>;
export type MemorySummaryItem = z.infer<typeof memorySummaryItemSchema>;
export type DeskListMemoryResponse = z.infer<typeof deskListMemoryResponseSchema>;
export type DeskCreateMemoryBody = z.infer<typeof deskCreateMemoryBodySchema>;
export type DeskUpdateMemoryBody = z.infer<typeof deskUpdateMemoryBodySchema>;
export type DeskDeleteMemoryResponse = z.infer<typeof deskDeleteMemoryResponseSchema>;
export type DeskOpenMemoryMirrorBody = z.infer<typeof deskOpenMemoryMirrorBodySchema>;
export type DeskOpenMemoryMirrorResponse = z.infer<typeof deskOpenMemoryMirrorResponseSchema>;

import { z } from "zod";
import {
  type MemoryItem,
  type MemoryStatus,
  mainlineMemoryStatusSchema,
  memoryKindSchema,
  memoryScopeSchema,
  memorySourceSchema,
  memoryStatusSchema,
  memorySummaryTextSchema,
} from "../../shared/memory-protocol.js";
import type { MemorySummaryItem } from "../infra/prompt-xml.js";

export const memorySummaryItemSchema = z.strictObject({
  id: z.string().min(1),
  scope: memoryScopeSchema,
  topicId: z.string().min(1).nullable(),
  kind: memoryKindSchema,
  summary: memorySummaryTextSchema,
  source: memorySourceSchema,
  status: memoryStatusSchema,
  updatedAt: z.iso.datetime(),
  relPath: z.string().nullable().optional(),
  livenessNotice: z.string().nullable().optional(),
});

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0);

export const memoryDirtyReasonSchema = z.enum(["file_missing", "file_modified"]);
export const memoryCompactionBatchStatusSchema = z.enum(["committed", "rolled_back"]);

export const memoryCompactionDeadLetterSchema = z.strictObject({
  id,
  topicId: id,
  fromRowid: z.int().nonnegative(),
  toRowid: z.int().nonnegative(),
  errorSummary: nonblankText,
  rawOutputSha256: z.string().length(64),
  attempts: z.int().positive(),
  createdAt: timestamp,
});
export type MemoryCompactionDeadLetterRecord = z.infer<typeof memoryCompactionDeadLetterSchema>;

export const MAX_LSM_EXPERIENCE_DETAIL_CHARS = 1_500;
export const MAX_COMPACTION_NEW_ITEMS_PER_BATCH = 2;
export const DEFAULT_COMPACTION_WATERMARK_TURNS = 2;
export const DEFAULT_L1_MEMORY_BUDGET_BYTES = 7_168;
export const MIN_L1_MEMORY_BUDGET_BYTES = 6_144;
export const MAX_L1_MEMORY_BUDGET_BYTES = 8_192;
export const MEMORY_FILE_SOFT_DIRTY_NOTICE = "[关联文件近期有改动，请以现行文件为准]";

export const memoryCompactionPriorRecordSchema = z.strictObject({
  id,
  status: mainlineMemoryStatusSchema,
  supersededBy: id.nullable(),
  fileSha256: z.string().length(64).nullable(),
  dirtyReason: memoryDirtyReasonSchema.nullable(),
  updatedAt: timestamp,
});

export type MemoryDirtyReason = z.infer<typeof memoryDirtyReasonSchema>;
export type MemoryCompactionBatchStatus = z.infer<typeof memoryCompactionBatchStatusSchema>;
export type MemoryCompactionPriorRecord = z.infer<typeof memoryCompactionPriorRecordSchema>;

export interface StoredMemoryRecord {
  readonly item: MemoryItem;
  readonly keywords: string;
  readonly relPath: string | null;
  readonly fileSha256: string | null;
  readonly dirtyReason: MemoryDirtyReason | null;
  readonly appearances: number;
  readonly hitCount: number;
}

export function toMemorySummaryItem(
  record: StoredMemoryRecord,
  livenessNotice?: string | null,
): MemorySummaryItem {
  const { id, scope, topicId, kind, summary, source, status, updatedAt } = record.item;
  return memorySummaryItemSchema.parse({
    id,
    scope,
    topicId,
    kind,
    summary,
    source,
    status,
    updatedAt,
    ...(record.relPath ? { relPath: record.relPath } : {}),
    ...(livenessNotice ? { livenessNotice } : {}),
  });
}

export interface MemoryFunnelStats {
  readonly scopeKey: string;
  readonly topicId: string | null;
  readonly compactionWrites: number;
  readonly compactionNoops: number;
  readonly fileHardSkips: number;
  readonly fileSoftMarks: number;
  readonly l1Exposures: number;
  readonly searchExposures: number;
  readonly readHits: number;
  readonly tombstoneBlocks: number;
  readonly updatedAt: string;
}

export interface MemoryCompactionWatermark {
  readonly topicId: string;
  readonly settledSeq: number;
  readonly compactedSeq: number;
  readonly unmergedTurns: number;
  readonly lastMessageRowid: number;
  readonly compactedMessageRowid: number;
  readonly updatedAt: string;
}

export interface MemoryCompactionBatchRecord {
  readonly id: string;
  readonly topicId: string;
  readonly watermarkFromSeq: number;
  readonly watermarkToSeq: number;
  readonly fromMessageRowid: number;
  readonly toMessageRowid: number;
  readonly createdIds: readonly string[];
  readonly priorRecords: readonly MemoryCompactionPriorRecord[];
  readonly status: MemoryCompactionBatchStatus;
  readonly createdAt: string;
  readonly rolledBackAt: string | null;
}

export interface MemoryFunnelReport {
  readonly scopeKey: string;
  readonly topicId: string | null;
  readonly updatedAt: string;
  readonly stats: MemoryFunnelStats;
  readonly watermark: MemoryCompactionWatermark | null;
  readonly stage1Write: {
    readonly compactionWrites: number;
    readonly compactionNoops: number;
    readonly tombstoneBlocks: number;
    readonly committedBatches: number;
    readonly rolledBackBatches: number;
    readonly activeRules: number;
    readonly activeExperiences: number;
    readonly supersededExperiences: number;
  };
  readonly stage2Liveness: {
    readonly fileHardSkips: number;
    readonly fileSoftMarks: number;
    readonly currentDirtyItems: number;
  };
  readonly stage3Exposure: {
    readonly l1Exposures: number;
    readonly searchExposures: number;
    readonly totalExposures: number;
    readonly totalItemAppearances: number;
    readonly exposedItemsCount: number;
  };
  readonly stage4Adoption: {
    readonly readHits: number;
    readonly totalItemHitCount: number;
    readonly adoptedItemsCount: number;
    readonly readThroughRate: number;
  };
}

export interface SettledMainlineTurnSlice {
  readonly runId: string;
  readonly threadId: string;
  readonly inputMessageId: string;
  readonly assistantMessageId: string;
  readonly assistantMessageRowid: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolCount: number;
  readonly touchedFiles: readonly string[];
  readonly completedAt: string;
}

export interface MemoryCompactionCandidateInput {
  readonly summary: string;
  readonly detail: string;
  readonly keywords?: string | readonly string[] | undefined;
  readonly relPath?: string | null | undefined;
  readonly supersedesId?: string | null | undefined;
  readonly kind?: string | undefined;
  readonly scope?: string | undefined;
  readonly originMessageId?: string | null | undefined;
}

export type MemoryCompactionRejectionReason =
  | "rom_rule_immutable"
  | "prompt_injection"
  | "secret_blocked"
  | "empty_content"
  | "summary_too_long"
  | "detail_too_long"
  | "insufficient_keywords"
  | "unsafe_rel_path"
  | "bound_file_missing"
  | "ephemeral_progress_log"
  | "noop_update"
  | "tombstone_blocked"
  | "batch_new_item_cap_exceeded";

export interface SanitizedCompactionCandidate {
  readonly summary: string;
  readonly detail: string;
  readonly keywords: string;
  readonly relPath: string | null;
  readonly fileSha256: string | null;
  readonly supersedesIds: readonly string[];
  readonly redactedSecretsCount: number;
  readonly originMessageId: string | null;
}

export interface RejectedCompactionCandidate {
  readonly index: number;
  readonly summaryExcerpt: string;
  readonly reason: MemoryCompactionRejectionReason;
}

export interface DirtyMemoryReauditDecision {
  readonly id: string;
  readonly action: "archive_missing" | "refresh_sha256" | "superseded_by_candidate";
  readonly nextSha256: string | null;
}

export type MemoryFileLivenessDecision =
  | {
      readonly action: "clean";
      readonly dirtyReason: null;
      readonly funnelCounter: null;
      readonly notice: null;
    }
  | {
      readonly action: "soft_dirty";
      readonly dirtyReason: "file_modified";
      readonly funnelCounter: "file_soft_marks";
      readonly notice: string;
    }
  | {
      readonly action: "hard_skip";
      readonly dirtyReason: "file_missing";
      readonly funnelCounter: "file_hard_skips";
      readonly notice: null;
    };

export interface MemorySearchCandidate<T> {
  readonly entry: T;
  readonly status: MemoryStatus;
  readonly rawBm25: number;
  readonly keywordsText: string;
  readonly summaryText: string;
  readonly detailText: string;
  readonly relPath: string | null;
  readonly hitCount: number;
  readonly updatedAt: string;
}

export interface MemoryL1Candidate {
  readonly summaryItem: MemorySummaryItem;
  readonly keywordsText: string;
  readonly detailText: string;
  readonly hitCount: number;
}

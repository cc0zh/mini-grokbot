import { z } from "zod";
import { type CapabilityPackId, snapshotSandboxModeSchema } from "../../shared/agent-primitives.js";
import {
  type CheckpointFileChange,
  checkpointFileChangeSchema,
  snapshotStatusSchema,
} from "../../shared/workspace-protocol.js";
import {
  type CowReadonlyMount,
  type SnapshotReadSet,
  snapshotReadSetSchema,
  type WorkspaceManifest,
  workspaceManifestSchema,
} from "../infra/workspace-manifest.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));
const safeText = z.string().refine((text) => !text.includes("\0"));

export interface CowSandboxInfo {
  readonly sandboxDir: string;
  readonly linkedDeps: string[];
  readonly skippedDeps: string[];
  readonly readonlyMounts: readonly CowReadonlyMount[];
}

export const snapshotConflictReasonSchema = z.enum([
  "write_write_conflict",
  "read_write_conflict",
  "live_workspace_drift",
]);
export type SnapshotConflictReason = z.infer<typeof snapshotConflictReasonSchema>;

export const snapshotConflictEntrySchema = z.strictObject({
  path: nonblankText,
  reason: snapshotConflictReasonSchema,
  snapshotIds: z.array(id).default([]),
});
export type SnapshotConflictEntry = z.infer<typeof snapshotConflictEntrySchema>;

export const snapshotRecordSchema = z.strictObject({
  id,
  topicId: id,
  parentSnapshotId: id.nullable().default(null),
  ownerThreadId: id.nullable().default(null),
  workflowRunId: id.nullable().default(null),
  branchKey: nonblankText.default("main"),
  sandboxMode: snapshotSandboxModeSchema,
  status: snapshotStatusSchema,
  sandboxRelDir: safeText.nullable().default(null),
  baseManifest: workspaceManifestSchema.default({}),
  headManifest: workspaceManifestSchema.default({}),
  readSet: snapshotReadSetSchema.default({}),
  writeSet: z.array(checkpointFileChangeSchema).default([]),
  verifyReceiptId: id.nullable().default(null),
  verifySummary: safeText.default(""),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type SnapshotRecord = z.infer<typeof snapshotRecordSchema>;

export interface SnapshotMergeBranchInput {
  readonly snapshotId: string;
  readonly baseManifest?: Readonly<WorkspaceManifest>;
  readonly headManifest: Readonly<WorkspaceManifest>;
  readonly readSet: Readonly<SnapshotReadSet>;
  readonly writeSet?: readonly CheckpointFileChange[];
}

export type SnapshotPromotionCheckResult =
  | {
      readonly conflictFree: true;
      readonly targetManifest: WorkspaceManifest;
      readonly writeSet: readonly CheckpointFileChange[];
      readonly conflicts: readonly [];
    }
  | {
      readonly conflictFree: false;
      readonly reason: SnapshotConflictReason;
      readonly conflictingPaths: readonly string[];
      readonly conflicts: readonly SnapshotConflictEntry[];
    };

export type SnapshotDisjointMergeResult =
  | {
      readonly conflictFree: true;
      readonly mergedManifest: WorkspaceManifest;
      readonly mergedWriteSet: readonly CheckpointFileChange[];
      readonly mergedReadSet: SnapshotReadSet;
      readonly conflicts: readonly [];
    }
  | {
      readonly conflictFree: false;
      readonly reason: SnapshotConflictReason;
      readonly conflictingPaths: readonly string[];
      readonly conflicts: readonly SnapshotConflictEntry[];
    };

export type ChildCapabilityValidationResult =
  | {
      readonly ok: true;
      readonly allowedPacks: readonly CapabilityPackId[];
    }
  | {
      readonly ok: false;
      readonly code: "depth_limit_exceeded" | "capability_pack_escalation";
      readonly reason: string;
    };

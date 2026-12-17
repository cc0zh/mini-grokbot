import { z } from "zod";
import type { AgentType, CapabilityPackId } from "../../shared/agent-primitives.js";
import type { WorkerReceipt } from "../../shared/session-protocol.js";
import {
  type WorkflowBlueprint,
  type WorkflowJoinNode,
  type WorkflowNodeRuntimeState,
  type WorkflowRunStatus,
  type WorkflowVerifyGatePredicate,
  workflowBlueprintSchema,
  workflowNodeRuntimeStateSchema,
  workflowPresetIdSchema,
  workflowPresetSourceSchema,
  workflowRunStatusSchema,
  workflowTriggerSourceSchema,
} from "../../shared/workflow-protocol.js";
import type { CheckpointFileChange } from "../../shared/workspace-protocol.js";
import type { SnapshotReadSet, WorkspaceManifest } from "../infra/workspace-manifest.js";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));

export const workflowBuiltinPresetIdSchema = z.enum([
  "arena-compare",
  "tdd-critic-loop",
  "parallel-research",
  "shadow-self-heal",
]);
export type WorkflowBuiltinPresetId = z.infer<typeof workflowBuiltinPresetIdSchema>;

export const workflowRunRecordSchema = z.strictObject({
  id,
  topicId: id,
  rootSnapshotId: id,
  originSessionId: id.nullable().default(null),
  originMessageId: id.nullable().default(null),
  presetId: workflowPresetIdSchema.nullable().default(null),
  presetSource: workflowPresetSourceSchema.default("builtin"),
  triggerSource: workflowTriggerSourceSchema.default("manual"),
  scheduleId: id.nullable().default(null),
  stoppedByUser: z.boolean().default(false),
  title: nonblankText,
  blueprint: workflowBlueprintSchema,
  nodeStates: z.record(z.string().min(1), workflowNodeRuntimeStateSchema).default({}),
  slotThreads: z.record(z.string().min(1), id).default({}),
  edgeBounces: z.record(z.string().min(1), z.int().nonnegative()).default({}),
  status: workflowRunStatusSchema,
  mergedCheckpointId: id.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type WorkflowRunRecord = z.infer<typeof workflowRunRecordSchema>;

export type WorkflowValidationErrorCode =
  | "empty_nodes"
  | "too_many_nodes"
  | "duplicate_node_id"
  | "duplicate_edge_id"
  | "missing_entry_node"
  | "dangling_edge_node"
  | "invalid_fork_branches"
  | "duplicate_branch_key"
  | "unbounded_cycle"
  | "loop_crosses_fork_join"
  | "concurrent_session_slot_conflict"
  | "capability_pack_not_allowed"
  | "invalid_verify_command"
  | "invalid_verify_path"
  | "invalid_agent_type"
  | "incompatible_agent_sandbox"
  | "invalid_blueprint_syntax";

export interface WorkflowValidationError {
  readonly code: WorkflowValidationErrorCode;
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
}

export type WorkflowValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errors: readonly WorkflowValidationError[] };

export interface WorkflowVerifyGateReceiptInput {
  readonly receiptId: string;
  readonly toolName: string;
  readonly ok: boolean;
  readonly argsJson: string;
  readonly fileSha256: string;
  readonly createdAt: string;
}

export interface WorkflowVerifyGateEvalInput {
  readonly gate: WorkflowVerifyGatePredicate;
  readonly currentTreeSha256: string;
  readonly receiptsInTurn: readonly WorkflowVerifyGateReceiptInput[];
  readonly existingFiles?: Readonly<Record<string, { readonly size: number }>>;
  readonly workerReceipt?: WorkerReceipt | null;
}

export type WorkflowVerifyGateEvalResult =
  | {
      readonly status: "passed";
      readonly receiptId: string | null;
      readonly summary: string;
    }
  | {
      readonly status: "needs_host_rerun";
      readonly command: string;
      readonly args: readonly string[];
      readonly argv: readonly string[];
      readonly timeoutMs?: number;
    }
  | {
      readonly status: "failed";
      readonly reason: string;
      readonly receiptId?: string | null;
    };

export type WorkflowNodeOutcome =
  | {
      readonly kind: "task_completed";
      readonly workerReceipt: WorkerReceipt | null;
      readonly snapshotId: string | null;
      readonly reviewRejected?: boolean;
      readonly feedback?: string;
    }
  | {
      readonly kind: "task_failed";
      readonly errorMessage: string;
      readonly snapshotId: string | null;
    }
  | {
      readonly kind: "verify_passed";
      readonly receiptId: string | null;
      readonly summary: string;
      readonly snapshotId: string | null;
      readonly stdout?: string;
      readonly stderr?: string;
    }
  | {
      readonly kind: "verify_failed";
      readonly reason: string;
      readonly receiptId?: string | null;
      readonly snapshotId: string | null;
      readonly stdout?: string;
      readonly stderr?: string;
    }
  | {
      readonly kind: "join_settled";
      readonly mergedSnapshotId: string | null;
    };

export type WorkflowEffect =
  | {
      readonly kind: "fork_snapshots";
      readonly fromSnapshotId: string | null;
      readonly edgeId: string;
      readonly branches: readonly {
        readonly branchKey: string;
        readonly label: string;
        readonly targetNodeId: string;
        readonly promptOverride?: string;
      }[];
    }
  | {
      readonly kind: "dispatch_task_node";
      readonly nodeId: string;
      readonly branchKey: string;
      readonly snapshotId: string | null;
      readonly promptFeedback?: string;
      readonly promptOverride?: string;
    }
  | {
      readonly kind: "run_host_verify";
      readonly nodeId: string;
      readonly branchKey: string;
      readonly snapshotId: string | null;
    }
  | {
      readonly kind: "evaluate_join";
      readonly nodeId: string;
      readonly branchKey: string;
    }
  | {
      readonly kind: "promote_snapshot";
      readonly snapshotId: string;
      readonly branchKey: string;
    }
  | {
      readonly kind: "create_attention";
      readonly attentionType: "READY_FOR_REVIEW" | "NEED_DECISION" | "STALLED_OR_ERROR";
      readonly summary: string;
      readonly branchKeys?: readonly string[];
    }
  | {
      readonly kind: "silent_drop_run";
      readonly reason: string;
    }
  | {
      readonly kind: "fail_run";
      readonly reason: string;
    }
  | {
      readonly kind: "complete_run";
      readonly winningSnapshotId?: string | null;
    };

export interface WorkflowAdvanceInput {
  readonly blueprint: WorkflowBlueprint;
  readonly nodeStates: Readonly<Record<string, WorkflowNodeRuntimeState>>;
  readonly edgeBounces: Readonly<Record<string, number>>;
  readonly completedNodeId: string;
  readonly branchKey: string;
  readonly outcome: WorkflowNodeOutcome;
  readonly nowIso: string;
}

export interface WorkflowAdvanceResult {
  readonly nodeStates: Record<string, WorkflowNodeRuntimeState>;
  readonly edgeBounces: Record<string, number>;
  readonly nextRunStatus: WorkflowRunStatus;
  readonly effects: readonly WorkflowEffect[];
}

export interface WorkflowJoinBranchResult {
  readonly branchKey: string;
  readonly label: string;
  readonly snapshotId: string;
  readonly verified: boolean;
  readonly headManifest: Readonly<WorkspaceManifest>;
  readonly readSet: Readonly<SnapshotReadSet>;
  readonly writeSet?: readonly CheckpointFileChange[];
}

export interface WorkflowEvaluateJoinInput {
  readonly joinNode: WorkflowJoinNode;
  readonly branchResults: readonly WorkflowJoinBranchResult[];
  readonly baseManifest: Readonly<WorkspaceManifest>;
  readonly liveManifest: Readonly<WorkspaceManifest>;
  readonly hasDownstreamEdge: boolean;
}

export type WorkflowEvaluateJoinResult =
  | {
      readonly decision: "promote_directly";
      readonly winningSnapshotIds: readonly string[];
      readonly mergedManifest: WorkspaceManifest;
      readonly mergedWriteSet: readonly CheckpointFileChange[];
    }
  | {
      readonly decision: "materialize_merged_snapshot";
      readonly sourceSnapshotIds: readonly string[];
      readonly mergedManifest: WorkspaceManifest;
      readonly mergedWriteSet: readonly CheckpointFileChange[];
      readonly mergedReadSet: SnapshotReadSet;
    }
  | {
      readonly decision: "suspend_human_compare";
      readonly attentionType: "READY_FOR_REVIEW" | "NEED_DECISION";
      readonly candidateBranchKeys: readonly string[];
      readonly reason: string;
      readonly conflictingPaths?: readonly string[];
    }
  | {
      readonly decision: "silent_drop";
      readonly reason: string;
    };

export interface WorkflowPresetBuildArgs {
  readonly title?: string;
  readonly prompt?: string;
  readonly verifyCommand?: string;
  readonly branches?: readonly string[];
  readonly maxBounces?: number;
  readonly capabilityPacks?: readonly CapabilityPackId[];
  readonly args?: Readonly<Record<string, unknown>>;
  readonly agentType?: AgentType;
  readonly skills?: readonly string[];
}

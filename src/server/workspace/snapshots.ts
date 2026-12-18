import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import {
  type CapabilityPackId,
  type SnapshotSandboxMode,
  snapshotSandboxModeSchema,
} from "../../shared/agent-primitives.js";
import type { WorkerReceipt } from "../../shared/session-protocol.js";
import type { WorkflowVerifyGatePredicate } from "../../shared/workflow-protocol.js";
import {
  normalizeWorkspaceRelPath,
  type SafeWorkspaceRelPath,
} from "../../shared/workspace-path.js";
import {
  type Checkpoint,
  type CheckpointFileChange,
  type CheckpointKind,
  checkpointFileChangeSchema,
  type DeskSnapshotFileDiffResponse,
  deskSnapshotFileDiffResponseSchema,
  type SnapshotDiffChangeKind,
  type SnapshotStatus,
  type SnapshotVerifyReceiptExcerpt,
  snapshotStatusSchema,
} from "../../shared/workspace-protocol.js";
import { MAX_CALLER_DEPTH } from "../infra/agent-catalog.js";
import {
  canonicalizeExecArgv,
  isTreeHashExecTool,
  TOOL_OUTPUT_MAX_LINES,
} from "../infra/exec-argv.js";
import {
  decodeText,
  encodeText,
  nowIso,
  type Row,
  sqlEnumList,
  stmt,
} from "../infra/sql-primitives.js";
import {
  getSqliteExecutor,
  registerSchemaDdl,
  type SqliteExecutor,
  type SqliteExecutorTarget,
} from "../infra/sqlite-executor.js";
import {
  type CowReadonlyMount,
  diffManifests,
  type SnapshotReadSet,
  snapshotReadSetSchema,
  type WorkspaceManifest,
  type WorkspaceManifestEntry,
  workspaceManifestSchema,
} from "../infra/workspace-manifest.js";
import {
  deleteRewindJournal,
  ensureCheckpointsDdl,
  insertCheckpoint,
  prepareCheckpointDiffAssets,
  recordRewindJournal,
} from "./checkpoints.js";
import {
  ensureWorkspaceDeskDirs,
  hashFileCached,
  pruneEmptyParents,
  removePathWithRetry,
  resolveSafeWorkspacePath,
  resolveVerifiedCowSandboxMounts,
  scanWorkspaceManifest,
  storeWorkspaceBlob,
  teardownSandboxDir,
} from "./workspace-fs.js";

/* -------------------------------------------------------------------------- */
/* 1. Snapshot Records, Schemas & Conflict Contracts                          */
/* -------------------------------------------------------------------------- */

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const nonblankText = z.string().refine((text) => text.trim().length > 0 && !text.includes("\0"));
const safeText = z.string().refine((text) => !text.includes("\0"));

const snapshotConflictReasonSchema = z.enum([
  "write_write_conflict",
  "read_write_conflict",
  "live_workspace_drift",
]);
export type SnapshotConflictReason = z.infer<typeof snapshotConflictReasonSchema>;

const snapshotConflictEntrySchema = z.strictObject({
  path: nonblankText,
  reason: snapshotConflictReasonSchema,
  snapshotIds: z.array(id).default([]),
});
export type SnapshotConflictEntry = z.infer<typeof snapshotConflictEntrySchema>;

const snapshotRecordSchema = z.strictObject({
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

type SnapshotPromotionCheckResult =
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

type SnapshotDisjointMergeResult =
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

type ChildCapabilityValidationResult =
  | {
      readonly ok: true;
      readonly allowedPacks: readonly CapabilityPackId[];
    }
  | {
      readonly ok: false;
      readonly code: "depth_limit_exceeded" | "capability_pack_escalation";
      readonly reason: string;
    };

/* -------------------------------------------------------------------------- */
/* 2. Pure Snapshot Merge, Capability & Write-Scope Policy                    */
/* -------------------------------------------------------------------------- */

function cloneManifest(manifest: Readonly<WorkspaceManifest>): WorkspaceManifest {
  const copy: WorkspaceManifest = {};
  for (const [relPath, entry] of Object.entries(manifest)) {
    copy[relPath] = { ...entry };
  }
  return copy;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function applyWriteSetToManifest(
  target: WorkspaceManifest,
  headManifest: Readonly<WorkspaceManifest>,
  writeSet: readonly CheckpointFileChange[],
): void {
  for (const change of writeSet) {
    if (change.change === "deleted") {
      delete target[change.path];
      continue;
    }
    const nextEntry = headManifest[change.path];
    if (nextEntry) {
      target[change.path] = { ...nextEntry };
    }
  }
}

function computeTreeSha256(manifest: Readonly<WorkspaceManifest>): string {
  const hash = createHash("sha256");
  const sortedPaths = Object.keys(manifest).sort();
  for (const relPath of sortedPaths) {
    const entry = manifest[relPath];
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.sha256}\0${entry.size}\n`);
  }
  return hash.digest("hex");
}

function evaluateSinglePromotion(input: {
  baseManifest: Readonly<WorkspaceManifest>;
  headManifest: Readonly<WorkspaceManifest>;
  readSet: Readonly<SnapshotReadSet>;
  liveManifest: Readonly<WorkspaceManifest>;
  snapshotId?: string;
}): SnapshotPromotionCheckResult {
  const writeSet = diffManifests(input.baseManifest, input.headManifest);
  const checkedPaths = sortedUnique([
    ...writeSet.map((change) => change.path),
    ...Object.keys(input.readSet),
  ]);
  const snapshotIds = input.snapshotId ? [input.snapshotId] : [];
  const conflicts: SnapshotConflictEntry[] = [];

  for (const relPath of checkedPaths) {
    const baseSha = input.baseManifest[relPath]?.sha256;
    const liveSha = input.liveManifest[relPath]?.sha256;
    if (liveSha !== baseSha) {
      conflicts.push({
        path: relPath,
        reason: "live_workspace_drift",
        snapshotIds,
      });
    }
  }

  if (conflicts.length > 0) {
    return {
      conflictFree: false,
      reason: "live_workspace_drift",
      conflictingPaths: conflicts.map((entry) => entry.path),
      conflicts,
    };
  }

  const targetManifest = cloneManifest(input.liveManifest);
  applyWriteSetToManifest(targetManifest, input.headManifest, writeSet);
  return {
    conflictFree: true,
    targetManifest,
    writeSet,
    conflicts: [],
  };
}

function applyBranchOverlayToManifest(input: {
  baseManifest: Readonly<WorkspaceManifest>;
  headManifest: Readonly<WorkspaceManifest>;
  liveManifest: Readonly<WorkspaceManifest>;
}): {
  readonly targetManifest: WorkspaceManifest;
  readonly branchWriteSet: readonly CheckpointFileChange[];
  readonly effectiveWriteSet: readonly CheckpointFileChange[];
  readonly overwrittenDriftPaths: readonly string[];
} {
  const branchWriteSet = diffManifests(input.baseManifest, input.headManifest);
  const overwrittenDriftPaths: string[] = [];
  for (const change of branchWriteSet) {
    const baseSha = input.baseManifest[change.path]?.sha256;
    const liveSha = input.liveManifest[change.path]?.sha256;
    const branchSha = input.headManifest[change.path]?.sha256;
    if (liveSha !== baseSha && liveSha !== branchSha) {
      overwrittenDriftPaths.push(change.path);
    }
  }
  const targetManifest = cloneManifest(input.liveManifest);
  applyWriteSetToManifest(targetManifest, input.headManifest, branchWriteSet);
  const effectiveWriteSet = diffManifests(input.liveManifest, targetManifest);
  return {
    targetManifest,
    branchWriteSet,
    effectiveWriteSet,
    overwrittenDriftPaths: sortedUnique(overwrittenDriftPaths),
  };
}

type BranchPathRef = {
  readonly idx: number;
  readonly snapshotId: string;
  readonly baseManifest: Readonly<WorkspaceManifest>;
};

type IndexedBranch = {
  readonly branch: SnapshotMergeBranchInput;
  readonly writeSet: readonly CheckpointFileChange[];
};

function pushPathRef(map: Map<string, BranchPathRef[]>, relPath: string, ref: BranchPathRef): void {
  const list = map.get(relPath);
  if (list) list.push(ref);
  else map.set(relPath, [ref]);
}

function indexMergeBranches(
  fallbackBaseManifest: Readonly<WorkspaceManifest>,
  branches: readonly SnapshotMergeBranchInput[],
): {
  indexed: IndexedBranch[];
  writersByPath: Map<string, BranchPathRef[]>;
  readersByPath: Map<string, BranchPathRef[]>;
} {
  const indexed: IndexedBranch[] = [];
  const writersByPath = new Map<string, BranchPathRef[]>();
  const readersByPath = new Map<string, BranchPathRef[]>();

  for (let idx = 0; idx < branches.length; idx += 1) {
    const branch = branches[idx];
    if (!branch) continue;
    const branchBase = branch.baseManifest ?? fallbackBaseManifest;
    const writeSet = branch.writeSet ?? diffManifests(branchBase, branch.headManifest);
    indexed.push({ branch, writeSet });
    const ref: BranchPathRef = { idx, snapshotId: branch.snapshotId, baseManifest: branchBase };
    for (const change of writeSet) pushPathRef(writersByPath, change.path, ref);
    for (const readPath of Object.keys(branch.readSet)) pushPathRef(readersByPath, readPath, ref);
  }
  return { indexed, writersByPath, readersByPath };
}

function collectDisjointMergeConflicts(
  liveManifest: Readonly<WorkspaceManifest>,
  writersByPath: ReadonlyMap<string, readonly BranchPathRef[]>,
  readersByPath: ReadonlyMap<string, readonly BranchPathRef[]>,
  allowReadWriteOverlap: boolean,
): SnapshotConflictEntry[] {
  const conflicts: SnapshotConflictEntry[] = [];
  const allPaths = sortedUnique([...writersByPath.keys(), ...readersByPath.keys()]);

  for (const relPath of allPaths) {
    const writers = writersByPath.get(relPath) ?? [];
    const readers = readersByPath.get(relPath) ?? [];
    const distinctWriterCount = new Set(writers.map((ref) => ref.idx)).size;
    if (distinctWriterCount > 1) {
      conflicts.push({
        path: relPath,
        reason: "write_write_conflict",
        snapshotIds: sortedUnique(writers.map((ref) => ref.snapshotId)),
      });
    }
    const hasCrossBranchReadWrite =
      !allowReadWriteOverlap &&
      writers.length > 0 &&
      readers.some((reader) => writers.some((writer) => writer.idx !== reader.idx));
    if (hasCrossBranchReadWrite) {
      conflicts.push({
        path: relPath,
        reason: "read_write_conflict",
        snapshotIds: sortedUnique([...readers, ...writers].map((ref) => ref.snapshotId)),
      });
    }
    const liveSha = liveManifest[relPath]?.sha256;
    const driftedRefs = [...writers, ...readers].filter(
      (ref) => liveSha !== ref.baseManifest[relPath]?.sha256,
    );
    if (driftedRefs.length > 0) {
      conflicts.push({
        path: relPath,
        reason: "live_workspace_drift",
        snapshotIds: sortedUnique(driftedRefs.map((ref) => ref.snapshotId)),
      });
    }
  }
  return conflicts;
}

function resolvePrimaryConflictReason(
  conflicts: readonly SnapshotConflictEntry[],
): SnapshotConflictReason {
  if (conflicts.some((entry) => entry.reason === "write_write_conflict")) {
    return "write_write_conflict";
  }
  if (conflicts.some((entry) => entry.reason === "read_write_conflict")) {
    return "read_write_conflict";
  }
  return "live_workspace_drift";
}

function evaluateDisjointMerge(input: {
  baseManifest?: Readonly<WorkspaceManifest>;
  liveManifest: Readonly<WorkspaceManifest>;
  branches: readonly SnapshotMergeBranchInput[];
  allowReadWriteOverlap?: boolean;
}): SnapshotDisjointMergeResult {
  const { indexed, writersByPath, readersByPath } = indexMergeBranches(
    input.baseManifest ?? {},
    input.branches,
  );
  const conflicts = collectDisjointMergeConflicts(
    input.liveManifest,
    writersByPath,
    readersByPath,
    Boolean(input.allowReadWriteOverlap),
  );
  if (conflicts.length > 0) {
    return {
      conflictFree: false,
      reason: resolvePrimaryConflictReason(conflicts),
      conflictingPaths: sortedUnique(conflicts.map((entry) => entry.path)),
      conflicts,
    };
  }

  const mergedManifest = cloneManifest(input.liveManifest);
  const mergedWriteSet: CheckpointFileChange[] = [];
  const mergedReadSet: SnapshotReadSet = {};

  const orderedForReadSet = [...indexed].sort((a, b) =>
    a.branch.snapshotId.localeCompare(b.branch.snapshotId),
  );
  for (const { branch, writeSet } of orderedForReadSet) {
    applyWriteSetToManifest(mergedManifest, branch.headManifest, writeSet);
    mergedWriteSet.push(...writeSet);
    for (const [readPath, readSha] of Object.entries(branch.readSet)) {
      if (!(readPath in mergedReadSet)) {
        mergedReadSet[readPath] = readSha;
      }
    }
  }
  mergedWriteSet.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    conflictFree: true,
    mergedManifest,
    mergedWriteSet,
    mergedReadSet,
    conflicts: [],
  };
}

function computeCascadingDropIds(
  rootId: string,
  allSnapshots: ReadonlyArray<{ readonly id: string; readonly parentSnapshotId: string | null }>,
): string[] {
  if (!rootId) return [];
  const childrenByParent = new Map<string, string[]>();
  for (const snapshot of allSnapshots) {
    if (!snapshot.parentSnapshotId) continue;
    const list = childrenByParent.get(snapshot.parentSnapshotId);
    if (list) list.push(snapshot.id);
    else childrenByParent.set(snapshot.parentSnapshotId, [snapshot.id]);
  }

  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const result: string[] = [];

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (!current) continue;
    result.push(current);
    const children = childrenByParent.get(current);
    if (!children) continue;
    for (const childId of [...children].sort()) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }
  return result;
}

function validateChildCapabilities(input: {
  parentDepth: number;
  childDepth: number;
  parentPacks: readonly CapabilityPackId[];
  requestedPacks?: readonly CapabilityPackId[] | null;
}): ChildCapabilityValidationResult {
  const { parentDepth, childDepth, parentPacks, requestedPacks } = input;
  const validParent =
    Number.isInteger(parentDepth) && parentDepth >= 0 && parentDepth <= MAX_CALLER_DEPTH;
  const validChild =
    Number.isInteger(childDepth) && childDepth >= 0 && childDepth <= MAX_CALLER_DEPTH;
  if (!validParent || !validChild || childDepth <= parentDepth) {
    return {
      ok: false,
      code: "depth_limit_exceeded",
      reason: `Invalid child depth transition: parentDepth=${parentDepth}, childDepth=${childDepth} (max ${MAX_CALLER_DEPTH}).`,
    };
  }

  const parentSet = new Set(parentPacks);
  if (requestedPacks === undefined || requestedPacks === null) {
    return { ok: true, allowedPacks: [...parentSet] };
  }

  const escalated: CapabilityPackId[] = [];
  const allowed: CapabilityPackId[] = [];
  const seen = new Set<CapabilityPackId>();
  for (const pack of requestedPacks) {
    if (seen.has(pack)) continue;
    seen.add(pack);
    if (parentSet.has(pack)) allowed.push(pack);
    else escalated.push(pack);
  }
  if (escalated.length > 0) {
    return {
      ok: false,
      code: "capability_pack_escalation",
      reason: `Requested capability packs exceed parent scope: ${escalated.sort().join(", ")}.`,
    };
  }
  return { ok: true, allowedPacks: allowed };
}

function normalizeScopeCandidatePath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("\0")) return null;
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) return null;
  const parts = trimmed.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

const GLOB_TOKEN_RE = /\*\*\/|\/\*\*|\*\*|\*|\?|[.+^${}()|[\]\\]/g;

function compileGlobPattern(rawPattern: string): RegExp | null {
  const cleaned = rawPattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.+\//, "");
  const isTrailingDir = cleaned.endsWith("/");
  const stripped = isTrailingDir ? cleaned.replace(/\/+$/, "") : cleaned;
  if (!stripped) return null;
  const hasGlobMeta = /[*?]/.test(stripped);
  const body = stripped.replace(GLOB_TOKEN_RE, (tok) => {
    if (tok === "**/") return "(?:.+/)?";
    if (tok === "/**") return "/.+";
    if (tok === "**") return ".*";
    if (tok === "*") return "[^/]*";
    if (tok === "?") return "[^/]";
    return `\\${tok}`;
  });
  const suffix = isTrailingDir ? "/.+" : hasGlobMeta ? "" : "(?:/.+)?";
  return new RegExp(`^${body}${suffix}$`);
}

function matchesWriteScope(rawPath: unknown, patterns: readonly string[]): boolean {
  const candidate = normalizeScopeCandidatePath(rawPath);
  if (!candidate || patterns.length === 0) return false;
  return patterns.some((pat) => compileGlobPattern(pat)?.test(candidate) === true);
}

export const SnapshotMergePolicy = Object.freeze({
  computeTreeSha256,
  diffManifests,
  evaluateSinglePromotion,
  applyBranchOverlayToManifest,
  evaluateDisjointMerge,
  computeCascadingDropIds,
  validateChildCapabilities,
  matchesWriteScope,
});

/* -------------------------------------------------------------------------- */
/* 3. Pure Algebraic VerifyGate Evaluation                                    */
/* -------------------------------------------------------------------------- */

export interface WorkflowVerifyGateReceiptInput {
  readonly receiptId: string;
  readonly toolName: string;
  readonly ok: boolean;
  readonly argsJson: string;
  readonly fileSha256: string;
  readonly createdAt: string;
}

type WorkflowVerifyGateEvalInput = {
  readonly gate: WorkflowVerifyGatePredicate;
  readonly currentTreeSha256: string;
  readonly receiptsInTurn: readonly WorkflowVerifyGateReceiptInput[];
  readonly existingFiles?: Readonly<Record<string, { readonly size: number }>>;
  readonly workerReceipt?: WorkerReceipt | null;
};

type WorkflowVerifyGateEvalResult =
  | { readonly status: "passed"; readonly receiptId: string | null; readonly summary: string }
  | {
      readonly status: "needs_host_rerun";
      readonly command: string;
      readonly args: readonly string[];
      readonly argv: readonly string[];
      readonly timeoutMs?: number;
    }
  | { readonly status: "failed"; readonly reason: string; readonly receiptId?: string | null };

type WorkflowVerifyGateEvalExtendedInput = WorkflowVerifyGateEvalInput & {
  readonly hostRerunAttempted?: boolean;
  readonly hostRerunFailureReason?: string;
  readonly hostRerunReceiptId?: string | null;
  readonly hasPendingAsk?: boolean;
};

function parseReceiptArgv(receipt: WorkflowVerifyGateReceiptInput): string[] | null {
  try {
    const parsed = JSON.parse(receipt.argsJson) as { command?: unknown; args?: unknown };
    if (typeof parsed?.command !== "string") return null;
    const explicitArgs = Array.isArray(parsed.args)
      ? parsed.args.filter((v): v is string => typeof v === "string")
      : undefined;
    const canon = canonicalizeExecArgv(parsed.command, explicitArgs);
    return canon.ok ? canon.argv : null;
  } catch {
    return null;
  }
}

function evaluateScriptGate(
  gate: Extract<WorkflowVerifyGatePredicate, { kind: "script_exit_zero" }>,
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  const target = canonicalizeExecArgv(gate.command, gate.args);
  if (!target.ok) {
    return { status: "failed", reason: target.message, receiptId: null };
  }
  const treeHash = input.currentTreeSha256.trim();
  const targetJson = JSON.stringify(target.argv);
  const matched = [...input.receiptsInTurn]
    .reverse()
    .find((r) =>
      [
        treeHash.length > 0,
        r.ok,
        isTreeHashExecTool(r.toolName),
        r.fileSha256 === treeHash,
        JSON.stringify(parseReceiptArgv(r)) === targetJson,
      ].every(Boolean),
    );
  if (matched) {
    return {
      status: "passed",
      receiptId: matched.receiptId,
      summary: `Verified via receipt (${target.argv.join(" ")})`,
    };
  }
  if (input.hostRerunAttempted) {
    return {
      status: "failed",
      reason: input.hostRerunFailureReason ?? "Host verification script failed.",
      receiptId: input.hostRerunReceiptId ?? null,
    };
  }
  return {
    status: "needs_host_rerun",
    command: gate.command,
    args: gate.args ?? [],
    argv: target.argv,
    ...(gate.timeoutMs !== undefined ? { timeoutMs: gate.timeoutMs } : {}),
  };
}

function evaluateFilesExistGate(
  gate: Extract<WorkflowVerifyGatePredicate, { kind: "files_exist" }>,
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  const sizes = new Map<string, number>();
  Object.entries(input.existingFiles ?? {}).forEach(([k, v]) => {
    const norm = normalizeWorkspaceRelPath(k);
    sizes.set(norm.ok ? norm.relPath : k, v.size);
  });
  const missing = gate.paths.filter((rawPath) => {
    const norm = normalizeWorkspaceRelPath(rawPath);
    return !(norm.ok && Number(sizes.get(norm.relPath)) > 0);
  });
  return missing.length === 0
    ? { status: "passed", receiptId: null, summary: `Verified ${gate.paths.length} file(s)` }
    : {
        status: "failed",
        reason: `Missing or empty files: ${missing.join(", ")}`,
        receiptId: null,
      };
}

function evaluateReceiptStatusGate(
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  const wr = input.workerReceipt;
  const ok = [
    Boolean(wr),
    wr?.status === "done",
    wr?.verificationStatus !== "failed",
    !wr?.needs_user_input,
    !wr?.blocker,
    !input.hasPendingAsk,
  ].every(Boolean);
  if (ok) {
    return { status: "passed", receiptId: null, summary: "Worker receipt completed cleanly." };
  }
  return {
    status: "failed",
    reason: input.hasPendingAsk
      ? "Worker still has a pending ask."
      : wr?.verificationStatus === "failed"
        ? "Worker receipt verification failed."
        : `Worker receipt not done (status=${String(wr?.status ?? "missing")}).`,
    receiptId: null,
  };
}

export function evaluateVerifyGate(
  input: WorkflowVerifyGateEvalExtendedInput,
): WorkflowVerifyGateEvalResult {
  if (input.gate.kind === "script_exit_zero") return evaluateScriptGate(input.gate, input);
  if (input.gate.kind === "files_exist") return evaluateFilesExistGate(input.gate, input);
  return evaluateReceiptStatusGate(input);
}

/* -------------------------------------------------------------------------- */
/* 4. Manifest Tree Staging & Two-Phase Atomic Filesystem Apply               */
/* -------------------------------------------------------------------------- */

type StagedWriteItem = {
  readonly relPath: string;
  readonly stageAbs: string;
  readonly targetAbs: string;
  readonly entry: WorkspaceManifestEntry;
};

type StagedDeleteItem = {
  readonly relPath: string;
  readonly absPath: string;
  readonly rootRealPath: string;
};

type PreparedTreeStagePlan = {
  readonly workspacePath: string;
  readonly blobsDir: string;
  readonly stageDir: string;
  readonly currentManifest: Record<string, WorkspaceManifestEntry>;
  readonly targetTree: Record<string, WorkspaceManifestEntry>;
  readonly stagedWrites: readonly StagedWriteItem[];
  readonly toDelete: readonly StagedDeleteItem[];
};

export function persistSandboxBlobs(
  workspacePath: string,
  sourceDir: string,
  manifest: Readonly<Record<string, WorkspaceManifestEntry>>,
): void {
  const { blobsDir } = ensureWorkspaceDeskDirs(workspacePath);
  for (const [relPath, entry] of Object.entries(manifest)) {
    const norm = normalizeWorkspaceRelPath(relPath);
    if (!norm.ok) continue;
    const srcAbs = path.join(sourceDir, ...norm.relPath.split("/"));
    storeWorkspaceBlob(blobsDir, srcAbs, entry.sha256);
  }
}

function collectStagedDeletes(
  workspacePath: string,
  currentManifest: Record<string, WorkspaceManifestEntry>,
  targetTree: Record<string, WorkspaceManifestEntry>,
): StagedDeleteItem[] {
  const toDelete: StagedDeleteItem[] = [];
  for (const relPath of Object.keys(currentManifest)) {
    if (relPath in targetTree) continue;
    const safe = resolveSafeWorkspacePath(workspacePath, relPath);
    if (safe.ok && existsSync(safe.absPath)) {
      toDelete.push({ relPath, absPath: safe.absPath, rootRealPath: safe.rootRealPath });
    }
  }
  return toDelete;
}

function publishVerifiedBlob(blobPath: string, bytes: Buffer): void {
  const temp = `${blobPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, bytes, { flag: "wx" });
    try {
      linkSync(temp, blobPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

function readVerifiedSource(root: string, relPath: string, sha256: string): Buffer | null {
  const safe = resolveSafeWorkspacePath(root, relPath);
  if (!safe.ok || safe.relPath !== relPath) return null;
  const file = safe.absPath;
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  if (realpathSync.native(file) !== file) return null;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || realpathSync.native(file) !== file) return null;
    const current = lstatSync(file);
    if (opened.dev !== current.dev || opened.ino !== current.ino) return null;
    const bytes = readFileSync(fd);
    return createHash("sha256").update(bytes).digest("hex") === sha256 ? bytes : null;
  } finally {
    closeSync(fd);
  }
}

function prepareSourceBlobs(
  workspacePath: string,
  blobsDir: string,
  current: Record<string, WorkspaceManifestEntry>,
  target: Record<string, WorkspaceManifestEntry>,
  writes: ReadonlySet<string> | undefined,
  sandboxes: readonly string[],
): boolean {
  const passthrough = new Map<string, string>();
  for (const [rel, { sha256 }] of Object.entries(target)) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return false;
    if (
      writes &&
      !writes.has(rel) &&
      Object.hasOwn(current, rel) &&
      current[rel]?.sha256 === sha256
    ) {
      passthrough.set(rel, sha256);
      continue;
    }
    const blob = path.join(blobsDir, sha256);
    if (lstatSync(blob, { throwIfNoEntry: false })) continue;
    const found = sandboxes.some((dir) => {
      const bytes = readVerifiedSource(dir, rel, sha256);
      if (!bytes) return false;
      publishVerifiedBlob(blob, bytes);
      return true;
    });
    if (!found) return false;
  }
  for (const [rel, sha256] of passthrough) {
    const blob = path.join(blobsDir, sha256);
    const bytes = readVerifiedSource(workspacePath, rel, sha256);
    if (!bytes) return false;
    if (!lstatSync(blob, { throwIfNoEntry: false })) publishVerifiedBlob(blob, bytes);
  }
  return true;
}

function stageTargetTreeBlobs(input: {
  workspacePath: string;
  blobsDir: string;
  stageDir: string;
  currentManifest: Record<string, WorkspaceManifestEntry>;
  targetTree: Record<string, WorkspaceManifestEntry>;
}): { ok: true; stagedWrites: StagedWriteItem[] } | { ok: false } {
  const stagedWrites: StagedWriteItem[] = [];
  for (const [relPath, entry] of Object.entries(input.targetTree)) {
    const safe = resolveSafeWorkspacePath(input.workspacePath, relPath);
    if (!safe.ok || safe.relPath !== relPath || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      return { ok: false };
    }
    const blobPath = path.join(input.blobsDir, entry.sha256);
    const blobStat = lstatSync(blobPath, { throwIfNoEntry: false });
    if (!blobStat?.isFile()) return { ok: false };
    const cur = input.currentManifest[relPath];
    const needsWrite = !cur || cur.sha256 !== entry.sha256 || !existsSync(safe.absPath);
    let blobBytes: Buffer;
    try {
      blobBytes = readFileSync(blobPath);
    } catch {
      return { ok: false };
    }
    const actualHash = createHash("sha256").update(blobBytes).digest("hex");
    if (actualHash !== entry.sha256) return { ok: false };
    if (!needsWrite) continue;
    const stageAbs = path.join(input.stageDir, ...relPath.split("/"));
    mkdirSync(path.dirname(stageAbs), { recursive: true });
    writeFileSync(stageAbs, blobBytes);
    stagedWrites.push({ relPath, stageAbs, targetAbs: safe.absPath, entry });
  }
  return { ok: true, stagedWrites };
}

export function prepareManifestTreeStage(input: {
  workspacePath: string | null | undefined;
  targetTree: Record<string, WorkspaceManifestEntry>;
  currentManifest?: Record<string, WorkspaceManifestEntry>;
  sourceSandboxDir?: string | null;
  sourceSandboxDirs?: readonly string[];
  promotionWritePaths?: ReadonlySet<string>;
}):
  | { ok: true; plan: PreparedTreeStagePlan }
  | { ok: false; code: "workspace_not_bound" | "manifest_missing" } {
  if (!input.workspacePath || !existsSync(input.workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const missing = { ok: false, code: "manifest_missing" } as const;
  const desk = path.join(input.workspacePath, ".desk");
  const blobsDir = path.join(desk, "blobs");
  let currentManifest: Record<string, WorkspaceManifestEntry>;
  try {
    for (const dir of [desk, blobsDir]) {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) return missing;
    }
    ensureWorkspaceDeskDirs(input.workspacePath);
    currentManifest = input.currentManifest ?? scanWorkspaceManifest(input.workspacePath);
    const sandboxes = [...(input.sourceSandboxDirs ?? [])];
    if (input.sourceSandboxDir) sandboxes.push(input.sourceSandboxDir);
    if (
      (input.promotionWritePaths || sandboxes.length > 0) &&
      !prepareSourceBlobs(
        input.workspacePath,
        blobsDir,
        currentManifest,
        input.targetTree,
        input.promotionWritePaths,
        sandboxes,
      )
    ) {
      return missing;
    }
  } catch {
    return missing;
  }
  const stageDir = path.join(input.workspacePath, ".desk", `.rewind_stage_${randomUUID()}`);
  try {
    const toDelete = collectStagedDeletes(input.workspacePath, currentManifest, input.targetTree);
    const staged = stageTargetTreeBlobs({
      workspacePath: input.workspacePath,
      blobsDir,
      stageDir,
      currentManifest,
      targetTree: input.targetTree,
    });
    if (!staged.ok) {
      removePathWithRetry(stageDir);
      return { ok: false, code: "manifest_missing" };
    }
    return {
      ok: true,
      plan: {
        workspacePath: input.workspacePath,
        blobsDir,
        stageDir,
        currentManifest,
        targetTree: input.targetTree,
        stagedWrites: staged.stagedWrites,
        toDelete,
      },
    };
  } catch (err) {
    removePathWithRetry(stageDir);
    throw err;
  }
}

function verifyFileSha256(absPath: string, expectedSha256: string): boolean {
  const bytes = readFileSync(absPath);
  return createHash("sha256").update(bytes).digest("hex") === expectedSha256;
}

function restoreWrittenStageFiles(
  blobsDir: string,
  writtenItems: ReadonlyArray<{ targetAbs: string; stageAbs: string; sha256: string }>,
): void {
  for (const item of writtenItems) {
    if (existsSync(item.stageAbs)) continue;
    const blobPath = path.join(blobsDir, item.sha256);
    const source = existsSync(blobPath)
      ? blobPath
      : existsSync(item.targetAbs)
        ? item.targetAbs
        : null;
    if (!source) continue;
    mkdirSync(path.dirname(item.stageAbs), { recursive: true });
    copyFileSync(source, item.stageAbs);
  }
}

function rollbackStagedApply(
  plan: PreparedTreeStagePlan,
  writtenItems: ReadonlyArray<{ relPath: string; targetAbs: string }>,
  deletedItems: ReadonlyArray<{ relPath: string; absPath: string }>,
): void {
  for (const item of writtenItems) {
    const prev = plan.currentManifest[item.relPath];
    const prevBlob = prev ? path.join(plan.blobsDir, prev.sha256) : null;
    if (prevBlob && existsSync(prevBlob)) {
      mkdirSync(path.dirname(item.targetAbs), { recursive: true });
      copyFileSync(prevBlob, item.targetAbs);
    } else if (existsSync(item.targetAbs)) {
      rmSync(item.targetAbs, { force: true });
    }
  }
  for (const item of deletedItems) {
    const prev = plan.currentManifest[item.relPath];
    const prevBlob = prev ? path.join(plan.blobsDir, prev.sha256) : null;
    if (prevBlob && existsSync(prevBlob)) {
      mkdirSync(path.dirname(item.absPath), { recursive: true });
      copyFileSync(prevBlob, item.absPath);
    }
  }
}

export function applyStagedTreeFs(plan: PreparedTreeStagePlan): {
  restoredFiles: string[];
  postApplyManifest: Record<string, WorkspaceManifestEntry>;
} {
  const restoredFiles: string[] = [];
  const deletedItems: Array<{ relPath: string; absPath: string }> = [];
  const writtenItems: Array<{
    relPath: string;
    targetAbs: string;
    stageAbs: string;
    sha256: string;
  }> = [];
  const postApplyManifest: Record<string, WorkspaceManifestEntry> = { ...plan.targetTree };
  try {
    for (const item of plan.toDelete) {
      if (!existsSync(item.absPath)) continue;
      rmSync(item.absPath, { force: true });
      pruneEmptyParents(path.dirname(item.absPath), item.rootRealPath);
      deletedItems.push({ relPath: item.relPath, absPath: item.absPath });
      restoredFiles.push(item.relPath);
    }
    for (const item of plan.stagedWrites) {
      if (!existsSync(item.stageAbs)) {
        const blobPath = path.join(plan.blobsDir, item.entry.sha256);
        if (!existsSync(blobPath) || !verifyFileSha256(blobPath, item.entry.sha256)) {
          throw new Error(`Missing staged file for ${item.relPath}: ${item.stageAbs}`);
        }
        mkdirSync(path.dirname(item.stageAbs), { recursive: true });
        copyFileSync(blobPath, item.stageAbs);
      }
      mkdirSync(path.dirname(item.targetAbs), { recursive: true });
      renameSync(item.stageAbs, item.targetAbs);
      writtenItems.push({
        relPath: item.relPath,
        targetAbs: item.targetAbs,
        stageAbs: item.stageAbs,
        sha256: item.entry.sha256,
      });
      const st = statSync(item.targetAbs);
      postApplyManifest[item.relPath] = {
        sha256: item.entry.sha256,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
      };
      restoredFiles.push(item.relPath);
    }
    try {
      removePathWithRetry(plan.stageDir);
    } catch {
      // Best-effort cleanup of empty stage directory after successful apply.
    }
    return { restoredFiles: [...new Set(restoredFiles)].sort(), postApplyManifest };
  } catch (err) {
    restoreWrittenStageFiles(plan.blobsDir, writtenItems);
    rollbackStagedApply(plan, writtenItems, deletedItems);
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/* 5. Snapshot Lineage, Unified Diff & Read-Only Snapshot File Access         */
/* -------------------------------------------------------------------------- */

const snapshotFromRow = (row: Row): SnapshotRecord =>
  snapshotRecordSchema.parse({
    id: row.id,
    topicId: row.topic_id,
    parentSnapshotId: row.parent_snapshot_id ?? null,
    ownerThreadId: row.owner_thread_id ?? null,
    workflowRunId: row.workflow_run_id ?? null,
    branchKey: row.branch_key ?? "main",
    sandboxMode: row.sandbox_mode,
    status: row.status,
    sandboxRelDir: row.sandbox_rel_dir ?? null,
    baseManifest: JSON.parse(String(row.base_manifest_json ?? "{}")),
    headManifest: JSON.parse(String(row.head_manifest_json ?? "{}")),
    readSet: JSON.parse(String(row.read_set_json ?? "{}")),
    writeSet: JSON.parse(String(row.write_set_json ?? "[]")),
    verifyReceiptId: row.verify_receipt_id ?? null,
    verifySummary: decodeText(row.verify_summary),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

const MAX_ANCESTOR_HOPS = 64;

function getSnapshotById(db: DatabaseSync, snapshotId: string): SnapshotRecord | null {
  const row = stmt(db, "SELECT * FROM snapshots WHERE id = ?").get(snapshotId);
  return row ? snapshotFromRow(row) : null;
}

function listSnapshotAncestorChain(db: DatabaseSync, snapshotId: string): SnapshotRecord[] {
  const chain: SnapshotRecord[] = [];
  const seen = new Set<string>();
  let cursor: string | null = snapshotId;
  while (cursor && !seen.has(cursor) && chain.length < MAX_ANCESTOR_HOPS) {
    seen.add(cursor);
    const snap = getSnapshotById(db, cursor);
    if (!snap) break;
    chain.push(snap);
    cursor = snap.parentSnapshotId;
  }
  return chain;
}

function resolveSnapshotLineageOrigin(
  db: DatabaseSync,
  snapshotId: string,
): { origin: SnapshotRecord | null; unpromotedChain: SnapshotRecord[] } {
  const chain = listSnapshotAncestorChain(db, snapshotId);
  if (chain.length === 0) return { origin: null, unpromotedChain: [] };
  const unpromotedNewestFirst: SnapshotRecord[] = [];
  for (let i = 0; i < chain.length; i += 1) {
    const node = chain[i] as SnapshotRecord;
    if (i > 0 && (node.parentSnapshotId === null || node.status === "promoted")) break;
    unpromotedNewestFirst.push(node);
  }
  const unpromotedChain = unpromotedNewestFirst.reverse();
  return { origin: unpromotedChain[0] ?? null, unpromotedChain };
}

const MAX_DIFF_TEXT_BYTES = 256 * 1024;
const MAX_RECEIPT_EXCERPT_BYTES = 8 * 1024;
const MAX_LCS_CELLS = 200_000;
const DIFF_CONTEXT_LINES = 3;

type VerifyReceiptValue = {
  readonly receiptId: string;
  readonly toolName: string;
  readonly argsSummary?: string | undefined;
  readonly ok: boolean;
  readonly durationMs?: number | undefined;
  readonly outputBlobId: string;
  readonly createdAt?: string | undefined;
};

type ReadSnapshotFileDiffInput = {
  readonly topicId: string;
  readonly workspacePath: string | null;
  readonly snapshotId: string;
  readonly relPath: string;
  readonly against?: "base" | "live";
  readonly fallbackBlobDir?: string | null;
  readonly verifyReceipt?: VerifyReceiptValue | null | undefined;
};

type ReadSnapshotFileDiffResult =
  | { readonly ok: true; readonly diff: DeskSnapshotFileDiffResponse }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404;
      readonly code:
        | "invalid_path"
        | "desk_meta_forbidden"
        | "cross_topic_denied"
        | "snapshot_not_found"
        | "workspace_not_bound";
    };

type BoundedFileRead = {
  readonly exists: boolean;
  readonly isBinary: boolean;
  readonly text: string | null;
};

type DiffOp = { readonly kind: "ctx" | "del" | "add"; readonly line: string };

function readBoundedFile(absPath: string): BoundedFileRead {
  const st = statSync(absPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { exists: false, isBinary: false, text: null };
  const buf = readFileSync(absPath);
  const truncated = buf.length > MAX_DIFF_TEXT_BYTES;
  const slice = truncated ? buf.subarray(0, MAX_DIFF_TEXT_BYTES) : buf;
  if (slice.includes(0)) return { exists: true, isBinary: true, text: null };
  const raw = slice.toString("utf8").replaceAll("\0", "");
  const text = truncated ? `${raw}\n... (truncated at 256 KB)` : raw;
  return { exists: true, isBinary: false, text };
}

function splitLinesForDiff(text: string | null): string[] {
  if (!text) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const trimmed = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  return trimmed.length === 0 ? [] : trimmed.split("\n");
}

function buildLinearFallbackOps(
  baseLines: readonly string[],
  branchLines: readonly string[],
): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(baseLines.length, branchLines.length);
  while (prefix < minLen && baseLines[prefix] === branchLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    baseLines[baseLines.length - 1 - suffix] === branchLines[branchLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: "ctx", line: baseLines[i] as string });
  for (let i = prefix; i < baseLines.length - suffix; i += 1) {
    ops.push({ kind: "del", line: baseLines[i] as string });
  }
  for (let i = prefix; i < branchLines.length - suffix; i += 1) {
    ops.push({ kind: "add", line: branchLines[i] as string });
  }
  for (let i = baseLines.length - suffix; i < baseLines.length; i += 1) {
    ops.push({ kind: "ctx", line: baseLines[i] as string });
  }
  return ops;
}

function computeLineDiffOps(
  baseLines: readonly string[],
  branchLines: readonly string[],
): DiffOp[] {
  const m = baseLines.length;
  const n = branchLines.length;
  if (m === 0 && n === 0) return [];
  if (m * n > MAX_LCS_CELLS) return buildLinearFallbackOps(baseLines, branchLines);

  const dp = new Int32Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * stride + j] =
        baseLines[i] === branchLines[j]
          ? (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1
          : Math.max(dp[(i + 1) * stride + j] ?? 0, dp[i * stride + (j + 1)] ?? 0);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (baseLines[i] === branchLines[j]) {
      ops.push({ kind: "ctx", line: baseLines[i] as string });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
      ops.push({ kind: "del", line: baseLines[i] as string });
      i += 1;
    } else {
      ops.push({ kind: "add", line: branchLines[j] as string });
      j += 1;
    }
  }
  while (i < m) ops.push({ kind: "del", line: baseLines[i++] as string });
  while (j < n) ops.push({ kind: "add", line: branchLines[j++] as string });
  return ops;
}

function formatUnifiedDiff(
  relPath: string,
  ops: readonly DiffOp[],
): { unifiedDiff: string; linesAdded: number; linesDeleted: number } {
  let linesAdded = 0;
  let linesDeleted = 0;
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    const op = ops[idx] as DiffOp;
    if (op.kind === "add") {
      linesAdded += 1;
      changedIndices.push(idx);
    } else if (op.kind === "del") {
      linesDeleted += 1;
      changedIndices.push(idx);
    }
  }
  if (changedIndices.length === 0) return { unifiedDiff: "", linesAdded: 0, linesDeleted: 0 };

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else ranges.push({ start, end });
  }

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const range of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let k = 0; k < range.start; k += 1) {
      const op = ops[k] as DiffOp;
      if (op.kind !== "add") oldLine += 1;
      if (op.kind !== "del") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const hunkBody: string[] = [];
    for (let k = range.start; k <= range.end; k += 1) {
      const op = ops[k] as DiffOp;
      if (op.kind === "ctx") {
        oldCount += 1;
        newCount += 1;
        hunkBody.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        hunkBody.push(`-${op.line}`);
      } else {
        newCount += 1;
        hunkBody.push(`+${op.line}`);
      }
    }
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`, ...hunkBody);
  }
  return { unifiedDiff: out.join("\n"), linesAdded, linesDeleted };
}

function collectPathLeakTokens(dirPath: string | null): string[] {
  if (!dirPath) return [];
  const variants = new Set<string>([dirPath, dirPath.replaceAll("\\", "/")]);
  if (existsSync(dirPath)) {
    const real = realpathSync(dirPath);
    variants.add(real);
    variants.add(real.replaceAll("\\", "/"));
  }
  return [...variants].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
}

function sanitizePathLeaks(
  rawText: string,
  sandboxDir: string | null,
  workspacePath: string,
): string {
  let clean = rawText.replaceAll("\0", "");
  for (const token of collectPathLeakTokens(sandboxDir)) {
    clean = clean.replaceAll(token, "<sandbox>");
  }
  for (const token of collectPathLeakTokens(workspacePath)) {
    clean = clean.replaceAll(token, "<workspace>");
  }
  return clean;
}

function readBranchFile(
  db: DatabaseSync,
  snap: SnapshotRecord,
  blobsDir: string,
  relPath: SafeWorkspaceRelPath,
): { file: BoundedFileRead; resolvedSandboxDir: string | null } {
  const chain = listSnapshotAncestorChain(db, snap.id);
  const sandboxDir = chain.find((node) => Boolean(node.sandboxRelDir))?.sandboxRelDir ?? null;
  if (sandboxDir && existsSync(sandboxDir)) {
    const safe = resolveSafeWorkspacePath(sandboxDir, relPath);
    if (safe.ok) {
      return {
        file: readBoundedFile(safe.absPath),
        resolvedSandboxDir: sandboxDir,
      };
    }
  }
  const headEntry = snap.headManifest[relPath];
  if (headEntry) {
    return {
      file: readBoundedFile(path.join(blobsDir, headEntry.sha256)),
      resolvedSandboxDir: sandboxDir,
    };
  }
  return {
    file: { exists: false, isBinary: false, text: null },
    resolvedSandboxDir: sandboxDir,
  };
}

function readVerifyReceiptExcerpt(
  snap: SnapshotRecord,
  verifyReceipt: VerifyReceiptValue | null | undefined,
  blobsDir: string,
  sandboxDir: string | null,
  workspacePath: string,
  fallbackBlobDir?: string | null,
): SnapshotVerifyReceiptExcerpt | null {
  if (!snap.verifyReceiptId || !verifyReceipt || verifyReceipt.receiptId !== snap.verifyReceiptId) {
    return null;
  }
  const primaryBlob = path.join(blobsDir, verifyReceipt.outputBlobId);
  const fallbackBlob = fallbackBlobDir
    ? path.join(fallbackBlobDir, verifyReceipt.outputBlobId)
    : null;
  const blobPath = existsSync(primaryBlob)
    ? primaryBlob
    : fallbackBlob && existsSync(fallbackBlob)
      ? fallbackBlob
      : null;
  let content = "";
  if (blobPath) {
    const buf = readFileSync(blobPath);
    const truncated = buf.length > MAX_RECEIPT_EXCERPT_BYTES;
    const raw = (truncated ? buf.subarray(0, MAX_RECEIPT_EXCERPT_BYTES) : buf).toString("utf8");
    content = sanitizePathLeaks(
      truncated ? `${raw}\n... (truncated at 8 KB)` : raw,
      sandboxDir,
      workspacePath,
    );
  }
  return {
    receiptId: verifyReceipt.receiptId,
    toolName: verifyReceipt.toolName,
    ok: verifyReceipt.ok,
    content,
  };
}

function resolveChangeKind(
  baseFile: BoundedFileRead,
  branchFile: BoundedFileRead,
  baseSha: string | undefined,
  headSha: string | undefined,
): SnapshotDiffChangeKind {
  if (!baseFile.exists && branchFile.exists) return "added";
  if (baseFile.exists && !branchFile.exists) return "deleted";
  if (!baseFile.exists && !branchFile.exists) return "unchanged";
  if (baseFile.isBinary || branchFile.isBinary) {
    return baseSha && headSha && baseSha === headSha ? "unchanged" : "modified";
  }
  return baseFile.text === branchFile.text ? "unchanged" : "modified";
}

function readSnapshotFileDiff(
  db: DatabaseSync,
  input: ReadSnapshotFileDiffInput,
): ReadSnapshotFileDiffResult {
  const norm = normalizeWorkspaceRelPath(input.relPath);
  if (!norm.ok) {
    return norm.code === "desk_meta_forbidden"
      ? { ok: false, status: 403, code: "desk_meta_forbidden" }
      : { ok: false, status: 400, code: "invalid_path" };
  }
  const snap = getSnapshotById(db, input.snapshotId);
  if (!snap) return { ok: false, status: 404, code: "snapshot_not_found" };
  if (snap.topicId !== input.topicId) {
    return { ok: false, status: 403, code: "cross_topic_denied" };
  }
  if (!input.workspacePath) return { ok: false, status: 404, code: "workspace_not_bound" };

  const relPath = norm.relPath;
  const blobsDir = path.join(input.workspacePath, ".desk", "blobs");
  let baseFile: BoundedFileRead;
  let baseSha: string | undefined;
  if (input.against === "live") {
    const safeLive = resolveSafeWorkspacePath(input.workspacePath, relPath);
    baseFile = safeLive.ok
      ? readBoundedFile(safeLive.absPath)
      : { exists: false, isBinary: false, text: null };
    baseSha = safeLive.ok && baseFile.exists ? hashFileCached(safeLive.absPath) : undefined;
  } else {
    const { origin } = resolveSnapshotLineageOrigin(db, snap.id);
    const baseEntry = (origin ?? snap).baseManifest[relPath];
    baseFile = baseEntry
      ? readBoundedFile(path.join(blobsDir, baseEntry.sha256))
      : { exists: false, isBinary: false, text: null };
    baseSha = baseEntry?.sha256;
  }
  const { file: branchFile, resolvedSandboxDir } = readBranchFile(db, snap, blobsDir, relPath);

  const isBinary = baseFile.isBinary || branchFile.isBinary;
  const change = resolveChangeKind(
    baseFile,
    branchFile,
    baseSha,
    snap.headManifest[relPath]?.sha256,
  );
  const diffStats = isBinary
    ? { unifiedDiff: "", linesAdded: 0, linesDeleted: 0 }
    : formatUnifiedDiff(
        relPath,
        computeLineDiffOps(splitLinesForDiff(baseFile.text), splitLinesForDiff(branchFile.text)),
      );
  const verifyReceiptExcerpt = readVerifyReceiptExcerpt(
    snap,
    input.verifyReceipt,
    blobsDir,
    resolvedSandboxDir,
    input.workspacePath,
    input.fallbackBlobDir,
  );

  const diff = deskSnapshotFileDiffResponseSchema.parse({
    snapshotId: snap.id,
    branchKey: snap.branchKey,
    path: relPath,
    change,
    baseText: isBinary ? null : baseFile.text,
    branchText: isBinary ? null : branchFile.text,
    unifiedDiff: diffStats.unifiedDiff,
    linesAdded: diffStats.linesAdded,
    linesDeleted: diffStats.linesDeleted,
    isBinary,
    verifyReceiptExcerpt,
  });
  return { ok: true, diff };
}

function listSnapshotFiles(
  db: DatabaseSync,
  input: {
    readonly topicId: string;
    readonly workspacePath: string | null;
    readonly snapshotId: string;
  },
) {
  const snap = getSnapshotById(db, input.snapshotId);
  if (!snap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (snap.topicId !== input.topicId) {
    return { ok: false as const, code: "cross_topic_denied" as const };
  }
  if (!input.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };
  const entries = Object.entries(snap.headManifest)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([relPath, entry]) => ({
      path: relPath,
      name: path.posix.basename(relPath),
      kind: "file" as const,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      ext: path.posix.extname(relPath).toLowerCase(),
    }));
  return {
    ok: true as const,
    snapshotId: snap.id,
    branchKey: snap.branchKey,
    status: snap.status,
    entries,
  };
}

function readSnapshotFileRange(
  db: DatabaseSync,
  input: {
    readonly topicId: string;
    readonly workspacePath: string | null;
    readonly snapshotId: string;
    readonly relPath: string;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  },
) {
  const norm = normalizeWorkspaceRelPath(input.relPath);
  if (!norm.ok) return { ok: false as const, code: norm.code };
  const snap = getSnapshotById(db, input.snapshotId);
  if (!snap) return { ok: false as const, code: "snapshot_not_found" as const };
  if (snap.topicId !== input.topicId) {
    return { ok: false as const, code: "cross_topic_denied" as const };
  }
  if (!input.workspacePath) return { ok: false as const, code: "workspace_not_bound" as const };

  const blobsDir = path.join(input.workspacePath, ".desk", "blobs");
  const { file } = readBranchFile(db, snap, blobsDir, norm.relPath);
  if (!file.exists) return { ok: false as const, code: "file_not_found" as const };
  if (file.isBinary) return { ok: false as const, code: "binary_file" as const };

  const rawText = file.text ?? "";
  const allLines = rawText.length === 0 ? [] : rawText.replace(/\r\n/g, "\n").split("\n");
  const totalLines = allLines.length;
  const offset = Math.max(1, Math.trunc(input.offset ?? 1));
  const limit = Math.min(TOOL_OUTPUT_MAX_LINES, Math.max(1, Math.trunc(input.limit ?? 200)));
  const entryMeta = snap.headManifest[norm.relPath];
  const size = entryMeta?.size ?? Buffer.byteLength(rawText, "utf8");
  const mtimeMs = entryMeta?.mtimeMs ?? 0;

  if (totalLines === 0 || offset > totalLines) {
    return {
      ok: true as const,
      snapshotId: snap.id,
      branchKey: snap.branchKey,
      path: norm.relPath,
      content: "",
      startLine: totalLines === 0 ? 0 : offset,
      endLine: 0,
      totalLines,
      truncated: false,
      nextOffset: null,
      size,
      mtimeMs,
    };
  }

  const picked = allLines.slice(offset - 1, offset - 1 + limit);
  const endLine = offset + picked.length - 1;
  const truncated = endLine < totalLines;
  return {
    ok: true as const,
    snapshotId: snap.id,
    branchKey: snap.branchKey,
    path: norm.relPath,
    content: picked.join("\n"),
    startLine: offset,
    endLine,
    totalLines,
    truncated,
    nextOffset: truncated ? endLine + 1 : null,
    size,
    mtimeMs,
  };
}

/* -------------------------------------------------------------------------- */
/* 6. SQLite SnapshotStore & WAL Promotion                                    */
/* -------------------------------------------------------------------------- */

const snapshotSandboxModes = sqlEnumList(snapshotSandboxModeSchema.options);
const snapshotStatuses = sqlEnumList(snapshotStatusSchema.options);

const SNAPSHOT_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    parent_snapshot_id TEXT REFERENCES snapshots(id),
    owner_thread_id TEXT REFERENCES threads(id),
    workflow_run_id TEXT,
    branch_key TEXT NOT NULL DEFAULT 'main',
    sandbox_mode TEXT NOT NULL CHECK (sandbox_mode IN (${snapshotSandboxModes})),
    status TEXT NOT NULL CHECK (status IN (${snapshotStatuses})),
    sandbox_rel_dir TEXT,
    base_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(base_manifest_json) = 'object'),
    head_manifest_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(head_manifest_json) = 'object'),
    read_set_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(read_set_json) = 'object'),
    write_set_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(write_set_json) = 'array'),
    verify_receipt_id TEXT,
    verify_summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (parent_snapshot_id IS NULL OR parent_snapshot_id <> id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS snapshots_by_topic_status
    ON snapshots(topic_id, status, updated_at DESC);
  CREATE INDEX IF NOT EXISTS snapshots_by_parent ON snapshots(parent_snapshot_id);
  CREATE INDEX IF NOT EXISTS snapshots_by_workflow_run ON snapshots(workflow_run_id, branch_key);
`;

registerSchemaDdl("snapshots", SNAPSHOT_SCHEMA_DDL);

type PromoteSnapshotWithWalInput = {
  readonly snapshotIds: readonly string[];
  readonly topicId: string;
  readonly workspacePath: string;
  readonly targetTree: Record<string, WorkspaceManifestEntry>;
  readonly currentManifest?: Record<string, WorkspaceManifestEntry>;
  readonly sourceSandboxDir?: string | null;
  readonly sourceSandboxDirs?: readonly string[];
  readonly checkpoint: {
    readonly taskId?: string | null;
    readonly parentSessionId?: string | null;
    readonly originMessageId?: string | null;
    readonly stage?: string | null;
    readonly kind?: CheckpointKind;
    readonly intentSummary: string;
    readonly decisionNotes?: string;
    readonly transcript?: unknown;
  };
};

type PromoteSnapshotWithWalResult =
  | {
      readonly ok: true;
      readonly checkpoint: Checkpoint;
      readonly restoredFiles: string[];
      readonly postApplyManifest: Record<string, WorkspaceManifestEntry>;
      readonly promotedMemoryIds: string[];
      readonly supersededMemoryIds: string[];
      readonly sandboxDirsToCleanup: string[];
    }
  | {
      readonly ok: false;
      readonly code: "workspace_not_bound" | "manifest_missing";
    };

function insertSnapshotRow(db: DatabaseSync, record: SnapshotRecord): SnapshotRecord {
  stmt(
    db,
    `INSERT INTO snapshots (
       id, topic_id, parent_snapshot_id, owner_thread_id, workflow_run_id,
       branch_key, sandbox_mode, status, sandbox_rel_dir,
       base_manifest_json, head_manifest_json, read_set_json, write_set_json,
       verify_receipt_id, verify_summary, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.topicId,
    record.parentSnapshotId,
    record.ownerThreadId,
    record.workflowRunId,
    record.branchKey,
    record.sandboxMode,
    record.status,
    record.sandboxRelDir,
    JSON.stringify(record.baseManifest),
    JSON.stringify(record.headManifest),
    JSON.stringify(record.readSet),
    JSON.stringify(record.writeSet),
    record.verifyReceiptId,
    encodeText(record.verifySummary),
    record.createdAt,
    record.updatedAt,
  );
  return record;
}

const snapshotStoreByExecutor = new WeakMap<SqliteExecutor, SnapshotStore>();

function ensureSnapshotSchema(executor: SqliteExecutor): void {
  ensureCheckpointsDdl(executor.db);
  executor.ensureModuleDdl("snapshots", SNAPSHOT_SCHEMA_DDL);
}

export class SnapshotStore {
  private fallbackBlobDir: string | null;

  constructor(
    readonly executor: SqliteExecutor,
    fallbackBlobDir: string | null = null,
  ) {
    ensureSnapshotSchema(executor);
    this.fallbackBlobDir = fallbackBlobDir;
  }

  private get db(): DatabaseSync {
    return this.executor.db;
  }

  setFallbackBlobDir(dir: string | null): void {
    this.fallbackBlobDir = dir;
  }

  static getById = getSnapshotById;

  ensureRootSnapshot(input: {
    topicId: string;
    baseManifest: Readonly<WorkspaceManifest>;
    branchKey?: string;
    ownerThreadId?: string | null;
    workflowRunId?: string | null;
  }): SnapshotRecord {
    const existing = stmt(
      this.db,
      `SELECT * FROM snapshots
       WHERE topic_id = ? AND parent_snapshot_id IS NULL AND status = 'active'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(input.topicId);
    if (existing) return snapshotFromRow(existing);
    const ts = nowIso();
    const record = snapshotRecordSchema.parse({
      id: randomUUID(),
      topicId: input.topicId,
      parentSnapshotId: null,
      ownerThreadId: input.ownerThreadId ?? null,
      workflowRunId: input.workflowRunId ?? null,
      branchKey: input.branchKey ?? "main",
      sandboxMode: "readonly_shared",
      status: "active",
      sandboxRelDir: null,
      baseManifest: input.baseManifest,
      headManifest: input.baseManifest,
      readSet: {},
      writeSet: [],
      verifyReceiptId: null,
      verifySummary: "",
      createdAt: ts,
      updatedAt: ts,
    });
    return insertSnapshotRow(this.db, record);
  }

  forkSnapshot(input: {
    id?: string;
    topicId: string;
    parentSnapshotId?: string | null;
    ownerThreadId?: string | null;
    workflowRunId?: string | null;
    branchKey: string;
    sandboxMode: SnapshotSandboxMode;
    sandboxRelDir?: string | null;
    baseManifest: Readonly<WorkspaceManifest>;
    headManifest?: Readonly<WorkspaceManifest>;
  }): SnapshotRecord {
    const ts = nowIso();
    const record = snapshotRecordSchema.parse({
      id: input.id ?? randomUUID(),
      topicId: input.topicId,
      parentSnapshotId: input.parentSnapshotId ?? null,
      ownerThreadId: input.ownerThreadId ?? null,
      workflowRunId: input.workflowRunId ?? null,
      branchKey: input.branchKey,
      sandboxMode: input.sandboxMode,
      status: "active",
      sandboxRelDir: input.sandboxRelDir ?? null,
      baseManifest: input.baseManifest,
      headManifest: input.headManifest ?? input.baseManifest,
      readSet: {},
      writeSet: [],
      verifyReceiptId: null,
      verifySummary: "",
      createdAt: ts,
      updatedAt: ts,
    });
    return insertSnapshotRow(this.db, record);
  }

  getById(snapshotId: string): SnapshotRecord | null {
    return SnapshotStore.getById(this.db, snapshotId);
  }

  listByTopic(
    topicId: string,
    filter?: { status?: SnapshotStatus; workflowRunId?: string; limit?: number },
  ): SnapshotRecord[] {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 100));
    const conditions = ["topic_id = ?"];
    const params: SQLOutputValue[] = [topicId];
    if (filter?.status) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.workflowRunId) {
      conditions.push("workflow_run_id = ?");
      params.push(filter.workflowRunId);
    }
    const rows = stmt(
      this.db,
      `SELECT * FROM snapshots WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(...params, limit);
    return rows.map(snapshotFromRow);
  }

  listByWorkflowRun(workflowRunId: string): SnapshotRecord[] {
    return stmt(
      this.db,
      "SELECT * FROM snapshots WHERE workflow_run_id = ? ORDER BY created_at ASC, rowid ASC",
    )
      .all(workflowRunId)
      .map(snapshotFromRow);
  }

  listAncestorChain(snapshotId: string): SnapshotRecord[] {
    return listSnapshotAncestorChain(this.db, snapshotId);
  }

  resolveLineageOrigin(snapshotId: string) {
    return resolveSnapshotLineageOrigin(this.db, snapshotId);
  }

  listDescendantIds(
    rootSnapshotId: string,
    includeSelf = true,
    scopeWorkflowRunId?: string | null,
  ): string[] {
    const scope = scopeWorkflowRunId ?? null;
    const rows = stmt(
      this.db,
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM snapshots WHERE id = ?
         UNION ALL
         SELECT s.id FROM snapshots s JOIN tree t ON s.parent_snapshot_id = t.id
         WHERE (? IS NULL OR s.workflow_run_id IS NULL OR s.workflow_run_id = ?)
       )
       SELECT id FROM tree`,
    ).all(rootSnapshotId, scope, scope);
    const ids = rows.map((row) => String(row.id));
    return includeSelf ? ids : ids.filter((id) => id !== rootSnapshotId);
  }

  updateHeadAndSets(
    snapshotId: string,
    patch: {
      headManifest?: Readonly<WorkspaceManifest>;
      readSet?: Readonly<SnapshotReadSet>;
      writeSet?: readonly CheckpointFileChange[];
      sandboxRelDir?: string | null;
      ownerThreadId?: string | null;
      verifyReceiptId?: string | null;
      verifySummary?: string;
    },
  ): SnapshotRecord | null {
    const existing = this.getById(snapshotId);
    if (!existing) return null;
    const ts = nowIso();
    const row = stmt(
      this.db,
      `UPDATE snapshots
       SET head_manifest_json = ?,
           read_set_json = ?,
           write_set_json = ?,
           sandbox_rel_dir = ?,
           owner_thread_id = ?,
           verify_receipt_id = ?,
           verify_summary = ?,
           updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(
      JSON.stringify(patch.headManifest ?? existing.headManifest),
      JSON.stringify(patch.readSet ?? existing.readSet),
      JSON.stringify(patch.writeSet ?? existing.writeSet),
      patch.sandboxRelDir !== undefined ? patch.sandboxRelDir : existing.sandboxRelDir,
      patch.ownerThreadId !== undefined ? patch.ownerThreadId : existing.ownerThreadId,
      patch.verifyReceiptId !== undefined ? patch.verifyReceiptId : existing.verifyReceiptId,
      encodeText(patch.verifySummary !== undefined ? patch.verifySummary : existing.verifySummary),
      ts,
      snapshotId,
    );
    return row ? snapshotFromRow(row) : null;
  }

  markStatus(
    snapshotId: string,
    status: SnapshotStatus,
    options?: {
      verifyReceiptId?: string | null;
      verifySummary?: string;
      clearSandboxRelDir?: boolean;
    },
  ): SnapshotRecord | null {
    const existing = this.getById(snapshotId);
    if (!existing) return null;
    const ts = nowIso();
    const nextSandboxDir = options?.clearSandboxRelDir ? null : existing.sandboxRelDir;
    const nextReceiptId =
      options?.verifyReceiptId !== undefined ? options.verifyReceiptId : existing.verifyReceiptId;
    const nextSummary =
      options?.verifySummary !== undefined ? options.verifySummary : existing.verifySummary;
    const row = stmt(
      this.db,
      `UPDATE snapshots
       SET status = ?, sandbox_rel_dir = ?, verify_receipt_id = ?, verify_summary = ?, updated_at = ?
       WHERE id = ? RETURNING *`,
    ).get(status, nextSandboxDir, nextReceiptId, encodeText(nextSummary), ts, snapshotId);
    return row ? snapshotFromRow(row) : null;
  }

  markSubtreeDropped(
    rootSnapshotId: string,
    options?: { readonly scopeWorkflowRunId?: string | null | undefined },
  ): { droppedIds: string[]; sandboxDirs: string[] } {
    const subtreeIds = this.listDescendantIds(rootSnapshotId, true, options?.scopeWorkflowRunId);
    if (subtreeIds.length === 0) return { droppedIds: [], sandboxDirs: [] };
    const ts = nowIso();
    const selectOne = stmt(this.db, "SELECT status, sandbox_rel_dir FROM snapshots WHERE id = ?");
    const updateOne = stmt(
      this.db,
      "UPDATE snapshots SET status = 'dropped', sandbox_rel_dir = NULL, updated_at = ? WHERE id = ? AND status <> 'promoted'",
    );
    const droppedIds: string[] = [];
    const sandboxDirs: string[] = [];
    for (const id of subtreeIds) {
      const row = selectOne.get(id);
      if (!row || String(row.status) === "promoted") continue;
      if (row.sandbox_rel_dir) sandboxDirs.push(String(row.sandbox_rel_dir));
      updateOne.run(ts, id);
      droppedIds.push(id);
    }
    return { droppedIds, sandboxDirs };
  }

  clearSnapshotBindings(snapshotIds: readonly string[]): void {
    if (
      snapshotIds.length === 0 ||
      !stmt(this.db, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'threads'").get()
    ) {
      return;
    }
    const ts = nowIso();
    const clearOne = stmt(
      this.db,
      "UPDATE threads SET active_snapshot_id = NULL, updated_at = ? WHERE active_snapshot_id = ?",
    );
    for (const sid of snapshotIds) {
      clearOne.run(ts, sid);
    }
  }

  dropSubtreeInTx(
    rootSnapshotId: string,
    options?: { readonly scopeWorkflowRunId?: string | null | undefined },
  ): { droppedIds: string[]; sandboxDirs: string[]; droppedMemories: number } {
    return this.executor.transaction(() => {
      const { droppedIds, sandboxDirs } = this.markSubtreeDropped(rootSnapshotId, options);
      this.clearSnapshotBindings(droppedIds);
      return { droppedIds, sandboxDirs, droppedMemories: 0 };
    });
  }

  private collectPromotionSources(input: PromoteSnapshotWithWalInput) {
    const promotionWritePaths = new Set<string>();
    const dirs = new Set<string>();
    if (input.sourceSandboxDir) dirs.add(input.sourceSandboxDir);
    for (const dir of input.sourceSandboxDirs ?? []) {
      if (dir) dirs.add(dir);
    }
    for (const sid of input.snapshotIds) {
      const snap = this.getById(sid);
      if (!snap || snap.topicId !== input.topicId) return null;
      const { unpromotedChain } = this.resolveLineageOrigin(sid);
      for (const anc of unpromotedChain) {
        if (anc.sandboxRelDir) dirs.add(anc.sandboxRelDir);
        for (const change of anc.writeSet) promotionWritePaths.add(change.path);
      }
    }
    return { sourceSandboxDirs: [...dirs], promotionWritePaths };
  }

  promoteWithWal(input: PromoteSnapshotWithWalInput): PromoteSnapshotWithWalResult {
    const sources = this.collectPromotionSources(input);
    if (!sources) return { ok: false, code: "manifest_missing" };
    const staged = prepareManifestTreeStage({
      workspacePath: input.workspacePath,
      targetTree: input.targetTree,
      ...(input.currentManifest ? { currentManifest: input.currentManifest } : {}),
      ...sources,
    });
    if (!staged.ok) return staged;
    const { plan } = staged;
    const journalId = randomUUID();
    const preparedCp = prepareCheckpointDiffAssets({
      topicId: input.topicId,
      workspacePath: input.workspacePath,
      blobSourceDir: input.workspacePath,
      baselineManifest: plan.currentManifest,
      currentManifest: plan.targetTree,
      taskId: input.checkpoint.taskId ?? null,
      parentSessionId: input.checkpoint.parentSessionId ?? null,
      originMessageId: input.checkpoint.originMessageId ?? null,
      stage: input.checkpoint.stage ?? null,
      kind: input.checkpoint.kind ?? "task_complete",
      intentSummary: input.checkpoint.intentSummary,
      ...(input.checkpoint.decisionNotes !== undefined
        ? { decisionNotes: input.checkpoint.decisionNotes }
        : {}),
      ...(input.checkpoint.transcript !== undefined
        ? { transcript: input.checkpoint.transcript }
        : {}),
    });

    const sandboxDirsToCleanup: string[] = [];
    try {
      this.executor.transaction(() => {
        insertCheckpoint(this.db, preparedCp);
        recordRewindJournal(this.db, {
          id: journalId,
          topicId: input.topicId,
          checkpointId: preparedCp.id,
          stageDir: plan.stageDir,
          payload: {
            operation: "promote",
            workspacePath: input.workspacePath,
            blobsDir: plan.blobsDir,
            stagedWrites: plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
              sha256: w.entry.sha256,
            })),
            toDelete: plan.toDelete,
          },
        });
        for (const sid of input.snapshotIds) {
          const existing = this.getById(sid);
          if (existing?.sandboxRelDir) sandboxDirsToCleanup.push(existing.sandboxRelDir);
          this.markStatus(sid, "promoted", { clearSandboxRelDir: true });
        }
        this.clearSnapshotBindings(input.snapshotIds);
      });
    } catch (err) {
      removePathWithRetry(plan.stageDir);
      throw err;
    }

    const applied = applyStagedTreeFs(plan);
    deleteRewindJournal(this.db, journalId);
    return {
      ok: true,
      checkpoint: preparedCp,
      restoredFiles: applied.restoredFiles,
      postApplyManifest: applied.postApplyManifest,
      promotedMemoryIds: [],
      supersededMemoryIds: [],
      sandboxDirsToCleanup,
    };
  }

  readFileDiff(input: Omit<ReadSnapshotFileDiffInput, "fallbackBlobDir">) {
    return readSnapshotFileDiff(this.db, { ...input, fallbackBlobDir: this.fallbackBlobDir });
  }

  listFiles(input: Parameters<typeof listSnapshotFiles>[1]) {
    return listSnapshotFiles(this.db, input);
  }

  readFileRange(input: Parameters<typeof readSnapshotFileRange>[1]) {
    return readSnapshotFileRange(this.db, input);
  }

  resolveExecutionDir(
    snapshot: SnapshotRecord | null,
    workspacePath: string | null,
  ): {
    executionRootDir: string | null;
    sandboxMode?: SnapshotSandboxMode;
    readonlyMounts?: readonly CowReadonlyMount[];
  } {
    if (!snapshot) return { executionRootDir: workspacePath };
    const chain = this.listAncestorChain(snapshot.id);
    const withSandbox = chain.find((node) => Boolean(node.sandboxRelDir));
    if (snapshot.sandboxMode === "cow_isolated" && !withSandbox?.sandboxRelDir) {
      return { executionRootDir: null, sandboxMode: snapshot.sandboxMode };
    }
    const executionRootDir = withSandbox?.sandboxRelDir ?? workspacePath;
    const readonlyMounts = withSandbox?.sandboxRelDir
      ? resolveVerifiedCowSandboxMounts(withSandbox.sandboxRelDir, workspacePath)
      : undefined;
    return {
      executionRootDir,
      sandboxMode: snapshot.sandboxMode,
      ...(readonlyMounts && readonlyMounts.length > 0 ? { readonlyMounts } : {}),
    };
  }

  teardownSandboxDirs(dirs: readonly (string | null | undefined)[]): void {
    const unique = new Set(dirs.filter((d): d is string => Boolean(d)));
    for (const dir of unique) {
      teardownSandboxDir(dir);
    }
  }
}

export function getSnapshotStore(
  target: SqliteExecutorTarget,
  fallbackBlobDir?: string | null,
): SnapshotStore {
  const executor = getSqliteExecutor(target);
  let store = snapshotStoreByExecutor.get(executor);
  if (!store) {
    store = new SnapshotStore(executor, fallbackBlobDir ?? null);
    snapshotStoreByExecutor.set(executor, store);
  } else {
    ensureSnapshotSchema(executor);
    if (fallbackBlobDir !== undefined) store.setFallbackBlobDir(fallbackBlobDir);
  }
  return store;
}

import { createHash } from "node:crypto";
import type { CapabilityPackId } from "../../shared/agent-primitives.js";
import type { CheckpointFileChange } from "../../shared/workspace-protocol.js";
import { MAX_CALLER_DEPTH } from "../infra/agent-catalog.js";
import {
  diffManifests,
  type SnapshotReadSet,
  type WorkspaceManifest,
} from "../infra/workspace-manifest.js";
import type {
  ChildCapabilityValidationResult,
  SnapshotConflictEntry,
  SnapshotConflictReason,
  SnapshotDisjointMergeResult,
  SnapshotMergeBranchInput,
  SnapshotPromotionCheckResult,
} from "./snapshot-types.js";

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

interface BranchPathRef {
  readonly idx: number;
  readonly snapshotId: string;
  readonly baseManifest: Readonly<WorkspaceManifest>;
}

interface IndexedBranch {
  readonly branch: SnapshotMergeBranchInput;
  readonly writeSet: readonly CheckpointFileChange[];
}

function pushPathRef(map: Map<string, BranchPathRef[]>, relPath: string, ref: BranchPathRef): void {
  const list = map.get(relPath);
  if (list) {
    list.push(ref);
  } else {
    map.set(relPath, [ref]);
  }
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
    for (const change of writeSet) {
      pushPathRef(writersByPath, change.path, ref);
    }
    for (const readPath of Object.keys(branch.readSet)) {
      pushPathRef(readersByPath, readPath, ref);
    }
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
    if (list) {
      list.push(snapshot.id);
    } else {
      childrenByParent.set(snapshot.parentSnapshotId, [snapshot.id]);
    }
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
    if (parentSet.has(pack)) {
      allowed.push(pack);
    } else {
      escalated.push(pack);
    }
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

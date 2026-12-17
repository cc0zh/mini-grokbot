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
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../contracts/workspace-path.js";
import {
  ensureWorkspaceDeskDirs,
  materializeCowSandbox,
  removePathWithRetry,
  resolveSandboxRoot,
  storeWorkspaceBlob,
  teardownSandboxDir,
} from "./workspace-cow-sandbox.js";
import {
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "./workspace-fs.js";

export {
  ensureWorkspaceDeskDirs,
  materializeCowSandbox,
  removePathWithRetry,
  resolveSandboxRoot,
  storeWorkspaceBlob,
  teardownSandboxDir,
};

interface StagedWriteItem {
  readonly relPath: string;
  readonly stageAbs: string;
  readonly targetAbs: string;
  readonly entry: WorkspaceManifestEntry;
}

interface StagedDeleteItem {
  readonly relPath: string;
  readonly absPath: string;
  readonly rootRealPath: string;
}

export interface PreparedTreeStagePlan {
  readonly workspacePath: string;
  readonly blobsDir: string;
  readonly stageDir: string;
  readonly currentManifest: Record<string, WorkspaceManifestEntry>;
  readonly targetTree: Record<string, WorkspaceManifestEntry>;
  readonly stagedWrites: readonly StagedWriteItem[];
  readonly toDelete: readonly StagedDeleteItem[];
}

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

export function pruneEmptyParents(dirAbs: string, rootDir: string): void {
  let cursor = dirAbs;
  while (cursor !== rootDir) {
    if (!existsSync(cursor) || readdirSync(cursor).length > 0) break;
    rmSync(cursor, { recursive: true, force: true });
    cursor = path.dirname(cursor);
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

// Publish the exact buffer we verified. A concurrent winner is never replaced;
// stageTargetTreeBlobs still verifies the final CAS object independently.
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
  // Resolve branch outputs first: even a live file with identical content at
  // another path cannot supply a missing branch artifact.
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
    if (!safe.ok || safe.relPath !== relPath || !/^[a-f0-9]{64}$/.test(entry.sha256))
      return { ok: false };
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
  // Only WAL promotion supplies this union. Sandbox-only stages and rewinds cannot import live bytes.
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
    )
      return missing;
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
      cleanupStageDir(stageDir);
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
    cleanupStageDir(stageDir);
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
      cleanupStageDir(plan.stageDir);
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

export function cleanupStageDir(stageDir: string): void {
  removePathWithRetry(stageDir);
}

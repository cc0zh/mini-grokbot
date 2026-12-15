import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../contracts/index.js";
import {
  hashFileCached,
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "./workspace-fs.js";

const LINKED_DEP_DIRS = ["node_modules", ".venv"] as const;
const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 } as const;
const RETRYABLE_RM_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

function clearReadOnlyAttributesRecursively(targetPath: string): void {
  const lst = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink()) return;
  if (lst.isDirectory()) {
    try {
      chmodSync(targetPath, 0o777);
    } catch {
      // Ignore chmod error and descend into readable entries.
    }
    try {
      for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
        clearReadOnlyAttributesRecursively(path.join(targetPath, entry.name));
      }
    } catch {
      // Ignore directory enumeration failure.
    }
    return;
  }
  try {
    chmodSync(targetPath, 0o666);
  } catch {
    // Ignore file chmod error.
  }
}

export function removePathWithRetry(targetPath: string): void {
  if (!lstatSync(targetPath, { throwIfNoEntry: false })) return;
  try {
    rmSync(targetPath, RM_RETRY_OPTS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (!code || !RETRYABLE_RM_CODES.has(code)) {
      throw err;
    }
    clearReadOnlyAttributesRecursively(targetPath);
    rmSync(targetPath, RM_RETRY_OPTS);
  }
}

export interface StagedWriteItem {
  readonly relPath: string;
  readonly stageAbs: string;
  readonly targetAbs: string;
  readonly entry: WorkspaceManifestEntry;
}

export interface StagedDeleteItem {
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

export function ensureWorkspaceDeskDirs(rootDir: string) {
  const deskDir = path.join(rootDir, ".desk");
  const blobsDir = path.join(deskDir, "blobs");
  const cpDir = path.join(deskDir, "checkpoints");
  const transcriptsDir = path.join(deskDir, "transcripts");
  mkdirSync(blobsDir, { recursive: true });
  mkdirSync(cpDir, { recursive: true });
  mkdirSync(transcriptsDir, { recursive: true });
  return { deskDir, blobsDir, cpDir, transcriptsDir };
}

export function storeWorkspaceBlob(blobsDir: string, absFilePath: string, sha256: string): boolean {
  const blobPath = path.join(blobsDir, sha256);
  if (existsSync(blobPath)) return true;
  const st = statSync(absFilePath, { throwIfNoEntry: false });
  if (!st?.isFile()) return false;
  const bytes = readFileSync(absFilePath);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== sha256) return false;
  writeFileSync(blobPath, bytes);
  return true;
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

export function stageTargetTreeBlobs(input: {
  workspacePath: string;
  blobsDir: string;
  stageDir: string;
  currentManifest: Record<string, WorkspaceManifestEntry>;
  targetTree: Record<string, WorkspaceManifestEntry>;
}): { ok: true; stagedWrites: StagedWriteItem[] } | { ok: false } {
  const stagedWrites: StagedWriteItem[] = [];
  for (const [relPath, entry] of Object.entries(input.targetTree)) {
    const safe = resolveSafeWorkspacePath(input.workspacePath, relPath);
    if (!safe.ok) continue;
    const blobPath = path.join(input.blobsDir, entry.sha256);
    const blobStat = statSync(blobPath, { throwIfNoEntry: false });
    if (!blobStat?.isFile()) return { ok: false };
    const cur = input.currentManifest[relPath];
    const needsWrite = !cur || cur.sha256 !== entry.sha256 || !existsSync(safe.absPath);
    if (!needsWrite) {
      const blobHash = hashFileCached(blobPath, blobStat.size, blobStat.mtimeMs, {
        racySafe: true,
      });
      if (blobHash !== entry.sha256) return { ok: false };
      continue;
    }
    const blobBytes = readFileSync(blobPath);
    const actualHash = createHash("sha256").update(blobBytes).digest("hex");
    if (actualHash !== entry.sha256) return { ok: false };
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
}):
  | { ok: true; plan: PreparedTreeStagePlan }
  | { ok: false; code: "workspace_not_bound" | "manifest_missing" } {
  if (!input.workspacePath || !existsSync(input.workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  const { blobsDir } = ensureWorkspaceDeskDirs(input.workspacePath);
  const sourceDirs = [
    ...(input.sourceSandboxDir ? [input.sourceSandboxDir] : []),
    ...(input.sourceSandboxDirs ?? []),
  ];
  for (const dir of sourceDirs) {
    if (dir && existsSync(dir)) {
      persistSandboxBlobs(input.workspacePath, dir, input.targetTree);
    }
  }
  const currentManifest = input.currentManifest ?? scanWorkspaceManifest(input.workspacePath);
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

export function resolveSandboxRoot(
  workspacePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const wsReal = existsSync(workspacePath)
    ? realpathSync(workspacePath)
    : path.resolve(workspacePath);
  const wsKey = createHash("sha256").update(wsReal).digest("hex").slice(0, 12);
  const envOverride = env.DESK_SANDBOX_ROOT?.trim();
  if (envOverride) {
    const target = path.join(path.resolve(envOverride), wsKey);
    mkdirSync(target, { recursive: true });
    return target;
  }
  const parentDir = path.dirname(wsReal);
  if (parentDir !== wsReal) {
    const siblingRoot = path.join(parentDir, ".mgb-sandboxes", wsKey);
    try {
      mkdirSync(siblingRoot, { recursive: true });
      return siblingRoot;
    } catch {
      // Fallback to tmpdir when sibling parent is read-only or EACCES.
    }
  }
  const tmpRoot = path.join(tmpdir(), "mgb-sandboxes", wsKey);
  mkdirSync(tmpRoot, { recursive: true });
  return tmpRoot;
}

function unlinkSymbolicLinkSafely(linkPath: string): void {
  const lst = lstatSync(linkPath, { throwIfNoEntry: false });
  if (!lst?.isSymbolicLink()) return;
  try {
    unlinkSync(linkPath);
  } catch {
    rmdirSync(linkPath);
  }
  if (lstatSync(linkPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Failed to unlink sandbox symlink before teardown: ${linkPath}`);
  }
}

export function teardownSandboxDir(sandboxDir: string | null | undefined): void {
  if (!sandboxDir || !existsSync(sandboxDir)) return;
  for (const depName of LINKED_DEP_DIRS) {
    unlinkSymbolicLinkSafely(path.join(sandboxDir, depName));
  }
  for (const dirent of readdirSync(sandboxDir, { withFileTypes: true })) {
    if (dirent.isSymbolicLink()) {
      unlinkSymbolicLinkSafely(path.join(sandboxDir, dirent.name));
    }
  }
  removePathWithRetry(sandboxDir);
}

export function materializeCowSandbox(input: {
  workspacePath: string;
  snapshotId: string;
  baseManifest: Readonly<Record<string, WorkspaceManifestEntry>>;
  env?: NodeJS.ProcessEnv;
}): { sandboxDir: string; linkedDeps: string[]; skippedDeps: string[] } {
  if (!input.snapshotId || /[\\/\0]|\.\./.test(input.snapshotId)) {
    throw new RangeError(`Invalid snapshotId for sandbox materialization: ${input.snapshotId}`);
  }
  const wsReal = realpathSync(input.workspacePath);
  const { blobsDir } = ensureWorkspaceDeskDirs(wsReal);
  const sandboxDir = path.join(resolveSandboxRoot(wsReal, input.env), input.snapshotId);
  if (existsSync(sandboxDir)) teardownSandboxDir(sandboxDir);
  mkdirSync(sandboxDir, { recursive: true });

  for (const [relPath, entry] of Object.entries(input.baseManifest)) {
    const norm = normalizeWorkspaceRelPath(relPath);
    if (!norm.ok) continue;
    const blobPath = path.join(blobsDir, entry.sha256);
    if (!existsSync(blobPath)) {
      const srcAbs = path.join(wsReal, ...norm.relPath.split("/"));
      if (!storeWorkspaceBlob(blobsDir, srcAbs, entry.sha256)) {
        throw new Error(`Missing or drifted baseline blob ${entry.sha256} for ${norm.relPath}`);
      }
    }
    const destPath = path.join(sandboxDir, ...norm.relPath.split("/"));
    mkdirSync(path.dirname(destPath), { recursive: true });
    copyFileSync(blobPath, destPath);
  }

  const linkedDeps: string[] = [];
  const skippedDeps: string[] = [];
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const depName of LINKED_DEP_DIRS) {
    const srcDep = path.join(wsReal, depName);
    if (!statSync(srcDep, { throwIfNoEntry: false })?.isDirectory()) continue;
    const linkPath = path.join(sandboxDir, depName);
    try {
      symlinkSync(srcDep, linkPath, linkType);
      linkedDeps.push(depName);
    } catch {
      skippedDeps.push(depName);
    }
  }
  return { sandboxDir, linkedDeps, skippedDeps };
}

import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";
import type { CowSandboxInfo } from "./snapshot-types.js";
import type { WorkspaceManifestEntry } from "./workspace-fs.js";

const LINKED_DEP_DIRS = ["node_modules", ".venv"] as const;
const RM_RETRY_OPTS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
} as const;
const RETRYABLE_RM_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

const verifiedMountsBySandboxReal = new Map<string, readonly CowReadonlyMount[]>();

export function isCanonicalPathInside(canonicalRoot: string, canonicalCandidate: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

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

export function resolveSandboxRoot(
  workspacePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const wsReal = existsSync(workspacePath)
    ? realpathSync.native(workspacePath)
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
  if (!sandboxDir) return;
  verifiedMountsBySandboxReal.delete(path.resolve(sandboxDir));
  if (!existsSync(sandboxDir)) return;
  try {
    verifiedMountsBySandboxReal.delete(realpathSync.native(sandboxDir));
  } catch {
    // Ignore canonicalization error during teardown.
  }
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
}): CowSandboxInfo {
  if (!input.snapshotId || /[\\/\0]|\.\./.test(input.snapshotId)) {
    throw new RangeError(`Invalid snapshotId for sandbox materialization: ${input.snapshotId}`);
  }
  const wsReal = realpathSync.native(input.workspacePath);
  const { blobsDir } = ensureWorkspaceDeskDirs(wsReal);
  const sandboxDir = path.join(resolveSandboxRoot(wsReal, input.env), input.snapshotId);
  if (existsSync(sandboxDir)) teardownSandboxDir(sandboxDir);
  mkdirSync(sandboxDir, { recursive: true });
  const sandboxReal = realpathSync.native(sandboxDir);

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
  const readonlyMounts: CowReadonlyMount[] = [];
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const depName of LINKED_DEP_DIRS) {
    const srcDep = path.join(wsReal, depName);
    const srcLst = lstatSync(srcDep, { throwIfNoEntry: false });
    if (!srcLst) continue;
    const srcSt = statSync(srcDep, { throwIfNoEntry: false });
    if (!srcSt?.isDirectory()) {
      if (srcLst.isSymbolicLink()) skippedDeps.push(depName);
      continue;
    }
    let targetRealPath: string;
    try {
      targetRealPath = realpathSync.native(srcDep);
    } catch {
      skippedDeps.push(depName);
      continue;
    }
    if (!isCanonicalPathInside(wsReal, targetRealPath)) {
      skippedDeps.push(depName);
      continue;
    }
    const linkPath = path.join(sandboxDir, depName);
    try {
      symlinkSync(targetRealPath, linkPath, linkType);
      linkedDeps.push(depName);
      readonlyMounts.push({
        name: depName,
        mountPath: path.join(sandboxReal, depName),
        targetRealPath,
      });
    } catch {
      skippedDeps.push(depName);
    }
  }
  const sandboxDeskDir = path.join(sandboxDir, ".desk");
  mkdirSync(sandboxDeskDir, { recursive: true });
  writeFileSync(
    path.join(sandboxDeskDir, "cow-baseline.json"),
    JSON.stringify({
      version: 1,
      snapshotId: input.snapshotId,
      baseManifest: input.baseManifest,
    }),
    "utf8",
  );

  const frozenMounts = Object.freeze([...readonlyMounts]);
  verifiedMountsBySandboxReal.set(sandboxReal, frozenMounts);
  return { sandboxDir, linkedDeps, skippedDeps, readonlyMounts: frozenMounts };
}

export function resolveVerifiedCowSandboxMounts(
  executionRootDir: string | null | undefined,
  workspacePath?: string | null | undefined,
): readonly CowReadonlyMount[] {
  if (!executionRootDir || !existsSync(executionRootDir)) return [];
  let execReal: string;
  try {
    execReal = realpathSync.native(executionRootDir);
  } catch {
    return [];
  }
  const cached = verifiedMountsBySandboxReal.get(execReal);
  if (cached) return cached;
  if (!workspacePath || !existsSync(workspacePath)) return [];
  let wsReal: string;
  try {
    wsReal = realpathSync.native(workspacePath);
  } catch {
    return [];
  }
  if (wsReal === execReal) return [];

  const recovered: CowReadonlyMount[] = [];
  for (const depName of LINKED_DEP_DIRS) {
    const mountPath = path.join(execReal, depName);
    const lst = lstatSync(mountPath, { throwIfNoEntry: false });
    if (!lst?.isSymbolicLink()) continue;
    let targetRealPath: string;
    try {
      targetRealPath = realpathSync.native(mountPath);
    } catch {
      continue;
    }
    if (!isCanonicalPathInside(wsReal, targetRealPath)) continue;
    recovered.push({ name: depName, mountPath, targetRealPath });
  }
  const frozen = Object.freeze(recovered);
  verifiedMountsBySandboxReal.set(execReal, frozen);
  return frozen;
}

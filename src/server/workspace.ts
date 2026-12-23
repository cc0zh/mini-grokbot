import { createHash, randomUUID } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RewindMode } from "../shared/protocol.js";
import { matchesWritableGlobs, normalizeWorkspaceRelPath } from "../shared/workspace-path.js";
import type { KernelDb } from "./db.js";
import { spawnSafeChild } from "./infra/exec-argv.js";
import { type Clock, systemClock } from "./infra/timers.js";
import {
  createWorkspaceEntryFilter,
  isMandatoryWorkspaceIgnored,
  isSafeWorkspaceLink,
} from "./infra/workspace-ignore.js";

const SHADOW_EXCLUDE_CONTENT = [
  ".desk/",
  ".git/",
  "node_modules/",
  ".mgb-tmp/",
  ".env",
  ".env.*",
  "",
].join("\n");

const GIT_IDENTITY_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "Desk Kernel",
  GIT_AUTHOR_EMAIL: "desk@local.invalid",
  GIT_COMMITTER_NAME: "Desk Kernel",
  GIT_COMMITTER_EMAIL: "desk@local.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

/**
 * Windows-safe recursive removal with retry backoff to absorb transient SQLite/Git EBUSY locks.
 */
export function rmSafeSync(targetPath: string, recursive = true): void {
  if (!targetPath) return;
  try {
    rmSync(targetPath, { recursive, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // ignore missing or locked cleanup path after retries
  }
}

function isProtectedRelPath(rawRelPath: string): boolean {
  const norm = rawRelPath.replaceAll("\\", "/").toLowerCase();
  return (
    norm === ".desk" ||
    norm.startsWith(".desk/") ||
    norm === ".git" ||
    norm.startsWith(".git/") ||
    norm === ".mgb-tmp" ||
    norm.startsWith(".mgb-tmp/") ||
    norm === "node_modules" ||
    norm.startsWith("node_modules/") ||
    norm === ".env" ||
    norm.startsWith(".env.")
  );
}

function resolveRealPathWithExistingAncestor(absCandidate: string): string {
  const missingSegments: string[] = [];
  let cursor = path.resolve(absCandidate);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(absCandidate);
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = realpathSync.native(cursor);
  return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
}

function isRulesBasename(candidatePath: string): boolean {
  const normalized = candidatePath.replaceAll("\\", "/").trim();
  return path.posix.basename(normalized).toLowerCase() === "rules.md";
}

export interface ResolveWorkspacePathOptions {
  readonly allowRoot?: boolean;
  readonly forWrite?: boolean;
  readonly allowSpillRead?: boolean;
  readonly writableGlobs?: readonly string[];
}

export type ResolveWorkspacePathResult =
  | { readonly ok: true; readonly absPath: string; readonly relPath: string }
  | { readonly ok: false; readonly code: string; readonly reason: string };

/**
 * Single authoritative workspace path guard across HTTP routes, workspace tools, and exec tools.
 * Enforces traversal, `.git`/`.desk`/`.mgb-tmp`, `RULES.md` write ban, ancestor symlink escape,
 * and dual requested-path + realpath `RunPolicy.writableGlobs` checks.
 */
export function resolveWorkspacePathChecked(
  workspacePath: string,
  relPath: string,
  opts?: ResolveWorkspacePathOptions,
): ResolveWorkspacePathResult {
  const rootReal = existsSync(workspacePath)
    ? realpathSync.native(workspacePath)
    : path.resolve(workspacePath);
  const trimmed = relPath.trim();
  if (opts?.allowRoot && (trimmed === "" || trimmed === "." || trimmed === "./")) {
    return { ok: true, absPath: rootReal, relPath: "." };
  }
  if (opts?.forWrite && isRulesBasename(relPath)) {
    return {
      ok: false,
      code: "rules_write_forbidden",
      reason: `Invalid workspace path "${relPath}": rules_write_forbidden (agents cannot modify RULES.md).`,
    };
  }
  const norm = normalizeWorkspaceRelPath(trimmed);
  if (!norm.ok) {
    return {
      ok: false,
      code: norm.code,
      reason: `Invalid workspace path "${relPath}": ${norm.code}`,
    };
  }
  const cleanRel = norm.relPath;
  if (opts?.forWrite && isRulesBasename(cleanRel)) {
    return {
      ok: false,
      code: "rules_write_forbidden",
      reason: `Invalid workspace path "${cleanRel}": rules_write_forbidden (agents cannot modify RULES.md).`,
    };
  }
  if (opts?.forWrite && opts.writableGlobs !== undefined) {
    if (!matchesWritableGlobs(cleanRel, opts.writableGlobs)) {
      return {
        ok: false,
        code: "write_scope_forbidden",
        reason: `Write path "${cleanRel}" is forbidden by RunPolicy.writableGlobs.`,
      };
    }
  }
  if (cleanRel.toLowerCase().startsWith(".desk/") || cleanRel.toLowerCase() === ".desk") {
    return {
      ok: false,
      code: "desk_meta_forbidden",
      reason: `Invalid workspace path "${cleanRel}": desk_meta_forbidden`,
    };
  }
  if (!opts?.allowSpillRead && (cleanRel.startsWith(".mgb-tmp/") || cleanRel === ".mgb-tmp")) {
    return {
      ok: false,
      code: "tmp_forbidden",
      reason: `Access to "${cleanRel}" is forbidden.`,
    };
  }
  const absPath = path.resolve(rootReal, cleanRel);
  const relCheck = path.relative(rootReal, absPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return { ok: false, code: "path_escape", reason: `Path escapes workspace: ${relPath}` };
  }
  const targetReal = resolveRealPathWithExistingAncestor(absPath);
  const realRel = path.relative(rootReal, targetReal);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    return {
      ok: false,
      code: "symlink_escape",
      reason: `Symlink escapes workspace: ${relPath}`,
    };
  }
  const realRelPosix = realRel.replaceAll("\\", "/");
  if (realRelPosix) {
    const segs = realRelPosix.split("/");
    if (segs.some((s) => s.toLowerCase() === ".git")) {
      return {
        ok: false,
        code: "git_meta_forbidden",
        reason: `Invalid workspace path "${relPath}": git_meta_forbidden`,
      };
    }
    if (segs[0]?.toLowerCase() === ".desk") {
      return {
        ok: false,
        code: "desk_meta_forbidden",
        reason: `Invalid workspace path "${relPath}": desk_meta_forbidden`,
      };
    }
    if (opts?.forWrite && isRulesBasename(realRelPosix)) {
      return {
        ok: false,
        code: "rules_write_forbidden",
        reason: `Invalid workspace path "${relPath}": rules_write_forbidden`,
      };
    }
    if (opts?.forWrite && opts.writableGlobs !== undefined) {
      if (!matchesWritableGlobs(realRelPosix, opts.writableGlobs)) {
        return {
          ok: false,
          code: "write_scope_forbidden",
          reason: `Symlink "${relPath}" resolves to "${realRelPosix}", which is forbidden by RunPolicy.writableGlobs.`,
        };
      }
    }
  }
  return { ok: true, absPath: targetReal, relPath: cleanRel };
}

/**
 * Throwing convenience wrapper around `resolveWorkspacePathChecked`.
 */
export function resolveSafeWorkspacePath(
  workspacePath: string,
  relPath: string,
  opts?: ResolveWorkspacePathOptions,
): string {
  const checked = resolveWorkspacePathChecked(workspacePath, relPath, opts);
  if (!checked.ok) {
    throw new Error(checked.reason);
  }
  return checked.absPath;
}

/**
 * Single authoritative workspace file listing respecting `.gitignore`, mandatory ignored trees
 * (`.git`, `.desk`, `node_modules`, `.mgb-tmp`), and safe symlink checks.
 */
export function listWorkspaceRelativeFiles(
  workspacePath: string,
  opts?: { readonly maxFiles?: number; readonly maxDepth?: number },
): string[] {
  const maxFiles = opts?.maxFiles ?? 500;
  const maxDepth = opts?.maxDepth ?? 10;
  if (!existsSync(workspacePath)) return [];
  const rootReal = realpathSync.native(workspacePath);
  const rootSt = statSync(rootReal, { throwIfNoEntry: false });
  if (!rootSt?.isDirectory()) return [];

  const isIgnored = createWorkspaceEntryFilter(rootReal);
  const results: string[] = [];

  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true, encoding: "utf8" }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      return;
    }
    for (const dirent of entries) {
      if (results.length >= maxFiles) break;
      if (isMandatoryWorkspaceIgnored(dirent.name)) continue;
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isSymbolicLink() && !isSafeWorkspaceLink(rootReal, fullAbs)) continue;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      const isDir = st.isDirectory();
      if (isIgnored(relPath, isDir)) continue;
      if (isDir) {
        walk(fullAbs, relPath, depth + 1);
      } else if (st.isFile()) {
        results.push(relPath);
      }
    }
  };

  walk(rootReal, "", 0);
  return results.sort();
}

export interface WorkspaceRepoInfo {
  readonly mode: "git" | "shadow";
  readonly gitDir: string;
  readonly workTree: string;
}

export interface SnapshotResult {
  readonly ref: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly mode: "git" | "shadow";
}

export interface DiffResult {
  readonly diff: string;
  readonly stats: { files: number; insertions: number; deletions: number };
  readonly changedFiles: string[];
}

export interface RewindResult {
  readonly preRewindRef: string;
  readonly restoredRef: string;
  readonly mode: RewindMode;
  readonly rewoundMessageCount: number;
}

export interface ApplySnapshotResult {
  readonly ok: boolean;
  readonly conflicts: string[];
  readonly appliedRef?: string;
}

interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runGit(
  args: readonly string[],
  opts: { cwd: string; env?: Readonly<Record<string, string>>; input?: string },
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawnSafeChild("git", args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      extraSafeEnv: {
        ...GIT_IDENTITY_ENV,
        ...(opts.env ?? {}),
      },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    if (opts.input !== undefined) {
      child.stdin?.write(opts.input);
    }
    child.stdin?.end();
  });
}

function sanitizeRefSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "item";
}

function makeTempIndexEnv(repo: WorkspaceRepoInfo): {
  tmpDir: string;
  indexFile: string;
  env: Record<string, string>;
  cleanup(): void;
} {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "desk-git-idx-"));
  const indexFile = path.join(tmpDir, "index");
  return {
    tmpDir,
    indexFile,
    env: {
      GIT_DIR: repo.gitDir,
      GIT_WORK_TREE: repo.workTree,
      GIT_INDEX_FILE: indexFile,
    },
    cleanup() {
      rmSafeSync(tmpDir, true);
    },
  };
}

function findNestedGitDirs(rootDir: string): string[] {
  const nested: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry === ".git" ||
        entry === ".desk" ||
        entry === "node_modules" ||
        entry === ".mgb-tmp"
      ) {
        continue;
      }
      const full = path.join(dir, entry);
      let isDir = false;
      try {
        isDir = lstatSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      if (existsSync(path.join(full, ".git"))) {
        nested.push(path.relative(rootDir, full).replaceAll("\\", "/"));
      } else {
        walk(full, depth + 1);
      }
    }
  };
  walk(rootDir, 0);
  return nested;
}

function isSameFsPath(a: string, b: string): boolean {
  const normA = (existsSync(a) ? realpathSync.native(a) : path.resolve(a)).replaceAll("\\", "/");
  const normB = (existsSync(b) ? realpathSync.native(b) : path.resolve(b)).replaceAll("\\", "/");
  return process.platform === "win32"
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

const openingRepos = new Map<string, Promise<WorkspaceRepoInfo>>();

/**
 * Ensures the workspace is managed by either its own root Git repo (without touching HEAD/index)
 * or an isolated shadow bare repo at `<workspace>/.desk/shadow.git`.
 * Subdirectories inside a parent Git repo use an isolated shadow repo so `refs/desk/*` never
 * leak into or mutate the parent repository.
 */
export async function ensureWorkspaceRepo(workspacePath: string): Promise<WorkspaceRepoInfo> {
  const workTree = path.resolve(workspacePath);
  mkdirSync(workTree, { recursive: true });
  const real = realpathSync.native(workTree);
  const key = process.platform === "win32" ? real.toLowerCase() : real;
  const opening = openingRepos.get(key);
  if (opening) return opening;
  const next = openWorkspaceRepo(workTree);
  openingRepos.set(key, next);
  try {
    return await next;
  } finally {
    openingRepos.delete(key);
  }
}

async function openWorkspaceRepo(workTree: string): Promise<WorkspaceRepoInfo> {
  const probe = await runGit(
    ["rev-parse", "--is-inside-work-tree", "--absolute-git-dir", "--show-toplevel"],
    { cwd: workTree },
  );
  if (probe.code === 0) {
    const lines = probe.stdout.trim().split(/\r?\n/);
    if (lines[0] === "true" && lines[1] && lines[2] && isSameFsPath(lines[2], workTree)) {
      return {
        mode: "git",
        gitDir: path.resolve(workTree, lines[1]),
        workTree,
      };
    }
  }

  const shadowDir = path.join(workTree, ".desk", "shadow.git");
  if (!existsSync(path.join(shadowDir, "HEAD"))) {
    mkdirSync(shadowDir, { recursive: true });
    const init = await runGit(["init", "--bare", shadowDir], { cwd: workTree });
    if (init.code !== 0) {
      throw new Error(`Failed to initialize shadow git repo: ${init.stderr.trim()}`);
    }
  }
  const infoDir = path.join(shadowDir, "info");
  mkdirSync(infoDir, { recursive: true });
  writeFileSync(path.join(infoDir, "exclude"), SHADOW_EXCLUDE_CONTENT, "utf8");

  return {
    mode: "shadow",
    gitDir: shadowDir,
    workTree,
  };
}

function ensureDeskExcludesFile(workspacePath: string): string {
  const deskDir = path.join(path.resolve(workspacePath), ".desk");
  mkdirSync(deskDir, { recursive: true });
  const excludesPath = path.join(deskDir, "git-excludes");
  writeFileSync(excludesPath, SHADOW_EXCLUDE_CONTENT, "utf8");
  return excludesPath;
}

async function stageWorkspaceToTempIndex(
  repo: WorkspaceRepoInfo,
  destDir: string,
  env: Record<string, string>,
  extraUnstage: readonly string[] = [],
): Promise<void> {
  const excludesPath = ensureDeskExcludesFile(repo.workTree);
  const nestedGitDirs = findNestedGitDirs(destDir);
  const scopedEnv = { ...env, GIT_WORK_TREE: destDir };
  const addArgs = ["-c", `core.excludesFile=${excludesPath}`, "add", "-A"];
  const addRes = await runGit(addArgs, {
    cwd: destDir,
    env: scopedEnv,
  });
  if (addRes.code !== 0) {
    throw new Error(`git add failed: ${addRes.stderr.trim()}`);
  }
  const toRemove = [
    ".desk",
    ".mgb-tmp",
    "node_modules",
    ".env",
    ".env.*",
    ...nestedGitDirs,
    ...extraUnstage,
  ];
  const rmRes = await runGit(["rm", "--cached", "-r", "--ignore-unmatch", "--", ...toRemove], {
    cwd: destDir,
    env: scopedEnv,
  });
  if (rmRes.code !== 0) {
    throw new Error(`git rm --cached failed: ${rmRes.stderr.trim()}`);
  }
}

/**
 * Takes a millisecond-level non-destructive snapshot without touching HEAD, branches, or .git/index.
 */
export async function createSnapshot(
  workspacePath: string,
  threadId: string,
  snapshotId?: string,
  message = "desk checkpoint",
  clock: Clock = systemClock,
): Promise<SnapshotResult> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  const id = sanitizeRefSegment(snapshotId ?? `${clock.nowMs()}-${randomUUID().slice(0, 8)}`);
  const ref = `refs/desk/checkpoints/${sanitizeRefSegment(threadId)}/${id}`;
  const tmp = makeTempIndexEnv(repo);
  try {
    await stageWorkspaceToTempIndex(repo, repo.workTree, tmp.env);
    const writeTreeRes = await runGit(["write-tree"], {
      cwd: repo.workTree,
      env: tmp.env,
    });
    if (writeTreeRes.code !== 0) {
      throw new Error(`git write-tree failed: ${writeTreeRes.stderr.trim()}`);
    }
    const treeSha = writeTreeRes.stdout.trim();
    const commitRes = await runGit(["commit-tree", treeSha, "-m", message], {
      cwd: repo.workTree,
      env: { GIT_DIR: repo.gitDir },
    });
    if (commitRes.code !== 0) {
      throw new Error(`git commit-tree failed: ${commitRes.stderr.trim()}`);
    }
    const commitSha = commitRes.stdout.trim();
    const updateRefRes = await runGit(["update-ref", ref, commitSha], {
      cwd: repo.workTree,
      env: { GIT_DIR: repo.gitDir },
    });
    if (updateRefRes.code !== 0) {
      throw new Error(`git update-ref failed: ${updateRefRes.stderr.trim()}`);
    }
    return { ref, commitSha, treeSha, mode: repo.mode };
  } finally {
    tmp.cleanup();
  }
}

/**
 * Computes a deterministic SHA-256 of the current workspace tree (via temporary git index).
 * Used for verification reconciliation (e.g. detecting self-formatting scripts) and schedule digesting.
 */
export async function computeWorkspaceTreeSha256(workspacePath: string): Promise<string> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  const tmp = makeTempIndexEnv(repo);
  try {
    await stageWorkspaceToTempIndex(repo, repo.workTree, tmp.env);
    const writeTreeRes = await runGit(["write-tree"], {
      cwd: repo.workTree,
      env: tmp.env,
    });
    if (writeTreeRes.code !== 0) {
      throw new Error(`git write-tree failed during tree hash: ${writeTreeRes.stderr.trim()}`);
    }
    const gitTreeSha = writeTreeRes.stdout.trim();
    return createHash("sha256").update(gitTreeSha).digest("hex");
  } finally {
    tmp.cleanup();
  }
}

/**
 * Reads the resolved commit/object revision for a Git ref (e.g. `HEAD`, `refs/heads/main`)
 * without mutating the workspace. Returns `"missing"` if the ref does not exist.
 */
export async function readGitRefRevision(workspacePath: string, ref = "HEAD"): Promise<string> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  const res = await runGit(["rev-parse", "--verify", "--quiet", ref], {
    cwd: repo.workTree,
    env: { GIT_DIR: repo.gitDir },
  });
  return res.code === 0 ? res.stdout.trim() || "missing" : "missing";
}

export async function diffRefs(
  workspacePath: string,
  fromRef: string,
  toRef: string,
): Promise<DiffResult> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  const gitEnv = { GIT_DIR: repo.gitDir };
  const [diffRes, numStatRes] = await Promise.all([
    runGit(["diff", "--no-color", fromRef, toRef], { cwd: repo.workTree, env: gitEnv }),
    runGit(["diff", "--numstat", fromRef, toRef], { cwd: repo.workTree, env: gitEnv }),
  ]);
  if (diffRes.code !== 0) {
    throw new Error(`git diff failed: ${diffRes.stderr.trim()}`);
  }
  const changedFiles: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of numStatRes.stdout.trim().split(/\r?\n/)) {
    if (!line) continue;
    const [ins, del, rawFilePath] = line.split("\t");
    if (!rawFilePath) continue;
    const filePath = rawFilePath.replaceAll("\\", "/");
    changedFiles.push(filePath);
    const insNum = Number.parseInt(ins ?? "0", 10);
    const delNum = Number.parseInt(del ?? "0", 10);
    if (Number.isFinite(insNum)) insertions += insNum;
    if (Number.isFinite(delNum)) deletions += delNum;
  }
  return {
    diff: diffRes.stdout,
    stats: { files: changedFiles.length, insertions, deletions },
    changedFiles,
  };
}

export async function deleteGitRef(workspacePath: string, ref: string): Promise<void> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  await runGit(["update-ref", "-d", ref], {
    cwd: repo.workTree,
    env: { GIT_DIR: repo.gitDir },
  });
}

export async function deleteGitRefsByPrefix(workspacePath: string, prefix: string): Promise<void> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  const listed = await runGit(["for-each-ref", "--format=%(refname)", prefix], {
    cwd: repo.workTree,
    env: { GIT_DIR: repo.gitDir },
  });
  if (listed.code !== 0) return;
  for (const ref of listed.stdout.split(/\r?\n/).filter(Boolean)) {
    await runGit(["update-ref", "-d", ref], {
      cwd: repo.workTree,
      env: { GIT_DIR: repo.gitDir },
    });
  }
}

/**
 * Takes an ephemeral UUID-scoped snapshot ref, executes `fn`, and deletes the ref in `finally`
 * so temporary probe refs never leak or collide across concurrent requests.
 */
export async function withTempSnapshotRef<T>(
  workspacePath: string,
  label: string,
  fn: (snap: SnapshotResult) => Promise<T>,
): Promise<T> {
  const snap = await createSnapshot(
    workspacePath,
    "tmp-probe",
    `${sanitizeRefSegment(label)}-${randomUUID()}`,
    `ephemeral ${label}`,
  );
  try {
    return await fn(snap);
  } finally {
    await deleteGitRef(workspacePath, snap.ref).catch(() => {});
  }
}

/**
 * Restores a directory cleanly to `targetRef` without removing ignored runtime entries
 * (`.desk/`, `.git/`, `node_modules/`, `.env`, `.mgb-tmp/`).
 * Rolls back to a pre-restore snapshot if `checkout-index` exits non-zero.
 */
async function restoreDirectoryToRef(
  repo: WorkspaceRepoInfo,
  targetRef: string,
  destDir: string,
  rollbackRef?: string,
): Promise<void> {
  const tmp = makeTempIndexEnv(repo);
  try {
    await stageWorkspaceToTempIndex(repo, destDir, tmp.env);
    const currentTrackedRes = await runGit(["ls-files", "-z"], {
      cwd: destDir,
      env: { ...tmp.env, GIT_WORK_TREE: destDir },
    });
    const targetFilesRes = await runGit(["ls-tree", "-r", "--name-only", "-z", targetRef], {
      cwd: destDir,
      env: { GIT_DIR: repo.gitDir },
    });
    if (targetFilesRes.code !== 0) {
      throw new Error(`git ls-tree failed for ${targetRef}: ${targetFilesRes.stderr.trim()}`);
    }

    const currentSet = new Set(currentTrackedRes.stdout.split("\0").filter(Boolean));
    const targetSet = new Set(targetFilesRes.stdout.split("\0").filter(Boolean));

    // Remove files that exist now (tracked, non-ignored) but were not in targetRef
    for (const relPath of currentSet) {
      if (targetSet.has(relPath)) continue;
      if (isProtectedRelPath(relPath)) continue;
      rmSafeSync(path.join(destDir, relPath), false);
    }

    // Checkout exact files from targetRef into destDir using temp index (never touches real index/HEAD)
    const readTreeRes = await runGit(["read-tree", targetRef], {
      cwd: destDir,
      env: { ...tmp.env, GIT_WORK_TREE: destDir },
    });
    if (readTreeRes.code !== 0) {
      throw new Error(`git read-tree failed: ${readTreeRes.stderr.trim()}`);
    }
    const checkoutRes = await runGit(["checkout-index", "-a", "-f"], {
      cwd: destDir,
      env: { ...tmp.env, GIT_WORK_TREE: destDir },
    });
    if (checkoutRes.code !== 0) {
      if (rollbackRef) {
        await restoreDirectoryToRef(repo, rollbackRef, destDir).catch(() => {});
      }
      throw new Error(`git checkout-index failed: ${checkoutRes.stderr.trim()}`);
    }
  } finally {
    tmp.cleanup();
  }
}

/**
 * Creates an isolated worktree directory populated from `baseRef`.
 * Symlinks `node_modules` from the main workspace so commands/tests can execute.
 */
export async function createIsolatedWorktree(
  workspacePath: string,
  baseRef: string,
  targetDir?: string,
): Promise<string> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  const worktreeDir = targetDir
    ? path.resolve(targetDir)
    : mkdtempSync(path.join(os.tmpdir(), "desk-wt-"));
  mkdirSync(worktreeDir, { recursive: true });

  const tmp = makeTempIndexEnv(repo);
  try {
    const readTreeRes = await runGit(["read-tree", baseRef], {
      cwd: worktreeDir,
      env: { ...tmp.env, GIT_WORK_TREE: worktreeDir },
    });
    if (readTreeRes.code !== 0) {
      throw new Error(`git read-tree failed for worktree: ${readTreeRes.stderr.trim()}`);
    }
    const checkoutRes = await runGit(["checkout-index", "-a", "-f"], {
      cwd: worktreeDir,
      env: { ...tmp.env, GIT_WORK_TREE: worktreeDir },
    });
    if (checkoutRes.code !== 0) {
      throw new Error(`git checkout-index failed for worktree: ${checkoutRes.stderr.trim()}`);
    }
  } finally {
    tmp.cleanup();
  }

  const srcNodeModules = path.join(repo.workTree, "node_modules");
  const dstNodeModules = path.join(worktreeDir, "node_modules");
  if (existsSync(srcNodeModules) && !existsSync(dstNodeModules)) {
    try {
      symlinkSync(
        srcNodeModules,
        dstNodeModules,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      // ignore symlink failure on restricted fs
    }
  }
  return worktreeDir;
}

/**
 * Snapshots the contents of an isolated worktree back into the main workspace's git object store
 * so diffs and winner application reuse the exact same git primitives.
 */
export async function snapshotIsolatedWorktree(
  mainWorkspacePath: string,
  worktreePath: string,
  threadId: string,
  snapshotId?: string,
  refOverride?: string,
  clock: Clock = systemClock,
): Promise<SnapshotResult> {
  const repo = await ensureWorkspaceRepo(mainWorkspacePath);
  const id = sanitizeRefSegment(snapshotId ?? `wt-${clock.nowMs()}-${randomUUID().slice(0, 8)}`);
  const ref = refOverride ?? `refs/desk/checkpoints/${sanitizeRefSegment(threadId)}/${id}`;
  const tmp = makeTempIndexEnv(repo);
  try {
    await stageWorkspaceToTempIndex(repo, worktreePath, tmp.env, ["node_modules"]);
    const treeRes = await runGit(["write-tree"], {
      cwd: worktreePath,
      env: { ...tmp.env, GIT_WORK_TREE: worktreePath },
    });
    if (treeRes.code !== 0) {
      throw new Error(`git write-tree failed in worktree: ${treeRes.stderr.trim()}`);
    }
    const treeSha = treeRes.stdout.trim();
    const commitRes = await runGit(["commit-tree", treeSha, "-m", `worktree ${threadId}`], {
      cwd: mainWorkspacePath,
      env: { GIT_DIR: repo.gitDir },
    });
    if (commitRes.code !== 0) {
      throw new Error(`git commit-tree failed for worktree: ${commitRes.stderr.trim()}`);
    }
    const commitSha = commitRes.stdout.trim();
    const updRes = await runGit(["update-ref", ref, commitSha], {
      cwd: mainWorkspacePath,
      env: { GIT_DIR: repo.gitDir },
    });
    if (updRes.code !== 0) {
      throw new Error(`git update-ref failed for worktree: ${updRes.stderr.trim()}`);
    }
    return { ref, commitSha, treeSha, mode: repo.mode };
  } finally {
    tmp.cleanup();
  }
}

/**
 * Applies a winning worktree snapshot back to the main workspace.
 * When main workspace and winner both touched the same file(s) since `baseRef`,
 * attempts a clean Git 3-way merge (`git merge-tree --write-tree --merge-base=...`)
 * so non-overlapping edits in the same file merge cleanly, falling back safely
 * to conflict reporting on true line conflicts or unsupported Git versions.
 * Verifies every `checkout-index` exit code and rolls back on failure.
 */
export async function applySnapshotToWorkspace(
  workspacePath: string,
  baseRef: string,
  winnerRef: string,
): Promise<ApplySnapshotResult> {
  const repo = await ensureWorkspaceRepo(workspacePath);
  return await withTempSnapshotRef(workspacePath, "apply-check", async (currentSnap) => {
    const mainDiff = await diffRefs(workspacePath, baseRef, currentSnap.commitSha);
    const winnerDiff = await diffRefs(workspacePath, baseRef, winnerRef);
    const winnerSet = new Set(winnerDiff.changedFiles);
    const overlappingFiles = mainDiff.changedFiles.filter((file) => winnerSet.has(file));

    let sourceTreeRef = winnerRef;
    if (overlappingFiles.length > 0) {
      const mergeRes = await runGit(
        [
          "merge-tree",
          "--write-tree",
          "--name-only",
          "--no-messages",
          `--merge-base=${baseRef}`,
          currentSnap.commitSha,
          winnerRef,
        ],
        {
          cwd: repo.workTree,
          env: { GIT_DIR: repo.gitDir },
        },
      );
      const lines = mergeRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const mergedTreeSha = lines[0] ?? "";
      if (mergeRes.code === 0 && /^[0-9a-f]{40,64}$/i.test(mergedTreeSha)) {
        sourceTreeRef = mergedTreeSha;
      } else if (mergeRes.code === 1) {
        const conflicted = lines
          .slice(1)
          .map((line) => line.replaceAll("\\", "/"))
          .filter(Boolean);
        return {
          ok: false,
          conflicts: conflicted.length > 0 ? conflicted : overlappingFiles,
        };
      } else {
        // Older Git version without `merge-tree --write-tree --merge-base`: fall back safely
        return { ok: false, conflicts: overlappingFiles };
      }
    }

    const tmp = makeTempIndexEnv(repo);
    const appliedFiles: string[] = [];
    try {
      const readTreeRes = await runGit(["read-tree", sourceTreeRef], {
        cwd: repo.workTree,
        env: tmp.env,
      });
      if (readTreeRes.code !== 0) {
        throw new Error(`git read-tree failed during apply: ${readTreeRes.stderr.trim()}`);
      }
      for (const file of winnerDiff.changedFiles) {
        if (isProtectedRelPath(file)) continue;
        const existsInSource = await runGit(["cat-file", "-e", `${sourceTreeRef}:${file}`], {
          cwd: repo.workTree,
          env: { GIT_DIR: repo.gitDir },
        });
        if (existsInSource.code === 0) {
          const coRes = await runGit(["checkout-index", "-f", "--", file], {
            cwd: repo.workTree,
            env: tmp.env,
          });
          if (coRes.code !== 0) {
            throw new Error(`git checkout-index failed for ${file}: ${coRes.stderr.trim()}`);
          }
          appliedFiles.push(file);
        } else {
          rmSafeSync(path.join(repo.workTree, file), false);
          appliedFiles.push(file);
        }
      }
      return { ok: true, conflicts: [], appliedRef: winnerRef };
    } catch (err) {
      if (appliedFiles.length > 0) {
        await restoreDirectoryToRef(repo, currentSnap.commitSha, repo.workTree).catch(() => {});
      }
      return {
        ok: false,
        conflicts: [err instanceof Error ? err.message : String(err)],
      };
    } finally {
      tmp.cleanup();
    }
  });
}

export function destroyIsolatedWorktree(worktreePath: string): void {
  if (!worktreePath || !existsSync(worktreePath)) return;
  const nm = path.join(worktreePath, "node_modules");
  try {
    if (existsSync(nm) && lstatSync(nm).isSymbolicLink()) {
      rmSafeSync(nm, false);
    }
  } catch {
    // ignore symlink cleanup error
  }
  rmSafeSync(worktreePath, true);
}

/**
 * Dual-mode rewind (`files_and_context` | `files_only`):
 * 1. Takes a `pre-rewind` protection snapshot.
 * 2. Restores workspace files cleanly to `targetCheckpointRef` without removing ignored items.
 * 3. When mode is `files_and_context`, marks target message and all subsequent messages as rewound.
 */
export async function rewindWorkspace(params: {
  workspacePath: string;
  threadId: string;
  targetCheckpointRef: string;
  mode: RewindMode;
  db?: KernelDb;
  fromMessageId?: number;
  nowMs?: number;
  clock?: Clock;
}): Promise<RewindResult> {
  const clock = params.clock ?? params.db?.clock ?? systemClock;
  const nowMs = params.nowMs ?? clock.nowMs();
  const repo = await ensureWorkspaceRepo(params.workspacePath);
  const preSnap = await createSnapshot(
    params.workspacePath,
    params.threadId,
    `pre-rewind-${nowMs}-${randomUUID().slice(0, 6)}`,
    "pre-rewind safety snapshot",
    clock,
  );
  await restoreDirectoryToRef(repo, params.targetCheckpointRef, repo.workTree, preSnap.commitSha);

  let rewoundMessageCount = 0;
  if (params.mode === "files_and_context" && params.db && params.fromMessageId !== undefined) {
    rewoundMessageCount = params.db.rewindMessagesFrom(
      params.threadId,
      params.fromMessageId,
      nowMs,
    );
  }

  return {
    preRewindRef: preSnap.ref,
    restoredRef: params.targetCheckpointRef,
    mode: params.mode,
    rewoundMessageCount,
  };
}

/**
 * Helper to verify a workspace file exists and matches expected content hash (for tests/debugging).
 */
export function readWorkspaceFileSha256(workspacePath: string, relPath: string): string | null {
  const abs = path.join(workspacePath, relPath);
  if (!existsSync(abs)) return null;
  return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

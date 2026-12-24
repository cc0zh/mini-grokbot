import { createHash, randomUUID } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RewindMode } from "../shared/core.js";
import { matchesWritableGlobs, normalizeWorkspaceRelPath } from "../shared/workspace-path.js";
import type { KernelDb } from "./db.js";
import { resolveExecArgv, spawnSafeChild } from "./infra/exec-argv.js";
import { captureProcess } from "./infra/process.js";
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

const MAX_SYMLINK_HOPS = 40;

function resolveRealPathWithExistingAncestor(absCandidate: string, depth = 0): string {
  if (depth > MAX_SYMLINK_HOPS) {
    return path.resolve(absCandidate);
  }
  const missingSegments: string[] = [];
  let cursor = path.resolve(absCandidate);
  while (!existsSync(cursor)) {
    const lst = lstatSync(cursor, { throwIfNoEntry: false });
    if (lst?.isSymbolicLink()) {
      const linkTarget = readlinkSync(cursor);
      const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
      const realLink = resolveRealPathWithExistingAncestor(resolvedLink, depth + 1);
      return missingSegments.length > 0 ? path.join(realLink, ...missingSegments) : realLink;
    }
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

export interface ResolveWorkspacePathOptions {
  readonly allowRoot?: boolean;
  readonly forWrite?: boolean;
  readonly allowSpillRead?: boolean;
  readonly writableGlobs?: readonly string[];
}

export type ResolveWorkspacePathResult =
  | { readonly ok: true; readonly absPath: string; readonly relPath: string }
  | { readonly ok: false; readonly code: string; readonly reason: string };

const DRIVE_PREFIX = /^[a-zA-Z]:/;

function normalizeHostRelPath(
  input: string,
  opts: { readonly allowDeskMeta: boolean; readonly forbidGitMeta: boolean },
):
  | { readonly ok: true; readonly relPath: string }
  | {
      readonly ok: false;
      readonly code: "invalid_path" | "desk_meta_forbidden" | "git_meta_forbidden";
    } {
  if (!opts.allowDeskMeta && opts.forbidGitMeta) {
    return normalizeWorkspaceRelPath(input);
  }
  if (typeof input !== "string" || input.includes("\0")) {
    return { ok: false, code: "invalid_path" };
  }
  const normalized = input.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized.startsWith("/") || DRIVE_PREFIX.test(normalized)) {
    return { ok: false, code: "invalid_path" };
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return { ok: false, code: "invalid_path" };
  }
  if (opts.forbidGitMeta && segments.some((seg) => seg.toLowerCase() === ".git")) {
    return { ok: false, code: "git_meta_forbidden" };
  }
  if (
    !opts.allowDeskMeta &&
    (segments[0]?.toLowerCase() === ".desk" ||
      segments.some((seg) => seg.toLowerCase().endsWith(".traces")))
  ) {
    return { ok: false, code: "desk_meta_forbidden" };
  }
  return { ok: true, relPath: segments.join("/") };
}

function resolveWorkspacePathInternal(
  workspacePath: string,
  relPath: string,
  opts: ResolveWorkspacePathOptions | undefined,
  allowHostDeskMeta: boolean,
): ResolveWorkspacePathResult {
  const rootReal = resolveRealPathWithExistingAncestor(workspacePath);
  const trimmed = relPath.trim();
  if (opts?.allowRoot && (trimmed === "" || trimmed === "." || trimmed === "./")) {
    return { ok: true, absPath: rootReal, relPath: "." };
  }
  const norm = normalizeHostRelPath(trimmed, {
    allowDeskMeta: allowHostDeskMeta,
    forbidGitMeta: true,
  });
  if (!norm.ok) {
    return {
      ok: false,
      code: norm.code,
      reason: `Invalid workspace path "${relPath}": ${norm.code}`,
    };
  }
  const cleanRel = norm.relPath;
  if (opts?.forWrite && opts.writableGlobs !== undefined) {
    if (!matchesWritableGlobs(cleanRel, opts.writableGlobs)) {
      return {
        ok: false,
        code: "write_scope_forbidden",
        reason: `Write path "${cleanRel}" is forbidden by RunPolicy.writableGlobs.`,
      };
    }
  }
  if (
    !allowHostDeskMeta &&
    (cleanRel.toLowerCase().startsWith(".desk/") || cleanRel.toLowerCase() === ".desk")
  ) {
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
    if (!allowHostDeskMeta && segs[0]?.toLowerCase() === ".desk") {
      return {
        ok: false,
        code: "desk_meta_forbidden",
        reason: `Invalid workspace path "${relPath}": desk_meta_forbidden`,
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

export function resolveWorkspacePathChecked(
  workspacePath: string,
  relPath: string,
  opts?: ResolveWorkspacePathOptions,
): ResolveWorkspacePathResult {
  return resolveWorkspacePathInternal(workspacePath, relPath, opts, false);
}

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

export class WorkspacePathConfinementError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "WorkspacePathConfinementError";
  }
}

export type ConfinedFsListResult =
  | { readonly ok: true; readonly entries: string[] }
  | { readonly ok: false; readonly code: string; readonly reason: string };

export type ConfinedFsReadTextResult =
  | { readonly ok: true; readonly content: string; readonly absPath: string }
  | { readonly ok: false; readonly code: string; readonly reason: string };

export type ConfinedFsReadBufferResult =
  | { readonly ok: true; readonly bytes: Buffer; readonly absPath: string }
  | { readonly ok: false; readonly code: string; readonly reason: string };

export type ConfinedFsWriteResult =
  | { readonly ok: true; readonly absPath: string; readonly created?: boolean }
  | { readonly ok: false; readonly code: string; readonly reason: string };

export interface ConfinedFs {
  readonly rootPath: string;
  resolve(
    relPath: string,
    opts?: { readonly allowRoot?: boolean; readonly forWrite?: boolean },
  ): ResolveWorkspacePathResult;
  exists(relPath: string): boolean;
  isDirectory(relPath: string): boolean;
  isFile(relPath: string): boolean;
  listDir(relPath?: string): ConfinedFsListResult;
  readText(relPath: string): ConfinedFsReadTextResult;
  readBuffer(relPath: string): ConfinedFsReadBufferResult;
  writeBufferIfAbsent(relPath: string, bytes: Uint8Array): ConfinedFsWriteResult;
  writeTextAtomic(relPath: string, content: string): ConfinedFsWriteResult;
}

function buildConfinedFs(
  rootPath: string,
  resolveFn: (
    relPath: string,
    opts?: { readonly allowRoot?: boolean; readonly forWrite?: boolean },
  ) => ResolveWorkspacePathResult,
): ConfinedFs {
  return {
    rootPath,
    resolve: resolveFn,
    exists(relPath: string): boolean {
      const checked = resolveFn(relPath);
      return checked.ok && existsSync(checked.absPath);
    },
    isDirectory(relPath: string): boolean {
      const checked = resolveFn(relPath, { allowRoot: true });
      if (!checked.ok) return false;
      const st = statSync(checked.absPath, { throwIfNoEntry: false });
      return Boolean(st?.isDirectory());
    },
    isFile(relPath: string): boolean {
      const checked = resolveFn(relPath);
      if (!checked.ok) return false;
      const st = statSync(checked.absPath, { throwIfNoEntry: false });
      return Boolean(st?.isFile());
    },
    listDir(relPath = "."): ConfinedFsListResult {
      const checked = resolveFn(relPath, { allowRoot: true });
      if (!checked.ok) return checked;
      if (!existsSync(checked.absPath)) {
        return { ok: false, code: "not_found", reason: `Directory not found: ${relPath}` };
      }
      const st = statSync(checked.absPath, { throwIfNoEntry: false });
      if (!st?.isDirectory()) {
        return {
          ok: false,
          code: "not_a_directory",
          reason: `Path is not a directory: ${relPath}`,
        };
      }
      try {
        return { ok: true, entries: readdirSync(checked.absPath) };
      } catch (err) {
        return {
          ok: false,
          code: "io_error",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
    readText(relPath: string): ConfinedFsReadTextResult {
      const checked = resolveFn(relPath);
      if (!checked.ok) return checked;
      if (!existsSync(checked.absPath)) {
        return { ok: false, code: "not_found", reason: `File not found: ${relPath}` };
      }
      const st = statSync(checked.absPath, { throwIfNoEntry: false });
      if (!st?.isFile()) {
        return { ok: false, code: "not_a_file", reason: `Path is not a file: ${relPath}` };
      }
      try {
        return {
          ok: true,
          content: readFileSync(checked.absPath, "utf8"),
          absPath: checked.absPath,
        };
      } catch (err) {
        return {
          ok: false,
          code: "io_error",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
    readBuffer(relPath: string): ConfinedFsReadBufferResult {
      const checked = resolveFn(relPath);
      if (!checked.ok) return checked;
      if (!existsSync(checked.absPath)) {
        return { ok: false, code: "not_found", reason: `File not found: ${relPath}` };
      }
      const st = statSync(checked.absPath, { throwIfNoEntry: false });
      if (!st?.isFile()) {
        return { ok: false, code: "not_a_file", reason: `Path is not a file: ${relPath}` };
      }
      try {
        return { ok: true, bytes: readFileSync(checked.absPath), absPath: checked.absPath };
      } catch (err) {
        return {
          ok: false,
          code: "io_error",
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
    writeBufferIfAbsent(relPath: string, bytes: Uint8Array): ConfinedFsWriteResult {
      const checked = resolveFn(relPath, { forWrite: true });
      if (!checked.ok) return checked;
      const dir = path.dirname(checked.absPath);
      mkdirSync(dir, { recursive: true });
      const rechecked = resolveFn(relPath, { forWrite: true });
      if (!rechecked.ok) return rechecked;
      if (existsSync(rechecked.absPath)) {
        return { ok: true, absPath: rechecked.absPath, created: false };
      }
      writeFileSync(rechecked.absPath, bytes);
      return { ok: true, absPath: rechecked.absPath, created: true };
    },
    writeTextAtomic(relPath: string, content: string): ConfinedFsWriteResult {
      const checked = resolveFn(relPath, { forWrite: true });
      if (!checked.ok) return checked;
      const dir = path.dirname(checked.absPath);
      mkdirSync(dir, { recursive: true });
      const rechecked = resolveFn(relPath, { forWrite: true });
      if (!rechecked.ok) return rechecked;
      const finalPath = rechecked.absPath;
      const finalDir = path.dirname(finalPath);
      const tmpPath = path.join(
        finalDir,
        `.${path.basename(finalPath)}.${process.pid}.${randomUUID()}.tmp`,
      );
      try {
        writeFileSync(tmpPath, content, "utf8");
        renameSync(tmpPath, finalPath);
        return { ok: true, absPath: finalPath };
      } catch (err) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore temp cleanup error
        }
        throw err;
      }
    },
  };
}

/**
 * Host-confined workspace filesystem helper backed by `resolveWorkspacePathChecked` confinement.
 * `.desk` subdirectories are accessible only when `allowDeskMeta: true` is explicitly passed by host modules.
 */
export function createHostWorkspaceFs(
  workspacePath: string,
  opts?: { readonly allowDeskMeta?: boolean },
): ConfinedFs {
  const allowDeskMeta = opts?.allowDeskMeta === true;
  return buildConfinedFs(workspacePath, (relPath, resolveOpts) =>
    resolveWorkspacePathInternal(workspacePath, relPath, resolveOpts, allowDeskMeta),
  );
}

/**
 * Confined root filesystem helper for host-managed non-workspace directories
 * (e.g. `globalDataDir`, `globalSkillsDir`, `builtinSkillsDir`).
 */
export function createConfinedRootFs(rootPath: string): ConfinedFs {
  const resolveRootPath = (
    relPath: string,
    opts?: { readonly allowRoot?: boolean; readonly forWrite?: boolean },
  ): ResolveWorkspacePathResult => {
    const rootReal = resolveRealPathWithExistingAncestor(rootPath);
    const trimmed = relPath.trim();
    if (opts?.allowRoot && (trimmed === "" || trimmed === "." || trimmed === "./")) {
      return { ok: true, absPath: rootReal, relPath: "." };
    }
    const norm = normalizeHostRelPath(trimmed, { allowDeskMeta: true, forbidGitMeta: false });
    if (!norm.ok) {
      return {
        ok: false,
        code: norm.code,
        reason: `Invalid confined path "${relPath}": ${norm.code}`,
      };
    }
    const cleanRel = norm.relPath;
    const absPath = path.resolve(rootReal, cleanRel);
    const relCheck = path.relative(rootReal, absPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      return { ok: false, code: "path_escape", reason: `Path escapes root: ${relPath}` };
    }
    const targetReal = resolveRealPathWithExistingAncestor(absPath);
    const realRel = path.relative(rootReal, targetReal);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return { ok: false, code: "symlink_escape", reason: `Symlink escapes root: ${relPath}` };
    }
    return { ok: true, absPath: targetReal, relPath: cleanRel };
  };
  return buildConfinedFs(rootPath, resolveRootPath);
}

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
  ensureFileContent(path.join(infoDir, "exclude"), SHADOW_EXCLUDE_CONTENT);

  return {
    mode: "shadow",
    gitDir: shadowDir,
    workTree,
  };
}

function ensureFileContent(filePath: string, content: string): void {
  try {
    if (readFileSync(filePath, "utf8") === content) return;
  } catch {
    // File missing or unreadable; write atomically below.
  }
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    try {
      if (readFileSync(filePath, "utf8") === content) return;
    } catch {
      // Fall through and rethrow the original rename error.
    }
    throw err;
  }
}

function ensureDeskExcludesFile(workspacePath: string): string {
  const deskDir = path.join(path.resolve(workspacePath), ".desk");
  mkdirSync(deskDir, { recursive: true });
  const excludesPath = path.join(deskDir, "git-excludes");
  ensureFileContent(excludesPath, SHADOW_EXCLUDE_CONTENT);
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

export function readWorkspaceFileSha256(workspacePath: string, relPath: string): string | null {
  const abs = path.join(workspacePath, relPath);
  if (!existsSync(abs)) return null;
  return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

export interface VerifySandboxRequest {
  readonly workspacePath: string;
  readonly command: readonly string[];
  readonly timeoutMs?: number;
  readonly maxCaptureBytes?: number;
  readonly signal?: AbortSignal;
  readonly clock?: Clock;
}

export interface VerifySandboxResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly blockedCode?: string;
}

const DEFAULT_SANDBOX_TIMEOUT_MS = 120_000;
const DEFAULT_SANDBOX_MAX_CAPTURE_BYTES = 32 * 1024;

export async function runVerifySandbox(req: VerifySandboxRequest): Promise<VerifySandboxResult> {
  const [rawBin, ...explicitArgs] = req.command;
  const parsed = resolveExecArgv(rawBin ?? "", explicitArgs);
  if (!parsed.ok) {
    return {
      ok: false,
      exitCode: -1,
      stdout: "",
      stderr: parsed.message,
      timedOut: false,
      blockedCode: parsed.code,
    };
  }
  const cwd = path.resolve(req.workspacePath);
  const timeoutMs = req.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS;
  const maxCaptureBytes = req.maxCaptureBytes ?? DEFAULT_SANDBOX_MAX_CAPTURE_BYTES;
  return captureProcess(
    {
      cwd,
      command: parsed.rawBin,
      args: parsed.argList,
      signal: req.signal,
      clock: req.clock ?? systemClock,
      timeoutMs,
    },
    maxCaptureBytes,
  );
}

export async function withIsolatedWorktreeSnapshot<T>(opts: {
  readonly workspacePath: string;
  readonly baseRef: string;
  readonly scopeId: string;
  readonly snapshotLabel?: string;
  readonly targetRef?: string;
  readonly clock?: Clock;
  readonly run: (worktreePath: string) => Promise<T>;
}): Promise<{
  readonly result: T;
  readonly snapshotRef: string;
  readonly changedFiles: string[];
  readonly diff: string;
  readonly stats: { files: number; insertions: number; deletions: number };
}> {
  const worktreePath = await createIsolatedWorktree(opts.workspacePath, opts.baseRef);
  try {
    const result = await opts.run(worktreePath);
    const snapshot = await snapshotIsolatedWorktree(
      opts.workspacePath,
      worktreePath,
      opts.scopeId,
      opts.snapshotLabel,
      opts.targetRef,
      opts.clock,
    );
    const diffRes = await diffRefs(opts.workspacePath, opts.baseRef, snapshot.commitSha);
    return { result, snapshotRef: snapshot.commitSha, ...diffRes };
  } finally {
    destroyIsolatedWorktree(worktreePath);
  }
}

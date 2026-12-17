import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import type { CowReadonlyMount } from "../../shared/workspace-schemas.js";
import { BLOCKED_DESK_PATTERN, TRAVERSAL_PATTERN } from "../infra/exec-argv.js";
import { isPathInsideActivatedSkillScripts } from "../session/skill-tools.js";

export type SafeSpawnOptions = Omit<SpawnOptions, "shell">;

export function spawnSafeChild(
  command: string,
  args: readonly string[],
  options?: SafeSpawnOptions,
): ChildProcess {
  const { shell: _ignored, ...rest } = (options ?? {}) as SpawnOptions;
  return spawn(command, args, {
    ...rest,
    shell: false,
  });
}

export type ProjectExecErrorCode =
  | "workspace_not_bound"
  | "invalid_command"
  | "desk_meta_forbidden"
  | "invalid_path";

const DEFAULT_MAX_CONCURRENT_EXECS = 2;
const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|AUTH_TOKEN|COOKIE|SESSION_KEY)(?:$|_)/i;
const HOST_INSTANCE_ENV_KEY_RE = /^(?:DESK_|OPENAI_)/i;
const EXPLICIT_BLOCKED_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "DESK_ACCESS_TOKEN",
  "ACCESS_TOKEN",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "AI_MODE",
  "DB_PATH",
  "PORT",
]);

function isInsideCanonicalDir(canonicalBase: string, canonicalTarget: string): boolean {
  const rel = path.relative(canonicalBase, canonicalTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveCanonicalCandidatePath(candidateAbs: string): string {
  const resolved = path.resolve(candidateAbs);
  let cursor = resolved;
  const tail: string[] = [];
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseReal = realpathSync.native(cursor);
  return tail.length > 0 ? path.join(baseReal, ...tail) : baseReal;
}

export function isPathInsideExecRoot(
  rootDir: string,
  candidateAbs: string,
  readonlyMounts?: readonly CowReadonlyMount[],
): boolean {
  const rootReal = realpathSync.native(rootDir);
  const targetReal = resolveCanonicalCandidatePath(candidateAbs);
  if (isInsideCanonicalDir(rootReal, targetReal)) return true;
  if (!readonlyMounts || readonlyMounts.length === 0) return false;
  for (const mount of readonlyMounts) {
    if (!mount.targetRealPath || !existsSync(mount.targetRealPath)) continue;
    const mountReal = realpathSync.native(mount.targetRealPath);
    if (isInsideCanonicalDir(mountReal, targetReal)) return true;
  }
  return false;
}

export function buildSanitizedExecEnv(
  baseEnv: NodeJS.ProcessEnv,
  projectRoot: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upperKey = key.toUpperCase();
    if (
      EXPLICIT_BLOCKED_ENV_KEYS.has(upperKey) ||
      HOST_INSTANCE_ENV_KEY_RE.test(upperKey) ||
      SENSITIVE_ENV_KEY_RE.test(key)
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  sanitized.DESK_PROJECT_ROOT = projectRoot;
  sanitized.CI = "1";
  sanitized.GIT_TERMINAL_PROMPT = "0";
  sanitized.PAGER = "cat";
  sanitized.PYTHONUTF8 = "1";
  return sanitized;
}

function isTokenRelativeSafe(
  token: string,
  rootDir: string,
  execCwd: string,
  readonlyMounts?: readonly CowReadonlyMount[],
): boolean {
  let cur = path.resolve(execCwd, token);
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return true;
    cur = parent;
  }
  return isPathInsideExecRoot(rootDir, cur, readonlyMounts);
}

export function validateCommandPreCheck(rawCmd: string): ProjectExecErrorCode | null {
  if (!rawCmd || rawCmd.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(rawCmd)) return "desk_meta_forbidden";
  return TRAVERSAL_PATTERN.test(rawCmd) ? "invalid_path" : null;
}

export function validateTokenSafety(
  token: string,
  rootDir: string,
  execCwd: string,
  activatedGlobalSkillDirs?: readonly string[],
  readonlyMounts?: readonly CowReadonlyMount[],
): ProjectExecErrorCode | null {
  const pre = validateCommandPreCheck(token);
  if (pre) return pre;
  if (path.isAbsolute(token)) {
    return isPathInsideExecRoot(rootDir, token, readonlyMounts) ||
      isPathInsideActivatedSkillScripts(token, activatedGlobalSkillDirs)
      ? null
      : "invalid_path";
  }
  return /^[a-zA-Z]:/.test(token) || !isTokenRelativeSafe(token, rootDir, execCwd, readonlyMounts)
    ? "invalid_path"
    : null;
}

export function resolveExecutionCwd(
  rootDir: string,
  relCwd?: string,
  readonlyMounts?: readonly CowReadonlyMount[],
):
  | { ok: true; execCwd: string }
  | {
      ok: false;
      code: ProjectExecErrorCode;
      message: string;
    } {
  if (relCwd === undefined) return { ok: true, execCwd: rootDir };
  const trimmed = relCwd.trim();
  if (!trimmed || trimmed === ".") return { ok: true, execCwd: rootDir };
  if (trimmed.includes("\0") || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    return {
      ok: false,
      code: "invalid_path",
      message: "cwd must be a relative directory path inside the workspace root.",
    };
  }
  const norm = normalizeWorkspaceRelPath(trimmed);
  if (!norm.ok) {
    return {
      ok: false,
      code: norm.code,
      message: `Blocked script cwd: ${norm.code}`,
    };
  }
  const candidateAbs = path.resolve(rootDir, norm.relPath);
  if (
    !existsSync(candidateAbs) ||
    !statSync(candidateAbs).isDirectory() ||
    !isPathInsideExecRoot(rootDir, candidateAbs, readonlyMounts)
  ) {
    return {
      ok: false,
      code: "invalid_path",
      message: `Script cwd "${norm.relPath}" does not exist inside workspace root.`,
    };
  }
  return { ok: true, execCwd: candidateAbs };
}

interface ExecSemaphoreWaiter {
  readonly limit: number;
  readonly grant: () => void;
  readonly cleanupAbort: () => void;
}

let activeExecCount = 0;
const execWaitQueue: ExecSemaphoreWaiter[] = [];

export function resolveMaxConcurrentExecs(explicitLimit?: number, env?: NodeJS.ProcessEnv): number {
  if (explicitLimit !== undefined && Number.isFinite(explicitLimit)) {
    return Math.max(1, Math.floor(explicitLimit));
  }
  const raw = env?.DESK_MAX_CONCURRENT_EXECS ?? process.env.DESK_MAX_CONCURRENT_EXECS;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return DEFAULT_MAX_CONCURRENT_EXECS;
}

function drainExecWaitQueue(): void {
  for (let i = 0; i < execWaitQueue.length; ) {
    const waiter = execWaitQueue[i];
    if (!waiter || activeExecCount >= waiter.limit) {
      i += 1;
      continue;
    }
    execWaitQueue.splice(i, 1);
    activeExecCount += 1;
    waiter.cleanupAbort();
    waiter.grant();
  }
}

function makeExecPermit(): { acquired: true; release: () => void } {
  let released = false;
  return {
    acquired: true,
    release: () => {
      if (released) return;
      released = true;
      activeExecCount = Math.max(0, activeExecCount - 1);
      drainExecWaitQueue();
    },
  };
}

export function acquireExecPermit(
  limit: number,
  signal?: AbortSignal,
): Promise<{ acquired: true; release: () => void } | { acquired: false }> {
  if (signal?.aborted) {
    return Promise.resolve({ acquired: false });
  }
  if (activeExecCount < limit && execWaitQueue.length === 0) {
    activeExecCount += 1;
    return Promise.resolve(makeExecPermit());
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      const idx = execWaitQueue.indexOf(waiter);
      if (idx >= 0) execWaitQueue.splice(idx, 1);
      resolve({ acquired: false });
    };
    const waiter: ExecSemaphoreWaiter = {
      limit,
      grant: () => resolve(makeExecPermit()),
      cleanupAbort: () => signal?.removeEventListener("abort", onAbort),
    };
    execWaitQueue.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function destroyChildStreams(child: ChildProcess): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream || stream.destroyed) continue;
    try {
      stream.destroy();
    } catch {
      // Ignore already closed stream handles.
    }
  }
}

export function terminateProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid !== undefined) {
      const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
      const taskkillExe = path.join(systemRoot, "System32", "taskkill.exe");
      const taskkillBin = existsSync(taskkillExe) ? taskkillExe : "taskkill.exe";
      try {
        spawnSafeChild(taskkillBin, ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        }).unref();
      } catch {
        // Fallback to direct kill below if taskkill is unavailable.
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // Child already terminated.
      }
    }
    return;
  }
  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fallback to direct child kill when process group is already gone.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already terminated.
    }
  }
}

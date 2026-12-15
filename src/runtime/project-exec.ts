import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../contracts/index.js";
import {
  BLOCKED_DESK_PATTERN,
  canonicalizeExecArgv,
  isForbiddenShellBinary,
  parseShellFreeArgv,
  TRAVERSAL_PATTERN,
} from "../governance/exec-argv.js";
import {
  appendBoundedStreamChunk,
  decodeBoundedUtf8Buffer,
  finalizeBoundedExecOutputs,
} from "./project-exec-io.js";
import {
  ABORT_EXIT_GRACE_MS,
  destroyChildStreams,
  EXIT_STDIO_GRACE_MS,
  isPathInsideExecRoot,
  resolveWindowsNodeCliShim,
  shouldRejectUnresolvedWindowsBatch,
  terminateProcessTree,
  unwrapWindowsCmdShim,
} from "./project-exec-win.js";
import { isPathInsideActivatedSkillScripts } from "./skill-tools.js";

export {
  canonicalizeExecArgv,
  parseShellFreeArgv,
  resolveWindowsNodeCliShim,
  unwrapWindowsCmdShim,
};

export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
export const MAX_EXEC_TIMEOUT_MS = 180_000;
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

export interface ProjectExecResult {
  ok: boolean;
  code?: "workspace_not_bound" | "invalid_command" | "desk_meta_forbidden" | "invalid_path";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spilledOutputPath?: string;
  outputTruncated?: boolean;
  captureTruncated?: boolean;
  spillFailed?: boolean;
  outputIncomplete?: boolean;
  timedOut: boolean;
  durationMs: number;
  postExecTreeSha256?: string;
}

function isTokenRelativeSafe(token: string, rootDir: string, execCwd: string): boolean {
  let cur = path.resolve(execCwd, token);
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return true;
    cur = parent;
  }
  return isPathInsideExecRoot(rootDir, cur);
}

function validateCommandPreCheck(rawCmd: string): ProjectExecResult["code"] | null {
  if (!rawCmd || rawCmd.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(rawCmd)) return "desk_meta_forbidden";
  return TRAVERSAL_PATTERN.test(rawCmd) ? "invalid_path" : null;
}

function validateTokenSafety(
  token: string,
  rootDir: string,
  execCwd: string,
  activatedGlobalSkillDirs?: readonly string[],
): ProjectExecResult["code"] | null {
  const pre = validateCommandPreCheck(token);
  if (pre) return pre;
  if (path.isAbsolute(token)) {
    return isPathInsideExecRoot(rootDir, token) ||
      isPathInsideActivatedSkillScripts(token, activatedGlobalSkillDirs)
      ? null
      : "invalid_path";
  }
  return /^[a-zA-Z]:/.test(token) || !isTokenRelativeSafe(token, rootDir, execCwd)
    ? "invalid_path"
    : null;
}

function resolveExecutionCwd(
  rootDir: string,
  relCwd?: string,
):
  | { ok: true; execCwd: string }
  | {
      ok: false;
      code: NonNullable<ProjectExecResult["code"]>;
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
    !isPathInsideExecRoot(rootDir, candidateAbs)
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

function resolveMaxConcurrentExecs(explicitLimit?: number, env?: NodeJS.ProcessEnv): number {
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

function acquireExecPermit(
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

function resolveJsScriptInvocation(
  rawBin: string,
  argList: readonly string[],
  activatedGlobalSkillDirs?: readonly string[],
):
  | { ok: true; execBin: string; execArgs: string[] }
  | {
      ok: false;
      code: NonNullable<ProjectExecResult["code"]>;
      message: string;
    } {
  if (path.isAbsolute(rawBin)) {
    if (isPathInsideActivatedSkillScripts(rawBin, activatedGlobalSkillDirs)) {
      return {
        ok: true,
        execBin: process.execPath,
        execArgs: [realpathSync(rawBin), ...argList],
      };
    }
    return {
      ok: false,
      code: "invalid_path",
      message: "Blocked script path: invalid_path",
    };
  }
  const norm = normalizeWorkspaceRelPath(rawBin);
  if (!norm.ok) {
    return {
      ok: false,
      code: norm.code,
      message: `Blocked script path: ${norm.code}`,
    };
  }
  return {
    ok: true,
    execBin: process.execPath,
    execArgs: [norm.relPath, ...argList],
  };
}

function resolveSafeInvocation(
  rawCommand: string,
  explicitArgs: readonly string[] | undefined,
  rootDir: string,
  execCwd: string,
  activatedGlobalSkillDirs?: readonly string[],
):
  | { ok: true; execBin: string; execArgs: string[]; extraNodePath?: string }
  | {
      ok: false;
      code: NonNullable<ProjectExecResult["code"]>;
      message: string;
    } {
  const trimmedCmd = rawCommand.trim();
  const hasExplicitArgs = explicitArgs !== undefined && explicitArgs.length > 0;
  let rawBin = trimmedCmd;
  let argList: string[] = hasExplicitArgs ? [...explicitArgs] : [];

  if (!hasExplicitArgs) {
    const preCheck = validateCommandPreCheck(trimmedCmd);
    if (preCheck) {
      return {
        ok: false,
        code: preCheck,
        message: `Blocked script command: ${preCheck}`,
      };
    }
    const parsed = parseShellFreeArgv(trimmedCmd);
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.code,
        message:
          'Shell metacharacters (|, &, ;, <, >, $(), backticks) or malformed quotes are forbidden (shell: false direct argv only). Rewrite examples: use { command: "npm", args: ["test"], cwd: "packages/app" } instead of "cd packages/app && npm test", or make separate run_project_script calls.',
      };
    }
    rawBin = parsed.argv[0] ?? "";
    argList = parsed.argv.slice(1);
  }

  const binViolation = validateTokenSafety(rawBin, rootDir, execCwd, activatedGlobalSkillDirs);
  if (binViolation) {
    return {
      ok: false,
      code: binViolation,
      message: `Blocked script command: ${binViolation}`,
    };
  }
  const baseBinName = path.basename(rawBin).toLowerCase();
  if (isForbiddenShellBinary(rawBin)) {
    return {
      ok: false,
      code: "invalid_command",
      message: `Direct shell interpreter "${baseBinName}" is forbidden (shell: false direct argv only). Example: call { command: "node", args: ["script.mjs"] } or { command: "npm", args: ["test"], cwd: "subdir" } instead of invoking "${baseBinName}".`,
    };
  }

  for (const arg of argList) {
    const argViolation = validateTokenSafety(arg, rootDir, execCwd, activatedGlobalSkillDirs);
    if (argViolation) {
      return {
        ok: false,
        code: argViolation,
        message: `Blocked script argument: ${argViolation}`,
      };
    }
  }

  if (/\.(?:mjs|cjs|js)$/i.test(rawBin)) {
    return resolveJsScriptInvocation(rawBin, argList, activatedGlobalSkillDirs);
  }
  if (baseBinName === "node" || baseBinName === "node.exe") {
    return { ok: true, execBin: process.execPath, execArgs: argList };
  }
  const winShim = resolveWindowsNodeCliShim({
    rawBin,
    argList,
    rootDir,
    execCwd,
  });
  if (winShim) {
    return { ok: true, ...winShim };
  }
  if (shouldRejectUnresolvedWindowsBatch(rawBin, rootDir, execCwd)) {
    return {
      ok: false,
      code: "invalid_command",
      message: `Windows batch wrapper "${baseBinName}" cannot run through cmd.exe under shell: false; invoke a native .exe or Node script directly.`,
    };
  }
  return { ok: true, execBin: rawBin, execArgs: argList };
}

function makeRejectedExecResult(
  stderr: string,
  code?: ProjectExecResult["code"],
): ProjectExecResult {
  return {
    ok: false,
    ...(code ? { code } : {}),
    exitCode: null,
    stdout: "",
    stderr,
    timedOut: false,
    durationMs: 0,
  };
}

/**
 * Executes a script inside the project's bound local folder with `shell: false` enforced,
 * blocking shell metacharacters, `.desk/` metadata access, and parent-directory traversal.
 */
export async function runProjectScript(input: {
  rootDir: string | null | undefined;
  executionRootDir?: string | null | undefined;
  command: string;
  args?: readonly string[];
  cwd?: string;
  timeoutMs?: number;
  maxConcurrentExecs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  activatedGlobalSkillDirs?: readonly string[];
}): Promise<ProjectExecResult> {
  if (input.signal?.aborted) {
    return makeRejectedExecResult("Script execution aborted before start.");
  }
  const effectiveRootDir =
    input.executionRootDir && input.executionRootDir.length > 0
      ? input.executionRootDir
      : input.rootDir;
  if (
    !effectiveRootDir ||
    !existsSync(effectiveRootDir) ||
    !statSync(effectiveRootDir).isDirectory()
  ) {
    return makeRejectedExecResult(
      "Project workspacePath is missing or not a directory.",
      "workspace_not_bound",
    );
  }

  const cwdResolved = resolveExecutionCwd(effectiveRootDir, input.cwd);
  if (!cwdResolved.ok) {
    return makeRejectedExecResult(cwdResolved.message, cwdResolved.code);
  }

  const resolved = resolveSafeInvocation(
    input.command,
    input.args,
    effectiveRootDir,
    cwdResolved.execCwd,
    input.activatedGlobalSkillDirs,
  );
  if (!resolved.ok) {
    return makeRejectedExecResult(resolved.message, resolved.code);
  }

  const timeoutMs = Math.min(
    MAX_EXEC_TIMEOUT_MS,
    Math.max(1_000, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
  );
  const maxConcurrent = resolveMaxConcurrentExecs(input.maxConcurrentExecs, input.env);
  const permit = await acquireExecPermit(maxConcurrent, input.signal);
  if (!permit.acquired) {
    return makeRejectedExecResult("Script execution aborted while queued.");
  }
  if (input.signal?.aborted) {
    permit.release();
    return makeRejectedExecResult("Script execution aborted before start.");
  }

  const rootDir = effectiveRootDir;
  const execCwd = cwdResolved.execCwd;
  const startedAt = Date.now();

  return new Promise<ProjectExecResult>((resolve) => {
    let child: ChildProcess;
    try {
      const childEnv = buildSanitizedExecEnv(
        input.env ? { ...process.env, ...input.env } : process.env,
        rootDir,
      );
      if (resolved.extraNodePath) {
        childEnv.NODE_PATH = childEnv.NODE_PATH
          ? `${resolved.extraNodePath}${path.delimiter}${childEnv.NODE_PATH}`
          : resolved.extraNodePath;
      }
      child = spawn(resolved.execBin, resolved.execArgs, {
        cwd: execCwd,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });
    } catch (err) {
      permit.release();
      resolve(makeRejectedExecResult(err instanceof Error ? err.message : String(err)));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutCapturedBytes = 0;
    let stderrCapturedBytes = 0;
    let stdoutReceivedBytes = 0;
    let stderrReceivedBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let childExited = false;
    let exitCodeAtExit: number | null = null;
    let exitGraceTimer: NodeJS.Timeout | undefined;
    let abortForceTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (abortForceTimer) clearTimeout(abortForceTimer);
      input.signal?.removeEventListener("abort", onAbort);
      permit.release();
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdoutCaptureTruncated = stdoutReceivedBytes > stdoutCapturedBytes;
      const stderrCaptureTruncated = stderrReceivedBytes > stderrCapturedBytes;
      const bounded = finalizeBoundedExecOutputs(
        rootDir,
        decodeBoundedUtf8Buffer(stdoutChunks, stdoutCaptureTruncated),
        decodeBoundedUtf8Buffer(stderrChunks, stderrCaptureTruncated),
        { stdoutCaptureTruncated, stderrCaptureTruncated },
      );
      resolve({
        ok: !timedOut && !aborted && exitCode === 0,
        exitCode,
        stdout: bounded.stdout,
        stderr: bounded.stderr,
        ...(bounded.spilledOutputPath ? { spilledOutputPath: bounded.spilledOutputPath } : {}),
        ...(bounded.outputTruncated ? { outputTruncated: true } : {}),
        ...(bounded.captureTruncated ? { captureTruncated: true } : {}),
        ...(bounded.spillFailed ? { spillFailed: true } : {}),
        ...(bounded.outputIncomplete ? { outputIncomplete: true } : {}),
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    const armExitGraceTimer = () => {
      if (settled || !childExited || timedOut || aborted) return;
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      exitGraceTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.unref();
        } catch {
          // Child handle may already be inactive.
        }
        destroyChildStreams(child);
        finish(child.exitCode ?? exitCodeAtExit);
      }, EXIT_STDIO_GRACE_MS).unref();
    };

    const forceStop = (reason: "timeout" | "abort") => {
      if (settled) return;
      if (reason === "timeout") {
        timedOut = true;
      } else {
        aborted = true;
      }
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = undefined;
      }
      terminateProcessTree(child);
      destroyChildStreams(child);
      if (childExited) {
        try {
          child.unref();
        } catch {
          // Child handle may already be inactive.
        }
        finish(child.exitCode ?? exitCodeAtExit);
        return;
      }
      if (!abortForceTimer) {
        abortForceTimer = setTimeout(() => {
          finish(child.exitCode ?? exitCodeAtExit);
        }, ABORT_EXIT_GRACE_MS).unref();
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutReceivedBytes += chunk.length;
      stdoutCapturedBytes = appendBoundedStreamChunk(stdoutChunks, stdoutCapturedBytes, chunk);
      if (childExited && !timedOut && !aborted) {
        armExitGraceTimer();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrReceivedBytes += chunk.length;
      stderrCapturedBytes = appendBoundedStreamChunk(stderrChunks, stderrCapturedBytes, chunk);
      if (childExited && !timedOut && !aborted) {
        armExitGraceTimer();
      }
    });

    const onAbort = () => forceStop("abort");
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => forceStop("timeout"), timeoutMs).unref();

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdoutCaptureTruncated = stdoutReceivedBytes > stdoutCapturedBytes;
      const bounded = finalizeBoundedExecOutputs(
        rootDir,
        decodeBoundedUtf8Buffer(stdoutChunks, stdoutCaptureTruncated),
        err.message,
        { stdoutCaptureTruncated, stderrCaptureTruncated: false },
      );
      resolve({
        ok: false,
        exitCode: 1,
        stdout: bounded.stdout,
        stderr: bounded.stderr,
        ...(bounded.spilledOutputPath ? { spilledOutputPath: bounded.spilledOutputPath } : {}),
        ...(bounded.outputTruncated ? { outputTruncated: true } : {}),
        ...(bounded.captureTruncated ? { captureTruncated: true } : {}),
        ...(bounded.spillFailed ? { spillFailed: true } : {}),
        ...(bounded.outputIncomplete ? { outputIncomplete: true } : {}),
        timedOut: false,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });

    child.once("exit", (code) => {
      childExited = true;
      exitCodeAtExit = code;
      if (timedOut || aborted) {
        finish(code);
        return;
      }
      armExitGraceTimer();
    });

    child.once("close", (code) => finish(code));
  });
}

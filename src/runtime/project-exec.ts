import type { ChildProcess } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { startUnrefTimer, type UnrefTimer } from "../contracts/timers.js";
import { normalizeWorkspaceRelPath } from "../contracts/workspace-path.js";
import type { CowReadonlyMount } from "../contracts/workspace-schemas.js";
import {
  canonicalizeExecArgv,
  isForbiddenShellBinary,
  parseShellFreeArgv,
} from "../governance/exec-argv.js";
import {
  acquireExecPermit,
  buildSanitizedExecEnv,
  destroyChildStreams,
  isPathInsideExecRoot,
  type ProjectExecErrorCode,
  resolveExecutionCwd,
  resolveMaxConcurrentExecs,
  type SafeSpawnOptions,
  spawnSafeChild,
  terminateProcessTree,
  validateCommandPreCheck,
  validateTokenSafety,
} from "./project-exec-guard.js";
import {
  appendBoundedStreamChunk,
  decodeBoundedUtf8Buffer,
  finalizeBoundedExecOutputs,
} from "./project-exec-io.js";
import {
  ABORT_EXIT_GRACE_MS,
  EXIT_STDIO_GRACE_MS,
  resolveWindowsNodeCliShim,
  shouldRejectUnresolvedWindowsBatch,
  unwrapWindowsCmdShim,
} from "./project-exec-win.js";
import { isPathInsideActivatedSkillScripts } from "./skill-tools.js";

export {
  buildSanitizedExecEnv,
  canonicalizeExecArgv,
  parseShellFreeArgv,
  resolveWindowsNodeCliShim,
  type SafeSpawnOptions,
  spawnSafeChild,
  unwrapWindowsCmdShim,
};

export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
export const MAX_EXEC_TIMEOUT_MS = 180_000;

export interface ProjectExecResult {
  ok: boolean;
  code?: ProjectExecErrorCode;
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

function resolveJsScriptInvocation(
  rawBin: string,
  argList: readonly string[],
  rootDir: string,
  activatedGlobalSkillDirs?: readonly string[],
  readonlyMounts?: readonly CowReadonlyMount[],
):
  | { ok: true; execBin: string; execArgs: string[] }
  | {
      ok: false;
      code: ProjectExecErrorCode;
      message: string;
    } {
  if (path.isAbsolute(rawBin)) {
    if (
      isPathInsideExecRoot(rootDir, rawBin, readonlyMounts) ||
      isPathInsideActivatedSkillScripts(rawBin, activatedGlobalSkillDirs)
    ) {
      const target = existsSync(rawBin) ? realpathSync.native(rawBin) : path.resolve(rawBin);
      return {
        ok: true,
        execBin: process.execPath,
        execArgs: [target, ...argList],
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
  readonlyMounts?: readonly CowReadonlyMount[],
):
  | { ok: true; execBin: string; execArgs: string[]; extraNodePath?: string }
  | {
      ok: false;
      code: ProjectExecErrorCode;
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

  const binViolation = validateTokenSafety(
    rawBin,
    rootDir,
    execCwd,
    activatedGlobalSkillDirs,
    readonlyMounts,
  );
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
    const argViolation = validateTokenSafety(
      arg,
      rootDir,
      execCwd,
      activatedGlobalSkillDirs,
      readonlyMounts,
    );
    if (argViolation) {
      return {
        ok: false,
        code: argViolation,
        message: `Blocked script argument: ${argViolation}`,
      };
    }
  }

  if (/\.(?:mjs|cjs|js)$/i.test(rawBin)) {
    return resolveJsScriptInvocation(
      rawBin,
      argList,
      rootDir,
      activatedGlobalSkillDirs,
      readonlyMounts,
    );
  }
  if (baseBinName === "node" || baseBinName === "node.exe") {
    return { ok: true, execBin: process.execPath, execArgs: argList };
  }
  const winShim = resolveWindowsNodeCliShim({
    rawBin,
    argList,
    rootDir,
    execCwd,
    ...(readonlyMounts ? { readonlyMounts } : {}),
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

function makeRejectedExecResult(stderr: string, code?: ProjectExecErrorCode): ProjectExecResult {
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
  readonlyMounts?: readonly CowReadonlyMount[];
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

  const cwdResolved = resolveExecutionCwd(effectiveRootDir, input.cwd, input.readonlyMounts);
  if (!cwdResolved.ok) {
    return makeRejectedExecResult(cwdResolved.message, cwdResolved.code);
  }

  const resolved = resolveSafeInvocation(
    input.command,
    input.args,
    effectiveRootDir,
    cwdResolved.execCwd,
    input.activatedGlobalSkillDirs,
    input.readonlyMounts,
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
      child = spawnSafeChild(resolved.execBin, resolved.execArgs, {
        cwd: execCwd,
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
    let exitGraceTimer: UnrefTimer | undefined;
    let abortForceTimer: UnrefTimer | undefined;

    const cleanup = () => {
      timer.clear();
      exitGraceTimer?.clear();
      abortForceTimer?.clear();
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
      exitGraceTimer?.clear();
      exitGraceTimer = startUnrefTimer(() => {
        if (settled) return;
        try {
          child.unref();
        } catch {
          // Child handle may already be inactive.
        }
        destroyChildStreams(child);
        finish(child.exitCode ?? exitCodeAtExit);
      }, EXIT_STDIO_GRACE_MS);
    };

    const forceStop = (reason: "timeout" | "abort") => {
      if (settled) return;
      if (reason === "timeout") {
        timedOut = true;
      } else {
        aborted = true;
      }
      if (exitGraceTimer) {
        exitGraceTimer.clear();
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
        abortForceTimer = startUnrefTimer(() => {
          finish(child.exitCode ?? exitCodeAtExit);
        }, ABORT_EXIT_GRACE_MS);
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

    const timer = startUnrefTimer(() => forceStop("timeout"), timeoutMs);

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

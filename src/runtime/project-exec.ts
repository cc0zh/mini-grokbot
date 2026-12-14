import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../contracts/index.js";
import {
  BLOCKED_DESK_PATTERN,
  canonicalizeExecArgv,
  isForbiddenShellBinary,
  parseShellFreeArgv,
  TRAVERSAL_PATTERN,
} from "../governance/exec-argv.js";
import { isPathInsideActivatedSkillScripts } from "./skill-tools.js";

export { canonicalizeExecArgv, parseShellFreeArgv };

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_EXECS = 2;
const MAX_OUTPUT_BYTES = 16 * 1024;
const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|AUTH_TOKEN|COOKIE|SESSION_KEY)(?:$|_)/i;
const EXPLICIT_BLOCKED_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "DESK_ACCESS_TOKEN",
  "ACCESS_TOKEN",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
]);

export function buildSanitizedExecEnv(
  baseEnv: NodeJS.ProcessEnv,
  projectRoot: string,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (EXPLICIT_BLOCKED_ENV_KEYS.has(key.toUpperCase()) || SENSITIVE_ENV_KEY_RE.test(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  sanitized.DESK_PROJECT_ROOT = projectRoot;
  return sanitized;
}

function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid !== undefined) {
      try {
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        }).unref();
      } catch {
        // Fallback to direct kill below if taskkill is unavailable.
      }
    }
    try {
      child.kill();
    } catch {
      // Child already terminated.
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
  try {
    child.kill("SIGKILL");
  } catch {
    // Child already terminated.
  }
}

export interface ProjectExecResult {
  ok: boolean;
  code?: "workspace_not_bound" | "invalid_command" | "desk_meta_forbidden" | "invalid_path";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  postExecTreeSha256?: string;
}

function isPathInsideRoot(rootDir: string, candidateAbs: string): boolean {
  const rootReal = realpathSync(rootDir);
  const targetReal = existsSync(candidateAbs)
    ? realpathSync(candidateAbs)
    : path.resolve(candidateAbs);
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isTokenRelativeSafe(token: string, rootDir: string): boolean {
  let cur = path.resolve(rootDir, token);
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return true;
    cur = parent;
  }
  return isPathInsideRoot(rootDir, cur);
}

function validateCommandPreCheck(rawCmd: string): ProjectExecResult["code"] | null {
  if (!rawCmd || rawCmd.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(rawCmd)) return "desk_meta_forbidden";
  return TRAVERSAL_PATTERN.test(rawCmd) ? "invalid_path" : null;
}

function validateTokenSafety(
  token: string,
  rootDir: string,
  activatedGlobalSkillDirs?: readonly string[],
): ProjectExecResult["code"] | null {
  const pre = validateCommandPreCheck(token);
  if (pre) return pre;
  if (path.isAbsolute(token)) {
    return isPathInsideRoot(rootDir, token) ||
      isPathInsideActivatedSkillScripts(token, activatedGlobalSkillDirs)
      ? null
      : "invalid_path";
  }
  return /^[a-zA-Z]:/.test(token) || !isTokenRelativeSafe(token, rootDir) ? "invalid_path" : null;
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

const BUNDLED_NODE_CLI_REL_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  npm: ["node_modules", "npm", "bin", "npm-cli.js"],
  npx: ["node_modules", "npm", "bin", "npx-cli.js"],
  corepack: ["node_modules", "corepack", "dist", "corepack.js"],
});

const CMD_SKIPPED_TARGETS = new Set(["node", "node.exe", "npm-prefix.js"]);

function expandCmdDirTokens(rawValue: string, cmdDir: string): string {
  const prefix = `${cmdDir}${path.sep}`;
  return rawValue
    .replace(/%~dp0[\\/]?/gi, prefix)
    .replace(/%dp0%[\\/]?/gi, prefix)
    .replaceAll("\\", path.sep);
}

function extractCmdShimNodePath(content: string, cmdDir: string): string | undefined {
  const match = /@?SET\s+"NODE_PATH=([^"\r\n]+)"/i.exec(content);
  if (!match?.[1]) return undefined;
  const cleaned = expandCmdDirTokens(match[1], cmdDir)
    .replace(/;?%NODE_PATH%;?/gi, "")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractCmdShimScriptTarget(content: string, cmdDir: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^@?(?:SET|SETLOCAL|REM)\b/i.test(line)) continue;
    for (const match of line.matchAll(/"([^"\r\n]+)"/g)) {
      const token = match[1]?.trim() ?? "";
      if (!/%~dp0|%dp0%/i.test(token) || token.includes(";") || token.includes("=")) continue;
      const resolvedPath = path.resolve(expandCmdDirTokens(token, cmdDir));
      const base = path.basename(resolvedPath).toLowerCase();
      if (CMD_SKIPPED_TARGETS.has(base) || /\.(?:exe|cmd|bat)$/i.test(base)) continue;
      if (existsSync(resolvedPath) && statSync(resolvedPath).isFile()) {
        return resolvedPath;
      }
    }
  }
  return null;
}

function findWindowsCmdCandidate(
  rawBin: string,
  rootDir: string,
  pathEnv: string | undefined,
): string | null {
  if (rawBin.includes("/") || rawBin.includes("\\")) {
    if (!/\.cmd$/i.test(rawBin)) return null;
    const normalizedBin = rawBin.replaceAll("\\", path.sep);
    const candidateAbs = path.isAbsolute(normalizedBin)
      ? normalizedBin
      : path.resolve(rootDir, normalizedBin);
    return isPathInsideRoot(rootDir, candidateAbs) && existsSync(candidateAbs)
      ? candidateAbs
      : null;
  }
  const lower = rawBin.toLowerCase();
  const explicitCmd = lower.endsWith(".cmd");
  const stem = explicitCmd ? rawBin.slice(0, -4) : rawBin;
  const localBinCmd = path.join(rootDir, "node_modules", ".bin", `${stem}.cmd`);
  if (existsSync(localBinCmd)) return localBinCmd;

  for (const rawDir of (pathEnv ?? "").split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    if (!explicitCmd && existsSync(path.join(dir, `${stem}.exe`))) return null;
    const pathCmd = path.join(dir, `${stem}.cmd`);
    if (existsSync(pathCmd)) return pathCmd;
  }
  return null;
}

export function resolveWindowsNodeCliShim(input: {
  rawBin: string;
  argList: readonly string[];
  rootDir: string;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  pathEnv?: string | undefined;
}): { execBin: string; execArgs: string[]; extraNodePath?: string } | null {
  const platform = input.platform ?? process.platform;
  if (platform !== "win32") return null;
  const nodeExecPath = input.nodeExecPath ?? process.execPath;
  const { rawBin, argList, rootDir } = input;

  if (!rawBin.includes("/") && !rawBin.includes("\\")) {
    const stem = path
      .basename(rawBin)
      .toLowerCase()
      .replace(/\.cmd$/i, "");
    const relParts = BUNDLED_NODE_CLI_REL_PATHS[stem];
    if (relParts) {
      const bundledJs = path.join(path.dirname(nodeExecPath), ...relParts);
      if (existsSync(bundledJs)) {
        return { execBin: nodeExecPath, execArgs: [bundledJs, ...argList] };
      }
    }
  }

  const cmdPath = findWindowsCmdCandidate(
    rawBin,
    rootDir,
    "pathEnv" in input ? input.pathEnv : process.env.PATH,
  );
  if (!cmdPath) return null;
  try {
    const content = readFileSync(cmdPath, "utf8");
    const cmdDir = path.dirname(cmdPath);
    const scriptTarget = extractCmdShimScriptTarget(content, cmdDir);
    if (!scriptTarget) return null;
    const extraNodePath = extractCmdShimNodePath(content, cmdDir);
    return {
      execBin: nodeExecPath,
      execArgs: [scriptTarget, ...argList],
      ...(extraNodePath ? { extraNodePath } : {}),
    };
  } catch {
    return null;
  }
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
        message: "Shell metacharacters or malformed quotes are forbidden.",
      };
    }
    rawBin = parsed.argv[0] ?? "";
    argList = parsed.argv.slice(1);
  }

  const binViolation = validateTokenSafety(rawBin, rootDir, activatedGlobalSkillDirs);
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
      message: `Direct shell interpreter "${baseBinName}" is forbidden.`,
    };
  }

  for (const arg of argList) {
    const argViolation = validateTokenSafety(arg, rootDir, activatedGlobalSkillDirs);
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
  const winShim = resolveWindowsNodeCliShim({ rawBin, argList, rootDir });
  if (winShim) {
    return { ok: true, ...winShim };
  }
  return { ok: true, execBin: rawBin, execArgs: argList };
}

function truncateUtf8(buf: Buffer): string {
  if (buf.length <= MAX_OUTPUT_BYTES) return buf.toString("utf8");
  return `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n...[truncated]`;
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

  const resolved = resolveSafeInvocation(
    input.command,
    input.args,
    effectiveRootDir,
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
        cwd: rootDir,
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
    let timedOut = false;
    let aborted = false;
    let settled = false;

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    const onAbort = () => {
      aborted = true;
      terminateProcessTree(child);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, timeoutMs).unref();

    const cleanup = () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      permit.release();
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: !timedOut && !aborted && exitCode === 0,
        exitCode,
        stdout: truncateUtf8(Buffer.concat(stdoutChunks)),
        stderr: truncateUtf8(Buffer.concat(stderrChunks)),
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: false,
        exitCode: 1,
        stdout: truncateUtf8(Buffer.concat(stdoutChunks)),
        stderr: err.message,
        timedOut: false,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });
    child.once("close", (code) => finish(code));
  });
}

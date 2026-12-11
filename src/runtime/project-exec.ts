import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../contracts/index.js";

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024;
const BLOCKED_DESK_PATTERN = /(?:^|[/\\\s"'`])\.desk(?:[/\\\s"'`]|$)/i;
const TRAVERSAL_PATTERN = /(?:^|[/\\\s"'`=,;:(])\.\.(?:[/\\\s"'`=,;:)]|$)/;
const SHELL_META_OUTSIDE_QUOTES_RE = /[|&;<>`\r\n]/;
const FORBIDDEN_SHELL_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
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

function validateTokenSafety(token: string, rootDir: string): ProjectExecResult["code"] | null {
  if (!token || token.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(token)) return "desk_meta_forbidden";
  if (TRAVERSAL_PATTERN.test(token)) return "invalid_path";
  if (path.isAbsolute(token) && !isPathInsideRoot(rootDir, token)) {
    return "invalid_path";
  }
  return null;
}

function consumeQuotedChar(
  raw: string,
  idx: number,
  quote: "'" | '"',
): { ch: string; nextIdx: number } {
  const cur = raw[idx] ?? "";
  if (quote === '"' && cur === "\\" && idx + 1 < raw.length) {
    const escaped = raw[idx + 1] ?? "";
    if (escaped === '"' || escaped === "\\") {
      return { ch: escaped, nextIdx: idx + 1 };
    }
  }
  return { ch: cur, nextIdx: idx };
}

/**
 * Parses a command string into `[bin, ...args]` without invoking any OS shell.
 * Rejects unquoted shell chaining/redirection metacharacters (`|`, `&`, `;`, `<`, `>`, ```)
 * and unclosed quotes as Fail-Safe Defaults.
 */
export function parseShellFreeArgv(
  raw: string,
): { ok: true; argv: string[] } | { ok: false; code: "invalid_command" } {
  const argv: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      const step = consumeQuotedChar(raw, i, quote);
      current += step.ch;
      i = step.nextIdx;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (SHELL_META_OUTSIDE_QUOTES_RE.test(ch) || (ch === "$" && raw[i + 1] === "(")) {
      return { ok: false, code: "invalid_command" };
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        argv.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    inToken = true;
    current += ch;
  }

  if (quote !== null || argv.length + (inToken ? 1 : 0) === 0) {
    return { ok: false, code: "invalid_command" };
  }
  if (inToken) argv.push(current);
  return { ok: true, argv };
}

function resolveSafeInvocation(
  rawCommand: string,
  explicitArgs: readonly string[] | undefined,
  rootDir: string,
):
  | { ok: true; execBin: string; execArgs: string[] }
  | { ok: false; code: NonNullable<ProjectExecResult["code"]>; message: string } {
  const trimmedCmd = rawCommand.trim();
  const hasExplicitArgs = explicitArgs !== undefined && explicitArgs.length > 0;
  let rawBin = trimmedCmd;
  let argList: string[] = hasExplicitArgs ? [...explicitArgs] : [];

  if (!hasExplicitArgs) {
    const preCheck = validateTokenSafety(trimmedCmd, rootDir);
    if (preCheck) {
      return { ok: false, code: preCheck, message: `Blocked script command: ${preCheck}` };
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

  const binViolation = validateTokenSafety(rawBin, rootDir);
  if (binViolation) {
    return { ok: false, code: binViolation, message: `Blocked script command: ${binViolation}` };
  }
  const baseBinName = path.basename(rawBin).toLowerCase();
  if (FORBIDDEN_SHELL_BINARIES.has(baseBinName)) {
    return {
      ok: false,
      code: "invalid_command",
      message: `Direct shell interpreter "${baseBinName}" is forbidden.`,
    };
  }

  for (const arg of argList) {
    const argViolation = validateTokenSafety(arg, rootDir);
    if (argViolation) {
      return { ok: false, code: argViolation, message: `Blocked script argument: ${argViolation}` };
    }
  }

  if (/\.(?:mjs|cjs|js)$/i.test(rawBin)) {
    const norm = normalizeWorkspaceRelPath(rawBin);
    if (!norm.ok) {
      return { ok: false, code: norm.code, message: `Blocked script path: ${norm.code}` };
    }
    return { ok: true, execBin: process.execPath, execArgs: [norm.relPath, ...argList] };
  }
  if (baseBinName === "node" || baseBinName === "node.exe") {
    return { ok: true, execBin: process.execPath, execArgs: argList };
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
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<ProjectExecResult> {
  const startedAt = Date.now();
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

  const resolved = resolveSafeInvocation(input.command, input.args, effectiveRootDir);
  if (!resolved.ok) {
    return makeRejectedExecResult(resolved.message, resolved.code);
  }

  const timeoutMs = Math.min(
    MAX_EXEC_TIMEOUT_MS,
    Math.max(1_000, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
  );
  const rootDir = effectiveRootDir;

  return new Promise<ProjectExecResult>((resolve) => {
    const child = spawn(resolved.execBin, resolved.execArgs, {
      cwd: rootDir,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedExecEnv(
        input.env ? { ...process.env, ...input.env } : process.env,
        rootDir,
      ),
    });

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

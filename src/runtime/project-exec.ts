import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024;
const BLOCKED_DESK_PATTERN = /(?:^|[/\\\s"'`])\.desk(?:[/\\\s"'`]|$)/i;
const TRAVERSAL_PATTERN = /(?:^|[/\\\s"'`=,;:(])\.\.(?:[/\\\s"'`=,;:)]|$)/;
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
}

function validateTokenSafety(token: string, rootDir: string): ProjectExecResult["code"] | null {
  if (!token || token.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(token)) return "desk_meta_forbidden";
  if (TRAVERSAL_PATTERN.test(token)) return "invalid_path";
  if (path.isAbsolute(token)) {
    const rel = path.relative(path.resolve(rootDir), path.resolve(token));
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return "invalid_path";
    }
  }
  return null;
}

function truncateUtf8(buf: Buffer): string {
  if (buf.length <= MAX_OUTPUT_BYTES) return buf.toString("utf8");
  return `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n...[truncated]`;
}

/**
 * Executes a script inside the project's bound local folder while blocking access
 * to `.desk/` metadata and parent-directory traversal.
 */
export async function runProjectScript(input: {
  rootDir: string | null | undefined;
  command: string;
  args?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<ProjectExecResult> {
  const startedAt = Date.now();
  if (input.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "Script execution aborted before start.",
      timedOut: false,
      durationMs: 0,
    };
  }
  if (!input.rootDir || !existsSync(input.rootDir) || !statSync(input.rootDir).isDirectory()) {
    return {
      ok: false,
      code: "workspace_not_bound",
      exitCode: null,
      stdout: "",
      stderr: "Project workspacePath is missing or not a directory.",
      timedOut: false,
      durationMs: 0,
    };
  }

  const trimmedCmd = input.command.trim();
  const cmdViolation = validateTokenSafety(trimmedCmd, input.rootDir);
  if (cmdViolation) {
    return {
      ok: false,
      code: cmdViolation,
      exitCode: null,
      stdout: "",
      stderr: `Blocked script command: ${cmdViolation}`,
      timedOut: false,
      durationMs: 0,
    };
  }

  const argList = [...(input.args ?? [])];
  for (const arg of argList) {
    const argViolation = validateTokenSafety(arg, input.rootDir);
    if (argViolation) {
      return {
        ok: false,
        code: argViolation,
        exitCode: null,
        stdout: "",
        stderr: `Blocked script argument: ${argViolation}`,
        timedOut: false,
        durationMs: 0,
      };
    }
  }

  const timeoutMs = Math.min(
    MAX_EXEC_TIMEOUT_MS,
    Math.max(1_000, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
  );

  const isBareNodeScript = argList.length === 0 && /\.(?:mjs|cjs|js)$/i.test(trimmedCmd);
  const useShell = argList.length === 0 && !isBareNodeScript;
  const execBin = isBareNodeScript ? process.execPath : trimmedCmd;
  const execArgs = isBareNodeScript ? [trimmedCmd] : argList;

  return new Promise<ProjectExecResult>((resolve) => {
    const child = spawn(execBin, execArgs, {
      cwd: input.rootDir ?? undefined,
      shell: useShell,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedExecEnv(
        input.env ? { ...process.env, ...input.env } : process.env,
        input.rootDir ?? "",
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
      const durationMs = Math.max(0, Date.now() - startedAt);
      const stdout = truncateUtf8(Buffer.concat(stdoutChunks));
      const stderr = truncateUtf8(Buffer.concat(stderrChunks));
      resolve({
        ok: !timedOut && !aborted && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs,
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

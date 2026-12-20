import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";

export type { ChildProcess };

import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";

export const TOOL_OUTPUT_MAX_LINES = 2_000;
export const TOOL_OUTPUT_MAX_BYTES = 51_200;
export const TOOL_OUTPUT_SPILL_MAX_BYTES = 2 * 1024 * 1024;
export const TOOL_OUTPUT_SPILL_REL_DIR = ".mgb-tmp/tool-outputs";
export const DEFAULT_TREE_HASH_EXEC_TOOL_ID = "run_project_script";

export const isFileReadTool = (toolName: string): boolean => toolName === "read_project_file";
export const isFileWriteTool = (toolName: string): boolean =>
  toolName === "write_project_file" || toolName === "edit_project_file";
export const isFileTargetTool = (toolName: string): boolean =>
  isFileReadTool(toolName) || isFileWriteTool(toolName);
export const isMultiFileReadTool = (toolName: string): boolean => toolName === "grep_project_files";
export const isTreeHashExecTool = (toolName: string): boolean =>
  toolName === DEFAULT_TREE_HASH_EXEC_TOOL_ID;
export const isScriptExecTool = isTreeHashExecTool;

const BLOCKED_DESK_PATTERN = /(?:^|[/\\\s"'`])\.desk(?:[/\\\s"'`]|$)/i;
const TRAVERSAL_PATTERN = /(?:^|[/\\\s"'`=,;:(])\.\.(?:[/\\\s"'`=,;:)]|$)/;
const SHELL_META_OUTSIDE_QUOTES_RE = /[|&;<>`\r\n]/;

const FORBIDDEN_SHELL_BINARIES: ReadonlySet<string> = new Set([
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

export type ExecArgvErrorCode = "invalid_command" | "desk_meta_forbidden" | "invalid_path";

function extractBaseBinaryName(rawBin: string): string {
  const normalized = rawBin.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  return base.toLowerCase();
}

function isForbiddenShellBinary(rawBin: string): boolean {
  return FORBIDDEN_SHELL_BINARIES.has(extractBaseBinaryName(rawBin));
}

function validateBasicExecToken(token: string): ExecArgvErrorCode | null {
  if (!token || token.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(token)) return "desk_meta_forbidden";
  if (TRAVERSAL_PATTERN.test(token)) return "invalid_path";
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

function normalizeNodeScriptArg(arg: string): string {
  if (!arg.startsWith("-") && /\.(?:mjs|cjs|js)$/i.test(arg)) {
    const norm = normalizeWorkspaceRelPath(arg);
    if (norm.ok) return norm.relPath;
  }
  return arg;
}

/** Split once, keeping explicit arguments literal and validating the original paths before aliasing. */
export function resolveExecArgv(
  rawCommand: string,
  explicitArgs?: readonly string[],
  checkPath?: (token: string) => ExecArgvErrorCode | null,
):
  | { ok: true; rawBin: string; argList: string[] }
  | { ok: false; code: ExecArgvErrorCode; message: string } {
  const trimmedCmd = rawCommand.trim();
  const hasExplicitArgs = explicitArgs !== undefined && explicitArgs.length > 0;
  let rawBin = trimmedCmd;
  let argList: string[] = hasExplicitArgs ? [...explicitArgs] : [];

  if (!hasExplicitArgs) {
    const preCheck = validateBasicExecToken(trimmedCmd);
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

  const binViolation = validateBasicExecToken(rawBin) ?? checkPath?.(rawBin);
  if (binViolation) {
    return {
      ok: false,
      code: binViolation,
      message: `Blocked script command: ${binViolation}`,
    };
  }
  if (isForbiddenShellBinary(rawBin)) {
    const baseBinName = extractBaseBinaryName(rawBin);
    return {
      ok: false,
      code: "invalid_command",
      message: `Direct shell interpreter "${baseBinName}" is forbidden (shell: false direct argv only). Example: call { command: "node", args: ["script.mjs"] } or { command: "npm", args: ["test"], cwd: "subdir" } instead of invoking "${baseBinName}".`,
    };
  }

  for (const arg of argList) {
    const argViolation = validateBasicExecToken(arg) ?? checkPath?.(arg);
    if (argViolation) {
      return {
        ok: false,
        code: argViolation,
        message: `Blocked script argument: ${argViolation}`,
      };
    }
  }

  return { ok: true, rawBin, argList };
}

/** Normalize aliases for blueprint checks, receipt matching and verification classification. */
export function canonicalizeExecArgv(
  rawCommand: string,
  explicitArgs?: readonly string[],
): { ok: true; argv: string[] } | { ok: false; code: ExecArgvErrorCode; message: string } {
  const parsed = resolveExecArgv(rawCommand, explicitArgs);
  if (!parsed.ok) return parsed;
  const { rawBin, argList } = parsed;
  if (/\.(?:mjs|cjs|js)$/i.test(rawBin)) {
    const norm = normalizeWorkspaceRelPath(rawBin);
    if (!norm.ok) {
      return {
        ok: false,
        code: norm.code,
        message: `Blocked script path: ${norm.code}`,
      };
    }
    return { ok: true, argv: ["node", norm.relPath, ...argList] };
  }

  const baseBinName = extractBaseBinaryName(rawBin);
  if (baseBinName === "node" || baseBinName === "node.exe") {
    const normalizedArgs = argList.map((arg, idx) =>
      idx === 0 ? normalizeNodeScriptArg(arg) : arg,
    );
    return { ok: true, argv: ["node", ...normalizedArgs] };
  }

  const normalizedBin =
    !rawBin.includes("/") && !rawBin.includes("\\") && /\.cmd$/i.test(rawBin)
      ? rawBin.slice(0, -4).toLowerCase()
      : rawBin;
  return { ok: true, argv: [normalizedBin, ...argList] };
}

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:API_KEY|ACCESS_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|AUTH_TOKEN|COOKIE|SESSION_KEY)(?:$|_)/i;
const HOST_INSTANCE_ENV_KEY_RE = /^(?:DESK_|OPENAI_)/i;
const EXPLICIT_BLOCKED_ENV_KEYS: ReadonlySet<string> = new Set([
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

export function sanitizeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraSafeEnv?: Readonly<Record<string, string>>,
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
  if (extraSafeEnv) {
    for (const [key, value] of Object.entries(extraSafeEnv)) {
      const upperKey = key.toUpperCase();
      if (EXPLICIT_BLOCKED_ENV_KEYS.has(upperKey) || SENSITIVE_ENV_KEY_RE.test(key)) {
        continue;
      }
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export type SafeSpawnOptions = Omit<SpawnOptions, "shell"> & {
  readonly extraSafeEnv?: Readonly<Record<string, string>>;
};

export function spawnSafeChild(
  command: string,
  args: readonly string[],
  options?: SafeSpawnOptions,
): ChildProcess {
  const {
    shell: _ignored,
    env,
    extraSafeEnv,
    ...rest
  } = (options ?? {}) as SpawnOptions & {
    readonly extraSafeEnv?: Readonly<Record<string, string>>;
  };
  return spawn(command, args, {
    ...rest,
    env: sanitizeChildEnv(env ?? process.env, extraSafeEnv),
    shell: false,
  });
}

function isStrictlyInsideDir(parentReal: string, targetReal: string): boolean {
  const rel = path.relative(parentReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isPathInsideActivatedSkillScripts(
  candidateAbs: string,
  activatedGlobalSkillDirs?: readonly string[],
): boolean {
  if (!activatedGlobalSkillDirs?.length || !existsSync(candidateAbs)) return false;
  let targetReal: string;
  try {
    targetReal = realpathSync(candidateAbs);
  } catch {
    return false;
  }
  for (const rawSkillDir of activatedGlobalSkillDirs) {
    if (!rawSkillDir || !existsSync(rawSkillDir)) continue;
    try {
      const skillRealDir = realpathSync(rawSkillDir);
      if (!statSync(skillRealDir).isDirectory()) continue;
      const scriptsAbs = path.join(skillRealDir, "scripts");
      if (!existsSync(scriptsAbs)) continue;
      const scriptsReal = realpathSync(scriptsAbs);
      if (
        isStrictlyInsideDir(skillRealDir, scriptsReal) &&
        isStrictlyInsideDir(scriptsReal, targetReal)
      ) {
        return true;
      }
    } catch {
      // Ignore unreadable or broken skill directories.
    }
  }
  return false;
}

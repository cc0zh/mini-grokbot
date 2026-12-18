import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import {
  BLOCKED_DESK_PATTERN,
  isForbiddenShellBinary,
  isPathInsideActivatedSkillScripts,
  parseShellFreeArgv,
  spawnSafeChild,
  TOOL_OUTPUT_SPILL_MAX_BYTES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  TRAVERSAL_PATTERN,
} from "../infra/exec-argv.js";
import { startUnrefTimer, type UnrefTimer } from "../infra/timers.js";
import type { CowReadonlyMount } from "../infra/workspace-manifest.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  resolveVerifiedCowSandboxMounts,
  scanWorkspaceManifest,
} from "../workspace/workspace-fs.js";
import {
  type DefinedTool,
  defineTool,
  formatJsonToolResult,
  truncateToolOutputText,
} from "./tool-core.js";

type ProjectExecErrorCode =
  | "workspace_not_bound"
  | "invalid_command"
  | "desk_meta_forbidden"
  | "invalid_path";

const MIN_EXEC_TIMEOUT_MS = 1_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const MAX_EXEC_TIMEOUT_MS = 180_000;
const EXIT_STDIO_GRACE_MS = 250;
const ABORT_EXIT_GRACE_MS = 5_000;
const DEFAULT_MAX_CONCURRENT_EXECS = 2;
const MAX_EXEC_COMBINED_LINES = 1_850;
const MAX_EXEC_COMBINED_BYTES = 44 * 1024;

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

const BUNDLED_NODE_CLI_REL_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  npm: ["node_modules", "npm", "bin", "npm-cli.js"],
  npx: ["node_modules", "npm", "bin", "npx-cli.js"],
  corepack: ["node_modules", "corepack", "dist", "corepack.js"],
  pnpm: ["node_modules", "pnpm", "bin", "pnpm.cjs"],
  pnpx: ["node_modules", "pnpm", "bin", "pnpx.cjs"],
});

const CMD_SKIPPED_TARGETS = new Set(["node", "node.exe", "npm-prefix.js"]);
const CMD_SKIPPED_VARS = new Set(["NODE_PATH", "PATHEXT", "NODE_EXE", "_PROG"]);
const UNSAFE_PREFIX_TOKEN_RE = /[%&|<>^();]/;

type ProjectExecResult = {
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
};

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

function isPathInsideExecRoot(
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
    if (isInsideCanonicalDir(realpathSync.native(mount.targetRealPath), targetReal)) return true;
  }
  return false;
}

function buildSanitizedExecEnv(baseEnv: NodeJS.ProcessEnv, projectRoot: string): NodeJS.ProcessEnv {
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

function validateCommandPreCheck(rawCmd: string): ProjectExecErrorCode | null {
  if (!rawCmd || rawCmd.includes("\0")) return "invalid_command";
  if (BLOCKED_DESK_PATTERN.test(rawCmd)) return "desk_meta_forbidden";
  return TRAVERSAL_PATTERN.test(rawCmd) ? "invalid_path" : null;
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

function validateTokenSafety(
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

function resolveExecutionCwd(
  rootDir: string,
  relCwd?: string,
  readonlyMounts?: readonly CowReadonlyMount[],
): { ok: true; execCwd: string } | { ok: false; code: ProjectExecErrorCode; message: string } {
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
    return { ok: false, code: norm.code, message: `Blocked script cwd: ${norm.code}` };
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

function resolveMaxConcurrentExecs(explicitLimit?: number, env?: NodeJS.ProcessEnv): number {
  if (explicitLimit !== undefined && Number.isFinite(explicitLimit)) {
    return Math.max(1, Math.floor(explicitLimit));
  }
  const raw = env?.DESK_MAX_CONCURRENT_EXECS ?? process.env.DESK_MAX_CONCURRENT_EXECS;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1) return parsed;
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
  if (signal?.aborted) return Promise.resolve({ acquired: false });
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

function destroyChildStreams(child: ChildProcess): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream || stream.destroyed) continue;
    try {
      stream.destroy();
    } catch {
      // Ignore already closed stream handles.
    }
  }
}

function terminateProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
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

function expandCmdDirTokens(
  rawValue: string,
  cmdDir: string,
  vars?: ReadonlyMap<string, string>,
): string {
  const prefix = `${cmdDir}${path.sep}`;
  let out = rawValue.replace(/%~dp0[\\/]?/gi, prefix).replace(/%dp0%[\\/]?/gi, prefix);
  if (vars && vars.size > 0) {
    out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name: string) => {
      const bound = vars.get(name.toUpperCase());
      return bound !== undefined ? bound : full;
    });
  }
  return out.replaceAll("\\", path.sep);
}

function collectCmdSetVar(line: string, cmdDir: string, vars: Map<string, string>): void {
  const match =
    /^@?SET\s+(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"\r\n]+)"|([A-Za-z_][A-Za-z0-9_]*)=([^\r\n]+))$/i.exec(
      line,
    );
  const rawKey = match?.[1] ?? match?.[3];
  const rawVal = match?.[2] ?? match?.[4];
  if (!rawKey || !rawVal) return;
  const upperKey = rawKey.toUpperCase();
  if (CMD_SKIPPED_VARS.has(upperKey) || rawVal.includes("%%") || /[&|<>^();]/.test(rawVal)) return;
  const expanded = expandCmdDirTokens(rawVal.trim(), cmdDir, vars);
  if (!expanded.includes("%")) vars.set(upperKey, expanded);
}

function extractCmdShimNodePath(content: string, cmdDir: string): string | undefined {
  const match = /@?SET\s+(?:"NODE_PATH=([^"\r\n]+)"|NODE_PATH=([^\r\n]+))/i.exec(content);
  const rawValue = match?.[1] ?? match?.[2];
  if (!rawValue) return undefined;
  const cleaned = expandCmdDirTokens(rawValue, cmdDir)
    .replace(/;?%NODE_PATH%;?/gi, "")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractTrailingPrefixArgs(remainder: string): string[] {
  const out: string[] = [];
  for (const match of remainder.matchAll(/"([^"\r\n]+)"|(\S+)/g)) {
    const token = (match[1] ?? match[2] ?? "").trim();
    if (!token) continue;
    if (token === "%*" || token === "%~*" || token.startsWith("&") || token.startsWith("|")) break;
    if (UNSAFE_PREFIX_TOKEN_RE.test(token)) break;
    out.push(token);
  }
  return out;
}

function isCandidateTargetFile(resolvedPath: string): boolean {
  const base = path.basename(resolvedPath).toLowerCase();
  if (CMD_SKIPPED_TARGETS.has(base) || /\.(?:exe|cmd|bat|ps1|vbs|com)$/i.test(base)) return false;
  return existsSync(resolvedPath) && statSync(resolvedPath).isFile();
}

function unwrapWindowsCmdShim(
  shimPath: string,
  content: string,
): {
  readonly scriptPath: string;
  readonly prefixArgs: string[];
  readonly extraNodePath?: string;
} | null {
  const cmdDir = path.dirname(shimPath);
  const extraNodePath = extractCmdShimNodePath(content, cmdDir);
  const vars = new Map<string, string>();
  const tokenRe = /"([^"\r\n]+)"|((?:%~dp0|%dp0%|%[A-Za-z_][A-Za-z0-9_]*%)[^\s"&|]*)/gi;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^@?(?:SETLOCAL|REM|ECHO|GOTO|:|EXIT|IF|CALL|FOR)\b/i.test(line)) continue;
    if (/^@?SET\s+/i.test(line)) {
      collectCmdSetVar(line, cmdDir, vars);
      continue;
    }
    for (const match of line.matchAll(tokenRe)) {
      const token = (match[1] ?? match[2] ?? "").trim();
      if (!token || token.includes(";") || token.includes("=")) continue;
      const expanded = expandCmdDirTokens(token, cmdDir, vars);
      const hasExpandedAnchor =
        /%~dp0|%dp0%/i.test(token) || expanded !== token.replaceAll("\\", path.sep);
      if (!hasExpandedAnchor) continue;
      const resolvedPath = path.resolve(expanded);
      if (!isCandidateTargetFile(resolvedPath)) continue;
      const afterIndex = (match.index ?? 0) + match[0].length;
      return {
        scriptPath: resolvedPath,
        prefixArgs: extractTrailingPrefixArgs(line.slice(afterIndex)),
        ...(extraNodePath ? { extraNodePath } : {}),
      };
    }
  }
  return null;
}

function collectCandidateSearchDirs(
  rootDir: string,
  execCwd: string | undefined,
  pathEnv: string | undefined,
): Array<{ readonly dir: string; readonly isLocal: boolean }> {
  const dirs: Array<{ readonly dir: string; readonly isLocal: boolean }> = [];
  if (execCwd) dirs.push({ dir: path.join(execCwd, "node_modules", ".bin"), isLocal: true });
  if (!execCwd || path.resolve(execCwd) !== path.resolve(rootDir)) {
    dirs.push({ dir: path.join(rootDir, "node_modules", ".bin"), isLocal: true });
  }
  for (const rawDir of (pathEnv ?? "").split(path.delimiter)) {
    const dir = rawDir.trim();
    if (dir) dirs.push({ dir, isLocal: false });
  }
  return dirs;
}

function findWindowsCmdCandidate(
  rawBin: string,
  rootDir: string,
  execCwd: string,
  pathEnv: string | undefined,
  readonlyMounts?: readonly CowReadonlyMount[],
): string | null {
  if (rawBin.includes("/") || rawBin.includes("\\")) {
    if (!/\.cmd$/i.test(rawBin)) return null;
    const normalizedBin = rawBin.replaceAll("\\", path.sep);
    const candidateAbs = path.isAbsolute(normalizedBin)
      ? normalizedBin
      : path.resolve(execCwd, normalizedBin);
    return isPathInsideExecRoot(rootDir, candidateAbs, readonlyMounts) && existsSync(candidateAbs)
      ? candidateAbs
      : null;
  }
  const explicitCmd = rawBin.toLowerCase().endsWith(".cmd");
  const stem = explicitCmd ? rawBin.slice(0, -4) : rawBin;
  for (const { dir } of collectCandidateSearchDirs(rootDir, execCwd, pathEnv)) {
    if (!explicitCmd && existsSync(path.join(dir, `${stem}.exe`))) return null;
    const cmdFile = path.join(dir, `${stem}.cmd`);
    if (existsSync(cmdFile)) return cmdFile;
  }
  return null;
}

function resolveWindowsNodeCliShim(input: {
  rawBin: string;
  argList: readonly string[];
  rootDir: string;
  execCwd?: string;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  pathEnv?: string | undefined;
  readonlyMounts?: readonly CowReadonlyMount[];
}): { execBin: string; execArgs: string[]; extraNodePath?: string } | null {
  if ((input.platform ?? process.platform) !== "win32") return null;
  const nodeExecPath = input.nodeExecPath ?? process.execPath;
  const execCwd = input.execCwd ?? input.rootDir;
  const { rawBin, argList, rootDir, readonlyMounts } = input;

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
    execCwd,
    "pathEnv" in input ? input.pathEnv : process.env.PATH,
    readonlyMounts,
  );
  if (!cmdPath) return null;
  try {
    const unwrapped = unwrapWindowsCmdShim(cmdPath, readFileSync(cmdPath, "utf8"));
    if (!unwrapped) return null;
    const rel = path.relative(path.resolve(rootDir), path.resolve(cmdPath));
    const isLexicallyInside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    if (isLexicallyInside && !isPathInsideExecRoot(rootDir, unwrapped.scriptPath, readonlyMounts)) {
      return null;
    }
    return {
      execBin: nodeExecPath,
      execArgs: [unwrapped.scriptPath, ...unwrapped.prefixArgs, ...argList],
      ...(unwrapped.extraNodePath ? { extraNodePath: unwrapped.extraNodePath } : {}),
    };
  } catch {
    return null;
  }
}

function shouldRejectUnresolvedWindowsBatch(
  rawBin: string,
  rootDir: string,
  execCwd: string,
): boolean {
  if (process.platform !== "win32") return false;
  if (/\.(?:cmd|bat)$/i.test(rawBin)) return true;
  if (rawBin.includes("/") || rawBin.includes("\\") || /\.[a-z0-9]+$/i.test(rawBin)) return false;

  for (const { dir, isLocal } of collectCandidateSearchDirs(rootDir, execCwd, process.env.PATH)) {
    if (
      existsSync(path.join(dir, `${rawBin}.exe`)) ||
      (!isLocal && existsSync(path.join(dir, `${rawBin}.com`)))
    ) {
      return false;
    }
    if (
      existsSync(path.join(dir, `${rawBin}.cmd`)) ||
      existsSync(path.join(dir, `${rawBin}.bat`))
    ) {
      return true;
    }
  }
  return false;
}

function appendBoundedStreamChunk(chunks: Buffer[], totalBytes: number, chunk: Buffer): number {
  if (totalBytes >= TOOL_OUTPUT_SPILL_MAX_BYTES) return totalBytes;
  const remaining = TOOL_OUTPUT_SPILL_MAX_BYTES - totalBytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    return totalBytes + chunk.length;
  }
  chunks.push(chunk.subarray(0, remaining));
  return TOOL_OUTPUT_SPILL_MAX_BYTES;
}

function decodeBoundedUtf8Buffer(chunks: readonly Buffer[], captureTruncated: boolean): string {
  const buf = Buffer.concat(chunks);
  if (!captureTruncated || buf.length === 0) return buf.toString("utf8");
  let end = buf.length;
  let contBytes = 0;
  while (end > 0 && contBytes < 3 && ((buf[end - 1] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
    contBytes += 1;
  }
  if (end > 0 && contBytes > 0) {
    const lead = buf[end - 1] ?? 0;
    const expectedLen =
      (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (buf.length - (end - 1) < expectedLen) return buf.subarray(0, end - 1).toString("utf8");
  } else if (end > 0) {
    const last = buf[end - 1] ?? 0;
    if ((last & 0xe0) === 0xc0 || (last & 0xf0) === 0xe0 || (last & 0xf8) === 0xf0) {
      return buf.subarray(0, end - 1).toString("utf8");
    }
  }
  return buf.toString("utf8");
}

function finalizeBoundedExecOutputs(
  rootDir: string,
  stdoutRaw: string,
  stderrRaw: string,
  meta: { readonly stdoutCaptureTruncated: boolean; readonly stderrCaptureTruncated: boolean },
) {
  const captureTruncated = meta.stdoutCaptureTruncated || meta.stderrCaptureTruncated;
  const probeOpts = {
    mode: "head_tail" as const,
    maxLines: MAX_EXEC_COMBINED_LINES,
    maxBytes: MAX_EXEC_COMBINED_BYTES,
  };
  const stdoutProbe = truncateToolOutputText(stdoutRaw, probeOpts);
  const stderrProbe = truncateToolOutputText(stderrRaw, probeOpts);
  if (
    !captureTruncated &&
    stdoutProbe.totalLines + stderrProbe.totalLines <= MAX_EXEC_COMBINED_LINES &&
    stdoutProbe.totalBytes + stderrProbe.totalBytes <= MAX_EXEC_COMBINED_BYTES
  ) {
    return {
      stdout: stdoutRaw,
      stderr: stderrRaw,
      outputTruncated: false,
      captureTruncated: false,
      spillFailed: false,
      outputIncomplete: false,
    };
  }

  let spillRel: string | undefined;
  try {
    const fileName = `exec-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
    const spillAbs = path.join(rootDir, TOOL_OUTPUT_SPILL_REL_DIR, fileName);
    mkdirSync(path.dirname(spillAbs), { recursive: true });
    const body =
      stdoutRaw && stderrRaw
        ? `=== STDOUT ===\n${stdoutRaw}\n=== STDERR ===\n${stderrRaw}\n`
        : stdoutRaw || stderrRaw;
    writeFileSync(spillAbs, body, "utf8");
    spillRel = `${TOOL_OUTPUT_SPILL_REL_DIR}/${fileName}`;
  } catch {
    spillRel = undefined;
  }

  const spillFailed = !spillRel;
  const outputIncomplete = captureTruncated || spillFailed;
  const stderrLineBudget = stderrRaw
    ? Math.max(120, Math.min(Math.floor(MAX_EXEC_COMBINED_LINES / 3), stderrProbe.totalLines))
    : 0;
  const stderrByteBudget = stderrRaw
    ? Math.max(2048, Math.min(Math.floor(MAX_EXEC_COMBINED_BYTES / 3), stderrProbe.totalBytes))
    : 0;
  const stdoutLineBudget = Math.max(200, MAX_EXEC_COMBINED_LINES - stderrLineBudget);
  const stdoutByteBudget = Math.max(4096, MAX_EXEC_COMBINED_BYTES - stderrByteBudget);

  const formatChannel = (raw: string, maxLines: number, maxBytes: number, capTrunc: boolean) =>
    raw
      ? truncateToolOutputText(raw, {
          mode: "head_tail",
          maxLines,
          maxBytes,
          ...(spillRel ? { spillRelPath: spillRel } : {}),
          ...(capTrunc ? { captureTruncated: true } : {}),
          ...(spillFailed ? { spillFailed: true } : {}),
        }).text
      : "";

  return {
    stdout: formatChannel(
      stdoutRaw,
      stdoutLineBudget,
      stdoutByteBudget,
      meta.stdoutCaptureTruncated,
    ),
    stderr: formatChannel(
      stderrRaw,
      stderrLineBudget,
      stderrByteBudget,
      meta.stderrCaptureTruncated,
    ),
    ...(spillRel ? { spilledOutputPath: spillRel } : {}),
    outputTruncated: true,
    captureTruncated,
    spillFailed,
    outputIncomplete,
  };
}

function resolveJsScriptInvocation(
  rawBin: string,
  argList: readonly string[],
  rootDir: string,
  activatedGlobalSkillDirs?: readonly string[],
  readonlyMounts?: readonly CowReadonlyMount[],
):
  | { ok: true; execBin: string; execArgs: string[] }
  | { ok: false; code: ProjectExecErrorCode; message: string } {
  if (path.isAbsolute(rawBin)) {
    if (
      isPathInsideExecRoot(rootDir, rawBin, readonlyMounts) ||
      isPathInsideActivatedSkillScripts(rawBin, activatedGlobalSkillDirs)
    ) {
      const target = existsSync(rawBin) ? realpathSync.native(rawBin) : path.resolve(rawBin);
      return { ok: true, execBin: process.execPath, execArgs: [target, ...argList] };
    }
    return { ok: false, code: "invalid_path", message: "Blocked script path: invalid_path" };
  }
  const norm = normalizeWorkspaceRelPath(rawBin);
  if (!norm.ok) {
    return { ok: false, code: norm.code, message: `Blocked script path: ${norm.code}` };
  }
  return { ok: true, execBin: process.execPath, execArgs: [norm.relPath, ...argList] };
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
  | { ok: false; code: ProjectExecErrorCode; message: string } {
  const trimmedCmd = rawCommand.trim();
  const hasExplicitArgs = explicitArgs !== undefined && explicitArgs.length > 0;
  let rawBin = trimmedCmd;
  let argList: string[] = hasExplicitArgs ? [...explicitArgs] : [];

  if (!hasExplicitArgs) {
    const preCheck = validateCommandPreCheck(trimmedCmd);
    if (preCheck) {
      return { ok: false, code: preCheck, message: `Blocked script command: ${preCheck}` };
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
    return { ok: false, code: binViolation, message: `Blocked script command: ${binViolation}` };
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
      return { ok: false, code: argViolation, message: `Blocked script argument: ${argViolation}` };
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
  if (winShim) return { ok: true, ...winShim };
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
  if (!cwdResolved.ok) return makeRejectedExecResult(cwdResolved.message, cwdResolved.code);

  const resolved = resolveSafeInvocation(
    input.command,
    input.args,
    effectiveRootDir,
    cwdResolved.execCwd,
    input.activatedGlobalSkillDirs,
    input.readonlyMounts,
  );
  if (!resolved.ok) return makeRejectedExecResult(resolved.message, resolved.code);

  const timeoutMs = Math.min(
    MAX_EXEC_TIMEOUT_MS,
    Math.max(MIN_EXEC_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
  );
  const maxConcurrent = resolveMaxConcurrentExecs(input.maxConcurrentExecs, input.env);
  const permit = await acquireExecPermit(maxConcurrent, input.signal);
  if (!permit.acquired) return makeRejectedExecResult("Script execution aborted while queued.");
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
      child = spawnSafeChild(resolved.execBin, resolved.execArgs, {
        cwd: cwdResolved.execCwd,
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

    const buildBoundedResult = (
      ok: boolean,
      exitCode: number | null,
      stderrOverride?: string,
      isTimedOut = timedOut,
    ): ProjectExecResult => {
      const stdoutCaptureTruncated = stdoutReceivedBytes > stdoutCapturedBytes;
      const stderrCaptureTruncated =
        stderrOverride === undefined && stderrReceivedBytes > stderrCapturedBytes;
      const bounded = finalizeBoundedExecOutputs(
        rootDir,
        decodeBoundedUtf8Buffer(stdoutChunks, stdoutCaptureTruncated),
        stderrOverride ?? decodeBoundedUtf8Buffer(stderrChunks, stderrCaptureTruncated),
        { stdoutCaptureTruncated, stderrCaptureTruncated },
      );
      return {
        ok,
        exitCode,
        stdout: bounded.stdout,
        stderr: bounded.stderr,
        ...(bounded.spilledOutputPath ? { spilledOutputPath: bounded.spilledOutputPath } : {}),
        ...(bounded.outputTruncated ? { outputTruncated: true } : {}),
        ...(bounded.captureTruncated ? { captureTruncated: true } : {}),
        ...(bounded.spillFailed ? { spillFailed: true } : {}),
        ...(bounded.outputIncomplete ? { outputIncomplete: true } : {}),
        timedOut: isTimedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    };

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buildBoundedResult(!timedOut && !aborted && exitCode === 0, exitCode));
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
      if (reason === "timeout") timedOut = true;
      else aborted = true;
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
      if (childExited && !timedOut && !aborted) armExitGraceTimer();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrReceivedBytes += chunk.length;
      stderrCapturedBytes = appendBoundedStreamChunk(stderrChunks, stderrCapturedBytes, chunk);
      if (childExited && !timedOut && !aborted) armExitGraceTimer();
    });

    const onAbort = () => forceStop("abort");
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = startUnrefTimer(() => forceStop("timeout"), timeoutMs);

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buildBoundedResult(false, 1, err.message, false));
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

const runProjectScriptTool = defineTool({
  descriptor: {
    id: "run_project_script",
    label: "运行项目脚本",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在执行工作区命令",
    detailField: "command",
    capabilityPack: "project_exec",
    delegatedPolicy: "allow",
    scriptExecution: true,
    capturesTreeHash: true,
    allowedAgentTypes: ["general", "worker", "tester"],
  },
  description:
    "在当前项目文件夹内运行脚本命令（严格 shell: false 直接 argv 执行；严禁使用 | & ; < > $() 等 Shell 元字符或 cmd/powershell/pwsh/bash/sh 解释器；支持可选项目内相对目录 cwd，禁止访问 .desk 或越出项目目录，只读角色禁止执行）。",
  schema: z.strictObject({
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(4096)).max(24).optional(),
    cwd: z.string().trim().min(1).max(260).optional(),
    timeoutMs: z.number().int().min(MIN_EXEC_TIMEOUT_MS).max(MAX_EXEC_TIMEOUT_MS).optional(),
  }),
  select: (ctx) => ({
    workspacePath: ctx.workspacePath ?? null,
    executionRootDir: ctx.executionRootDir ?? null,
    readonlyMounts: ctx.readonlyMounts,
    env: ctx.env,
    signal: ctx.signal,
    activatedGlobalSkillDirs: ctx.activatedGlobalSkillDirs,
    isTurnStale: ctx.isTurnStale,
    runTappedProjectScript: ctx.runTappedProjectScript,
    recordObservedScriptRun: ctx.recordObservedScriptRun,
    onExecStart: ctx.onExecStart,
    onExecEnd: ctx.onExecEnd,
  }),
  async execute(cap, parsed) {
    const execRoot =
      cap.executionRootDir && cap.executionRootDir.length > 0
        ? cap.executionRootDir
        : cap.workspacePath;
    if (!execRoot && !cap.runTappedProjectScript) {
      return formatJsonToolResult({ ok: false, code: "workspace_not_bound" });
    }
    cap.onExecStart?.();
    try {
      if (cap.isTurnStale?.()) {
        return formatJsonToolResult({ ok: false, code: "stale_epoch" });
      }
      const scriptInput = {
        command: parsed.command,
        ...(parsed.args ? { args: parsed.args } : {}),
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      };
      const liveExec = async () => {
        if (!execRoot) return { ok: false, code: "workspace_not_bound" };
        const mounts =
          cap.readonlyMounts ??
          resolveVerifiedCowSandboxMounts(execRoot, cap.workspacePath ?? execRoot);
        const skillDirs = cap.activatedGlobalSkillDirs
          ? [...cap.activatedGlobalSkillDirs]
          : undefined;
        const result = await runProjectScript({
          rootDir: execRoot,
          ...(mounts.length > 0 ? { readonlyMounts: mounts } : {}),
          ...scriptInput,
          ...(cap.signal ? { signal: cap.signal } : {}),
          ...(skillDirs && skillDirs.length > 0 ? { activatedGlobalSkillDirs: skillDirs } : {}),
          ...(cap.env ? { env: cap.env } : {}),
        });
        if (isBoundWorkspaceDir(execRoot) && result.code !== "workspace_not_bound") {
          return {
            ...result,
            postExecTreeSha256: computeManifestTreeSha256(scanWorkspaceManifest(execRoot)),
          };
        }
        return result;
      };
      const res = cap.runTappedProjectScript
        ? await cap.runTappedProjectScript(scriptInput, liveExec)
        : await liveExec();
      cap.recordObservedScriptRun?.(parsed.command, parsed.args, res);
      return formatJsonToolResult(res);
    } finally {
      cap.onExecEnd?.();
    }
  },
});

export const PROJECT_EXEC_TOOLS: readonly DefinedTool[] = Object.freeze([runProjectScriptTool]);

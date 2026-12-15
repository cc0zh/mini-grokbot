import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const EXIT_STDIO_GRACE_MS = 250;
export const ABORT_EXIT_GRACE_MS = 5_000;

export function isPathInsideExecRoot(rootDir: string, candidateAbs: string): boolean {
  const rootReal = realpathSync(rootDir);
  const targetReal = existsSync(candidateAbs)
    ? realpathSync(candidateAbs)
    : path.resolve(candidateAbs);
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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
  // Guard against Windows PID reuse races: never issue taskkill once the direct child exited.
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
        spawn(taskkillBin, ["/pid", String(pid), "/T", "/F"], {
          shell: false,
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
  if (CMD_SKIPPED_VARS.has(upperKey) || rawVal.includes("%%") || /[&|<>^();]/.test(rawVal)) {
    return;
  }
  const expanded = expandCmdDirTokens(rawVal.trim(), cmdDir, vars);
  if (!expanded.includes("%")) {
    vars.set(upperKey, expanded);
  }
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
  const tokenRe = /"([^"\r\n]+)"|(\S+)/g;
  for (const match of remainder.matchAll(tokenRe)) {
    const token = (match[1] ?? match[2] ?? "").trim();
    if (!token) continue;
    if (token === "%*" || token === "%~*" || token.startsWith("&") || token.startsWith("|")) {
      break;
    }
    if (UNSAFE_PREFIX_TOKEN_RE.test(token)) break;
    out.push(token);
  }
  return out;
}

function isCandidateTargetFile(resolvedPath: string): boolean {
  const base = path.basename(resolvedPath).toLowerCase();
  if (CMD_SKIPPED_TARGETS.has(base)) return false;
  if (/\.(?:exe|cmd|bat|ps1|vbs|com)$/i.test(base)) return false;
  return existsSync(resolvedPath) && statSync(resolvedPath).isFile();
}

export interface UnwrappedWindowsCmdShim {
  readonly scriptPath: string;
  readonly prefixArgs: string[];
  readonly extraNodePath?: string;
}

function findLineCmdTarget(
  line: string,
  cmdDir: string,
  vars: ReadonlyMap<string, string>,
  extraNodePath?: string,
): UnwrappedWindowsCmdShim | null {
  const tokenRe = /"([^"\r\n]+)"|((?:%~dp0|%dp0%|%[A-Za-z_][A-Za-z0-9_]*%)[^\s"&|]*)/gi;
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
  return null;
}

export function unwrapWindowsCmdShim(
  shimPath: string,
  content: string,
): UnwrappedWindowsCmdShim | null {
  const cmdDir = path.dirname(shimPath);
  const extraNodePath = extractCmdShimNodePath(content, cmdDir);
  const vars = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^@?(?:SETLOCAL|REM|ECHO|GOTO|:|EXIT|IF|CALL|FOR)\b/i.test(line)) continue;
    if (/^@?SET\s+/i.test(line)) {
      collectCmdSetVar(line, cmdDir, vars);
      continue;
    }
    const found = findLineCmdTarget(line, cmdDir, vars, extraNodePath);
    if (found) return found;
  }
  return null;
}

function findLocalBinDirs(rootDir: string, execCwd?: string): string[] {
  const dirs: string[] = [];
  if (execCwd) {
    dirs.push(path.join(execCwd, "node_modules", ".bin"));
  }
  if (!execCwd || path.resolve(execCwd) !== path.resolve(rootDir)) {
    dirs.push(path.join(rootDir, "node_modules", ".bin"));
  }
  return dirs;
}

function findWindowsCmdCandidate(
  rawBin: string,
  rootDir: string,
  execCwd: string,
  pathEnv: string | undefined,
): string | null {
  if (rawBin.includes("/") || rawBin.includes("\\")) {
    if (!/\.cmd$/i.test(rawBin)) return null;
    const normalizedBin = rawBin.replaceAll("\\", path.sep);
    const candidateAbs = path.isAbsolute(normalizedBin)
      ? normalizedBin
      : path.resolve(execCwd, normalizedBin);
    return isPathInsideExecRoot(rootDir, candidateAbs) && existsSync(candidateAbs)
      ? candidateAbs
      : null;
  }
  const lower = rawBin.toLowerCase();
  const explicitCmd = lower.endsWith(".cmd");
  const stem = explicitCmd ? rawBin.slice(0, -4) : rawBin;
  for (const binDir of findLocalBinDirs(rootDir, execCwd)) {
    if (!explicitCmd && existsSync(path.join(binDir, `${stem}.exe`))) return null;
    const localCmd = path.join(binDir, `${stem}.cmd`);
    if (existsSync(localCmd)) return localCmd;
  }

  for (const rawDir of (pathEnv ?? "").split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    // Prefer native .exe binaries on PATH ahead of any .cmd wrappers.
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
  execCwd?: string;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  pathEnv?: string | undefined;
}): { execBin: string; execArgs: string[]; extraNodePath?: string } | null {
  const platform = input.platform ?? process.platform;
  if (platform !== "win32") return null;
  const nodeExecPath = input.nodeExecPath ?? process.execPath;
  const execCwd = input.execCwd ?? input.rootDir;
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
    execCwd,
    "pathEnv" in input ? input.pathEnv : process.env.PATH,
  );
  if (!cmdPath) return null;
  try {
    const content = readFileSync(cmdPath, "utf8");
    const unwrapped = unwrapWindowsCmdShim(cmdPath, content);
    if (!unwrapped) return null;
    return {
      execBin: nodeExecPath,
      execArgs: [...[unwrapped.scriptPath], ...unwrapped.prefixArgs, ...argList],
      ...(unwrapped.extraNodePath ? { extraNodePath: unwrapped.extraNodePath } : {}),
    };
  } catch {
    return null;
  }
}

export function shouldRejectUnresolvedWindowsBatch(
  rawBin: string,
  rootDir: string,
  execCwd: string = rootDir,
  pathEnv: string | undefined = process.env.PATH,
): boolean {
  if (process.platform !== "win32") return false;
  if (/\.(?:cmd|bat)$/i.test(rawBin)) return true;
  if (rawBin.includes("/") || rawBin.includes("\\")) return false;

  const lower = rawBin.toLowerCase();
  const hasExt = /\.[a-z0-9]+$/i.test(lower);
  if (hasExt) return false;

  for (const binDir of findLocalBinDirs(rootDir, execCwd)) {
    if (existsSync(path.join(binDir, `${rawBin}.exe`))) return false;
    if (
      existsSync(path.join(binDir, `${rawBin}.cmd`)) ||
      existsSync(path.join(binDir, `${rawBin}.bat`))
    ) {
      return true;
    }
  }

  for (const rawDir of (pathEnv ?? "").split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    if (
      existsSync(path.join(dir, `${rawBin}.exe`)) ||
      existsSync(path.join(dir, `${rawBin}.com`))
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

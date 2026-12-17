import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasSuppressionLine } from "../audit-diff.mjs";
import { isPathInsideDir } from "./self-host-proxy.mjs";

const MANDATORY_IGNORED_DIRS = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp"]);
const SQLITE_DB_FILE_RE = /\.sqlite(?:-wal|-shm|-journal)?$/i;
const MAX_MANIFEST_FILE_BYTES = 10 * 1024 * 1024;

export const CORE_PROD_PLANES = Object.freeze(["governance", "orchestration", "state"]);

const JUNK_REL_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.(?!example$)[^/]+)?|\.DS_Store|Thumbs\.db|[^/]+\.(?:sqlite|sqlite-wal|sqlite-shm|sqlite-journal|tmp|temp|bak|orig|rej|swp|log|traces))$/i;

function escapeRegexChar(ch) {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globSegmentToRegex(pattern) {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "\\" && i + 1 < pattern.length) {
      out += escapeRegexChar(pattern[i + 1] ?? "");
      i += 1;
    } else if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        out += "(?:.+/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

function trimTrailingUnescapedSpaces(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    if (end >= 2 && line[end - 2] === "\\") break;
    end -= 1;
  }
  return line.slice(0, end);
}

function parseGitignoreRule(rawLine, basePrefix) {
  const trimmed = trimTrailingUnescapedSpaces(rawLine.replace(/\r$/, ""));
  if (!trimmed || trimmed.startsWith("#")) return null;

  let expr = trimmed;
  let negated = false;
  if (expr.startsWith("!")) {
    negated = true;
    expr = expr.slice(1);
  } else if (expr.startsWith("\\#") || expr.startsWith("\\!")) {
    expr = expr.slice(1);
  }

  const dirOnly = expr.endsWith("/") && !expr.endsWith("\\/");
  if (dirOnly) expr = expr.slice(0, -1);
  if (!expr) return null;

  const hasLeadingSlash = expr.startsWith("/");
  if (hasLeadingSlash) expr = expr.slice(1);
  if (!expr) return null;

  const anchored = hasLeadingSlash || expr.includes("/");
  const regexBody = globSegmentToRegex(expr);
  const matcher = new RegExp(`^${regexBody}$`);
  return { basePrefix, negated, dirOnly, anchored, matcher };
}

function compileGitignoreText(content, basePrefix = "") {
  const rules = [];
  for (const line of content.split("\n")) {
    const rule = parseGitignoreRule(line, basePrefix);
    if (rule) rules.push(rule);
  }
  return rules;
}

function matchesSingleRule(rule, relPath, isDir) {
  if (rule.dirOnly && !isDir) return false;
  let localRel = relPath;
  if (rule.basePrefix) {
    const prefixWithSlash = `${rule.basePrefix}/`;
    if (!relPath.startsWith(prefixWithSlash)) return false;
    localRel = relPath.slice(prefixWithSlash.length);
  }
  if (!localRel) return false;
  if (rule.anchored) return rule.matcher.test(localRel);
  const baseName = path.posix.basename(localRel);
  return rule.matcher.test(baseName) || rule.matcher.test(localRel);
}

function isMandatoryWorkspaceIgnored(name, isDir) {
  if (MANDATORY_IGNORED_DIRS.has(name)) return true;
  if (name.toLowerCase().endsWith(".traces")) return true;
  if (!isDir && SQLITE_DB_FILE_RE.test(name)) return true;
  return false;
}

function createHostWorkspaceIgnoreMatcher(rootReal) {
  const dirRuleCache = new Map();
  const getRulesForDir = (dirRel) => {
    const cached = dirRuleCache.get(dirRel);
    if (cached) return cached;
    const absDir = dirRel ? path.join(rootReal, ...dirRel.split("/")) : rootReal;
    const ignoreFile = path.join(absDir, ".gitignore");
    let parsed = [];
    if (existsSync(ignoreFile)) {
      try {
        parsed = compileGitignoreText(readFileSync(ignoreFile, "utf8"), dirRel);
      } catch {
        parsed = [];
      }
    }
    dirRuleCache.set(dirRel, parsed);
    return parsed;
  };

  const evaluateSegment = (targetRel, isDir) => {
    const baseName = path.posix.basename(targetRel);
    if (isMandatoryWorkspaceIgnored(baseName, isDir)) return true;

    const parts = targetRel.split("/");
    const chainDirs = [""];
    let acc = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i] ?? "";
      acc = acc ? `${acc}/${seg}` : seg;
      chainDirs.push(acc);
    }

    let ignored = false;
    for (const dirRel of chainDirs) {
      for (const rule of getRulesForDir(dirRel)) {
        if (matchesSingleRule(rule, targetRel, isDir)) {
          ignored = !rule.negated;
        }
      }
    }
    return ignored;
  };

  return {
    isIgnored(rawRelPath, isDir) {
      const norm = rawRelPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      if (!norm) return false;
      const parts = norm.split("/");
      let prefix = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i] ?? "";
        prefix = prefix ? `${prefix}/${seg}` : seg;
        if (evaluateSegment(prefix, true)) return true;
      }
      return evaluateSegment(norm, isDir);
    },
  };
}

function isInsideCanonicalRoot(rootReal, candidateReal) {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function scanHostWorkspaceManifest(rootDir) {
  const manifest = {};
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return manifest;
  const rootReal = realpathSync.native(rootDir);
  const ignoreMatcher = createHostWorkspaceIgnoreMatcher(rootReal);

  const walk = (dirAbs, relPrefix) => {
    for (const dirent of readdirSync(dirAbs, { withFileTypes: true })) {
      const fullAbs = path.join(dirAbs, dirent.name);
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const st = statSync(fullAbs, { throwIfNoEntry: false });
      if (!st) continue;
      if (dirent.isSymbolicLink() && !isInsideCanonicalRoot(rootReal, realpathSync.native(fullAbs)))
        continue;
      const isDir = st.isDirectory();
      if (ignoreMatcher.isIgnored(relPath, isDir)) continue;
      if (isDir) {
        walk(fullAbs, relPath);
      } else if (st.isFile() && st.size <= MAX_MANIFEST_FILE_BYTES) {
        const sha256 = createHash("sha256").update(readFileSync(fullAbs)).digest("hex");
        manifest[relPath] = {
          sha256,
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
        };
      }
    }
  };

  walk(rootReal, "");
  return manifest;
}

export function computeHostWorkspaceTreeSha256(rootDir) {
  const manifest = scanHostWorkspaceManifest(rootDir);
  const hash = createHash("sha256");
  for (const relPath of Object.keys(manifest).sort()) {
    const entry = manifest[relPath];
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.sha256}\0${entry.size}\n`);
  }
  return hash.digest("hex");
}

export function createIsolatedWorktree({
  repoRoot,
  worktreeRoot = os.tmpdir(),
  baseRef = "HEAD",
  branchPrefix = "mgb-self-host",
  runId = `${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8)}`,
}) {
  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedWorktreeRoot = path.resolve(worktreeRoot);
  if (isPathInsideDir(resolvedRepoRoot, resolvedWorktreeRoot)) {
    throw new Error(
      `worktreeRoot ("${resolvedWorktreeRoot}") must be outside source repository ("${resolvedRepoRoot}")`,
    );
  }
  mkdirSync(resolvedWorktreeRoot, { recursive: true });
  const runRootDir = mkdtempSync(path.join(resolvedWorktreeRoot, "mgb-self-host-"));
  const worktreeDir = path.join(runRootDir, "worktree");
  const stateDir = path.join(runRootDir, "state");
  for (const sub of [
    "cas",
    "global-memory",
    "workspaces",
    "sandboxes",
    "empty-global-skills",
    "empty-global-workflows",
  ]) {
    mkdirSync(path.join(stateDir, sub), { recursive: true });
  }

  const branchName = `${branchPrefix}/${runId}`;
  try {
    execFileSync(
      "git",
      ["-C", resolvedRepoRoot, "worktree", "add", "-b", branchName, worktreeDir, baseRef],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } catch (error) {
    rmSync(runRootDir, { recursive: true, force: true });
    throw error;
  }

  const srcNodeModules = path.join(resolvedRepoRoot, "node_modules");
  const dstNodeModules = path.join(worktreeDir, "node_modules");
  let mountedNodeModules = false;
  if (existsSync(srcNodeModules) && !lstatSync(dstNodeModules, { throwIfNoEntry: false })) {
    const realSrcNodeModules = realpathSync.native(srcNodeModules);
    symlinkSync(
      realSrcNodeModules,
      dstNodeModules,
      process.platform === "win32" ? "junction" : "dir",
    );
    mountedNodeModules = true;
  }

  return {
    runId,
    repoRoot: resolvedRepoRoot,
    runRootDir,
    worktreeDir,
    stateDir,
    dbPath: path.join(stateDir, "desk.sqlite"),
    branchName,
    mountedNodeModules,
    dstNodeModules,
  };
}

export function unlinkMountedNodeModulesSafely(dstNodeModules) {
  if (!dstNodeModules) return;
  const st = lstatSync(dstNodeModules, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isSymbolicLink()) {
    throw new Error(`Refusing to unlink non-symlink node_modules directory at "${dstNodeModules}"`);
  }
  try {
    unlinkSync(dstNodeModules);
  } catch {
    rmdirSync(dstNodeModules);
  }
}

export function unlinkNestedJunctionsAndSymlinks(rootDir) {
  if (!rootDir) return;
  const rootSt = lstatSync(rootDir, { throwIfNoEntry: false });
  if (!rootSt) return;
  if (rootSt.isSymbolicLink()) {
    try {
      unlinkSync(rootDir);
    } catch {
      rmdirSync(rootDir);
    }
    return;
  }
  if (!rootSt.isDirectory()) return;
  for (const dirent of readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = path.join(rootDir, dirent.name);
    const st = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      try {
        unlinkSync(fullPath);
      } catch {
        rmdirSync(fullPath);
      }
    } else if (st.isDirectory()) {
      unlinkNestedJunctionsAndSymlinks(fullPath);
    }
  }
}

export function cleanupIsolatedWorktree({
  repoRoot,
  runRootDir,
  worktreeDir,
  branchName,
  dstNodeModules,
}) {
  const errors = [];

  try {
    unlinkMountedNodeModulesSafely(dstNodeModules);
    if (worktreeDir) unlinkNestedJunctionsAndSymlinks(worktreeDir);
  } catch (err) {
    errors.push(`unlink_junction: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (repoRoot && worktreeDir && existsSync(worktreeDir)) {
    try {
      execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", worktreeDir], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      errors.push(`worktree_remove: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (repoRoot && existsSync(repoRoot)) {
    try {
      execFileSync("git", ["-C", repoRoot, "worktree", "prune"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      errors.push(`worktree_prune: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (repoRoot && branchName && existsSync(repoRoot)) {
    let branchExists = false;
    try {
      execFileSync(
        "git",
        ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      branchExists = true;
    } catch {
      branchExists = false;
    }
    if (branchExists) {
      try {
        execFileSync("git", ["-C", repoRoot, "branch", "-D", branchName], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        errors.push(`branch_delete: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (runRootDir && existsSync(runRootDir)) {
    try {
      unlinkNestedJunctionsAndSymlinks(runRootDir);
    } catch (err) {
      errors.push(`unlink_run_root_links: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      rmSync(runRootDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    } catch (err) {
      errors.push(`rm_run_root: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && error.code === "EPERM");
  }
}

function forceKillRecordedPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const taskkillExe = path.join(systemRoot, "System32", "taskkill.exe");
    const taskkillBin = existsSync(taskkillExe) ? taskkillExe : "taskkill.exe";
    spawnSync(taskkillBin, ["/pid", String(pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

export async function terminateRecordedPid(pid, { child = null, graceMs = 5_000 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { exited: true };

  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore if already exiting.
    }
    const graceful = await Promise.race([
      closed.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), graceMs).unref()),
    ]);
    if (!graceful) {
      forceKillRecordedPidTree(pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
    }
  } else if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore
    }
    const deadline = Date.now() + Math.min(graceMs, 1_500);
    while (isPidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40).unref());
    }
    if (isPidAlive(pid)) {
      forceKillRecordedPidTree(pid);
    }
  }

  const settleDeadline = Date.now() + 2_000;
  while (isPidAlive(pid) && Date.now() < settleDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 40).unref());
  }
  return { exited: !isPidAlive(pid) };
}

export function verifyTrackedPidsExited(trackedPids) {
  const alivePids = [];
  for (const pid of trackedPids ?? []) {
    if (isPidAlive(pid)) {
      alivePids.push(pid);
    }
  }
  return { allExited: alivePids.length === 0, alivePids };
}

function unwrapWindowsCmdToJs(cmdPath) {
  const cmdDir = path.dirname(cmdPath);
  const content = readFileSync(cmdPath, "utf8");
  const prefix = `${cmdDir}${path.sep}`;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^@?(?:SETLOCAL|REM|ECHO|GOTO|:|EXIT|IF|CALL|FOR|SET)\b/i.test(line)) continue;
    for (const match of line.matchAll(/"([^"\r\n]+)"|((?:%~dp0|%dp0%)[^\s"&|]*)/gi)) {
      const token = (match[1] ?? match[2] ?? "").trim();
      if (!token || !/%~dp0|%dp0%/i.test(token)) continue;
      const expanded = token
        .replace(/%~dp0[\\/]?/gi, prefix)
        .replace(/%dp0%[\\/]?/gi, prefix)
        .replaceAll("\\", path.sep);
      const candidate = path.resolve(expanded);
      if (
        /\.(?:[cm]?js)$/i.test(candidate) &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
      ) {
        return candidate;
      }
    }
  }
  return null;
}

export function resolveShellFreeCommand(command, args, cwd, pathEnv = process.env.PATH) {
  if (command === "node") {
    return { bin: process.execPath, argv: [...args] };
  }
  if (process.platform !== "win32") {
    return { bin: command, argv: [...args] };
  }
  if (command.includes("/") || command.includes("\\") || /\.[a-z0-9]+$/i.test(command)) {
    if (/\.cmd$/i.test(command) && existsSync(command)) {
      const unwrapped = unwrapWindowsCmdToJs(command);
      if (unwrapped) return { bin: process.execPath, argv: [unwrapped, ...args] };
    }
    return { bin: command, argv: [...args] };
  }

  const localBin = path.join(cwd, "node_modules", ".bin");
  const searchDirs = [
    localBin,
    ...(pathEnv ?? "").split(path.delimiter).map((d) => d.trim()),
  ].filter(Boolean);
  for (const dir of searchDirs) {
    const exePath = path.join(dir, `${command}.exe`);
    if (existsSync(exePath)) return { bin: exePath, argv: [...args] };
    const cmdPath = path.join(dir, `${command}.cmd`);
    if (existsSync(cmdPath)) {
      const unwrapped = unwrapWindowsCmdToJs(cmdPath);
      if (unwrapped) return { bin: process.execPath, argv: [unwrapped, ...args] };
    }
  }
  return { bin: command, argv: [...args] };
}

export async function runTrackedCommand({
  command,
  args = [],
  cwd,
  env = process.env,
  timeoutMs = 180_000,
  trackedPids,
}) {
  const { bin, argv } = resolveShellFreeCommand(command, args, cwd, env.PATH ?? env.Path);
  const startedMs = Date.now();
  const child = spawn(bin, argv, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid && trackedPids) {
    trackedPids.add(child.pid);
  }

  let stdout = "";
  let stderr = "";
  const maxCapture = 128 * 1024;
  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    if (stdout.length < maxCapture) stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < maxCapture) stderr += chunk;
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) {
      forceKillRecordedPidTree(child.pid);
    }
  }, timeoutMs);
  timer.unref();

  try {
    const [exitCode, signal] = await once(child, "close");
    return {
      ok: !timedOut && exitCode === 0,
      command: `${command}${args.length > 0 ? ` ${args.join(" ")}` : ""}`,
      exitCode: typeof exitCode === "number" ? exitCode : null,
      signal: signal ?? null,
      timedOut,
      durationMs: Date.now() - startedMs,
      stdout,
      stderr,
    };
  } finally {
    clearTimeout(timer);
    if (child.pid && isPidAlive(child.pid)) {
      await terminateRecordedPid(child.pid, { child, graceMs: 1_000 });
    }
  }
}

function parsePorcelainStatusEntries(worktreeDir) {
  const raw = execFileSync(
    "git",
    ["-C", worktreeDir, "status", "--porcelain=v1", "-z", "-uall", "--no-renames"],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const entries = [];
  for (const token of raw.split("\0")) {
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const relPath = token.slice(3).replaceAll("\\", "/").trim();
    if (!relPath) continue;
    if (
      xy === "??" &&
      relPath === "node_modules" &&
      lstatSync(path.join(worktreeDir, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      continue;
    }
    entries.push({ xy, relPath });
  }
  return entries;
}

export function auditTargetWorktreeChanges({
  worktreeDir,
  minProdPlanes = 0,
  minCorePlanes = 0,
  corePlanes = CORE_PROD_PLANES,
}) {
  const violations = [];
  const corePlaneSet = new Set(corePlanes);
  const entries = parsePorcelainStatusEntries(worktreeDir);
  if (entries.length === 0) {
    violations.push("Target worktree has zero git changes (git status --porcelain is empty).");
  }

  try {
    execFileSync("git", ["-C", worktreeDir, "diff", "--check"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    violations.push(
      `git diff --check failed (conflict markers or whitespace error): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const changedPaths = entries.map((e) => e.relPath);
  const junkFiles = [];
  const prodSrcFiles = [];
  const prodPlanes = new Set();
  const coreProdFiles = [];
  const coreProdPlanes = new Set();
  const testFiles = [];

  for (const { xy, relPath } of entries) {
    if (
      JUNK_REL_PATH_RE.test(relPath) ||
      relPath.startsWith(".desk/") ||
      relPath.startsWith(".mgb-tmp/")
    ) {
      junkFiles.push(relPath);
      continue;
    }

    const isDeleted = xy.includes("D") || !existsSync(path.join(worktreeDir, relPath));
    if (isDeleted) continue;

    if (/^(?:src|scripts)\/.+\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(relPath)) {
      testFiles.push(relPath);
      continue;
    }

    const srcPlaneMatch = /^src\/([^/]+)\/.+\.tsx?$/.exec(relPath);
    if (srcPlaneMatch && !relPath.endsWith(".d.ts")) {
      prodSrcFiles.push(relPath);
      const plane = srcPlaneMatch[1];
      if (plane) {
        prodPlanes.add(plane);
        if (corePlaneSet.has(plane)) {
          coreProdFiles.push(relPath);
          coreProdPlanes.add(plane);
        }
      }
    }
  }

  if (junkFiles.length > 0) {
    violations.push(`Uncleaned temporary/secret junk files in worktree: ${junkFiles.join(", ")}`);
  }
  if (minProdPlanes > 0 && prodSrcFiles.length === 0) {
    violations.push("No production source files under src/**/*.ts(x) were created or modified.");
  }
  if (prodPlanes.size < minProdPlanes) {
    violations.push(
      `Expected cross-layer production changes across >= ${minProdPlanes} plane(s), but touched ${prodPlanes.size} (${[...prodPlanes].join(", ") || "none"}).`,
    );
  }
  if (minCorePlanes > 0 && coreProdPlanes.size < minCorePlanes) {
    violations.push(
      `Expected cross-core-layer production changes across >= ${minCorePlanes} core plane(s) in {${[...corePlaneSet].join(", ")}}, but touched ${coreProdPlanes.size} (${[...coreProdPlanes].join(", ") || "none"}).`,
    );
  }

  const prodDirs = new Set(prodSrcFiles.map((p) => path.posix.dirname(p)));
  const colocatedTestFiles = testFiles.filter(
    (t) => /\.test\.tsx?$/.test(t) && prodDirs.has(path.posix.dirname(t)),
  );
  if (minProdPlanes > 0 && colocatedTestFiles.length === 0) {
    violations.push(
      "Expected at least one co-located *.test.ts(x) change in the same directory as a modified production file.",
    );
  }

  const coreProdDirs = new Set(coreProdFiles.map((p) => path.posix.dirname(p)));
  const coreColocatedTestFiles = testFiles.filter(
    (t) => /\.test\.tsx?$/.test(t) && coreProdDirs.has(path.posix.dirname(t)),
  );
  const testedCorePlanes = new Set();
  for (const testRelPath of coreColocatedTestFiles) {
    const planeMatch = /^src\/([^/]+)\//.exec(testRelPath);
    if (planeMatch?.[1] && coreProdPlanes.has(planeMatch[1])) {
      testedCorePlanes.add(planeMatch[1]);
    }
  }
  if (minCorePlanes > 0 && testedCorePlanes.size < minCorePlanes) {
    violations.push(
      `Expected co-located *.test.ts(x) changes in >= ${minCorePlanes} modified core plane(s) in {${[...corePlaneSet].join(", ")}}, but covered ${testedCorePlanes.size} (${[...testedCorePlanes].join(", ") || "none"}).`,
    );
  }

  const hygieneViolations = [];
  for (const { xy, relPath } of entries) {
    if (
      xy.includes("D") ||
      relPath === "scripts/audit-diff.mjs" ||
      !/\.(?:[cm]?[jt]sx?)$/.test(relPath)
    ) {
      continue;
    }
    const absPath = path.join(worktreeDir, relPath);
    if (!existsSync(absPath) || !statSync(absPath, { throwIfNoEntry: false })?.isFile()) {
      continue;
    }
    const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? "";
      if (hasSuppressionLine(lineText)) {
        hygieneViolations.push({
          rule: "NO_SUPPRESSION_COMMENT",
          file: relPath,
          line: idx + 1,
          message: `Suppression comment is forbidden: ${lineText.trim()}`,
        });
      }
    }
  }

  if (hygieneViolations.length > 0) {
    for (const v of hygieneViolations) {
      violations.push(`[${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    changedPaths,
    junkFiles,
    prodSrcFiles,
    prodPlanes: [...prodPlanes].sort(),
    coreProdFiles,
    coreProdPlanes: [...coreProdPlanes].sort(),
    testFiles,
    colocatedTestFiles,
    coreColocatedTestFiles,
    testedCorePlanes: [...testedCorePlanes].sort(),
    hygieneViolations,
  };
}

export function resolveHostVerifyCommands(tier = "full", platform = process.platform) {
  if (tier === "fast") {
    return [
      { command: "pnpm", args: ["run", "check"] },
      { command: "pnpm", args: ["run", "test:changed"] },
    ];
  }
  if (tier === "full") {
    const verifyDeskArgs =
      platform === "win32"
        ? ["scripts/verify-desk.mjs", "--concurrency", "2"]
        : ["scripts/verify-desk.mjs"];
    return [
      { command: "pnpm", args: ["run", "check"] },
      { command: "pnpm", args: ["run", "test:changed"] },
      { command: "pnpm", args: ["run", "test:unit"] },
      { command: "pnpm", args: ["run", "build"] },
      { command: "pnpm", args: ["run", "verify:formal"] },
      { command: "pnpm", args: ["run", "verify:pbt"] },
      { command: "node", args: verifyDeskArgs },
    ];
  }
  throw new Error(`Invalid --host-verify-tier "${tier}" (expected "fast" or "full")`);
}

export async function reconcileHostVerification({
  worktreeDir,
  settlement,
  baselineTreeSha256 = null,
  minProdPlanes = 0,
  minCorePlanes = 0,
  corePlanes = CORE_PROD_PLANES,
  hostVerifyTier = "full",
  customVerifyCommands = null,
  skipGatesOnPrecheckFailure = true,
  trackedPids,
  env = process.env,
}) {
  const violations = [];
  const hostTreeSha256 = computeHostWorkspaceTreeSha256(worktreeDir);

  if (!settlement) {
    violations.push("Missing Secretary/Worker settlement result.");
  } else {
    if (settlement.workerState !== "done") {
      violations.push(`Expected workerState === "done", got "${settlement.workerState ?? "none"}"`);
    }
    if (settlement.receiptStatus !== "done") {
      violations.push(
        `Expected receipt.status === "done", got "${settlement.receiptStatus ?? "none"}"`,
      );
    }
    if (settlement.verificationStatus !== "passed") {
      violations.push(
        `Expected receipt.verificationStatus === "passed", got "${settlement.verificationStatus ?? "none"}"`,
      );
    }
    if (settlement.treeVerified !== true) {
      violations.push(
        `Expected receipt.treeVerified === true, got ${String(settlement.treeVerified)}`,
      );
    }
    if (settlement.verifiedTreeSha256 !== hostTreeSha256) {
      violations.push(
        `Tree SHA-256 mismatch: receipt.verifiedTreeSha256 (${settlement.verifiedTreeSha256 ?? "missing"}) !== host independent SHA-256 (${hostTreeSha256})`,
      );
    }
  }

  if (baselineTreeSha256 && hostTreeSha256 === baselineTreeSha256) {
    violations.push("Working tree SHA-256 did not change from initial baseline.");
  }

  const diffAudit = auditTargetWorktreeChanges({
    worktreeDir,
    minProdPlanes,
    minCorePlanes,
    corePlanes,
  });
  violations.push(...diffAudit.violations);

  const gateRuns = [];
  if (!skipGatesOnPrecheckFailure || violations.length === 0) {
    const commands = customVerifyCommands ?? resolveHostVerifyCommands(hostVerifyTier);
    for (const spec of commands) {
      const res = await runTrackedCommand({
        command: spec.command,
        args: spec.args ?? [],
        cwd: worktreeDir,
        env,
        timeoutMs: spec.timeoutMs ?? 240_000,
        trackedPids,
      });
      gateRuns.push(res);
      if (!res.ok) {
        violations.push(
          `Host gate command "${res.command}" failed (exit=${res.exitCode}, timedOut=${res.timedOut}): ${(res.stderr || res.stdout).trim().slice(0, 400)}`,
        );
        break;
      }
    }
  }

  const postGateTreeSha256 = computeHostWorkspaceTreeSha256(worktreeDir);
  if (postGateTreeSha256 !== hostTreeSha256) {
    violations.push(
      `Host gate execution mutated tracked working tree (${hostTreeSha256} -> ${postGateTreeSha256})`,
    );
  }

  return {
    ok: violations.length === 0,
    violations,
    hostTreeSha256,
    postGateTreeSha256,
    treeShaMatched: Boolean(settlement && settlement.verifiedTreeSha256 === hostTreeSha256),
    diffAudit,
    gateRuns,
  };
}

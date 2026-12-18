import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { withFullTestLock } from "./verify/fifo-test-lock.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_CLI = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
const VITEST_PROJECT_ARGS = ["--project", "unit", "--project", "web", "--project", "isolated"];
const WIN_MAX_RELATED_ARG_CHARS = 20_000;

const FULL_SUITE_RE =
  /^(?:package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json|biome\.json|vitest\.config\.ts|scripts\/run-vitest\.mjs)$/;
const CODE_OR_TEST_RE = /\.(?:[cm]?[jt]sx?)$/;
const AMBIENT_DTS_RE = /\.d\.[cm]?ts$/;
const SELF_HOST_TEST_REL = "scripts/self-host-worktree.test.ts";
const IGNORED = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp", ".scratch", "dist"]);

export function normalizeRepoRelPath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

const toPosixList = (raw) => raw.split(/\r?\n/).map(normalizeRepoRelPath).filter(Boolean);
const gitRaw = (rootDir, ...args) =>
  execFileSync("git", args, { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const git = (rootDir, ...args) => gitRaw(rootDir, ...args).trim();
const sha256File = (absPath) => createHash("sha256").update(readFileSync(absPath)).digest("hex");

function scanSandboxFiles(rootDir) {
  const files = new Map();
  const walk = (dirAbs, prefix) => {
    for (const d of readdirSync(dirAbs, { withFileTypes: true })) {
      if (d.isSymbolicLink() || IGNORED.has(d.name) || d.name.endsWith(".traces")) continue;
      const full = path.join(dirAbs, d.name);
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(full, rel);
      } else if (
        d.isFile() &&
        !/\.sqlite(?:-wal|-shm|-journal)?$/i.test(d.name) &&
        d.name !== ".env"
      ) {
        const st = statSync(full, { throwIfNoEntry: false });
        if (st) files.set(rel, { abs: full, size: st.size });
      }
    }
  };
  walk(rootDir, "");
  return files;
}

function diffAgainstBaselineManifest(rootDir, baseManifest) {
  const current = scanSandboxFiles(rootDir);
  const changed = new Set();
  for (const [rel, cur] of current.entries()) {
    const base = baseManifest[rel];
    if (!base || base.size !== cur.size || sha256File(cur.abs) !== base.sha256) changed.add(rel);
  }
  for (const rel of Object.keys(baseManifest)) {
    if (!current.has(rel)) changed.add(rel);
  }
  return [...changed].sort();
}

export function collectCowSandboxChangedFiles(rootDir = ROOT) {
  const baselinePath = path.join(rootDir, ".desk", "cow-baseline.json");
  if (existsSync(baselinePath)) {
    const parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (parsed?.baseManifest && typeof parsed.baseManifest === "object") {
      return {
        label: "cow_isolated (.desk/cow-baseline.json)",
        files: diffAgainstBaselineManifest(rootDir, parsed.baseManifest),
        fallback: null,
      };
    }
  }
  const nmPath = path.join(rootDir, "node_modules");
  if (lstatSync(nmPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const originRoot = path.dirname(realpathSync(nmPath));
    const baseManifest = {};
    for (const [rel, info] of scanSandboxFiles(originRoot).entries()) {
      baseManifest[rel] = { size: info.size, sha256: sha256File(info.abs) };
    }
    return {
      label: "cow_isolated (linked workspace origin)",
      files: diffAgainstBaselineManifest(rootDir, baseManifest),
      fallback: null,
    };
  }
  return { label: "cow_isolated (full fallback)", files: ["package.json"], fallback: null };
}

export function collectGitChangedFiles(explicitBase, rootDir = ROOT) {
  if (explicitBase) {
    const untracked = toPosixList(git(rootDir, "ls-files", "--others", "--exclude-standard"));
    const sha = git(rootDir, "merge-base", "HEAD", explicitBase);
    const diff = toPosixList(git(rootDir, "diff", "--name-only", "--no-renames", sha));
    return {
      label: `${explicitBase} (merge-base ${sha.slice(0, 9)})`,
      files: [...new Set([...diff, ...untracked])].sort(),
      fallback: null,
    };
  }
  const resolveBranchFallback = (extra = []) => {
    for (const ref of ["origin/main", "main", "HEAD~1"]) {
      try {
        const sha =
          ref === "HEAD~1"
            ? git(rootDir, "rev-parse", "HEAD~1")
            : git(rootDir, "merge-base", "HEAD", ref);
        const diff = toPosixList(git(rootDir, "diff", "--name-only", "--no-renames", sha));
        const suffix = extra.length > 0 ? " + working tree" : "";
        return {
          label: `${ref} (${sha.slice(0, 9)})${suffix}`,
          files: [...new Set([...diff, ...extra])].sort(),
        };
      } catch {}
    }
    return { label: "HEAD", files: [...extra] };
  };
  const wtFiles = [
    ...new Set(
      gitRaw(rootDir, "status", "--porcelain=v1", "-z", "-uall", "--no-renames")
        .split("\0")
        .filter((rec) => rec.length > 3)
        .map((rec) => normalizeRepoRelPath(rec.slice(3)))
        .filter(Boolean),
    ),
  ].sort();
  return wtFiles.length > 0
    ? {
        label: "working tree vs HEAD",
        files: wtFiles,
        fallback: () => resolveBranchFallback(wtFiles),
      }
    : { ...resolveBranchFallback(), fallback: null };
}

function collectGateScriptChecks(normalizedChanged, isExistingFile) {
  const changedSet = new Set(normalizedChanged);
  const checks = [];
  if (changedSet.has("scripts/audit-agents.mjs") && isExistingFile("scripts/audit-agents.mjs")) {
    checks.push({ label: "audit-agents", script: "scripts/audit-agents.mjs", args: [] });
  }
  if (
    (changedSet.has("scripts/audit-diff.mjs") ||
      changedSet.has("scripts/lib/source-test-coverage-guard.mjs")) &&
    isExistingFile("scripts/audit-diff.mjs")
  ) {
    checks.push({
      label: "audit-diff --self-test",
      script: "scripts/audit-diff.mjs",
      args: ["--self-test"],
    });
  }
  if (
    (changedSet.has("scripts/self-host-worktree.mjs") || changedSet.has(SELF_HOST_TEST_REL)) &&
    isExistingFile(SELF_HOST_TEST_REL)
  ) {
    checks.push({
      label: "test:self-host",
      script: "scripts/run-vitest.mjs",
      args: ["--project", "self-host"],
    });
  }
  return checks;
}

export function planAffectedVerification(rawChangedFiles, options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const isExistingFile =
    options.fileExists ??
    ((rel) => statSync(path.join(rootDir, rel), { throwIfNoEntry: false })?.isFile() === true);
  const normalizedChanged = [
    ...new Set((rawChangedFiles ?? []).map(normalizeRepoRelPath).filter(Boolean)),
  ].sort();

  const gateChecks = collectGateScriptChecks(normalizedChanged, isExistingFile);
  const configTrigger = normalizedChanged.find((file) => FULL_SUITE_RE.test(file)) ?? null;
  if (configTrigger) {
    return {
      normalizedChanged,
      fullSuiteReason: configTrigger,
      vitestMode: "all",
      relatedFiles: [],
      gateChecks,
    };
  }

  const relatedFiles = [];
  const deletedCodeFiles = [];
  for (const file of normalizedChanged) {
    if (!CODE_OR_TEST_RE.test(file)) continue;
    if (!isExistingFile(file)) {
      deletedCodeFiles.push(file);
    } else if (!AMBIENT_DTS_RE.test(file) && file !== SELF_HOST_TEST_REL) {
      relatedFiles.push(file);
    }
  }

  const hasSelfHostSurvivor =
    normalizedChanged.includes(SELF_HOST_TEST_REL) && isExistingFile(SELF_HOST_TEST_REL);
  const allChangesDeleted =
    normalizedChanged.length > 0 && normalizedChanged.every((file) => !isExistingFile(file));

  if (
    relatedFiles.length === 0 &&
    !hasSelfHostSurvivor &&
    (deletedCodeFiles.length > 0 || allChangesDeleted)
  ) {
    const deletedTarget = deletedCodeFiles[0] ?? normalizedChanged[0];
    return {
      normalizedChanged,
      fullSuiteReason: `deleted:${deletedTarget}`,
      vitestMode: "all",
      relatedFiles: [],
      gateChecks,
    };
  }

  return {
    normalizedChanged,
    fullSuiteReason: null,
    vitestMode: relatedFiles.length > 0 ? "related" : "none",
    relatedFiles,
    gateChecks,
  };
}

export function parseCliArgs(rawArgv) {
  const missingBase = "[test:changed] Missing git ref after --base";
  try {
    const { values } = parseArgs({
      args: rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv,
      options: { dry: { type: "boolean" }, base: { type: "string", multiple: true } },
      strict: true,
    });
    if (values.base?.length > 1)
      return { ok: false, error: "[test:changed] --base can only be specified once" };
    const baseRef = values.base?.[0];
    if (baseRef !== undefined && (!baseRef.trim() || baseRef.startsWith("-"))) {
      return { ok: false, error: missingBase };
    }
    return { ok: true, dry: values.dry === true, baseRef };
  } catch (error) {
    if (error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && error.message.includes("--base")) {
      return { ok: false, error: missingBase };
    }
    return { ok: false, error: `[test:changed] ${error.message}` };
  }
}

const hasAnyPlannedWork = (plan) => plan.vitestMode !== "none" || plan.gateChecks.length > 0;

function runNodeScript(relScript, args = []) {
  const res = spawnSync(process.execPath, [path.join(ROOT, relScript), ...args], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

async function runVitestRelated(relatedFiles) {
  if (relatedFiles.join(" ").length > WIN_MAX_RELATED_ARG_CHARS) {
    return runNodeScript("scripts/run-vitest.mjs");
  }
  return withFullTestLock("vitest:full", () => {
    const res = spawnSync(
      process.execPath,
      [
        VITEST_CLI,
        "related",
        "--run",
        "--passWithNoTests",
        "--root",
        ROOT,
        ...VITEST_PROJECT_ARGS,
        ...relatedFiles,
      ],
      {
        cwd: ROOT,
        stdio: "inherit",
        env: process.env,
      },
    );
    if (res.error) throw res.error;
    return res.status ?? 1;
  });
}

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(1);
  }

  const initial = existsSync(path.join(ROOT, ".git"))
    ? collectGitChangedFiles(parsed.baseRef, ROOT)
    : collectCowSandboxChangedFiles(ROOT);
  let { label, files: changed } = initial;
  let plan = planAffectedVerification(changed, { rootDir: ROOT });

  if (!hasAnyPlannedWork(plan) && initial.fallback) {
    const fb = initial.fallback();
    const fbPlan = planAffectedVerification(fb.files, { rootDir: ROOT });
    if (hasAnyPlannedWork(fbPlan)) {
      ({ label, files: changed } = fb);
      plan = fbPlan;
    }
  }

  console.log(`[test:changed] 基准：${label}，检测到 ${changed.length} 个改动文件`);
  for (const f of changed.slice(0, 20)) console.log(`  - ${f}`);
  if (changed.length > 20) console.log(`  ... 其余 ${changed.length - 20} 个文件已省略`);

  if (!hasAnyPlannedWork(plan)) {
    console.log("[test:changed] 未检测到受影响的代码、门禁或进程内测试套件，跳过执行。");
    process.exit(0);
  }

  if (plan.vitestMode === "all") {
    console.log(`[test:changed] 触发全量 Vitest 验证（原因：${plan.fullSuiteReason}）`);
  }
  if (plan.gateChecks.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.gateChecks.length} 项门禁自检：${plan.gateChecks.map((g) => g.label).join(", ")}`,
    );
  }
  if (plan.vitestMode === "related") {
    console.log(
      `[test:changed] 委托 vitest related 执行关联测试（存活变更源码/测试：${plan.relatedFiles.length} 个文件）`,
    );
    for (const rf of plan.relatedFiles.slice(0, 12)) console.log(`  * [related] ${rf}`);
  }

  if (parsed.dry) process.exit(0);

  for (const check of plan.gateChecks) {
    const status = runNodeScript(check.script, check.args);
    if (status !== 0) process.exit(status);
  }

  if (plan.vitestMode === "all") {
    const status = runNodeScript("scripts/run-vitest.mjs");
    if (status !== 0) process.exit(status);
  } else if (plan.vitestMode === "related") {
    const status = await runVitestRelated(plan.relatedFiles);
    if (status !== 0) process.exit(status);
  }
  process.exit(0);
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  await runCli();
}

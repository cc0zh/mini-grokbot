import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FULL_SUITE_RE =
  /^(?:package\.json|pnpm-lock\.yaml|tsconfig(?:[^/]*)\.json|biome\.json|vitest\.config\.ts)$/;
const ARCH_CONTRACTS_RE =
  /^(?:(?:.+\/)?module\.manifest\.json|scripts\/architecture\/.+|\.github\/workflows\/[^/]+\.ya?ml)$/;
const CODE_OR_TEST_RE = /\.(?:[cm]?[jt]sx?)$/;
const AMBIENT_DTS_RE = /\.d\.[cm]?ts$/;
const IGNORED = new Set([
  ".desk",
  ".git",
  "node_modules",
  ".venv",
  ".mgb-tmp",
  ".scratch",
  ".vitest",
  ".worktrees",
  "dist",
]);

export function normalizeRepoRelPath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

const gitRaw = (rootDir, ...args) =>
  execFileSync("git", args, { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const git = (rootDir, ...args) => gitRaw(rootDir, ...args).trim();
const gitPaths = (rootDir, cmd, ...args) =>
  gitRaw(rootDir, cmd, "-z", ...args)
    .split("\0")
    .filter(Boolean);
const sha256File = (absPath) => createHash("sha256").update(readFileSync(absPath)).digest("hex");

function scanSandboxFiles(rootDir) {
  const files = new Map();
  const walk = (dirAbs, prefix) => {
    for (const d of readdirSync(dirAbs, { withFileTypes: true })) {
      if (d.isSymbolicLink() || IGNORED.has(d.name) || d.name.endsWith(".traces")) continue;
      if (!prefix && (d.name === "memory" || d.name === "workspaces")) continue;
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
    const untracked = gitPaths(rootDir, "ls-files", "--others", "--exclude-standard");
    const sha = git(rootDir, "merge-base", "HEAD", explicitBase);
    const diff = gitPaths(rootDir, "diff", "--name-only", "--no-renames", sha);
    return {
      label: `${explicitBase} (merge-base ${sha.slice(0, 9)})`,
      files: [...new Set([...diff, ...untracked])].sort(),
      fallback: null,
    };
  }
  const resolveBranchFallback = (extra = []) => {
    for (const ref of ["@{upstream}", "origin/main", "main", "HEAD~1"]) {
      try {
        const sha =
          ref === "HEAD~1"
            ? git(rootDir, "rev-parse", "HEAD~1")
            : git(rootDir, "merge-base", "HEAD", ref);
        const diff = gitPaths(rootDir, "diff", "--name-only", "--no-renames", sha);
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
      gitPaths(rootDir, "status", "--porcelain=v1", "-uall", "--no-renames").map((rec) =>
        rec.slice(3),
      ),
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

export function planAffectedVerification(rawChangedFiles, options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const isExistingFile =
    options.fileExists ??
    ((rel) => statSync(path.join(rootDir, rel), { throwIfNoEntry: false })?.isFile() === true);
  const normalizedChanged = [
    ...new Set((rawChangedFiles ?? []).map(normalizeRepoRelPath).filter(Boolean)),
  ].sort();

  const configTrigger =
    normalizedChanged.find(
      (file) =>
        FULL_SUITE_RE.test(file) ||
        (file.startsWith("scripts/verify/fixtures/") && file.endsWith(".json")) ||
        file === "src/server/infra/vitest-setup.ts" ||
        file === "src/server/infra/test-scope-fixture.ts" ||
        file === "src/web/happy-dom-fixture.ts",
    ) ?? null;
  if (configTrigger) {
    return {
      normalizedChanged,
      fullSuiteReason: configTrigger,
      archContractsReason: null,
      vitestMode: "all",
      relatedFiles: [],
    };
  }

  const archContractsTrigger =
    normalizedChanged.find((file) => ARCH_CONTRACTS_RE.test(file)) ?? null;

  const relatedFiles = [];
  for (const file of normalizedChanged) {
    if (!CODE_OR_TEST_RE.test(file) || AMBIENT_DTS_RE.test(file)) continue;
    // A deleted module is absent from Vitest's import graph, even in a mixed diff.
    if (!isExistingFile(file)) {
      return {
        normalizedChanged,
        fullSuiteReason: `deleted:${file}`,
        archContractsReason: null,
        vitestMode: "all",
        relatedFiles: [],
      };
    }
    if (file.startsWith("scripts/architecture/")) continue;
    relatedFiles.push(file);
  }

  const uniqueRelated = [...new Set(relatedFiles)];
  return {
    normalizedChanged,
    fullSuiteReason: null,
    archContractsReason: archContractsTrigger,
    vitestMode: uniqueRelated.length > 0 ? "related" : archContractsTrigger ? "contracts" : "none",
    relatedFiles: uniqueRelated,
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

  if (plan.vitestMode === "none" && initial.fallback) {
    const fb = initial.fallback();
    const fbPlan = planAffectedVerification(fb.files, { rootDir: ROOT });
    if (fbPlan.vitestMode !== "none") {
      ({ label, files: changed } = fb);
      plan = fbPlan;
    }
  }

  console.log(`[test:changed] 基准：${label}，检测到 ${changed.length} 个改动文件`);
  for (const f of changed.slice(0, 20)) console.log(`  - ${f}`);
  if (changed.length > 20) console.log(`  ... 其余 ${changed.length - 20} 个文件已省略`);

  if (plan.vitestMode === "all") {
    console.log(`[test:changed] 触发全量 Vitest 验证（原因：${plan.fullSuiteReason}）`);
  } else if (plan.vitestMode === "contracts") {
    console.log(`[test:changed] 触发架构与契约验证（原因：${plan.archContractsReason}）`);
  } else if (plan.vitestMode === "related") {
    if (plan.archContractsReason) {
      console.log(`[test:changed] 附加架构与契约验证（原因：${plan.archContractsReason}）`);
    }
    console.log(
      `[test:changed] 委托 vitest related 执行关联测试（存活变更源码/测试：${plan.relatedFiles.length} 个文件）`,
    );
    for (const rf of plan.relatedFiles.slice(0, 12)) console.log(`  * [related] ${rf}`);
  }

  if (parsed.dry) {
    console.log(
      JSON.stringify({
        verification: "dry_run",
        planned: plan.vitestMode,
        relatedFileCount: plan.relatedFiles.length,
        fullSuiteReason: plan.fullSuiteReason,
        archContractsReason: plan.archContractsReason,
      }),
    );
    return;
  }

  if (plan.vitestMode === "none") {
    console.log(JSON.stringify({ verification: "no_tests", changedFileCount: changed.length }));
    return;
  }

  let contractFiles = [];
  if (plan.archContractsReason) {
    const scanPath = path.join(ROOT, "scripts", "architecture", "scan.mjs");
    if (existsSync(scanPath)) {
      const { scan } = await import("./architecture/scan.mjs");
      const audit = scan(ROOT);
      if (audit.violations.length > 0) {
        for (const v of audit.violations) {
          console.error(`[arch:check] ${v.rule} ${v.file}:${v.line} ${v.message}`);
        }
        process.exitCode = 1;
        return;
      }
    }
    const contractsPath = path.join(ROOT, "scripts", "architecture", "contracts.mjs");
    if (existsSync(contractsPath)) {
      const { CONTRACT_TEST_FILES } = await import("./architecture/contracts.mjs");
      contractFiles = [...CONTRACT_TEST_FILES];
    }
  }

  // A successful related run can have zero matches or only skipped tests.
  const { startVitest } = await import("vitest/node");
  const cliFilters = plan.vitestMode === "contracts" ? contractFiles : [];
  const relatedTargets =
    plan.vitestMode === "related"
      ? [...new Set([...plan.relatedFiles, ...contractFiles])]
      : undefined;
  const vitest = await startVitest(cliFilters, {
    root: ROOT,
    watch: false,
    ...(relatedTargets && { related: relatedTargets, passWithNoTests: true }),
  });
  try {
    if (process.exitCode) return;
    const ran = vitest.state
      .getTestModules()
      .some((m) => !m.children.allTests("passed").next().done);
    console.log(
      JSON.stringify({
        verification: ran ? "executed" : "no_tests",
        tests: plan.vitestMode,
        relatedFileCount: plan.relatedFiles.length,
      }),
    );
  } finally {
    await vitest.close();
  }
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  await runCli();
}

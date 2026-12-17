import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { enableCompileCache } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
  enableCompileCache(path.join(ROOT, ".mgb-tmp", "v8-compile-cache"));
} catch {}
const GRAPH_CACHE_VERSION = 8;

const FULL_SUITE_RE = /^(?:package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json|biome\.json)$/;
const FULL_VITEST_TRIGGER_RE = /^(?:vitest\.config\.ts|scripts\/run-vitest\.mjs)$/;
const CODE_OR_TEST_RE = /\.(?:[cm]?[jt]sx?)$/;
const VITEST_TEST_RE = /^(?:src|scripts)\/.*\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const SELF_HOST_TEST_REL = "scripts/self-host-worktree.test.ts";
const STRICT_ISOLATED_TEST_RE = /\.isolated\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const FORMAL_ISOLATED_TEST_RE =
  /^src\/server\/(?:session\/(?:receipt-read-seeding|session-turn-engine|stateful-dst)|workspace\/workspace-stage)\.formal\.(?:test|spec)\.ts$/;
const IGNORED = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp", ".scratch", "dist"]);

const codeTextCache = new Map();

function isUnitVitestPath(rel) {
  return VITEST_TEST_RE.test(rel) && rel !== SELF_HOST_TEST_REL;
}

export function normalizeRepoRelPath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

const toPosixList = (raw) => raw.split(/\r?\n/).map(normalizeRepoRelPath).filter(Boolean);

const gitRaw = (rootDir, ...args) =>
  execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const git = (rootDir, ...args) => gitRaw(rootDir, ...args).trim();

function sha256AndCacheFile(rel, absPath, cacheText = false) {
  const buf = readFileSync(absPath);
  if (cacheText && CODE_OR_TEST_RE.test(rel) && !/\.d\.[cm]?ts$/.test(rel)) {
    codeTextCache.set(rel, buf.toString("utf8"));
  }
  return createHash("sha256").update(buf).digest("hex");
}

function scanSandboxFiles(rootDir) {
  const files = new Map();
  const walk = (dirAbs, prefix) => {
    for (const dirent of readdirSync(dirAbs, { withFileTypes: true })) {
      if (dirent.isSymbolicLink()) continue;
      const name = dirent.name;
      if (IGNORED.has(name) || name.endsWith(".traces")) continue;
      const full = path.join(dirAbs, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (dirent.isDirectory()) {
        walk(full, rel);
      } else if (
        dirent.isFile() &&
        !/\.sqlite(?:-wal|-shm|-journal)?$/i.test(name) &&
        name !== ".env"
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
    if (!base || base.size !== cur.size || sha256AndCacheFile(rel, cur.abs, true) !== base.sha256) {
      changed.add(rel);
    }
  }
  for (const rel of Object.keys(baseManifest)) {
    if (!current.has(rel)) changed.add(rel);
  }
  return [...changed].sort();
}

function collectCowSandboxChangedFiles(rootDir = ROOT) {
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
      baseManifest[rel] = {
        size: info.size,
        sha256: sha256AndCacheFile(rel, info.abs, false),
      };
    }
    return {
      label: "cow_isolated (linked workspace origin)",
      files: diffAgainstBaselineManifest(rootDir, baseManifest),
      fallback: null,
    };
  }
  return {
    label: "cow_isolated (full fallback)",
    files: ["package.json"],
    fallback: null,
  };
}

function collectWorkingTreePorcelainFiles(rootDir) {
  const raw = gitRaw(rootDir, "status", "--porcelain=v1", "-z", "-uall", "--no-renames");
  const out = new Set();
  for (const rec of raw.split("\0")) {
    if (rec.length <= 3) continue;
    const rel = normalizeRepoRelPath(rec.slice(3));
    if (rel) out.add(rel);
  }
  return [...out].sort();
}

function collectGitChangedFiles(explicitBase, rootDir = ROOT) {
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
  const wtFiles = collectWorkingTreePorcelainFiles(rootDir);
  if (wtFiles.length > 0) {
    return {
      label: "working tree vs HEAD",
      files: wtFiles,
      fallback: () => resolveBranchFallback(wtFiles),
    };
  }
  return { ...resolveBranchFallback(), fallback: null };
}

export function resolveRelativeModule(fromRel, spec, knownCodeSet) {
  if (!spec?.startsWith(".")) return null;
  const fromDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  const mapped = joined.startsWith("dist/") ? `src/${joined.slice("dist/".length)}` : joined;
  const stripped = mapped.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, "");
  for (const cand of [
    mapped,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mjs`,
    `${stripped}.js`,
    `${stripped}/index.ts`,
    `${stripped}/index.tsx`,
    `${stripped}/index.mjs`,
  ]) {
    if (knownCodeSet.has(cand)) return cand;
  }
  return null;
}

function loadImportGraphCache(cachePath) {
  try {
    if (!existsSync(cachePath)) return {};
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (
      parsed?.version === GRAPH_CACHE_VERSION &&
      parsed.files &&
      typeof parsed.files === "object"
    ) {
      return parsed.files;
    }
  } catch {}
  return {};
}

function saveImportGraphCache(cacheDir, cachePath, filesMap) {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({ version: GRAPH_CACHE_VERSION, files: filesMap }),
      "utf8",
    );
  } catch {}
}

function isTypeOnlyImportClause(clause) {
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly);
}

function isTypeOnlyExportDecl(node) {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (!clause || ts.isNamespaceExport(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
}

export function extractRelativeImportSpecs(rel, src) {
  const kind = rel.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : rel.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : rel.endsWith(".ts") || rel.endsWith(".mts") || rel.endsWith(".cts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, false, kind);
  const specs = new Set();
  const addSpec = (text) => {
    if (typeof text === "string" && text.startsWith(".")) {
      specs.add(text);
    }
  };
  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      if (!isTypeOnlyImportClause(node.importClause)) {
        addSpec(node.moduleSpecifier.text);
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      if (!isTypeOnlyExportDecl(node)) {
        addSpec(node.moduleSpecifier.text);
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      addSpec(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      addSpec(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...specs];
}

function addReverseEdge(reverseDeps, dep, importer) {
  let importers = reverseDeps.get(dep);
  if (!importers) {
    importers = new Set();
    reverseDeps.set(dep, importers);
  }
  importers.add(importer);
}

export function buildRepoImportGraph(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const useCache = options.useCache !== false && path.resolve(rootDir) === ROOT;
  const cacheDir = path.join(rootDir, ".mgb-tmp");
  const cachePath = path.join(cacheDir, "test-changed-graph.json");

  const fileMetas = [];
  for (const top of ["src", "scripts"]) {
    const topAbs = path.join(rootDir, top);
    if (!existsSync(topAbs)) continue;
    const walk = (dirAbs, prefix) => {
      for (const d of readdirSync(dirAbs, { withFileTypes: true })) {
        if (d.isSymbolicLink() || IGNORED.has(d.name)) continue;
        const full = path.join(dirAbs, d.name);
        const rel = `${prefix}/${d.name}`;
        if (d.isDirectory()) walk(full, rel);
        else if (d.isFile() && CODE_OR_TEST_RE.test(d.name) && !/\.d\.[cm]?ts$/.test(d.name)) {
          const st = statSync(full, { throwIfNoEntry: false });
          if (st) {
            fileMetas.push({
              rel,
              full,
              mtimeMs: Math.trunc(st.mtimeMs),
              size: st.size,
            });
          }
        }
      }
    };
    walk(topAbs, top);
  }

  const prevCache = useCache ? loadImportGraphCache(cachePath) : {};
  const nextCache = {};
  let cacheDirty = Object.keys(prevCache).length !== fileMetas.length;

  const knownCodeSet = new Set(fileMetas.map((f) => f.rel));
  const reverseDeps = new Map();

  for (const meta of fileMetas) {
    const cached = prevCache[meta.rel];
    let specs;
    if (
      useCache &&
      cached &&
      cached.mtimeMs === meta.mtimeMs &&
      cached.size === meta.size &&
      Array.isArray(cached.specs) &&
      !codeTextCache.has(meta.rel)
    ) {
      specs = cached.specs;
    } else {
      const src = codeTextCache.get(meta.rel) ?? readFileSync(meta.full, "utf8");
      specs = extractRelativeImportSpecs(meta.rel, src);
      cacheDirty = true;
    }
    nextCache[meta.rel] = { mtimeMs: meta.mtimeMs, size: meta.size, specs };

    for (const spec of specs) {
      const dep = resolveRelativeModule(meta.rel, spec, knownCodeSet);
      if (dep) {
        addReverseEdge(reverseDeps, dep, meta.rel);
      }
    }
  }
  codeTextCache.clear();
  if (useCache && cacheDirty) {
    saveImportGraphCache(cacheDir, cachePath, nextCache);
  }

  const allVitest = [];
  for (const rel of [...knownCodeSet].sort()) {
    if (isUnitVitestPath(rel)) allVitest.push(rel);
  }

  return {
    rootDir,
    knownCodeSet,
    reverseDeps,
    allVitest,
  };
}

function collectGateScriptChecks(normalizedChanged, knownCodeSet) {
  const changedSet = new Set(normalizedChanged);
  const checks = [];
  if (changedSet.has("scripts/audit-agents.mjs") && knownCodeSet.has("scripts/audit-agents.mjs")) {
    checks.push({
      label: "audit-agents",
      script: "scripts/audit-agents.mjs",
      args: [],
    });
  }
  if (
    (changedSet.has("scripts/audit-diff.mjs") ||
      changedSet.has("scripts/lib/source-test-coverage-guard.mjs")) &&
    knownCodeSet.has("scripts/audit-diff.mjs")
  ) {
    checks.push({
      label: "audit-diff --self-test",
      script: "scripts/audit-diff.mjs",
      args: ["--self-test"],
    });
  }
  if (
    (changedSet.has("scripts/self-host-worktree.mjs") || changedSet.has(SELF_HOST_TEST_REL)) &&
    knownCodeSet.has(SELF_HOST_TEST_REL)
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
  const graph = options.graph ?? buildRepoImportGraph({ rootDir });
  const checkDeletedCodeFiles = options.checkDeletedCodeFiles !== false;

  const normalizedChanged = [
    ...new Set((rawChangedFiles ?? []).map(normalizeRepoRelPath).filter(Boolean)),
  ].sort();

  const isTrackedCodePath = (f) =>
    (f.startsWith("src/") || f.startsWith("scripts/")) &&
    CODE_OR_TEST_RE.test(f) &&
    !f.startsWith("dist/") &&
    !/\.d\.[cm]?ts$/.test(f);

  const fullSuiteReason =
    normalizedChanged.find((f) => FULL_SUITE_RE.test(f)) ??
    (checkDeletedCodeFiles
      ? normalizedChanged.find((f) => isTrackedCodePath(f) && !existsSync(path.join(rootDir, f)))
      : undefined) ??
    null;

  const gateChecks = collectGateScriptChecks(normalizedChanged, graph.knownCodeSet);

  if (fullSuiteReason) {
    return {
      normalizedChanged,
      fullSuiteReason,
      runAllVitest: true,
      buildMode: "none",
      gateChecks,
      vitestFiles: [...graph.allVitest],
    };
  }

  let runAllVitest = false;
  const vitestSet = new Set();

  const seeds = [];
  for (const file of normalizedChanged) {
    if (FULL_VITEST_TRIGGER_RE.test(file)) {
      runAllVitest = true;
    }
    if (file.startsWith("scripts/verify/traces/")) {
      if (graph.knownCodeSet.has("scripts/verify/trace-replay-engine.test.mjs")) {
        vitestSet.add("scripts/verify/trace-replay-engine.test.mjs");
      }
    }
    if (file === "scripts/verify/fixtures/memory-v0-benchmark.json") {
      if (graph.knownCodeSet.has("src/server/memory/memory.test.ts")) {
        vitestSet.add("src/server/memory/memory.test.ts");
      }
    }
    if (graph.knownCodeSet.has(file)) {
      seeds.push(file);
    }
  }

  const reached = new Set(seeds);
  const queue = [...seeds];
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head];
    for (const importer of graph.reverseDeps.get(cur) ?? []) {
      if (!reached.has(importer)) {
        reached.add(importer);
        queue.push(importer);
      }
    }
  }

  for (const rel of reached) {
    if (isUnitVitestPath(rel)) {
      vitestSet.add(rel);
    }
    if (rel === "scripts/run-vitest.mjs") {
      runAllVitest = true;
    }
  }

  if (runAllVitest) {
    for (const vf of graph.allVitest) vitestSet.add(vf);
  }

  return {
    normalizedChanged,
    fullSuiteReason: null,
    runAllVitest,
    buildMode: "none",
    gateChecks,
    vitestFiles: [...vitestSet].sort(),
  };
}

function hasAnyPlannedWork(plan) {
  return Boolean(plan.fullSuiteReason) || plan.gateChecks.length > 0 || plan.vitestFiles.length > 0;
}

function runNodeScript(relScript, args = []) {
  const res = spawnSync(process.execPath, [path.join(ROOT, relScript), ...args], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

async function runVitestSelection(plan) {
  if (plan.vitestFiles.length === 0) return 0;
  if (plan.runAllVitest) {
    return runNodeScript("scripts/run-vitest.mjs");
  }
  const affectedTests = [...plan.vitestFiles];
  const formalFull = process.env.FORMAL_FULL === "1";
  const hasStrictIsolated = affectedTests.some(
    (tf) => STRICT_ISOLATED_TEST_RE.test(tf) || (formalFull && FORMAL_ISOLATED_TEST_RE.test(tf)),
  );

  const { startVitest } = await import("vitest/node");
  const cpuBudget = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));
  const workerCount = Math.max(1, Math.min(cpuBudget, affectedTests.length));

  const ctx = await startVitest(
    "test",
    affectedTests,
    !hasStrictIsolated
      ? {
          config: false,
          run: true,
          watch: false,
          css: false,
          silent: "passed-only",
          passWithNoTests: true,
          root: ROOT,
          environment: "node",
          pool: "threads",
          isolate: false,
          fsModuleCache: true,
          fileParallelism: workerCount > 1,
          testTimeout: 30_000,
          include: affectedTests,
          exclude: ["**/node_modules/**", "**/dist/**", "**/.desk/**", "**/.mgb-tmp/**"],
          maxWorkers: workerCount,
        }
      : {
          run: true,
          watch: false,
          passWithNoTests: true,
          root: ROOT,
          maxWorkers: workerCount,
        },
    !hasStrictIsolated ? { cacheDir: path.join(ROOT, ".mgb-tmp", "vitest") } : {},
  );
  const failed = !ctx || ctx.state.getCountOfFailedTests() > 0 || process.exitCode === 1;
  await ctx?.close();
  return failed ? 1 : 0;
}

async function runCli() {
  const rawArgv = process.argv.slice(2);
  const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const dry = argv.includes("--dry");
  const baseIdx = argv.indexOf("--base");
  const baseArg = baseIdx >= 0 ? argv[baseIdx + 1] : undefined;
  if (baseIdx >= 0 && (!baseArg || baseArg.startsWith("-"))) {
    console.error("[test:changed] Missing git ref after --base");
    process.exit(1);
  }

  const graph = buildRepoImportGraph({ rootDir: ROOT });
  const initial = existsSync(path.join(ROOT, ".git"))
    ? collectGitChangedFiles(baseArg, ROOT)
    : collectCowSandboxChangedFiles(ROOT);
  let { label, files: changed } = initial;
  let plan = planAffectedVerification(changed, { rootDir: ROOT, graph });

  if (!hasAnyPlannedWork(plan) && initial.fallback) {
    const fb = initial.fallback();
    const fbPlan = planAffectedVerification(fb.files, { rootDir: ROOT, graph });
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

  if (plan.fullSuiteReason) {
    console.log(`[test:changed] 触发全量进程内验证（原因：${plan.fullSuiteReason}）`);
  }
  if (plan.gateChecks.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.gateChecks.length} 项门禁自检：${plan.gateChecks.map((g) => g.label).join(", ")}`,
    );
  }
  if (plan.vitestFiles.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.vitestFiles.length}/${graph.allVitest.length} 个进程内 Vitest 测试文件（进程外黑盒: 0，dist 构建: none）`,
    );
    for (const tf of plan.vitestFiles.slice(0, 12)) console.log(`  * [vitest] ${tf}`);
  }

  if (dry) {
    process.exit(0);
  }

  for (const check of plan.gateChecks) {
    const status = runNodeScript(check.script, check.args);
    if (status !== 0) process.exit(status);
  }

  const vitestStatus = await runVitestSelection(plan);
  if (vitestStatus !== 0) process.exit(vitestStatus);

  process.exit(0);
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  await runCli();
}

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
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GRAPH_CACHE_VERSION = 3;

const FULL_SUITE_RE = /^(?:package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json)$/;
const FULL_VITEST_TRIGGER_RE = /^(?:vitest\.config\.ts|scripts\/run-vitest\.mjs)$/;
const FRONTEND_BUILD_TRIGGER_RE = /^(?:vite\.config\.ts|LICENSE|NOTICE)$/;
const CODE_OR_TEST_RE = /\.(?:[cm]?[jt]sx?)$/;
const VITEST_TEST_RE = /^(?:src|scripts)\/.*\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const ISOLATED_TEST_RE = /\.isolated\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const FORMAL_SUITE_RE = /^scripts\/verify\/formal\/([^/]+)\.formal\.ts$/;
const PBT_SUITE_RE = /^scripts\/verify\/pbt\/([^/]+)\.mjs$/;
const DESK_CASE_RE = /^scripts\/verify\/cases\/([^/]+)\.mjs$/;
const IGNORED = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp", ".scratch", "dist"]);

const codeTextCache = new Map();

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

function extractRelativeImportSpecs(rel, src) {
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
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      addSpec(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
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

  // Child-process spawn boundaries that execute compiled entrypoints without static ES imports
  if (
    knownCodeSet.has("src/transport/server.ts") &&
    knownCodeSet.has("scripts/verify/server-process.mjs")
  ) {
    addReverseEdge(reverseDeps, "src/transport/server.ts", "scripts/verify/server-process.mjs");
  }
  if (
    knownCodeSet.has("src/transport/server.ts") &&
    knownCodeSet.has("scripts/verify/cases/schema-version.mjs")
  ) {
    addReverseEdge(
      reverseDeps,
      "src/transport/server.ts",
      "scripts/verify/cases/schema-version.mjs",
    );
  }
  if (
    knownCodeSet.has("scripts/replay-trace.mjs") &&
    knownCodeSet.has("scripts/verify/cases/trace-replay.mjs")
  ) {
    addReverseEdge(
      reverseDeps,
      "scripts/replay-trace.mjs",
      "scripts/verify/cases/trace-replay.mjs",
    );
  }

  const allVitest = [];
  const allFormal = [];
  const allPbt = [];
  const allDesk = [];

  for (const rel of [...knownCodeSet].sort()) {
    if (VITEST_TEST_RE.test(rel)) allVitest.push(rel);
    const formalMatch = FORMAL_SUITE_RE.exec(rel);
    if (formalMatch?.[1]) allFormal.push(formalMatch[1]);
    const pbtMatch = PBT_SUITE_RE.exec(rel);
    if (pbtMatch?.[1]) allPbt.push(pbtMatch[1]);
    const deskMatch = DESK_CASE_RE.exec(rel);
    if (deskMatch?.[1]) allDesk.push(deskMatch[1]);
  }

  return {
    rootDir,
    knownCodeSet,
    reverseDeps,
    allVitest,
    allFormal,
    allPbt,
    allDesk,
  };
}

function collectGateScriptChecks(normalizedChanged, knownCodeSet) {
  const changedSet = new Set(normalizedChanged);
  const checks = [];
  if (changedSet.has("scripts/arch-check.mjs") && knownCodeSet.has("scripts/arch-check.mjs")) {
    checks.push({
      label: "arch-check",
      script: "scripts/arch-check.mjs",
      args: [],
    });
  }
  if (
    changedSet.has("scripts/audit-invariants.mjs") &&
    knownCodeSet.has("scripts/audit-invariants.mjs")
  ) {
    checks.push({
      label: "audit-invariants --self-test",
      script: "scripts/audit-invariants.mjs",
      args: ["--self-test"],
    });
    checks.push({
      label: "audit-invariants",
      script: "scripts/audit-invariants.mjs",
      args: [],
    });
  }
  if (
    changedSet.has("scripts/audit-test-hygiene.mjs") &&
    knownCodeSet.has("scripts/audit-test-hygiene.mjs")
  ) {
    checks.push({
      label: "audit-test-hygiene",
      script: "scripts/audit-test-hygiene.mjs",
      args: [],
    });
  }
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
  return checks;
}

export function planAffectedVerification(rawChangedFiles, options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const graph = options.graph ?? buildRepoImportGraph({ rootDir });
  const checkDeletedCodeFiles = options.checkDeletedCodeFiles !== false;
  const webUiBuilt =
    options.webUiBuilt ?? existsSync(path.join(rootDir, "dist", "web-ui", "index.html"));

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
      buildMode: "full",
      gateChecks,
      vitestFiles: [...graph.allVitest],
      formalSuites: [...graph.allFormal],
      pbtSuites: [...graph.allPbt],
      deskCases: [...graph.allDesk],
    };
  }

  let runAllVitest = false;
  let needsFrontendBuild = false;
  const vitestSet = new Set();
  const formalSet = new Set();
  const pbtSet = new Set();
  const deskSet = new Set();

  const allFormalSet = new Set(graph.allFormal);
  const allPbtSet = new Set(graph.allPbt);
  const allDeskSet = new Set(graph.allDesk);
  const addDesk = (name) => {
    if (allDeskSet.has(name)) deskSet.add(name);
  };

  const seeds = [];
  for (const file of normalizedChanged) {
    if (FULL_VITEST_TRIGGER_RE.test(file)) {
      runAllVitest = true;
    }
    if (FRONTEND_BUILD_TRIGGER_RE.test(file) || file.startsWith("src/web/")) {
      needsFrontendBuild = true;
      addDesk("server-static");
      if (file === "src/web/index.html") {
        addDesk("kernel-steer-and-handoff");
      }
    }
    if (file.startsWith("scripts/verify/traces/")) {
      addDesk("trace-replay");
    }
    if (file === "scripts/verify/fixtures/memory-v0-benchmark.json") {
      addDesk("memory-v0-read-benchmark");
      addDesk("memory-v0-compaction-benchmark");
    }
    if (file === "scripts/verify/ensure-build.mjs") {
      needsFrontendBuild = true;
      addDesk("server-static");
    }
    if (graph.knownCodeSet.has(file)) {
      seeds.push(file);
    }
  }

  // Complete unbounded reverse module import transitive closure (zero hop/plane/typeOnly truncation)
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
    if (VITEST_TEST_RE.test(rel)) {
      vitestSet.add(rel);
    }
    const formalMatch = FORMAL_SUITE_RE.exec(rel);
    if (formalMatch?.[1] && allFormalSet.has(formalMatch[1])) {
      formalSet.add(formalMatch[1]);
    }
    const pbtMatch = PBT_SUITE_RE.exec(rel);
    if (pbtMatch?.[1] && allPbtSet.has(pbtMatch[1])) {
      pbtSet.add(pbtMatch[1]);
    }
    const deskMatch = DESK_CASE_RE.exec(rel);
    if (deskMatch?.[1] && allDeskSet.has(deskMatch[1])) {
      deskSet.add(deskMatch[1]);
    }
    if (rel === "scripts/run-vitest.mjs") {
      runAllVitest = true;
    }
    if (rel === "scripts/verify-formal.mjs") {
      for (const s of graph.allFormal) formalSet.add(s);
    }
    if (rel === "scripts/verify-pbt.mjs" || rel === "scripts/verify/pbt-harness.mjs") {
      for (const s of graph.allPbt) pbtSet.add(s);
    }
    if (rel === "scripts/verify-desk.mjs") {
      for (const c of graph.allDesk) deskSet.add(c);
    }
    if (rel === "scripts/verify/ensure-build.mjs") {
      needsFrontendBuild = true;
      addDesk("server-static");
    }
  }

  if (runAllVitest) {
    for (const vf of graph.allVitest) vitestSet.add(vf);
  }

  const needsDist = formalSet.size > 0 || pbtSet.size > 0 || deskSet.size > 0;
  const requiresWebUiAssets =
    needsFrontendBuild ||
    ((deskSet.has("server-static") || deskSet.has("kernel-steer-and-handoff")) && !webUiBuilt);
  const buildMode = !needsDist ? "none" : requiresWebUiAssets ? "full" : "server";

  return {
    normalizedChanged,
    fullSuiteReason: null,
    runAllVitest,
    buildMode,
    gateChecks,
    vitestFiles: [...vitestSet].sort(),
    formalSuites: [...formalSet].sort(),
    pbtSuites: [...pbtSet].sort(),
    deskCases: [...deskSet].sort(),
  };
}

function hasAnyPlannedWork(plan) {
  return (
    Boolean(plan.fullSuiteReason) ||
    plan.gateChecks.length > 0 ||
    plan.vitestFiles.length > 0 ||
    plan.formalSuites.length > 0 ||
    plan.pbtSuites.length > 0 ||
    plan.deskCases.length > 0
  );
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

function runDistBuild(buildMode) {
  if (buildMode === "none") return 0;
  console.log(
    `[test:changed] 按需构建：${buildMode === "full" ? "tsc -p tsconfig.build.json + vite build" : "tsc -p tsconfig.build.json"}`,
  );
  const tscStatus = runNodeScript("node_modules/typescript/bin/tsc", ["-p", "tsconfig.build.json"]);
  if (tscStatus !== 0) return tscStatus;
  if (buildMode === "full") {
    return runNodeScript("node_modules/vite/bin/vite.js", ["build"]);
  }
  return 0;
}

async function runVitestSelection(plan, baseArg) {
  if (plan.vitestFiles.length === 0) return 0;
  if (plan.runAllVitest) {
    return runNodeScript("scripts/run-vitest.mjs");
  }
  const affectedTests = [...plan.vitestFiles];
  const hasUnit = affectedTests.some((tf) => !ISOLATED_TEST_RE.test(tf));
  const hasIsolated = affectedTests.some((tf) => ISOLATED_TEST_RE.test(tf));
  const projectFilter =
    hasUnit && !hasIsolated ? ["unit"] : hasIsolated && !hasUnit ? ["isolated"] : undefined;

  const { startVitest } = await import("vitest/node");
  const useFastUnitInlineConfig = !baseArg && hasUnit && !hasIsolated;
  const fastWorkerCount = affectedTests.length <= 1 ? 1 : 2;
  const ctx = await startVitest(
    "test",
    affectedTests,
    useFastUnitInlineConfig
      ? {
          config: false,
          run: true,
          watch: false,
          css: false,
          passWithNoTests: true,
          root: ROOT,
          environment: "node",
          pool: "forks",
          isolate: false,
          fileParallelism: fastWorkerCount > 1,
          include: affectedTests,
          exclude: ["**/node_modules/**", "**/dist/**", "**/.desk/**", "**/.mgb-tmp/**"],
          maxWorkers: fastWorkerCount,
        }
      : {
          run: true,
          watch: false,
          passWithNoTests: true,
          root: ROOT,
          maxWorkers: baseArg ? undefined : Math.min(2, affectedTests.length),
          ...(projectFilter ? { project: projectFilter } : {}),
        },
    useFastUnitInlineConfig ? { cacheDir: path.join(ROOT, ".mgb-tmp", "vitest") } : {},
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
    console.log("[test:changed] 未检测到受影响的代码、门禁或验证套件，跳过执行。");
    process.exit(0);
  }

  if (plan.fullSuiteReason) {
    console.log(`[test:changed] 触发全量多套件验证（原因：${plan.fullSuiteReason}）`);
  }
  if (plan.gateChecks.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.gateChecks.length} 项门禁自检：${plan.gateChecks.map((g) => g.label).join(", ")}`,
    );
  }
  if (plan.vitestFiles.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.vitestFiles.length}/${graph.allVitest.length} 个 Vitest 测试文件`,
    );
    for (const tf of plan.vitestFiles.slice(0, 12)) console.log(`  * [vitest] ${tf}`);
  }
  if (plan.formalSuites.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.formalSuites.length}/${graph.allFormal.length} 套形式化验证：${plan.formalSuites.join(", ")}`,
    );
  }
  if (plan.pbtSuites.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.pbtSuites.length}/${graph.allPbt.length} 套 PBT：${plan.pbtSuites.join(", ")}`,
    );
  }
  if (plan.deskCases.length > 0) {
    console.log(
      `[test:changed] 命中 ${plan.deskCases.length}/${graph.allDesk.length} 个黑盒用例：${plan.deskCases.slice(0, 10).join(", ")}${plan.deskCases.length > 10 ? " ..." : ""}`,
    );
  }

  if (dry) {
    process.exit(0);
  }

  for (const check of plan.gateChecks) {
    const status = runNodeScript(check.script, check.args);
    if (status !== 0) process.exit(status);
  }

  const vitestStatus = await runVitestSelection(plan, baseArg);
  if (vitestStatus !== 0) process.exit(vitestStatus);

  const buildStatus = runDistBuild(plan.buildMode);
  if (buildStatus !== 0) process.exit(buildStatus);

  if (plan.formalSuites.length > 0) {
    const args =
      plan.formalSuites.length === graph.allFormal.length
        ? []
        : plan.formalSuites.flatMap((name) => ["--case", name]);
    const status = runNodeScript("scripts/verify-formal.mjs", args);
    if (status !== 0) process.exit(status);
  }

  if (plan.pbtSuites.length > 0) {
    const args =
      plan.pbtSuites.length === graph.allPbt.length
        ? []
        : plan.pbtSuites.flatMap((name) => ["--case", name]);
    const status = runNodeScript("scripts/verify-pbt.mjs", args);
    if (status !== 0) process.exit(status);
  }

  if (plan.deskCases.length > 0) {
    const args =
      plan.deskCases.length === graph.allDesk.length
        ? []
        : plan.deskCases.flatMap((name) => ["--case", name]);
    const status = runNodeScript("scripts/verify-desk.mjs", args);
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

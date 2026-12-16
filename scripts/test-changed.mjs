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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUN_VITEST_FULL = path.join(ROOT, "scripts", "run-vitest.mjs");
const GRAPH_CACHE_DIR = path.join(ROOT, ".mgb-tmp");
const GRAPH_CACHE_PATH = path.join(GRAPH_CACHE_DIR, "test-changed-graph.json");
const GRAPH_CACHE_VERSION = 1;
const FULL_SUITE_RE = /^(?:package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json|vitest\.config\.ts)$/;
const CODE_OR_TEST_RE = /\.(?:[cm]?[jt]sx?)$/;
const VITEST_TEST_RE = /^(?:src|scripts)\/.*\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const ISOLATED_TEST_RE = /\.isolated\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const FORMAL_TEST_RE = /\.formal\.(?:test|spec)\.(?:ts|tsx|mjs)$/;
const STMT_IMPORT_RE =
  /\b(?:import|export)\s+([^;]*?)\bfrom\s*["'](\.[^"']+)["']|\bimport\s*(?:\(\s*|\s+)["'](\.[^"']+)["']/g;
const IGNORED = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp", ".scratch", "dist"]);

const rawArgv = process.argv.slice(2);
const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
const dry = argv.includes("--dry");
const baseIdx = argv.indexOf("--base");
const baseArg = baseIdx >= 0 ? argv[baseIdx + 1] : undefined;
if (baseIdx >= 0 && (!baseArg || baseArg.startsWith("-"))) {
  console.error("[test:changed] Missing git ref after --base");
  process.exit(1);
}

// Kick off Vitest module graph loading early so Node resolves it while we inspect git & cache.
const vitestNodePromise = dry ? null : import("vitest/node");

function isTypeOnlyImportClause(rawClause) {
  const clause = rawClause.trim();
  if (/^type\b(?!\s*from\b)/.test(clause)) return true;
  if (clause.startsWith("{") && clause.endsWith("}")) {
    const specs = clause
      .slice(1, -1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return specs.length > 0 && specs.every((s) => /^type\s+/.test(s));
  }
  return false;
}
const codeTextCache = new Map();

const toPosixList = (raw) =>
  raw
    .split(/\r?\n/)
    .map((line) => line.trim().replaceAll("\\", "/"))
    .filter(Boolean);

const gitRaw = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const git = (...args) => gitRaw(...args).trim();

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

function diffAgainstBaselineManifest(baseManifest) {
  const current = scanSandboxFiles(ROOT);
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

function collectCowSandboxChangedFiles() {
  const baselinePath = path.join(ROOT, ".desk", "cow-baseline.json");
  if (existsSync(baselinePath)) {
    const parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
    if (parsed?.baseManifest && typeof parsed.baseManifest === "object") {
      return {
        label: "cow_isolated (.desk/cow-baseline.json)",
        files: diffAgainstBaselineManifest(parsed.baseManifest),
        fallback: null,
      };
    }
  }
  const nmPath = path.join(ROOT, "node_modules");
  if (lstatSync(nmPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const originRoot = path.dirname(realpathSync(nmPath));
    const baseManifest = {};
    for (const [rel, info] of scanSandboxFiles(originRoot).entries()) {
      baseManifest[rel] = { size: info.size, sha256: sha256AndCacheFile(rel, info.abs, false) };
    }
    return {
      label: "cow_isolated (linked workspace origin)",
      files: diffAgainstBaselineManifest(baseManifest),
      fallback: null,
    };
  }
  return { label: "cow_isolated (full fallback)", files: ["vitest.config.ts"], fallback: null };
}

function collectWorkingTreePorcelainFiles() {
  const raw = gitRaw("status", "--porcelain=v1", "-z", "-uall", "--no-renames");
  const out = new Set();
  for (const rec of raw.split("\0")) {
    if (rec.length <= 3) continue;
    const rel = rec.slice(3).trim().replaceAll("\\", "/");
    if (rel) out.add(rel);
  }
  return [...out].sort();
}

function collectGitChangedFiles(explicitBase) {
  if (explicitBase) {
    const untracked = toPosixList(git("ls-files", "--others", "--exclude-standard"));
    const sha = git("merge-base", "HEAD", explicitBase);
    const diff = toPosixList(git("diff", "--name-only", "--no-renames", sha));
    return {
      label: `${explicitBase} (merge-base ${sha.slice(0, 9)})`,
      files: [...new Set([...diff, ...untracked])].sort(),
      fallback: null,
    };
  }
  const resolveBranchFallback = (extra = []) => {
    for (const ref of ["origin/main", "main", "HEAD~1"]) {
      try {
        const sha = ref === "HEAD~1" ? git("rev-parse", "HEAD~1") : git("merge-base", "HEAD", ref);
        const diff = toPosixList(git("diff", "--name-only", "--no-renames", sha));
        const suffix = extra.length > 0 ? " + working tree" : "";
        return {
          label: `${ref} (${sha.slice(0, 9)})${suffix}`,
          files: [...new Set([...diff, ...extra])].sort(),
        };
      } catch {}
    }
    return { label: "HEAD", files: [...extra] };
  };
  const wtFiles = collectWorkingTreePorcelainFiles();
  if (wtFiles.length > 0) {
    return {
      label: "working tree vs HEAD",
      files: wtFiles,
      fallback: () => resolveBranchFallback(wtFiles),
    };
  }
  return { ...resolveBranchFallback(), fallback: null };
}

function resolveRelativeModule(fromRel, spec, knownCodeSet) {
  const fromDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  const stripped = joined.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, "");
  for (const cand of [
    joined,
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

function loadImportGraphCache() {
  try {
    if (!existsSync(GRAPH_CACHE_PATH)) return {};
    const parsed = JSON.parse(readFileSync(GRAPH_CACHE_PATH, "utf8"));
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

function saveImportGraphCache(filesMap) {
  try {
    mkdirSync(GRAPH_CACHE_DIR, { recursive: true });
    writeFileSync(
      GRAPH_CACHE_PATH,
      JSON.stringify({ version: GRAPH_CACHE_VERSION, files: filesMap }),
      "utf8",
    );
  } catch {}
}

function extractRelativeImportSpecs(src) {
  const specs = [];
  for (const m of src.matchAll(STMT_IMPORT_RE)) {
    const spec = m[2] ?? m[3];
    if (!spec) continue;
    const typeOnly = Boolean(m[1] && isTypeOnlyImportClause(m[1]));
    specs.push({ spec, typeOnly });
  }
  return specs;
}

function resolveAffectedVitestFiles(targets, { fullClosure }) {
  const fileMetas = [];
  for (const top of ["src", "scripts"]) {
    const topAbs = path.join(ROOT, top);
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
            fileMetas.push({ rel, full, mtimeMs: Math.trunc(st.mtimeMs), size: st.size });
          }
        }
      }
    };
    walk(topAbs, top);
  }

  const prevCache = loadImportGraphCache();
  const nextCache = {};
  let cacheDirty = Object.keys(prevCache).length !== fileMetas.length;

  const knownCodeSet = new Set(fileMetas.map((f) => f.rel));
  const reverseDeps = new Map();

  for (const meta of fileMetas) {
    const cached = prevCache[meta.rel];
    let specs;
    if (
      cached &&
      cached.mtimeMs === meta.mtimeMs &&
      cached.size === meta.size &&
      Array.isArray(cached.specs) &&
      !codeTextCache.has(meta.rel)
    ) {
      specs = cached.specs;
    } else {
      const src = codeTextCache.get(meta.rel) ?? readFileSync(meta.full, "utf8");
      specs = extractRelativeImportSpecs(src);
      cacheDirty = true;
    }
    nextCache[meta.rel] = { mtimeMs: meta.mtimeMs, size: meta.size, specs };

    for (const edge of specs) {
      const dep = resolveRelativeModule(meta.rel, edge.spec, knownCodeSet);
      if (!dep) continue;
      if (!fullClosure && edge.typeOnly && !dep.startsWith("src/contracts/")) {
        continue;
      }
      let importers = reverseDeps.get(dep);
      if (!importers) {
        importers = new Set();
        reverseDeps.set(dep, importers);
      }
      importers.add(meta.rel);
    }
  }
  codeTextCache.clear();
  if (cacheDirty) {
    saveImportGraphCache(nextCache);
  }

  const planeOf = (rel) => (rel.startsWith("src/") ? rel.split("/")[1] : "scripts");
  const isBarrel = (rel) => /(?:^|\/)index\.(?:[cm]?[jt]sx?)$/.test(rel);
  const targetPlanes = new Set(targets.map(planeOf));

  // 0-1 BFS so barrel re-exports (index.ts) add 0 hop distance
  const distByNode = new Map();
  const deque = [];
  for (const t of targets) {
    distByNode.set(t, 0);
    deque.push(t);
  }
  while (deque.length > 0) {
    const cur = deque.shift();
    const curDist = distByNode.get(cur);
    for (const importer of reverseDeps.get(cur) ?? []) {
      const step = isBarrel(importer) ? 0 : 1;
      const candDist = curDist + step;
      const prev = distByNode.get(importer);
      if (prev === undefined || candDist < prev) {
        distByNode.set(importer, candDist);
        if (step === 0) deque.unshift(importer);
        else deque.push(importer);
      }
    }
  }

  const affected = [];
  for (const [rel, dist] of distByNode.entries()) {
    if (!VITEST_TEST_RE.test(rel)) continue;
    if (!fullClosure) {
      if (FORMAL_TEST_RE.test(rel) && dist > 0) continue;
      const samePlane = targetPlanes.has(planeOf(rel));
      if (!samePlane && dist > 2) continue;
    }
    affected.push(rel);
  }
  return affected.sort();
}

function classifyPlan(files) {
  const isCode = (f) =>
    CODE_OR_TEST_RE.test(f) && !f.startsWith("dist/") && !/\.d\.[cm]?ts$/.test(f);
  const fullReason =
    files.find((f) => FULL_SUITE_RE.test(f)) ??
    files.find((f) => isCode(f) && !existsSync(path.join(ROOT, f)));
  return { fullReason, targets: files.filter((f) => isCode(f) && existsSync(path.join(ROOT, f))) };
}

const initial = existsSync(path.join(ROOT, ".git"))
  ? collectGitChangedFiles(baseArg)
  : collectCowSandboxChangedFiles();
let { label, files: changed } = initial;
let plan = classifyPlan(changed);

if (!plan.fullReason && plan.targets.length === 0 && initial.fallback) {
  const fb = initial.fallback();
  const fbPlan = classifyPlan(fb.files);
  if (fbPlan.fullReason || fbPlan.targets.length > 0) {
    ({ label, files: changed } = fb);
    plan = fbPlan;
  }
}

console.log(`[test:changed] 基准：${label}，检测到 ${changed.length} 个改动文件`);
for (const f of changed.slice(0, 20)) console.log(`  - ${f}`);
if (changed.length > 20) console.log(`  ... 其余 ${changed.length - 20} 个文件已省略`);

if (plan.fullReason) {
  console.log(`[test:changed] 触发全量 Vitest（原因：${plan.fullReason}）`);
  if (dry) process.exit(0);
  const res = spawnSync(process.execPath, [RUN_VITEST_FULL], { cwd: ROOT, stdio: "inherit" });
  process.exit(res.status ?? 1);
}
if (plan.targets.length === 0) {
  console.log("[test:changed] 未检测到受影响的代码或测试文件，跳过执行。");
  process.exit(0);
}

const affectedTests = resolveAffectedVitestFiles(plan.targets, { fullClosure: Boolean(baseArg) });
if (affectedTests.length === 0) {
  console.log("[test:changed] 模块导入图未命中受影响的 Vitest 测试文件，跳过执行。");
  process.exit(0);
}
console.log(
  `[test:changed] 模块图命中 ${affectedTests.length} 个测试文件（源自 ${plan.targets.length} 个改动模块）`,
);
for (const tf of affectedTests.slice(0, 12)) console.log(`  * ${tf}`);
if (dry) process.exit(0);

const hasUnit = affectedTests.some((tf) => !ISOLATED_TEST_RE.test(tf));
const hasIsolated = affectedTests.some((tf) => ISOLATED_TEST_RE.test(tf));
const hasHeavySuite = affectedTests.some(
  (tf) => FORMAL_TEST_RE.test(tf) || tf.startsWith("scripts/verify/"),
);
const projectFilter =
  hasUnit && !hasIsolated ? ["unit"] : hasIsolated && !hasUnit ? ["isolated"] : undefined;

const { startVitest } = await vitestNodePromise;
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
process.exit(failed ? 1 : 0);

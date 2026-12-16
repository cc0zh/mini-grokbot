import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_CLI = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
const RUN_VITEST_FULL = path.join(ROOT, "scripts", "run-vitest.mjs");
const FULL_SUITE_RE = /^(?:package\.json|pnpm-lock\.yaml|tsconfig[^/]*\.json|vitest\.config\.ts)$/;
const CODE_OR_TEST_RE = /\.(?:[cm]?[jt]sx?)$/;
const IGNORED = new Set([".desk", ".git", "node_modules", ".venv", ".mgb-tmp", ".scratch", "dist"]);

const toPosixList = (raw) =>
  raw
    .split(/\r?\n/)
    .map((line) => line.trim().replaceAll("\\", "/"))
    .filter(Boolean);

const git = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const sha256File = (absPath) => createHash("sha256").update(readFileSync(absPath)).digest("hex");

function scanSandboxFiles(rootDir) {
  const files = new Map();
  const walk = (dirAbs, prefix) => {
    for (const dirent of readdirSync(dirAbs, { withFileTypes: true })) {
      if (dirent.isSymbolicLink()) continue;
      const name = dirent.name;
      if (IGNORED.has(name) || name.endsWith(".traces")) continue;
      const full = path.join(dirAbs, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = statSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile() && !/\.sqlite(?:-wal|-shm|-journal)?$/i.test(name) && name !== ".env") {
        files.set(rel, { abs: full, size: st.size });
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
    if (!base || base.size !== cur.size || sha256File(cur.abs) !== base.sha256) changed.add(rel);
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
      baseManifest[rel] = { size: info.size, sha256: sha256File(info.abs) };
    }
    return {
      label: "cow_isolated (linked workspace origin)",
      files: diffAgainstBaselineManifest(baseManifest),
      fallback: null,
    };
  }
  return { label: "cow_isolated (full fallback)", files: ["vitest.config.ts"], fallback: null };
}

function collectGitChangedFiles(baseArg) {
  const untracked = toPosixList(git("ls-files", "--others", "--exclude-standard"));
  if (baseArg) {
    const sha = git("merge-base", "HEAD", baseArg);
    const diff = toPosixList(git("diff", "--name-only", "--no-renames", sha));
    return {
      label: `${baseArg} (merge-base ${sha.slice(0, 9)})`,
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
  const wtDiff = toPosixList(git("diff", "--name-only", "--no-renames", "HEAD"));
  const wtFiles = [...new Set([...wtDiff, ...untracked])].sort();
  if (wtFiles.length > 0) {
    return {
      label: "working tree vs HEAD",
      files: wtFiles,
      fallback: () => resolveBranchFallback(wtFiles),
    };
  }
  return { ...resolveBranchFallback(), fallback: null };
}

function classifyPlan(files) {
  const isCode = (f) => CODE_OR_TEST_RE.test(f) && !f.startsWith("dist/");
  const fullReason =
    files.find((f) => FULL_SUITE_RE.test(f)) ??
    files.find((f) => isCode(f) && !existsSync(path.join(ROOT, f)));
  return { fullReason, targets: files.filter((f) => isCode(f) && existsSync(path.join(ROOT, f))) };
}

const rawArgv = process.argv.slice(2);
const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
const dry = argv.includes("--dry");
const baseIdx = argv.indexOf("--base");
const baseArg = baseIdx >= 0 ? argv[baseIdx + 1] : undefined;
if (baseIdx >= 0 && (!baseArg || baseArg.startsWith("-"))) {
  console.error("[test:changed] Missing git ref after --base");
  process.exit(1);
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
console.log(`[test:changed] Vitest 模块图增量定位（${plan.targets.length} 个目标文件）`);
if (dry) process.exit(0);
const res = spawnSync(
  process.execPath,
  [VITEST_CLI, "related", "--run", "--passWithNoTests", "--root", ROOT, ...plan.targets],
  { cwd: ROOT, stdio: "inherit" },
);
process.exit(res.status ?? 1);

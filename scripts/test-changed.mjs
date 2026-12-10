import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CASES_DIR = path.join(ROOT, "scripts", "verify", "cases");
const PBT_DIR = path.join(ROOT, "scripts", "verify", "pbt");

const FULL_BUILD_TRIGGERS = [
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^tsconfig[^/]*\.json$/,
  /^vite\.config\./,
  /^src\/web\/index\.html$/,
  /^(?:LICENSE|NOTICE)$/,
];

const FULL_TEST_TRIGGERS = [
  ...FULL_BUILD_TRIGGERS,
  /^scripts\/verify-desk\.mjs$/,
  /^scripts\/verify-pbt\.mjs$/,
  /^scripts\/verify\/pbt-harness\.mjs$/,
  /^scripts\/verify\/ensure-build\.mjs$/,
];

const listSuiteNames = (dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => name.slice(0, -4))
    .sort();

const git = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function collectChangedFiles(baseArg) {
  const toPosixList = (raw) =>
    raw
      .split(/\r?\n/)
      .map((line) => line.trim().replaceAll("\\", "/"))
      .filter(Boolean);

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

  const resolveBranchFallback = (extraFiles = []) => {
    for (const candidate of ["origin/main", "main", "HEAD~1"]) {
      try {
        const sha =
          candidate === "HEAD~1"
            ? git("rev-parse", "HEAD~1")
            : git("merge-base", "HEAD", candidate);
        const diff = toPosixList(git("diff", "--name-only", "--no-renames", sha));
        return {
          label:
            extraFiles.length > 0
              ? `${candidate} (${sha.slice(0, 9)}) + working tree`
              : `${candidate} (${sha.slice(0, 9)})`,
          files: [...new Set([...diff, ...extraFiles])].sort(),
        };
      } catch {
        // try next candidate
      }
    }
    return { label: "HEAD", files: [...extraFiles] };
  };

  // Prefer uncommitted working-tree changes so feature branches stay fast during active iteration;
  // fall back to branch diff if working tree only has non-test edits (e.g. docs) over code commits.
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

function addSelections(map, names, reason, validSet) {
  for (const name of names) {
    if (!validSet.has(name)) continue;
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(reason);
  }
}

function mapChangedFile(file, pbtMap, caseMap, allPbtSet, allCaseSet) {
  const pbtMatch = /^scripts\/verify\/pbt\/([^/]+)\.mjs$/.exec(file);
  if (pbtMatch) {
    addSelections(pbtMap, [pbtMatch[1]], "PBT 文件本身改动", allPbtSet);
    return;
  }
  const caseMatch = /^scripts\/verify\/cases\/([^/]+)\.mjs$/.exec(file);
  if (caseMatch) {
    addSelections(caseMap, [caseMatch[1]], "用例文件本身改动", allCaseSet);
    return;
  }
  if (file === "scripts/verify/openai-fixture.mjs") {
    addSelections(
      caseMap,
      [
        "context-telemetry",
        "live-openai-compat",
        "kernel-steer-and-handoff",
        "secretary-coworker-empirical",
      ],
      `改动 ${file}`,
      allCaseSet,
    );
    return;
  }
  if (file === "scripts/verify/server-process.mjs") {
    addSelections(
      caseMap,
      [
        "daily-crud",
        "digest-lease-preemption",
        "event-retention",
        "live-config",
        "live-openai-compat",
        "schedule-runner",
        "schema-version",
        "server-static",
      ],
      `改动 ${file}`,
      allCaseSet,
    );
    return;
  }

  if (file.startsWith("src/contracts/")) {
    addSelections(pbtMap, [...allPbtSet], `改动 ${file}`, allPbtSet);
    addSelections(
      caseMap,
      [
        "daily-crud",
        "kernel-steer-and-handoff",
        "secretary-coworker-empirical",
        "stage-closure-and-rewind",
        "context-telemetry",
      ],
      `改动 ${file}`,
      allCaseSet,
    );
    if (/memory/.test(file)) {
      addSelections(caseMap, ["dual-layer-memory"], `改动 ${file}`, allCaseSet);
    }
    if (/workspace/.test(file)) {
      addSelections(
        caseMap,
        ["workspace-core-workflow", "workspace-and-escalation"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    return;
  }

  if (file.startsWith("src/governance/")) {
    addSelections(
      pbtMap,
      ["kernel-lifecycle-invariants", "isolation-and-memory-invariants", "stateful-dst-simulation"],
      `改动 ${file}`,
      allPbtSet,
    );
    addSelections(
      caseMap,
      ["kernel-steer-and-handoff", "secretary-coworker-empirical", "digest-lease-preemption"],
      `改动 ${file}`,
      allCaseSet,
    );
    return;
  }

  if (file.startsWith("src/state/")) {
    if (/memory/.test(file)) {
      addSelections(pbtMap, ["isolation-and-memory-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["dual-layer-memory"], `改动 ${file}`, allCaseSet);
    } else if (/checkpoint|workspace|stage-loop/.test(file)) {
      addSelections(pbtMap, ["rewind-and-workspace-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(
        caseMap,
        ["stage-closure-and-rewind", "workspace-core-workflow", "workspace-and-escalation"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else {
      addSelections(
        pbtMap,
        ["kernel-lifecycle-invariants", "stateful-dst-simulation"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["schema-version", "daily-crud", "event-retention", "kernel-steer-and-handoff"],
        `改动 ${file}`,
        allCaseSet,
      );
      if (/topic-store|desk-store|db/.test(file)) {
        addSelections(caseMap, ["schedule-runner"], `改动 ${file}`, allCaseSet);
      }
    }
    return;
  }

  if (file.startsWith("src/runtime/")) {
    if (/context-telemetry|token-estimate|prompt|desk-context/.test(file)) {
      addSelections(pbtMap, ["sse-and-context-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["context-telemetry", "token-estimate"], `改动 ${file}`, allCaseSet);
    } else if (/memory-tools/.test(file)) {
      addSelections(pbtMap, ["isolation-and-memory-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(
        caseMap,
        ["dual-layer-memory", "secretary-coworker-empirical"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/project-tools|project-exec/.test(file)) {
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "rewind-and-workspace-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["workspace-core-workflow", "workspace-and-escalation"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/web-capabilities/.test(file)) {
      addSelections(caseMap, ["web-fallback"], `改动 ${file}`, allCaseSet);
    } else if (/model-config/.test(file)) {
      addSelections(caseMap, ["live-config", "live-openai-compat"], `改动 ${file}`, allCaseSet);
    } else {
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "sse-and-context-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["secretary-coworker-empirical", "workspace-and-escalation", "live-openai-compat"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    return;
  }

  if (file.startsWith("src/orchestration/")) {
    if (/schedule-runner/.test(file)) {
      addSelections(caseMap, ["schedule-runner"], `改动 ${file}`, allCaseSet);
    } else if (/checkpoint/.test(file)) {
      addSelections(pbtMap, ["rewind-and-workspace-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["stage-closure-and-rewind"], `改动 ${file}`, allCaseSet);
    } else if (/memory-operations/.test(file)) {
      addSelections(pbtMap, ["isolation-and-memory-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["dual-layer-memory"], `改动 ${file}`, allCaseSet);
    } else if (/project-operations/.test(file)) {
      addSelections(caseMap, ["workspace-core-workflow", "daily-crud"], `改动 ${file}`, allCaseSet);
    } else {
      addSelections(
        pbtMap,
        ["kernel-lifecycle-invariants", "stateful-dst-simulation"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["kernel-steer-and-handoff", "digest-lease-preemption", "secretary-coworker-empirical"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    return;
  }

  if (file.startsWith("src/transport/")) {
    addSelections(pbtMap, ["sse-and-context-invariants"], `改动 ${file}`, allPbtSet);
    addSelections(
      caseMap,
      [
        "auth-entry",
        "server-static",
        "daily-crud",
        "event-retention",
        "live-openai-compat",
        "schedule-runner",
      ],
      `改动 ${file}`,
      allCaseSet,
    );
    return;
  }

  if (file.startsWith("src/web/")) {
    addSelections(pbtMap, ["web-projection-parsers"], `改动 ${file}`, allPbtSet);
    addSelections(caseMap, ["server-static", "auth-entry"], `改动 ${file}`, allCaseSet);
  }
}

function runCmd(cmd, args) {
  const res =
    process.platform === "win32"
      ? spawnSync(`${cmd} ${args.join(" ")}`, { cwd: ROOT, stdio: "inherit", shell: true })
      : spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  return res.status ?? 1;
}

function runNode(scriptRel, extraArgs = []) {
  const res = spawnSync(process.execPath, [path.join(ROOT, scriptRel), ...extraArgs], {
    cwd: ROOT,
    stdio: "inherit",
  });
  return res.status ?? 1;
}

function selectSuites(files, allPbt, allCases, allPbtSet, allCaseSet) {
  const pbtMap = new Map();
  const caseMap = new Map();
  const fullTestTrigger = files.find((file) => FULL_TEST_TRIGGERS.some((re) => re.test(file)));
  if (fullTestTrigger) {
    addSelections(pbtMap, allPbt, `全局配置/测试基建改动（${fullTestTrigger}）`, allPbtSet);
    addSelections(caseMap, allCases, `全局配置/测试基建改动（${fullTestTrigger}）`, allCaseSet);
  } else {
    for (const file of files) {
      mapChangedFile(file, pbtMap, caseMap, allPbtSet, allCaseSet);
    }
  }
  return { pbtMap, caseMap };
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

const allPbt = listSuiteNames(PBT_DIR);
const allCases = listSuiteNames(CASES_DIR);
const allPbtSet = new Set(allPbt);
const allCaseSet = new Set(allCases);

const initial = collectChangedFiles(baseArg);
let { label, files: changed } = initial;
let { pbtMap, caseMap } = selectSuites(changed, allPbt, allCases, allPbtSet, allCaseSet);

if (pbtMap.size === 0 && caseMap.size === 0 && initial.fallback) {
  const fb = initial.fallback();
  const fbSuites = selectSuites(fb.files, allPbt, allCases, allPbtSet, allCaseSet);
  if (fbSuites.pbtMap.size > 0 || fbSuites.caseMap.size > 0) {
    label = fb.label;
    changed = fb.files;
    pbtMap = fbSuites.pbtMap;
    caseMap = fbSuites.caseMap;
  }
}

console.log(`[test:changed] 基准：${label}，检测到 ${changed.length} 个改动文件`);
for (const file of changed.slice(0, 20)) console.log(`  - ${file}`);
if (changed.length > 20) console.log(`  ... 其余 ${changed.length - 20} 个文件已省略`);

const selectedPbt = [...pbtMap.keys()].sort();
const selectedCases = [...caseMap.keys()].sort();
const webUiBuilt = existsSync(path.join(ROOT, "dist", "web-ui", "index.html"));
const needsVite =
  changed.some(
    (file) => file.startsWith("src/web/") || FULL_BUILD_TRIGGERS.some((re) => re.test(file)),
  ) ||
  (selectedCases.includes("server-static") && !webUiBuilt);

if (selectedPbt.length === 0 && selectedCases.length === 0) {
  console.log("[test:changed] 未命中受影响的 PBT 或黑盒用例，跳过编译与执行。");
  process.exit(0);
}

console.log(
  `[test:changed] 构建策略：${needsVite ? "pnpm run build (tsc + vite build)" : "tsc (跳过 vite build)"}`,
);
if (selectedPbt.length > 0) {
  console.log(`[test:changed] 将运行 ${selectedPbt.length}/${allPbt.length} 个 PBT：`);
  for (const name of selectedPbt) {
    console.log(`  - pbt/${name}  ← ${[...pbtMap.get(name)].slice(0, 2).join("；")}`);
  }
}
if (selectedCases.length > 0) {
  console.log(`[test:changed] 将运行 ${selectedCases.length}/${allCases.length} 个黑盒用例：`);
  for (const name of selectedCases) {
    console.log(`  - cases/${name}  ← ${[...caseMap.get(name)].slice(0, 2).join("；")}`);
  }
}

if (dry) {
  console.log("[test:changed] --dry 模式，仅预览不执行。");
  process.exit(0);
}

const buildStatus = needsVite
  ? runCmd("pnpm", ["run", "build"])
  : runCmd("pnpm", ["run", "build:server"]);
if (buildStatus !== 0) process.exit(buildStatus);

for (const name of selectedPbt) {
  const status = runNode("scripts/verify-pbt.mjs", ["--case", name]);
  if (status !== 0) process.exit(status);
}
for (const name of selectedCases) {
  const status = runNode("scripts/verify-desk.mjs", ["--case", name]);
  if (status !== 0) process.exit(status);
}

console.log(
  `[test:changed] GREEN — ${selectedPbt.length} PBT + ${selectedCases.length} case(s) passed`,
);

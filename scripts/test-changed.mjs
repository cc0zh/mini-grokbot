import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const CASES_DIR = path.join(ROOT, "scripts", "verify", "cases");
const PBT_DIR = path.join(ROOT, "scripts", "verify", "pbt");
const FORMAL_DIR = path.join(ROOT, "scripts", "verify", "formal");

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
  /^scripts\/verify-formal\.mjs$/,
  /^scripts\/verify\/parallel-pool\.mjs$/,
  /^scripts\/verify\/pbt-harness\.mjs$/,
  /^scripts\/verify\/ensure-build\.mjs$/,
];

const listSuiteNames = (dir, suffix = ".mjs") =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(suffix))
        .map((name) => name.slice(0, -suffix.length))
        .sort()
    : [];

function walkSrcCodeFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkSrcCodeFiles(full, out);
    } else if (/\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) {
      out.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  }
  return out.sort();
}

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

function mapChangedFile(file, pbtMap, caseMap, formalMap, allPbtSet, allCaseSet, allFormalSet) {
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
  const formalMatch = /^scripts\/verify\/formal\/([^/]+)\.formal\.ts$/.exec(file);
  if (formalMatch) {
    addSelections(formalMap, [formalMatch[1]], "形式化验证文件本身改动", allFormalSet);
    return;
  }
  if (
    file === "scripts/verify/trace-replay-engine.mjs" ||
    file.startsWith("scripts/verify/traces/") ||
    file === "scripts/replay-trace.mjs"
  ) {
    addSelections(caseMap, ["trace-replay"], `改动 ${file}`, allCaseSet);
    return;
  }
  if (file === "scripts/verify/fixtures/memory-v0-benchmark.json") {
    addSelections(
      caseMap,
      ["memory-v0-read-benchmark", "memory-v0-compaction-benchmark"],
      `改动 ${file}`,
      allCaseSet,
    );
    return;
  }
  if (file === "scripts/verify/openai-fixture.mjs") {
    addSelections(
      caseMap,
      [
        "context-telemetry",
        "coworker-subagent-and-rewind",
        "live-openai-compat",
        "kernel-steer-and-handoff",
        "secretary-coworker-empirical",
        "snapshot-isolation-and-merge",
        "workflow-arena-and-tdd",
        "workflow-predecessor-seeding",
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
    addSelections(formalMap, [...allFormalSet], `改动 ${file}`, allFormalSet);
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
      addSelections(
        caseMap,
        [
          "dual-layer-memory",
          "memory-v0-read-benchmark",
          "memory-v0-compaction-benchmark",
          "snapshot-isolation-and-merge",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    if (/workspace/.test(file)) {
      addSelections(
        caseMap,
        ["workspace-core-workflow", "workspace-and-escalation", "snapshot-isolation-and-merge"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    if (/workflow/.test(file)) {
      addSelections(
        caseMap,
        ["workflow-arena-and-tdd", "workflow-predecessor-seeding", "snapshot-isolation-and-merge"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    if (/receipt/.test(file)) {
      addSelections(
        caseMap,
        ["receipt-and-ask-relay", "coworker-subagent-and-rewind"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    if (/trace/.test(file)) {
      addSelections(caseMap, ["trace-replay"], `改动 ${file}`, allCaseSet);
    }
    if (/skill/.test(file)) {
      addSelections(
        caseMap,
        ["skill-v0-benchmark", "todo-and-slash-skills"],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    if (/attachment/.test(file)) {
      addSelections(caseMap, ["multimodal-image-loop"], `改动 ${file}`, allCaseSet);
    }
    if (/tool-catalog|domain|ports|http|index/.test(file)) {
      addSelections(
        caseMap,
        [
          "budget-overflow-continuation",
          "coworker-subagent-and-rewind",
          "dual-layer-memory",
          "empirical-settlement-and-seeding",
          "receipt-and-ask-relay",
          "skill-v0-benchmark",
          "snapshot-isolation-and-merge",
          "todo-and-slash-skills",
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "workspace-and-escalation",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    return;
  }

  if (file.startsWith("src/governance/")) {
    if (/ask-relay/.test(file)) {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        ["kernel-lifecycle-invariants", "subagent-attenuation-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "kernel-steer-and-handoff",
          "workflow-predecessor-seeding",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/snapshot/.test(file)) {
      addSelections(
        pbtMap,
        [
          "fractal-snapshot-invariants",
          "settlement-lease-and-seeding-invariants",
          "subagent-attenuation-invariants",
          "isolation-and-memory-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "snapshot-isolation-and-merge",
          "coworker-subagent-and-rewind",
          "empirical-settlement-and-seeding",
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/workflow/.test(file)) {
      addSelections(
        pbtMap,
        [
          "workflow-dag-invariants",
          "fractal-snapshot-invariants",
          "settlement-lease-and-seeding-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "snapshot-isolation-and-merge",
          "empirical-settlement-and-seeding",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/memory-policy|memory-compaction-policy|memory-sanitization/.test(file)) {
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "fractal-snapshot-invariants", "skill-v0-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "dual-layer-memory",
          "memory-v0-read-benchmark",
          "memory-v0-compaction-benchmark",
          "skill-v0-benchmark",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/image-policy/.test(file)) {
      addSelections(pbtMap, ["multimodal-image-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["multimodal-image-loop"], `改动 ${file}`, allCaseSet);
    } else if (/skill|todo/.test(file)) {
      addSelections(
        pbtMap,
        ["skill-v0-invariants", "todo-and-slash-skills-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["skill-v0-benchmark", "todo-and-slash-skills"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/settlement-policy|verification-outcome/.test(file)) {
      addSelections(formalMap, ["verification-and-compaction"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        ["settlement-lease-and-seeding-invariants", "kernel-lifecycle-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["empirical-settlement-and-seeding", "secretary-coworker-empirical"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/tool-gate|capabilities|exec-argv|execution-policies/.test(file)) {
      addSelections(
        pbtMap,
        [
          "isolation-and-memory-invariants",
          "settlement-lease-and-seeding-invariants",
          "subagent-attenuation-invariants",
          "fractal-snapshot-invariants",
          "stage7-stream-resilience-and-seeding",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "secretary-coworker-empirical",
          "coworker-subagent-and-rewind",
          "snapshot-isolation-and-merge",
          "workspace-and-escalation",
          "budget-overflow-continuation",
          "stage6-two-stage-handoff",
          "empirical-settlement-and-seeding",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/content-policies/.test(file)) {
      addSelections(
        pbtMap,
        [
          "sse-and-context-invariants",
          "isolation-and-memory-invariants",
          "runtime-hardening-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "context-telemetry",
          "token-estimate",
          "receipt-and-ask-relay",
          "budget-overflow-continuation",
          "magpie-runtime-hardening",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else {
      addSelections(
        formalMap,
        ["ask-relay", "verification-and-compaction"],
        `改动 ${file}`,
        allFormalSet,
      );
      addSelections(
        pbtMap,
        [
          "kernel-lifecycle-invariants",
          "isolation-and-memory-invariants",
          "settlement-lease-and-seeding-invariants",
          "stateful-dst-simulation",
          "subagent-attenuation-invariants",
          "runtime-hardening-invariants",
          "stage7-stream-resilience-and-seeding",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "kernel-steer-and-handoff",
          "secretary-coworker-empirical",
          "digest-lease-preemption",
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "budget-overflow-continuation",
          "empirical-settlement-and-seeding",
          "magpie-runtime-hardening",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    return;
  }

  if (file.startsWith("src/state/")) {
    if (/memory/.test(file)) {
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "fractal-snapshot-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "dual-layer-memory",
          "memory-v0-read-benchmark",
          "memory-v0-compaction-benchmark",
          "snapshot-isolation-and-merge",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/snapshot/.test(file)) {
      addSelections(
        pbtMap,
        [
          "fractal-snapshot-invariants",
          "workflow-dag-invariants",
          "subagent-attenuation-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "snapshot-isolation-and-merge",
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "coworker-subagent-and-rewind",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/workflow/.test(file)) {
      addSelections(
        pbtMap,
        ["workflow-dag-invariants", "fractal-snapshot-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["workflow-arena-and-tdd", "workflow-predecessor-seeding"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/receipt|mailbox/.test(file)) {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        [
          "kernel-lifecycle-invariants",
          "worker-lifecycle-invariants",
          "settlement-lease-and-seeding-invariants",
          "subagent-attenuation-invariants",
          "stage6-scout-handoff-and-cow-mounts",
          "stage7-stream-resilience-and-seeding",
          "web-fetch-safety",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "kernel-steer-and-handoff",
          "empirical-settlement-and-seeding",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/attachment-cas/.test(file)) {
      addSelections(pbtMap, ["multimodal-image-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["multimodal-image-loop"], `改动 ${file}`, allCaseSet);
    } else if (/trace/.test(file)) {
      addSelections(caseMap, ["trace-replay"], `改动 ${file}`, allCaseSet);
    } else if (/checkpoint|workspace|stage-loop/.test(file)) {
      addSelections(
        pbtMap,
        [
          "rewind-and-workspace-invariants",
          "fractal-snapshot-invariants",
          "gitignore-and-fork-invariants",
          "stage6-scout-handoff-and-cow-mounts",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "stage-closure-and-rewind",
          "workspace-core-workflow",
          "workspace-and-escalation",
          "coworker-subagent-and-rewind",
          "checkpoint-fork-and-gitignore",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        [
          "kernel-lifecycle-invariants",
          "stateful-dst-simulation",
          "fractal-snapshot-invariants",
          "workflow-dag-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "schema-version",
          "daily-crud",
          "event-retention",
          "kernel-steer-and-handoff",
          "snapshot-isolation-and-merge",
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "receipt-and-ask-relay",
          "trace-replay",
        ],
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
    if (/schedule-external-probe|schedule-probe-http/.test(file)) {
      addSelections(pbtMap, ["schedule-probe-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["schedule-runner"], `改动 ${file}`, allCaseSet);
    } else if (/context-telemetry|token-estimate|prompt|desk-context|desk-formatters/.test(file)) {
      addSelections(
        pbtMap,
        ["sse-and-context-invariants", "stage7-stream-resilience-and-seeding"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "context-telemetry",
          "token-estimate",
          "receipt-and-ask-relay",
          "dual-layer-memory",
          "empirical-settlement-and-seeding",
          "skill-v0-benchmark",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/image-policy/.test(file)) {
      addSelections(pbtMap, ["multimodal-image-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["multimodal-image-loop"], `改动 ${file}`, allCaseSet);
    } else if (/skill|todo/.test(file)) {
      addSelections(
        pbtMap,
        ["skill-v0-invariants", "todo-and-slash-skills-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["skill-v0-benchmark", "todo-and-slash-skills"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/receipt-tools/.test(file)) {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        ["subagent-attenuation-invariants", "stage6-scout-handoff-and-cow-mounts"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["receipt-and-ask-relay", "coworker-subagent-and-rewind"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/subagent-tools/.test(file)) {
      addSelections(
        pbtMap,
        ["subagent-attenuation-invariants", "fractal-snapshot-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["coworker-subagent-and-rewind", "snapshot-isolation-and-merge"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/trace-tap/.test(file)) {
      addSelections(pbtMap, ["stage7-stream-resilience-and-seeding"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["trace-replay"], `改动 ${file}`, allCaseSet);
    } else if (/memory-tools/.test(file)) {
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "fractal-snapshot-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "dual-layer-memory",
          "memory-v0-read-benchmark",
          "secretary-coworker-empirical",
          "snapshot-isolation-and-merge",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/project-tools|project-exec/.test(file)) {
      addSelections(
        pbtMap,
        [
          "isolation-and-memory-invariants",
          "rewind-and-workspace-invariants",
          "fractal-snapshot-invariants",
          "skill-v0-invariants",
          "stage6-scout-handoff-and-cow-mounts",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "workspace-core-workflow",
          "workspace-and-escalation",
          "snapshot-isolation-and-merge",
          "receipt-and-ask-relay",
          "budget-overflow-continuation",
          "skill-v0-benchmark",
          "stage6-two-stage-handoff",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/secretary-tools/.test(file)) {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "workflow-dag-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "secretary-coworker-empirical",
          "receipt-and-ask-relay",
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "dual-layer-memory",
          "workspace-and-escalation",
          "empirical-settlement-and-seeding",
          "skill-v0-benchmark",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/web-capabilities|web-content-extractors|web-fetch-guard/.test(file)) {
      addSelections(
        pbtMap,
        ["web-fetch-safety", "rewind-and-workspace-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(caseMap, ["web-fallback"], `改动 ${file}`, allCaseSet);
    } else if (/model-config/.test(file)) {
      addSelections(
        pbtMap,
        ["multimodal-image-invariants", "runtime-hardening-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["live-config", "live-openai-compat", "multimodal-image-loop", "magpie-runtime-hardening"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        [
          "isolation-and-memory-invariants",
          "settlement-lease-and-seeding-invariants",
          "sse-and-context-invariants",
          "subagent-attenuation-invariants",
          "skill-v0-invariants",
          "runtime-hardening-invariants",
          "stage7-stream-resilience-and-seeding",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "secretary-coworker-empirical",
          "workspace-and-escalation",
          "dual-layer-memory",
          "empirical-settlement-and-seeding",
          "live-openai-compat",
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "skill-v0-benchmark",
          "trace-replay",
          "magpie-runtime-hardening",
        ],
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
      addSelections(
        pbtMap,
        [
          "rewind-and-workspace-invariants",
          "subagent-attenuation-invariants",
          "gitignore-and-fork-invariants",
          "worker-lifecycle-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "stage-closure-and-rewind",
          "coworker-subagent-and-rewind",
          "checkpoint-fork-and-gitignore",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/memory-operations|memory-compaction-runner/.test(file)) {
      addSelections(
        pbtMap,
        ["isolation-and-memory-invariants", "fractal-snapshot-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "dual-layer-memory",
          "memory-v0-read-benchmark",
          "memory-v0-compaction-benchmark",
          "snapshot-isolation-and-merge",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/project-operations/.test(file)) {
      addSelections(
        pbtMap,
        ["fractal-snapshot-invariants", "rewind-and-workspace-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["workspace-core-workflow", "daily-crud", "snapshot-isolation-and-merge"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/snapshot-operations/.test(file)) {
      addSelections(
        pbtMap,
        [
          "fractal-snapshot-invariants",
          "subagent-attenuation-invariants",
          "workflow-dag-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["snapshot-isolation-and-merge", "coworker-subagent-and-rewind", "workflow-arena-and-tdd"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/image-policy/.test(file)) {
      addSelections(pbtMap, ["multimodal-image-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["multimodal-image-loop"], `改动 ${file}`, allCaseSet);
    } else if (/skill|todo/.test(file)) {
      addSelections(
        pbtMap,
        ["skill-v0-invariants", "todo-and-slash-skills-invariants"],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        ["skill-v0-benchmark", "todo-and-slash-skills"],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/workflow-runner|workflow-settlement/.test(file)) {
      addSelections(
        pbtMap,
        [
          "workflow-dag-invariants",
          "fractal-snapshot-invariants",
          "settlement-lease-and-seeding-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "snapshot-isolation-and-merge",
          "empirical-settlement-and-seeding",
          "skill-v0-benchmark",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/subagent-operations|subagent-settlement|scout-handoff/.test(file)) {
      addSelections(
        pbtMap,
        [
          "settlement-lease-and-seeding-invariants",
          "subagent-attenuation-invariants",
          "fractal-snapshot-invariants",
          "stage6-scout-handoff-and-cow-mounts",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "coworker-subagent-and-rewind",
          "empirical-settlement-and-seeding",
          "snapshot-isolation-and-merge",
          "stage6-two-stage-handoff",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/worker-lifecycle|desk-actions|startup-recovery|task-watchdog/.test(file)) {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        [
          "worker-lifecycle-invariants",
          "kernel-lifecycle-invariants",
          "subagent-attenuation-invariants",
          "fractal-snapshot-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "checkpoint-fork-and-gitignore",
          "stage-closure-and-rewind",
          "secretary-coworker-empirical",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/receipt-and-ask-ops|attention-resolution|session-mailbox/.test(file)) {
      addSelections(formalMap, ["ask-relay"], `改动 ${file}`, allFormalSet);
      addSelections(
        pbtMap,
        [
          "kernel-lifecycle-invariants",
          "worker-lifecycle-invariants",
          "subagent-attenuation-invariants",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "kernel-steer-and-handoff",
          "workflow-predecessor-seeding",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    } else if (/turn-trace-recorder/.test(file)) {
      addSelections(caseMap, ["trace-replay"], `改动 ${file}`, allCaseSet);
    } else if (/context-snapshot/.test(file)) {
      addSelections(pbtMap, ["sse-and-context-invariants"], `改动 ${file}`, allPbtSet);
      addSelections(caseMap, ["context-telemetry", "token-estimate"], `改动 ${file}`, allCaseSet);
    } else {
      addSelections(
        formalMap,
        ["ask-relay", "verification-and-compaction"],
        `改动 ${file}`,
        allFormalSet,
      );
      addSelections(
        pbtMap,
        [
          "isolation-and-memory-invariants",
          "kernel-lifecycle-invariants",
          "settlement-lease-and-seeding-invariants",
          "skill-v0-invariants",
          "stateful-dst-simulation",
          "subagent-attenuation-invariants",
          "workflow-dag-invariants",
          "runtime-hardening-invariants",
          "stage6-scout-handoff-and-cow-mounts",
          "stage7-stream-resilience-and-seeding",
          "web-fetch-safety",
        ],
        `改动 ${file}`,
        allPbtSet,
      );
      addSelections(
        caseMap,
        [
          "kernel-steer-and-handoff",
          "digest-lease-preemption",
          "dual-layer-memory",
          "empirical-settlement-and-seeding",
          "secretary-coworker-empirical",
          "receipt-and-ask-relay",
          "coworker-subagent-and-rewind",
          "skill-v0-benchmark",
          "workflow-arena-and-tdd",
          "workflow-predecessor-seeding",
          "workspace-and-escalation",
          "budget-overflow-continuation",
          "stage6-two-stage-handoff",
          "magpie-runtime-hardening",
        ],
        `改动 ${file}`,
        allCaseSet,
      );
    }
    return;
  }

  if (file === "src/transport/attachment-routes.ts") {
    addSelections(pbtMap, ["multimodal-image-invariants"], `改动 ${file}`, allPbtSet);
    addSelections(caseMap, ["multimodal-image-loop", "daily-crud"], `改动 ${file}`, allCaseSet);
    return;
  }

  if (file.startsWith("src/transport/")) {
    addSelections(
      pbtMap,
      ["sse-and-context-invariants", "multimodal-image-invariants"],
      `改动 ${file}`,
      allPbtSet,
    );
    addSelections(
      caseMap,
      [
        "auth-entry",
        "context-telemetry",
        "daily-crud",
        "event-retention",
        "live-openai-compat",
        "schedule-runner",
        "server-static",
        "snapshot-isolation-and-merge",
        "workflow-arena-and-tdd",
        "workflow-predecessor-seeding",
      ],
      `改动 ${file}`,
      allCaseSet,
    );
    return;
  }

  if (file.startsWith("src/web/")) {
    addSelections(formalMap, ["web-projection"], `改动 ${file}`, allFormalSet);
    addSelections(
      pbtMap,
      [
        "web-projection-parsers",
        "multimodal-image-invariants",
        "stage7-stream-resilience-and-seeding",
      ],
      `改动 ${file}`,
      allPbtSet,
    );
    addSelections(caseMap, ["server-static", "auth-entry"], `改动 ${file}`, allCaseSet);
  }
}

function runCmd(cmd, args) {
  const res =
    process.platform === "win32"
      ? spawnSync(`${cmd} ${args.join(" ")}`, {
          cwd: ROOT,
          stdio: "inherit",
          shell: true,
        })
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

function selectSuites(files, allPbt, allCases, allFormal, allPbtSet, allCaseSet, allFormalSet) {
  const pbtMap = new Map();
  const caseMap = new Map();
  const formalMap = new Map();
  const fullTestTrigger = files.find((file) => FULL_TEST_TRIGGERS.some((re) => re.test(file)));
  if (fullTestTrigger) {
    const reason = `全局配置/测试基建改动（${fullTestTrigger}）`;
    addSelections(pbtMap, allPbt, reason, allPbtSet);
    addSelections(caseMap, allCases, reason, allCaseSet);
    addSelections(formalMap, allFormal, reason, allFormalSet);
  } else {
    for (const file of files) {
      mapChangedFile(file, pbtMap, caseMap, formalMap, allPbtSet, allCaseSet, allFormalSet);
    }
  }
  return { pbtMap, caseMap, formalMap };
}

function runSelfTest(allPbt, allCases, allFormal, allPbtSet, allCaseSet, allFormalSet) {
  const srcFiles = walkSrcCodeFiles(SRC_DIR).filter(
    (rel) => !FULL_TEST_TRIGGERS.some((re) => re.test(rel)),
  );
  assert(srcFiles.length > 0, "Expected non-empty src/ code file list");

  // Validate non-contract Plane routing so src/contracts/* wildcard PBT/formal rules cannot mask unmapped suites
  const nonContractFiles = srcFiles.filter((rel) => !rel.startsWith("src/contracts/"));
  const coveredPbt = new Set();
  const coveredCases = new Set();
  const coveredFormal = new Set();

  for (const rel of srcFiles) {
    const pbtMap = new Map();
    const caseMap = new Map();
    const formalMap = new Map();
    mapChangedFile(rel, pbtMap, caseMap, formalMap, allPbtSet, allCaseSet, allFormalSet);
    const hitCount = pbtMap.size + caseMap.size + formalMap.size;
    assert(
      hitCount > 0,
      `[test:changed --self-test] src file "${rel}" mapped to 0 test suites; add a rule in scripts/test-changed.mjs`,
    );
    if (!rel.startsWith("src/contracts/")) {
      for (const k of pbtMap.keys()) coveredPbt.add(k);
      for (const k of caseMap.keys()) coveredCases.add(k);
      for (const k of formalMap.keys()) coveredFormal.add(k);
    }
  }

  const missingPbt = allPbt.filter((name) => !coveredPbt.has(name));
  const missingCases = allCases.filter((name) => !coveredCases.has(name));
  const missingFormal = allFormal.filter((name) => !coveredFormal.has(name));
  assert.deepEqual(
    missingPbt,
    [],
    `[test:changed --self-test] PBT suites unreachable from non-contract src/ edits: ${missingPbt.join(", ")}`,
  );
  assert.deepEqual(
    missingCases,
    [],
    `[test:changed --self-test] Case suites unreachable from non-contract src/ edits: ${missingCases.join(", ")}`,
  );
  assert.deepEqual(
    missingFormal,
    [],
    `[test:changed --self-test] Formal suites unreachable from non-contract src/ edits: ${missingFormal.join(", ")}`,
  );

  const expectRoute = (file, expected) => {
    const { pbtMap, caseMap, formalMap } = selectSuites(
      [file],
      allPbt,
      allCases,
      allFormal,
      allPbtSet,
      allCaseSet,
      allFormalSet,
    );
    for (const p of expected.pbt ?? []) {
      assert(pbtMap.has(p), `Expected ${file} -> pbt/${p}`);
    }
    for (const c of expected.cases ?? []) {
      assert(caseMap.has(c), `Expected ${file} -> cases/${c}`);
    }
    for (const f of expected.formal ?? []) {
      assert(formalMap.has(f), `Expected ${file} -> formal/${f}`);
    }
  };

  expectRoute("src/governance/workflow-kernel.ts", {
    pbt: ["workflow-dag-invariants", "fractal-snapshot-invariants"],
    cases: [
      "workflow-arena-and-tdd",
      "workflow-predecessor-seeding",
      "snapshot-isolation-and-merge",
    ],
  });
  expectRoute("src/state/snapshot-store.ts", {
    pbt: ["fractal-snapshot-invariants", "subagent-attenuation-invariants"],
    cases: ["snapshot-isolation-and-merge", "coworker-subagent-and-rewind"],
  });
  expectRoute("src/orchestration/subagent-operations.ts", {
    pbt: ["subagent-attenuation-invariants", "fractal-snapshot-invariants"],
    cases: ["coworker-subagent-and-rewind", "snapshot-isolation-and-merge"],
  });
  expectRoute("src/governance/ask-relay-kernel.ts", {
    formal: ["ask-relay"],
    pbt: ["kernel-lifecycle-invariants", "subagent-attenuation-invariants"],
    cases: ["receipt-and-ask-relay", "coworker-subagent-and-rewind"],
  });
  expectRoute("src/orchestration/turn-trace-recorder.ts", {
    cases: ["trace-replay"],
  });
  expectRoute("src/governance/settlement-policy.ts", {
    pbt: ["settlement-lease-and-seeding-invariants"],
    cases: ["empirical-settlement-and-seeding"],
  });
  expectRoute("src/state/receipt-read-seeding.ts", {
    pbt: ["settlement-lease-and-seeding-invariants"],
    cases: ["empirical-settlement-and-seeding"],
  });
  expectRoute("src/orchestration/empirical-settlement-ops.ts", {
    pbt: ["settlement-lease-and-seeding-invariants"],
    cases: ["empirical-settlement-and-seeding"],
  });
  expectRoute("src/orchestration/run-watchdog.ts", {
    pbt: ["settlement-lease-and-seeding-invariants"],
    cases: ["empirical-settlement-and-seeding"],
  });
  expectRoute("src/governance/memory-policy.ts", {
    pbt: ["isolation-and-memory-invariants"],
    cases: ["dual-layer-memory", "memory-v0-read-benchmark"],
  });
  expectRoute("src/state/memory-ledger.ts", {
    pbt: ["isolation-and-memory-invariants"],
    cases: ["dual-layer-memory", "memory-v0-read-benchmark", "memory-v0-compaction-benchmark"],
  });
  expectRoute("src/governance/memory-compaction-policy.ts", {
    pbt: ["isolation-and-memory-invariants"],
    cases: ["dual-layer-memory", "memory-v0-read-benchmark", "memory-v0-compaction-benchmark"],
  });
  expectRoute("src/orchestration/memory-compaction-runner.ts", {
    pbt: ["isolation-and-memory-invariants"],
    cases: ["dual-layer-memory", "memory-v0-read-benchmark", "memory-v0-compaction-benchmark"],
  });
  expectRoute("src/governance/skill-policy.ts", {
    pbt: ["skill-v0-invariants"],
    cases: ["skill-v0-benchmark"],
  });
  expectRoute("src/runtime/skill-loader.ts", {
    pbt: ["skill-v0-invariants"],
    cases: ["skill-v0-benchmark"],
  });
  expectRoute("src/runtime/skill-tools.ts", {
    pbt: ["skill-v0-invariants"],
    cases: ["skill-v0-benchmark"],
  });
  expectRoute("src/orchestration/skill-sessions.ts", {
    pbt: ["skill-v0-invariants"],
    cases: ["skill-v0-benchmark"],
  });
  expectRoute("src/orchestration/worker-lifecycle.ts", {
    formal: ["ask-relay"],
    pbt: ["worker-lifecycle-invariants", "kernel-lifecycle-invariants"],
    cases: ["receipt-and-ask-relay", "coworker-subagent-and-rewind"],
  });
  expectRoute("src/runtime/schedule-external-probe.ts", {
    pbt: ["schedule-probe-invariants"],
    cases: ["schedule-runner"],
  });
  expectRoute("src/runtime/schedule-probe-http.ts", {
    pbt: ["schedule-probe-invariants"],
    cases: ["schedule-runner"],
  });
  expectRoute("src/runtime/llm-stream-retry.ts", {
    pbt: ["stage7-stream-resilience-and-seeding"],
  });
  expectRoute("src/governance/verification-outcome.ts", {
    formal: ["verification-and-compaction"],
    pbt: ["settlement-lease-and-seeding-invariants"],
    cases: ["empirical-settlement-and-seeding"],
  });
  expectRoute("src/governance/workflow-validation.ts", {
    pbt: ["workflow-dag-invariants", "fractal-snapshot-invariants"],
    cases: ["workflow-arena-and-tdd", "workflow-predecessor-seeding"],
  });
  expectRoute("src/orchestration/control-role-spec.ts", {
    formal: ["ask-relay", "verification-and-compaction"],
    pbt: ["kernel-lifecycle-invariants", "settlement-lease-and-seeding-invariants"],
    cases: ["kernel-steer-and-handoff", "secretary-coworker-empirical"],
  });
  expectRoute("src/state/receipt-read-candidates.ts", {
    pbt: ["settlement-lease-and-seeding-invariants", "web-fetch-safety"],
    cases: ["empirical-settlement-and-seeding"],
  });
  expectRoute("src/runtime/web-fetch-guard.ts", {
    pbt: ["web-fetch-safety", "rewind-and-workspace-invariants"],
    cases: ["web-fallback"],
  });
  expectRoute("src/runtime/web-content-extractors.ts", {
    pbt: ["web-fetch-safety", "rewind-and-workspace-invariants"],
    cases: ["web-fallback"],
  });

  console.log(
    `[test:changed] self-test passed: ${srcFiles.length} src files (${nonContractFiles.length} non-contract) cover ${allFormal.length}/${allFormal.length} formal + ${allPbt.length}/${allPbt.length} PBT + ${allCases.length}/${allCases.length} cases`,
  );
}

const rawArgv = process.argv.slice(2);
const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
const selfTest = argv.includes("--self-test");
const dry = argv.includes("--dry");
const baseIdx = argv.indexOf("--base");
const baseArg = baseIdx >= 0 ? argv[baseIdx + 1] : undefined;
if (baseIdx >= 0 && (!baseArg || baseArg.startsWith("-"))) {
  console.error("[test:changed] Missing git ref after --base");
  process.exit(1);
}

const allPbt = listSuiteNames(PBT_DIR, ".mjs");
const allCases = listSuiteNames(CASES_DIR, ".mjs");
const allFormal = listSuiteNames(FORMAL_DIR, ".formal.ts");
const allPbtSet = new Set(allPbt);
const allCaseSet = new Set(allCases);
const allFormalSet = new Set(allFormal);

if (selfTest) {
  runSelfTest(allPbt, allCases, allFormal, allPbtSet, allCaseSet, allFormalSet);
  process.exit(0);
}

const initial = collectChangedFiles(baseArg);
let { label, files: changed } = initial;
let { pbtMap, caseMap, formalMap } = selectSuites(
  changed,
  allPbt,
  allCases,
  allFormal,
  allPbtSet,
  allCaseSet,
  allFormalSet,
);

if (pbtMap.size === 0 && caseMap.size === 0 && formalMap.size === 0 && initial.fallback) {
  const fb = initial.fallback();
  const fbSuites = selectSuites(
    fb.files,
    allPbt,
    allCases,
    allFormal,
    allPbtSet,
    allCaseSet,
    allFormalSet,
  );
  if (fbSuites.pbtMap.size > 0 || fbSuites.caseMap.size > 0 || fbSuites.formalMap.size > 0) {
    label = fb.label;
    changed = fb.files;
    pbtMap = fbSuites.pbtMap;
    caseMap = fbSuites.caseMap;
    formalMap = fbSuites.formalMap;
  }
}

console.log(`[test:changed] 基准：${label}，检测到 ${changed.length} 个改动文件`);
for (const file of changed.slice(0, 20)) console.log(`  - ${file}`);
if (changed.length > 20) console.log(`  ... 其余 ${changed.length - 20} 个文件已省略`);

const selectedFormal = [...formalMap.keys()].sort();
const selectedPbt = [...pbtMap.keys()].sort();
const selectedCases = [...caseMap.keys()].sort();
const webUiBuilt = existsSync(path.join(ROOT, "dist", "web-ui", "index.html"));
const needsVite =
  changed.some(
    (file) => file.startsWith("src/web/") || FULL_BUILD_TRIGGERS.some((re) => re.test(file)),
  ) ||
  ((selectedCases.includes("server-static") ||
    selectedCases.includes("kernel-steer-and-handoff")) &&
    !webUiBuilt);

if (selectedFormal.length === 0 && selectedPbt.length === 0 && selectedCases.length === 0) {
  console.log("[test:changed] 未命中受影响的形式化、PBT 或黑盒用例，跳过编译与执行。");
  process.exit(0);
}

console.log(
  `[test:changed] 构建策略：${needsVite ? "pnpm run build (tsc + vite build)" : "tsc (跳过 vite build)"}`,
);
if (selectedFormal.length > 0) {
  console.log(`[test:changed] 将运行 ${selectedFormal.length}/${allFormal.length} 个形式化验证：`);
  for (const name of selectedFormal) {
    console.log(`  - formal/${name}  ← ${[...formalMap.get(name)].slice(0, 2).join("；")}`);
  }
}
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

for (const name of selectedFormal) {
  const status = runNode("scripts/verify-formal.mjs", ["--case", name]);
  if (status !== 0) process.exit(status);
}
if (selectedPbt.length > 0) {
  const status = runNode(
    "scripts/verify-pbt.mjs",
    selectedPbt.flatMap((name) => ["--case", name]),
  );
  if (status !== 0) process.exit(status);
}
if (selectedCases.length > 0) {
  const status = runNode(
    "scripts/verify-desk.mjs",
    selectedCases.flatMap((name) => ["--case", name]),
  );
  if (status !== 0) process.exit(status);
}

console.log(
  `[test:changed] GREEN — ${selectedFormal.length} formal + ${selectedPbt.length} PBT + ${selectedCases.length} case(s) passed`,
);

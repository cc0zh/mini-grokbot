import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { withFullTestLock } from "./verify/fifo-test-lock.mjs";
import { parseCaseSelection, resolveConcurrency, runChildPool } from "./verify/parallel-pool.mjs";

const casesDir = new URL("./verify/cases/", import.meta.url);
const selfPath = fileURLToPath(import.meta.url);
const rootDir = fileURLToPath(new URL("../", import.meta.url));

// Longest-Processing-Time-First (LPT) dispatch order so multi-process/heavy cases start at t=0.
const HEAVY_CASES_FIRST = [
  "live-config",
  "schema-version",
  "web-fallback",
  "workflow-arena-and-tdd",
  "coworker-subagent-and-rewind",
  "secretary-coworker-empirical",
  "kernel-steer-and-handoff",
  "receipt-and-ask-relay",
  "workspace-and-escalation",
  "workspace-core-workflow",
  "snapshot-isolation-and-merge",
  "skill-v0-benchmark",
  "live-openai-compat",
];

async function runCaseInProcess(name) {
  const module = await import(new URL(`${encodeURIComponent(name)}.mjs`, casesDir));
  assert.deepEqual(
    Object.keys(module),
    ["default"],
    `scripts/verify/cases/${name}.mjs must export only its default case function; move shared exports out of cases/`,
  );
  const verify = module.default;
  assert.equal(
    typeof verify,
    "function",
    `scripts/verify/cases/${name}.mjs must default-export a function`,
  );
  await verify();
  console.log(`PASS ${name}`);
}

try {
  const startedAt = performance.now();
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string", multiple: true },
      concurrency: { type: "string" },
      worker: { type: "boolean", default: false },
    },
  });
  const entries = await readdir(casesDir, { withFileTypes: true });
  const cases = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map(({ name }) => name.slice(0, -4))
    .sort();
  assert(cases.length > 0, "Add a verification case to scripts/verify/cases/");

  const selected = parseCaseSelection(values.case, cases, "case");
  const concurrency = resolveConcurrency(values.concurrency, selected.length, 6);

  const executeSelected = async () => {
    if (selected.length === 1 || concurrency === 1) {
      for (const name of selected) {
        await runCaseInProcess(name);
      }
    } else {
      await runChildPool({
        items: selected,
        priorityFirst: HEAVY_CASES_FIRST,
        concurrency,
        buildSpawnSpec: (name) => ({
          command: process.execPath,
          args: [selfPath, "--worker", "--case", name],
          cwd: rootDir,
        }),
      });
    }
  };
  if (!values.worker && values.case === undefined) {
    await withFullTestLock("verify-desk:full", executeSelected);
  } else {
    await executeSelected();
  }

  if (!values.worker && selected.length > 1) {
    const durationMs = Math.round(performance.now() - startedAt);
    console.log(
      `Desk verify summary: ${selected.length} case(s) passed in ${durationMs}ms (concurrency=${concurrency})`,
    );
  }
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

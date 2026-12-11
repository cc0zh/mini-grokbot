import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseCaseSelection, resolveConcurrency, runChildPool } from "./verify/parallel-pool.mjs";

const pbtDir = new URL("./verify/pbt/", import.meta.url);
const selfPath = fileURLToPath(import.meta.url);
const rootDir = fileURLToPath(new URL("../", import.meta.url));

// Longest-Processing-Time-First (LPT) dispatch order so heavy disk/SQLite suites start immediately.
const HEAVY_PBT_FIRST = [
  "fractal-snapshot-invariants",
  "subagent-attenuation-invariants",
  "stateful-dst-simulation",
  "workflow-dag-invariants",
  "kernel-lifecycle-invariants",
];

async function runSuiteInProcess(name) {
  const module = await import(new URL(`${encodeURIComponent(name)}.mjs`, pbtDir));
  assert.deepEqual(
    Object.keys(module),
    ["default"],
    `scripts/verify/pbt/${name}.mjs must export only its default suite function; move shared helpers to scripts/verify/pbt-harness.mjs`,
  );
  const verify = module.default;
  assert.equal(
    typeof verify,
    "function",
    `scripts/verify/pbt/${name}.mjs must default-export a function`,
  );
  await verify();
  console.log(`PASS pbt/${name}`);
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
  const entries = await readdir(pbtDir, { withFileTypes: true });
  const suites = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map(({ name }) => name.slice(0, -4))
    .sort();
  assert(suites.length > 0, "Add a PBT suite to scripts/verify/pbt/");

  const selected = parseCaseSelection(values.case, suites, "PBT suite");
  const concurrency = resolveConcurrency(values.concurrency, selected.length, 6);

  if (selected.length === 1 || concurrency === 1) {
    for (const name of selected) {
      await runSuiteInProcess(name);
    }
  } else {
    await runChildPool({
      items: selected,
      priorityFirst: HEAVY_PBT_FIRST,
      concurrency,
      buildSpawnSpec: (name) => ({
        command: process.execPath,
        args: [selfPath, "--worker", "--case", name],
        cwd: rootDir,
      }),
    });
  }

  if (!values.worker) {
    const durationMs = Math.round(performance.now() - startedAt);
    console.log(
      `PBT summary: ${selected.length} suite(s) passed in ${durationMs}ms (concurrency=${concurrency})`,
    );
  }
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

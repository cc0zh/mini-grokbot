import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import { withFullTestLock } from "./verify/fifo-test-lock.mjs";
import { parseCaseSelection, resolveConcurrency, runChildPool } from "./verify/parallel-pool.mjs";

const scriptsDir = fileURLToPath(new URL("./", import.meta.url));
const rootDir = path.resolve(scriptsDir, "..");
const E2E_FILE_RE = /^verify-e2e-(.+)\.mjs$/;
const CANONICAL_ORDER = ["core-loop", "workspace-memory", "resilience", "workflow"];
// Start longest browser journey first so makespan equals ~resilience duration without starving 4-vCPU runners.
const HEAVY_E2E_FIRST = ["resilience", "core-loop", "workspace-memory", "workflow"];

function compareSlugs(a, b) {
  const ia = CANONICAL_ORDER.indexOf(a);
  const ib = CANONICAL_ORDER.indexOf(b);
  if (ia >= 0 && ib >= 0) return ia - ib;
  if (ia >= 0) return -1;
  if (ib >= 0) return 1;
  return a.localeCompare(b);
}

function buildChildArgs(slug, screenshotsBase) {
  const args = [path.join(scriptsDir, `verify-e2e-${slug}.mjs`)];
  if (screenshotsBase) {
    args.push("--screenshots", path.join(path.resolve(rootDir, screenshotsBase), slug));
  }
  return args;
}

try {
  const startedAt = performance.now();
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string", multiple: true },
      screenshots: { type: "string" },
      build: { type: "boolean", default: false },
      concurrency: { type: "string" },
    },
  });

  const entries = await readdir(scriptsDir, { withFileTypes: true });
  const journeys = entries
    .filter((entry) => entry.isFile() && E2E_FILE_RE.test(entry.name))
    .map(({ name }) => E2E_FILE_RE.exec(name)[1])
    .sort(compareSlugs);
  assert(journeys.length > 0, "Add an E2E journey script matching scripts/verify-e2e-<name>.mjs");

  const selected = parseCaseSelection(values.case, journeys, "E2E journey");
  // Allocate ~2 vCPUs per headless Chromium + Node server pair (concurrency=2 on 4-core CI, 4 on >=8-core workstations).
  const defaultE2eCap = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));
  const concurrency = resolveConcurrency(values.concurrency, selected.length, defaultE2eCap);

  ensureDistBuilt({ rootDir, force: Boolean(values.build) });

  const executeSelected = async () => {
    if (selected.length === 1 || concurrency === 1) {
      for (const slug of selected) {
        const res = spawnSync(process.execPath, buildChildArgs(slug, values.screenshots), {
          cwd: rootDir,
          stdio: "inherit",
        });
        if (res.error) throw res.error;
        if ((res.status ?? 1) !== 0) {
          process.exitCode = res.status ?? 1;
          throw new Error(`E2E journey failed: verify-e2e-${slug}.mjs (exit ${res.status ?? 1})`);
        }
      }
    } else {
      await runChildPool({
        items: selected,
        priorityFirst: HEAVY_E2E_FIRST,
        concurrency,
        buildSpawnSpec: (slug) => ({
          command: process.execPath,
          args: buildChildArgs(slug, values.screenshots),
          cwd: rootDir,
        }),
      });
    }
  };
  if (values.case === undefined) {
    await withFullTestLock("verify-e2e:full", executeSelected);
  } else {
    await executeSelected();
  }

  const durationMs = Math.round(performance.now() - startedAt);
  console.log(
    `\nE2E summary: ${selected.length} journey(s) passed in ${durationMs}ms (concurrency=${concurrency})`,
  );
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

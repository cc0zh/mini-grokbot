import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";

const scriptsDir = fileURLToPath(new URL("./", import.meta.url));
const rootDir = path.resolve(scriptsDir, "..");
const E2E_FILE_RE = /^verify-e2e-(.+)\.mjs$/;
const CANONICAL_ORDER = ["core-loop", "workspace-memory", "resilience", "workflow"];

function compareSlugs(a, b) {
  const ia = CANONICAL_ORDER.indexOf(a);
  const ib = CANONICAL_ORDER.indexOf(b);
  if (ia >= 0 && ib >= 0) return ia - ib;
  if (ia >= 0) return -1;
  if (ib >= 0) return 1;
  return a.localeCompare(b);
}

try {
  const startedAt = performance.now();
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string" },
      screenshots: { type: "string" },
      build: { type: "boolean", default: false },
    },
  });

  const entries = await readdir(scriptsDir, { withFileTypes: true });
  const journeys = entries
    .filter((entry) => entry.isFile() && E2E_FILE_RE.test(entry.name))
    .map(({ name }) => E2E_FILE_RE.exec(name)[1])
    .sort(compareSlugs);
  assert(journeys.length > 0, "Add an E2E journey script matching scripts/verify-e2e-<name>.mjs");
  assert(
    values.case === undefined || journeys.includes(values.case),
    `Unknown E2E journey: ${values.case} (available: ${journeys.join(", ")})`,
  );

  ensureDistBuilt({ rootDir, force: Boolean(values.build) });

  const selected = values.case === undefined ? journeys : [values.case];
  for (const slug of selected) {
    const scriptPath = path.join(scriptsDir, `verify-e2e-${slug}.mjs`);
    const childArgs = [scriptPath];
    if (values.screenshots) {
      childArgs.push("--screenshots", path.join(path.resolve(rootDir, values.screenshots), slug));
    }
    const res = spawnSync(process.execPath, childArgs, { cwd: rootDir, stdio: "inherit" });
    if (res.error) throw res.error;
    if ((res.status ?? 1) !== 0) {
      process.exitCode = res.status ?? 1;
      throw new Error(`E2E journey failed: verify-e2e-${slug}.mjs (exit ${res.status ?? 1})`);
    }
  }
  const durationMs = Math.round(performance.now() - startedAt);
  console.log(`\nE2E summary: ${selected.length} journey(s) passed in ${durationMs}ms`);
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

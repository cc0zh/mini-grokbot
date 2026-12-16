import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { withFullTestLock } from "./verify/fifo-test-lock.mjs";

const formalDir = new URL("./verify/formal/", import.meta.url);
const SUFFIX = ".formal.ts";

try {
  const startedAt = performance.now();
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string" },
      full: { type: "boolean", default: false },
    },
  });
  const entries = await readdir(formalDir, { withFileTypes: true });
  const suites = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(SUFFIX))
    .map(({ name }) => name.slice(0, -SUFFIX.length))
    .sort();
  assert(suites.length > 0, "Add a formal verification suite to scripts/verify/formal/");
  assert(
    values.case === undefined || suites.includes(values.case),
    `Unknown formal suite: ${values.case}`,
  );

  const selected = values.case === undefined ? suites : [values.case];
  const runFull = values.full || process.env.FORMAL_FULL?.trim() === "1";
  const executeSelected = () => {
    for (const name of selected) {
      const scriptPath = fileURLToPath(new URL(`${encodeURIComponent(name)}${SUFFIX}`, formalDir));
      const childArgs = runFull ? [scriptPath, "--full"] : [scriptPath];
      const res = spawnSync(process.execPath, childArgs, { stdio: "inherit" });
      if (res.error) throw res.error;
      if ((res.status ?? 1) !== 0) {
        process.exitCode = res.status ?? 1;
        throw new Error(`Formal suite failed: formal/${name} (exit ${res.status ?? 1})`);
      }
      console.log(`PASS formal/${name}`);
    }
  };
  if (values.case === undefined) {
    await withFullTestLock("verify-formal:full", executeSelected);
  } else {
    executeSelected();
  }
  const durationMs = Math.round(performance.now() - startedAt);
  console.log(`Formal summary: ${selected.length} suite(s) passed in ${durationMs}ms`);
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { parseArgs } from "node:util";

const pbtDir = new URL("./verify/pbt/", import.meta.url);

try {
  const startedAt = performance.now();
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({ args, options: { case: { type: "string" } } });
  const entries = await readdir(pbtDir, { withFileTypes: true });
  const suites = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map(({ name }) => name.slice(0, -4))
    .sort();
  assert(suites.length > 0, "Add a PBT suite to scripts/verify/pbt/");
  assert(
    values.case === undefined || suites.includes(values.case),
    `Unknown PBT suite: ${values.case}`,
  );

  const selected = values.case === undefined ? suites : [values.case];
  for (const name of selected) {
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
  const durationMs = Math.round(performance.now() - startedAt);
  console.log(`PBT summary: ${selected.length} suite(s) passed in ${durationMs}ms`);
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

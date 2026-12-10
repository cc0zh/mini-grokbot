import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { parseArgs } from "node:util";

const casesDir = new URL("./verify/cases/", import.meta.url);

try {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({ args, options: { case: { type: "string" } } });
  const entries = await readdir(casesDir, { withFileTypes: true });
  const cases = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"))
    .map(({ name }) => name.slice(0, -4))
    .sort();
  assert(cases.length > 0, "Add a verification case to scripts/verify/cases/");
  assert(values.case === undefined || cases.includes(values.case), `Unknown case: ${values.case}`);

  for (const name of values.case === undefined ? cases : [values.case]) {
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
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const vitestEntry = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const args = process.argv.slice(2);
const result = spawnSync(
  process.execPath,
  [vitestEntry, "run", ...args.filter((arg) => arg !== "--full")],
  {
    stdio: "inherit",
    env: args.includes("--full") ? { ...process.env, FORMAL_FULL: "1" } : process.env,
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

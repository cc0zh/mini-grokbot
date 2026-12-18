import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFullTestLock } from "./verify/fifo-test-lock.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_CLI = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
const rawArgs = process.argv.slice(2);
const strippedDash = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const isFull = strippedDash.includes("--full");
const extraArgs = strippedDash.filter((arg) => arg !== "--full");
const hasExplicitProject = extraArgs.some(
  (arg) => arg === "--project" || arg.startsWith("--project="),
);
const projectArgs = hasExplicitProject
  ? []
  : ["--project", "unit", "--project", "web", "--project", "isolated"];

const exitCode = await withFullTestLock("vitest:full", () => {
  const res = spawnSync(
    process.execPath,
    [VITEST_CLI, "run", "--passWithNoTests", "--root", ROOT, ...projectArgs, ...extraArgs],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: isFull ? { ...process.env, FORMAL_FULL: "1" } : process.env,
    },
  );
  if (res.error) throw res.error;
  return res.status ?? 1;
});

process.exit(exitCode);

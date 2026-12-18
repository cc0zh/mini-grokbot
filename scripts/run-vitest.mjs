import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import { withFullTestLock } from "./verify/test-lock.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_CLI = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
const rawArgs = process.argv.slice(2);
const strippedDash = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const isFull = strippedDash.includes("--full");
const build = strippedDash.includes("--build");
const extraArgs = strippedDash.filter((arg) => arg !== "--full" && arg !== "--build");
const hasExplicitProject = extraArgs.some(
  (arg) => arg === "--project" || arg.startsWith("--project="),
);
const projectArgs = hasExplicitProject
  ? []
  : ["--project", "unit", "--project", "web", "--project", "isolated"];

function run() {
  if (build) ensureDistBuilt({ rootDir: ROOT, force: true });
  const res = spawnSync(
    process.execPath,
    [VITEST_CLI, "run", "--passWithNoTests", "--root", ROOT, ...projectArgs, ...extraArgs],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        ...(isFull && { FORMAL_FULL: "1" }),
        ...(build && { MGB_DIST_BUILT: "1" }),
      },
    },
  );
  if (res.error) throw res.error;
  return res.status ?? 1;
}

process.exitCode = build || isFull || extraArgs.length === 0 ? await withFullTestLock(run) : run();

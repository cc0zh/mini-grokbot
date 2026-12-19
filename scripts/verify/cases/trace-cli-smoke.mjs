import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export default async function verifyTraceCliSmoke() {
  const cliPath = path.join(ROOT_DIR, "scripts", "replay-trace.mjs");
  const tracesDir = path.join(ROOT_DIR, "scripts", "verify", "traces");
  const sampleTrace = path.join(tracesDir, "worker-file-edit.trace.json");

  const listOut = execFileSync(process.execPath, [cliPath, "list", "--dir", tracesDir], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
  assert(listOut.includes("Trace directory:") || listOut.includes("No trace bundles found"));

  const inspectOut = execFileSync(process.execPath, [cliPath, "inspect", sampleTrace], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
  assert(inspectOut.includes("=== Trace Inspect: worker-file-edit.trace.json ==="));

  const missingName = spawnSync(
    process.execPath,
    [cliPath, "--", "promote", sampleTrace, "--name"],
    {
      cwd: ROOT_DIR,
      encoding: "utf8",
    },
  );
  assert.equal(missingName.status, 1);
  assert.equal(
    missingName.stderr.trim(),
    "trace error: Provide --name <case-slug> (alphanumeric, hyphens, underscores)",
  );
}

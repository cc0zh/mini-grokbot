import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export default async function verifyTraceReplay() {
  const cliPath = path.join(ROOT_DIR, "scripts", "replay-trace.mjs");
  const sampleTrace = path.join(
    ROOT_DIR,
    "scripts",
    "verify",
    "traces",
    "worker-file-edit.trace.json",
  );
  const out = execFileSync(process.execPath, [cliPath, "inspect", sampleTrace], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  });
  assert(out.includes("=== Trace Inspect: worker-file-edit.trace.json ==="));
}

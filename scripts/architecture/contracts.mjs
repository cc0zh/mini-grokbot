import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTRACT_TEST_FILES = Object.freeze([
  "scripts/architecture/scan.test.mjs",
  "scripts/architecture/history.test.mjs",
  "scripts/architecture/cli.test.mjs",
  "scripts/architecture/contracts.test.ts",
  "src/server/architecture-invariants.test.ts",
  "src/server/architecture-capabilities.test.ts",
  "src/server/collaboration/delegation.contract.test.ts",
  "src/server/collaboration/delegation.protocol.test.ts",
  "src/server/core/decisions.protocol.test.ts",
  "src/server/core/jobs.protocol.test.ts",
  "src/server/core/session.contract.test.ts",
  "src/server/core/session.protocol.test.ts",
  "src/server/execution.contract.test.ts",
  "src/server/review.contract.test.ts",
  "src/server/schedules/schedules.protocol.test.ts",
  "src/server/state-consistency.contract.test.ts",
  "src/server/workflow/workflow.contract.test.ts",
  "src/server/workflow/workflow.protocol.test.ts",
  "src/web/state-consistency.protocol.test.ts",
]);

export function normalizeContractPath(filePath) {
  return String(filePath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
}

export function toRepoRelativeContractPath(root, filePath) {
  const normRoot = String(root ?? "")
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  const normFile = String(filePath ?? "").replaceAll("\\", "/");
  if (normRoot) {
    const prefix = `${normRoot}/`;
    if (normFile.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
      return normalizeContractPath(normFile.slice(prefix.length));
    }
  }
  return normalizeContractPath(path.relative(root, filePath));
}

export function evaluateContractResults(
  raw,
  root,
  expectedFiles = CONTRACT_TEST_FILES,
  exitStatus = 0,
) {
  const tests = (raw.testResults ?? []).flatMap((s) =>
    (s.assertionResults ?? []).map((t) => ({
      test: t.title,
      status: t.status,
      file: toRepoRelativeContractPath(root, s.name),
    })),
  );
  const normalizedExpected = expectedFiles.map(normalizeContractPath);
  const missing = normalizedExpected.filter((f) => !tests.some((t) => t.file === f));
  const passed = tests.filter((t) => t.status === "passed").length;
  return {
    ok:
      exitStatus === 0 &&
      raw.success === true &&
      !missing.length &&
      passed === raw.numTotalTests &&
      passed === tests.length,
    tests,
    missing,
    passed,
  };
}

// Never reuse an old green result. Keep the human-friendly failures on stderr
// and persist only test names/statuses, never Vitest's raw local paths or logs.
export function runContracts(root) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fitness-run-"));
  try {
    const out = path.join(dir, "result.json");
    const run = spawnSync(
      process.execPath,
      [
        path.join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        ...CONTRACT_TEST_FILES,
        "--reporter=json",
        "--outputFile",
        out,
      ],
      { cwd: root, encoding: "utf8" },
    );
    if (run.error) throw run.error;
    if (!fs.existsSync(out)) throw Error(run.stderr || run.stdout || "No contract results");
    const raw = JSON.parse(fs.readFileSync(out, "utf8"));
    if (!raw.success)
      for (const suite of raw.testResults)
        if (suite.status === "failed") console.error(suite.name, suite.message);
    return evaluateContractResults(raw, root, CONTRACT_TEST_FILES, run.status ?? 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = runContracts(root);
  if (result.ok) {
    console.log(
      `[arch:contracts] PASS: ${result.passed}/${result.tests.length} tests passed across ${CONTRACT_TEST_FILES.length} suites.`,
    );
  } else {
    console.error(
      `[arch:contracts] FAIL: ${result.passed}/${result.tests.length} tests passed, ${result.missing.length} missing suite(s).`,
    );
    for (const file of result.missing) {
      console.error(`  - missing suite: ${file}`);
    }
    for (const test of result.tests.filter((t) => t.status !== "passed")) {
      console.error(`  - ${test.file} :: ${test.test} (${test.status})`);
    }
    process.exitCode = 1;
  }
}

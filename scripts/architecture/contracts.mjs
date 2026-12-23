import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Never reuse an old green result. Keep the human-friendly failures on stderr
// and persist only test names/statuses, never Vitest's raw local paths or logs.
export function runContracts(root) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fitness-run-"));
  try {
    const out = path.join(dir, "result.json");
    const filters = [
      "scripts/architecture/scan.test.mjs",
      "scripts/architecture/history.test.mjs",
      "src/server/architecture-invariants.test.ts",
      "src/server/architecture-capabilities.test.ts",
      "src/server/review.protocol.test.ts",
      "src/server/execution.protocol.test.ts",
    ];
    const run = spawnSync(
      process.execPath,
      [
        path.join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        ...filters,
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
    const tests = raw.testResults.flatMap((s) =>
      s.assertionResults.map((t) => ({
        test: t.title,
        status: t.status,
        file: path.relative(root, s.name).replaceAll("\\", "/"),
      })),
    );
    const missing = filters.filter((f) => !tests.some((t) => t.file.includes(f)));
    const passed = tests.filter((t) => t.status === "passed").length;
    return {
      ok:
        run.status === 0 &&
        raw.success &&
        !missing.length &&
        passed === raw.numTotalTests &&
        passed === tests.length,
      tests,
      missing,
      passed,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_TEST_FILES,
  evaluateContractResults,
  normalizeContractPath,
  toRepoRelativeContractPath,
} from "./contracts.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function collectSuiteFiles(dirAbs: string, pattern: RegExp, relPrefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      found.push(...collectSuiteFiles(full, pattern, rel));
    } else if (entry.isFile() && pattern.test(entry.name)) {
      found.push(rel);
    }
  }
  return found.sort();
}

describe("architecture contract manifest and exact path matching", () => {
  it("includes every *.protocol.test.* and *.contract.test.* suite in the repository", () => {
    const protocolSuites = collectSuiteFiles(
      path.join(REPO_ROOT, "src"),
      /\.protocol\.test\.[cm]?[jt]sx?$/,
      "src",
    );
    const contractSuites = collectSuiteFiles(
      path.join(REPO_ROOT, "src"),
      /\.contract\.test\.[cm]?[jt]sx?$/,
      "src",
    );
    expect(protocolSuites).toHaveLength(7);
    expect(contractSuites).toHaveLength(6);
    for (const suite of [...protocolSuites, ...contractSuites]) {
      expect(CONTRACT_TEST_FILES).toContain(suite);
    }
    expect(new Set(CONTRACT_TEST_FILES).size).toBe(CONTRACT_TEST_FILES.length);
  });

  it("normalizes POSIX and Windows separators into repo-relative paths", () => {
    expect(normalizeContractPath(" .\\src\\server\\review.protocol.test.ts ")).toBe(
      "src/server/review.protocol.test.ts",
    );
    expect(normalizeContractPath("/src/web/state-consistency.protocol.test.ts")).toBe(
      "src/web/state-consistency.protocol.test.ts",
    );
    expect(
      toRepoRelativeContractPath(
        "C:\\Users\\ci\\mini-grokbot\\",
        "c:\\Users\\ci\\mini-grokbot\\src\\server\\execution.protocol.test.ts",
      ),
    ).toBe("src/server/execution.protocol.test.ts");
    expect(
      toRepoRelativeContractPath(
        "/app/mini-grokbot",
        "/app/mini-grokbot/src/web/state-consistency.protocol.test.ts",
      ),
    ).toBe("src/web/state-consistency.protocol.test.ts");
  });

  it("enforces exact path equality rather than substring matching", () => {
    const expected = [
      "src/server/review.protocol.test.ts",
      "src/server/execution.protocol.test.ts",
    ];
    const substringOnlyResult = evaluateContractResults(
      {
        success: true,
        numTotalTests: 2,
        testResults: [
          {
            name: "C:\\repo\\nested\\src\\server\\review.protocol.test.ts",
            assertionResults: [{ title: "nested review", status: "passed" }],
          },
          {
            name: "C:\\repo\\src\\server\\execution.protocol.test.ts",
            assertionResults: [{ title: "execution", status: "passed" }],
          },
        ],
      },
      "C:\\repo",
      expected,
      0,
    );
    expect(substringOnlyResult.ok).toBe(false);
    expect(substringOnlyResult.missing).toEqual(["src/server/review.protocol.test.ts"]);

    const exactWindowsResult = evaluateContractResults(
      {
        success: true,
        numTotalTests: 2,
        testResults: [
          {
            name: "C:\\repo\\src\\server\\review.protocol.test.ts",
            assertionResults: [{ title: "review", status: "passed" }],
          },
          {
            name: "C:\\repo\\src\\server\\execution.protocol.test.ts",
            assertionResults: [{ title: "execution", status: "passed" }],
          },
        ],
      },
      "C:\\repo",
      expected,
      0,
    );
    expect(exactWindowsResult.ok).toBe(true);
    expect(exactWindowsResult.missing).toEqual([]);
    expect(exactWindowsResult.passed).toBe(2);
  });

  it("fails when exit status is non-zero or any assertion fails", () => {
    const expected = ["src/server/review.protocol.test.ts"];
    const nonZeroExit = evaluateContractResults(
      {
        success: true,
        numTotalTests: 1,
        testResults: [
          {
            name: "/repo/src/server/review.protocol.test.ts",
            assertionResults: [{ title: "review", status: "passed" }],
          },
        ],
      },
      "/repo",
      expected,
      1,
    );
    expect(nonZeroExit.ok).toBe(false);

    const failedAssertion = evaluateContractResults(
      {
        success: false,
        numTotalTests: 1,
        testResults: [
          {
            name: "/repo/src/server/review.protocol.test.ts",
            assertionResults: [{ title: "review", status: "failed" }],
          },
        ],
      },
      "/repo",
      expected,
      0,
    );
    expect(failedAssertion.ok).toBe(false);
    expect(failedAssertion.passed).toBe(0);
  });
});

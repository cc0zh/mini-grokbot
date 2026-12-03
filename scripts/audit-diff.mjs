import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const excluded = (path) =>
  path.startsWith(".github/workflows/") ||
  path === "scripts/audit-diff.mjs" ||
  path === "pnpm-lock.yaml" ||
  /\.(?:png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|eot|zip|gz|sqlite|wasm)$/i.test(path);

const diff = (base, ...options) =>
  execFileSync("git", ["diff", "--no-ext-diff", "--no-color", ...options, `${base}...HEAD`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

function auditPatch(patch, addedPaths = []) {
  const violations = addedPaths
    .filter((path) => /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/i.test(path))
    .map(
      (path) =>
        `${path}: do not add unit tests; add an end-to-end case in scripts/verify/cases/<name>.mjs instead`,
    );
  let path = "";
  let deletedPath = "";
  const deletedFiles = new Set();
  const changed = new Map();
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("--- a/")) {
      deletedPath = line.slice(6);
      continue;
    }
    if (line.startsWith("+++ b/")) {
      path = line.slice(6);
      deletedPath = "";
      continue;
    }
    if (line === "+++ /dev/null") {
      path = deletedPath;
      deletedFiles.add(path);
      continue;
    }
    if (!path || excluded(path)) continue;
    const added = line.startsWith("+");
    const removed = line.startsWith("-");
    if (!added && !removed) continue;
    const content = line.slice(1);
    if (added && /\.(?:[cm]?[jt]sx?)$/.test(path)) {
      if (/(?:\.(?:skip|only)\s*\(|\b(?:describe|it|test)\s*\.\s*(?:skip|only)\b)/.test(content)) {
        violations.push(`${path}: added focused/skipped test`);
      }
      if (
        /@ts-ignore\b|@ts-expect-error\b|eslint-disable(?:-next-line|-line)?\b|biome-ignore\b/.test(
          content,
        )
      ) {
        violations.push(`${path}: added lint/type suppression`);
      }
    }
    const entry = changed.get(path) ?? { added: [], removed: [] };
    entry[added ? "added" : "removed"].push(content);
    changed.set(path, entry);
  }

  for (const [file, lines] of changed) {
    if (!/(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
    if (deletedFiles.has(file)) {
      violations.push(`${file}: deleted test file`);
      continue;
    }
    const assertions = (line) =>
      /\b(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|expectTypeOf|should|snapshot)\s*\(/.test(line);
    const delta = lines.added.filter(assertions).length - lines.removed.filter(assertions).length;
    if (delta < 0) violations.push(`${file}: net assertion decrease (${delta})`);
  }
  return violations;
}

if (process.argv.includes("--self-test")) {
  const assertClean = (label, patch, addedPaths) =>
    assert.deepEqual(auditPatch(patch, addedPaths), [], label);
  const assertFlagged = (label, patch, expected, addedPaths) => {
    const result = auditPatch(patch, addedPaths);
    assert(
      result.some((item) => item.includes(expected)),
      `${label}: expected ${expected}, got ${result}`,
    );
  };
  assertFlagged(
    "new test skip",
    "+++ b/src/a.test.ts\n+it.skip('x', () => {});",
    "focused/skipped",
  );
  assertFlagged(
    "new test only",
    "+++ b/src/a.test.ts\n+describe.only('x', () => {});",
    "focused/skipped",
  );
  assertFlagged("new suppression", "+++ b/src/a.ts\n+// @ts-expect-error", "suppression");
  assertFlagged(
    "deleted test",
    "--- a/src/a.test.ts\n+++ /dev/null\n-assert.equal(a, b);",
    "deleted test",
  );
  assertFlagged(
    "reduced assertions",
    "+++ b/src/a.test.ts\n-assert.equal(a, b);",
    "net assertion decrease",
  );
  assertClean(
    "workflow exempt",
    "+++ b/.github/workflows/ci.yml\n+steps: [{ run: 'it.skip(x)' }]\n+// @ts-ignore",
  );
  assertClean("audit self exempt", "+++ b/scripts/audit-diff.mjs\n+it.only('x');\n+// @ts-ignore");
  assertClean("lockfile exempt", "+++ b/pnpm-lock.yaml\n+it.skip(x)");
  assertClean("binary exempt", "+++ b/image.png\n+it.skip(x)");
  assertClean(
    "assertions balanced",
    "+++ b/src/a.test.ts\n-assert.equal(a, b);\n+assert.equal(a, c);",
  );
  for (const path of ["src/foo.test.ts", "src/foo.spec.mts", "src/__tests__/fixture.json"]) {
    assertFlagged(
      "new unit test path",
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n+// test`,
      "add an end-to-end case in scripts/verify/cases/<name>.mjs",
      [path],
    );
  }
  assertClean(
    "new smoke case",
    "+++ b/scripts/verify/cases/example.mjs\n+export default () => {};",
    ["scripts/verify/cases/example.mjs"],
  );
  assertClean("ordinary new file", "+++ b/src/foo.ts\n+export const foo = 1;", ["src/foo.ts"]);
  console.log("Diff audit self-test: 15 positive/negative policy cases passed");
} else {
  const base = process.argv[2] ?? "origin/main";
  try {
    // Use Git's path list so empty, binary, and quoted additions are visible too.
    const addedPaths = diff(base, "--no-renames", "--diff-filter=A", "--name-only", "-z")
      .split("\0")
      .filter(Boolean);
    const violations = auditPatch(diff(base, "--unified=0"), addedPaths);
    if (violations.length) {
      console.error(violations.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(`Diff policy audit passed (${base}...HEAD)`);
    }
  } catch (error) {
    console.error("Diff policy audit failed:", error.message);
    process.exitCode = 1;
  }
}

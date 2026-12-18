import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { auditGitSourceTestCoverage } from "./lib/source-test-coverage-guard.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
const FOCUSED_OR_SKIPPED_TEST_RE =
  /(?:\.(?:skip|only)\s*\(|\b(?:describe|it|test)\s*\.\s*(?:skip|only)\b)/;
const SUPPRESSION_LINE_RE =
  /@ts-(?:ignore|expect-error|nocheck)\b|eslint-disable(?:-next-line|-line)?\b|biome-ignore(?:-all)?\b|(?:v8|c8|istanbul)\s+ignore\b/;

export function hasSuppressionLine(line) {
  return SUPPRESSION_LINE_RE.test(line);
}

const excluded = (relPath) =>
  relPath.startsWith(".github/workflows/") ||
  relPath === "scripts/audit-diff.mjs" ||
  relPath === "pnpm-lock.yaml" ||
  /\.(?:png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|eot|zip|gz|sqlite|wasm)$/i.test(relPath);

const resolveMergeBase = (base) =>
  execFileSync("git", ["merge-base", base, "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const diffAgainstWorktree = (baseSha, ...options) =>
  execFileSync("git", ["diff", "--no-ext-diff", "--no-color", ...options, baseSha], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

function auditUntrackedWorktreeFiles() {
  const raw = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const violations = [];
  for (const rawRel of raw.split("\0")) {
    const relPath = rawRel.replaceAll("\\", "/").trim();
    const absPath = path.join(REPO_ROOT, relPath);
    if (!relPath || excluded(relPath) || !CODE_FILE_RE.test(relPath) || !existsSync(absPath)) {
      continue;
    }
    for (const content of readFileSync(absPath, "utf8").split(/\r?\n/)) {
      if (FOCUSED_OR_SKIPPED_TEST_RE.test(content)) {
        violations.push(`${relPath}: added focused/skipped test`);
      }
      if (hasSuppressionLine(content)) {
        violations.push(`${relPath}: added lint/type suppression`);
      }
    }
  }
  return violations;
}

export function auditPatch(patch) {
  const violations = [];
  let relPath = "";
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("--- a/")) {
      continue;
    }
    if (line.startsWith("+++ b/")) {
      relPath = line.slice(6);
      continue;
    }
    if (line === "+++ /dev/null") {
      relPath = "";
      continue;
    }
    if (!relPath || excluded(relPath)) continue;
    if (!line.startsWith("+")) continue;
    const content = line.slice(1);
    if (CODE_FILE_RE.test(relPath)) {
      if (FOCUSED_OR_SKIPPED_TEST_RE.test(content)) {
        violations.push(`${relPath}: added focused/skipped test`);
      }
      if (hasSuppressionLine(content)) {
        violations.push(`${relPath}: added lint/type suppression`);
      }
    }
  }
  return violations;
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

function extractPrImageUrls(body) {
  const urls = [];
  const mdRe = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of body.matchAll(mdRe)) {
    if (match[1]) urls.push(match[1]);
  }
  const htmlRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of body.matchAll(htmlRe)) {
    const src = match[1] ?? match[2];
    if (src) urls.push(src);
  }
  return urls;
}

function commitHasFile(sha, relPath) {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}:${relPath}`], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function detectCurrentRepo() {
  const fromEnv = process.env.GITHUB_REPOSITORY?.trim();
  if (fromEnv && /^[^/]+\/[^/]+$/.test(fromEnv)) return fromEnv;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/i.exec(remote);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function auditPrBody(body, checkCommitFile, currentRepo) {
  const violations = [];
  for (const rawUrl of extractPrImageUrls(body)) {
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:blob|raw)\//i.test(rawUrl)) {
      violations.push(
        `${rawUrl}: use https://raw.githubusercontent.com/<owner>/<repo>/<40-char-sha>/<path> instead of github.com/(blob|raw)`,
      );
      continue;
    }
    const rawMatch =
      /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^?#]+)(?:[?#].*)?$/i.exec(rawUrl);
    if (!rawMatch) continue;
    const urlRepo = rawMatch[1];
    const rest = rawMatch[2];
    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 0) continue;
    const ref = rest.startsWith("refs/") ? rest.split("/", 3).join("/") : rest.slice(0, slashIdx);
    if (!COMMIT_SHA_RE.test(ref)) {
      violations.push(
        `${rawUrl}: mutable ref "${ref}" breaks after branch deletion; pin to a 40-char commit SHA`,
      );
      continue;
    }
    let relPath;
    try {
      relPath = decodeURIComponent(rest.slice(slashIdx + 1));
    } catch {
      violations.push(`${rawUrl}: invalid URL encoding in path`);
      continue;
    }
    const isSameRepo = !currentRepo || urlRepo.toLowerCase() === currentRepo.toLowerCase();
    if (checkCommitFile && isSameRepo && !checkCommitFile(ref, relPath)) {
      violations.push(`${rawUrl}: missing file "${relPath}" at commit ${ref}`);
    }
  }
  return violations;
}

function runSelfTest() {
  const assertClean = (label, patch) => assert.deepEqual(auditPatch(patch), [], label);
  const assertFlagged = (label, patch, expected) => {
    const result = auditPatch(patch);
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
  assertFlagged("new ts suppression", "+++ b/src/a.ts\n+// @ts-expect-error", "suppression");
  assertFlagged("new ts-ignore", "+++ b/src/a.ts\n+// @ts-ignore", "suppression");
  assertFlagged("new ts-nocheck", "+++ b/src/a.ts\n+// @ts-nocheck", "suppression");
  assertFlagged("new biome-ignore", "+++ b/src/a.ts\n+// biome-ignore lint: reason", "suppression");
  assertFlagged(
    "new biome-ignore-all",
    "+++ b/src/a.ts\n+// biome-ignore-all lint: reason",
    "suppression",
  );
  assertFlagged("new v8 ignore", "+++ b/src/a.ts\n+/* v8 ignore next */", "suppression");
  assertClean(
    "workflow exempt",
    "+++ b/.github/workflows/ci.yml\n+steps: [{ run: 'it.skip(x)' }]\n+// @ts-ignore",
  );
  assertClean("audit self exempt", "+++ b/scripts/audit-diff.mjs\n+it.only('x');\n+// @ts-ignore");
  assertClean("lockfile exempt", "+++ b/pnpm-lock.yaml\n+it.skip(x)");
  assertClean("binary exempt", "+++ b/image.png\n+it.skip(x)");
  assertClean(
    "co-located vitest unit test allowed",
    "+++ b/src/state/foo.test.ts\n+import { expect, test } from 'vitest';\n+test('ok', () => expect(1).toBe(1));",
  );
  assertClean(
    "test migration and refactor allowed without lexical assert count lock",
    "--- a/scripts/verify/pbt/legacy.mjs\n+++ /dev/null\n-assert.equal(a, b);\n-assert.equal(c, d);",
  );

  const sampleSha = "03a1d45a832c8ac64db06da9ad248645a929305c";
  assert(
    auditPrBody(
      "![a](https://github.com/cc0zh/mini-grokbot/blob/feat/project-creation-ux/docs/screenshots/a.png?raw=true)",
    ).some((v) => v.includes("github.com/(blob|raw)")),
    "PR body github.com/blob branch URL flagged",
  );
  assert(
    auditPrBody(
      `![a](https://github.com/cc0zh/mini-grokbot/blob/${sampleSha}/docs/screenshots/a.png?raw=true)`,
    ).some((v) => v.includes("github.com/(blob|raw)")),
    "PR body github.com/blob SHA URL flagged",
  );
  assert(
    auditPrBody(
      "![a](https://raw.githubusercontent.com/cc0zh/mini-grokbot/main/docs/screenshots/a.png)",
    ).some((v) => v.includes("mutable ref")),
    "PR body mutable branch ref on raw.githubusercontent.com flagged",
  );
  assert(
    auditPrBody(
      "![a](https://raw.githubusercontent.com/cc0zh/mini-grokbot/refs/heads/feat/x/docs/screenshots/a.png)",
    ).some((v) => v.includes("mutable ref")),
    "PR body refs/heads mutable ref flagged",
  );
  assert(
    auditPrBody(
      `![a](https://raw.githubusercontent.com/cc0zh/mini-grokbot/${sampleSha}/docs/screenshots/missing.png)`,
      () => false,
    ).some((v) => v.includes("missing file")),
    "PR body missing file at SHA flagged",
  );
  assert.deepEqual(
    auditPrBody(
      `![a](https://raw.githubusercontent.com/cc0zh/mini-grokbot/${sampleSha}/docs/screenshots/ok.png)`,
      (sha, rel) => sha === sampleSha && rel === "docs/screenshots/ok.png",
    ),
    [],
    "PR body 40-char SHA raw URL allowed",
  );
  assert.deepEqual(
    auditPrBody(
      `<img src="https://raw.githubusercontent.com/cc0zh/mini-grokbot/${sampleSha}/docs/screenshots/ok.png" />`,
      (sha, rel) => sha === sampleSha && rel === "docs/screenshots/ok.png",
      "cc0zh/mini-grokbot",
    ),
    [],
    "PR body HTML img 40-char SHA raw URL allowed",
  );
  assert.deepEqual(
    auditPrBody(
      `![ext](https://raw.githubusercontent.com/other-org/other-repo/${sampleSha}/assets/demo.png)`,
      () => false,
      "cc0zh/mini-grokbot",
    ),
    [],
    "PR body external repo 40-char SHA raw URL allowed without local git lookup",
  );
  assert(
    auditPrBody(
      `![bad](https://raw.githubusercontent.com/cc0zh/mini-grokbot/${sampleSha}/docs/%ZZ.png)`,
      () => true,
      "cc0zh/mini-grokbot",
    ).some((v) => v.includes("invalid URL encoding")),
    "PR body malformed percent encoding flagged cleanly",
  );
  console.log("Diff audit self-test: 20 positive/negative policy cases passed");
}

function runCli() {
  try {
    const rawArgs = process.argv.slice(2);
    const { values, positionals } = parseArgs({
      args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
      options: {
        "self-test": { type: "boolean" },
        "pr-body-file": { type: "string" },
      },
      strict: true,
      allowPositionals: true,
    });
    const prBodyFile = values["pr-body-file"];
    if (prBodyFile !== undefined && !prBodyFile.trim())
      throw new Error("Missing path after --pr-body-file");
    if (values["self-test"]) {
      if (positionals.length || prBodyFile)
        throw new Error("--self-test cannot be combined with a base or --pr-body-file");
      runSelfTest();
      return;
    }
    const base = positionals[0] ?? "origin/main";
    if (!base.trim() || base.startsWith("-") || positionals.length > 1)
      throw new Error("Expected one git base ref");
    const prBody = prBodyFile ? readFileSync(prBodyFile, "utf8") : (process.env.PR_BODY ?? "");
    const currentRepo = detectCurrentRepo();
    const baseSha = resolveMergeBase(base);
    const violations = [
      ...auditPatch(diffAgainstWorktree(baseSha, "--unified=0")),
      ...auditUntrackedWorktreeFiles(),
      ...auditGitSourceTestCoverage(base, { cwd: REPO_ROOT }),
      ...(prBody ? auditPrBody(prBody, commitHasFile, currentRepo) : []),
    ];
    if (violations.length) {
      console.error(violations.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(`Diff policy audit passed (${base}...WORKTREE)`);
    }
  } catch (error) {
    console.error("Diff policy audit failed:", error.message);
    process.exitCode = 1;
  }
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  runCli();
}

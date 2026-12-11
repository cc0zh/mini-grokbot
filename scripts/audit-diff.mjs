import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const excluded = (path) =>
  path.startsWith(".github/workflows/") ||
  path === "scripts/audit-diff.mjs" ||
  path === "pnpm-lock.yaml" ||
  /\.(?:png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|eot|zip|gz|sqlite|wasm)$/i.test(path);

const diff = (base, ...options) =>
  execFileSync("git", ["diff", "--no-ext-diff", "--no-color", ...options, `${base}...HEAD`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

function auditPatch(patch, addedPaths = []) {
  const violations = addedPaths
    .filter((path) => /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/i.test(path))
    .map(
      (path) =>
        `${path}: do not add unit tests; add a property/invariant suite in scripts/verify/pbt/<name>.mjs or a black-box end-to-end case in scripts/verify/cases/<name>.mjs instead`,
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

  const assertions = (line) =>
    /\b(?:assert(?:\.[A-Za-z_$][\w$]*)?|expect|expectTypeOf|should|snapshot)\s*\(/.test(line);
  const isUnitTestFile = (file) => /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
  const isVerifyFile = (file) =>
    /^scripts\/verify\/(?:(?:cases|pbt)\/[^/]+\.mjs|formal\/[^/]+\.ts)$/.test(file);

  let totalVerifyDelta = 0;
  for (const [file, lines] of changed) {
    if (!isVerifyFile(file)) continue;
    totalVerifyDelta +=
      lines.added.filter(assertions).length - lines.removed.filter(assertions).length;
  }

  for (const [file, lines] of changed) {
    const unit = isUnitTestFile(file);
    const verify = isVerifyFile(file);
    if (!unit && !verify) continue;
    if (deletedFiles.has(file)) {
      if (unit || totalVerifyDelta <= 0) {
        violations.push(
          unit
            ? `${file}: deleted test file`
            : `${file}: deleted verify file without increasing total PBT/case assertion coverage (total delta: ${totalVerifyDelta})`,
        );
      }
      continue;
    }
    const delta = lines.added.filter(assertions).length - lines.removed.filter(assertions).length;
    if (delta < 0) violations.push(`${file}: net assertion decrease (${delta})`);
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
  assertFlagged(
    "reduced verify case assertions",
    "+++ b/scripts/verify/cases/example.mjs\n-assert.equal(a, b);",
    "net assertion decrease",
  );
  assertFlagged(
    "reduced verify pbt assertions",
    "+++ b/scripts/verify/pbt/example.mjs\n-assert.equal(a, b);",
    "net assertion decrease",
  );
  assertFlagged(
    "reduced verify formal assertions",
    "+++ b/scripts/verify/formal/example.formal.ts\n-assert.equal(a, b);",
    "net assertion decrease",
  );
  assertFlagged(
    "deleted verify formal without replacement coverage increase",
    "--- a/scripts/verify/formal/old.formal.ts\n+++ /dev/null\n-assert.equal(a, b);",
    "deleted verify file",
  );
  assertClean(
    "new formal suite",
    "+++ b/scripts/verify/formal/example.formal.ts\n+assert.equal(1, 1);",
    ["scripts/verify/formal/example.formal.ts"],
  );
  assertFlagged(
    "deleted verify case without replacement coverage increase",
    "--- a/scripts/verify/cases/old-whitebox.mjs\n+++ /dev/null\n-assert.equal(a, b);\n+++ b/scripts/verify/pbt/replacement.mjs\n+assert.equal(x, y);",
    "deleted verify file",
    ["scripts/verify/pbt/replacement.mjs"],
  );
  assertClean(
    "deleted obsolete verify case replaced by stronger pbt",
    "--- a/scripts/verify/cases/old-whitebox.mjs\n+++ /dev/null\n-assert.equal(a, b);\n+++ b/scripts/verify/pbt/replacement.mjs\n+assert.equal(x, y);\n+assert.equal(z, w);",
    ["scripts/verify/pbt/replacement.mjs"],
  );
  assertClean(
    "verify case assertions balanced",
    "+++ b/scripts/verify/cases/example.mjs\n-assert.equal(a, b);\n+assert.equal(a, c);",
  );
  for (const path of ["src/foo.test.ts", "src/foo.spec.mts", "src/__tests__/fixture.json"]) {
    assertFlagged(
      "new unit test path",
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n+// test`,
      "scripts/verify/pbt/<name>.mjs or a black-box end-to-end case in scripts/verify/cases/<name>.mjs",
      [path],
    );
  }
  assertClean("new pbt suite", "+++ b/scripts/verify/pbt/example.mjs\n+export default () => {};", [
    "scripts/verify/pbt/example.mjs",
  ]);
  assertClean(
    "new smoke case",
    "+++ b/scripts/verify/cases/example.mjs\n+export default () => {};",
    ["scripts/verify/cases/example.mjs"],
  );
  assertClean("ordinary new file", "+++ b/src/foo.ts\n+export const foo = 1;", ["src/foo.ts"]);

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
  console.log("Diff audit self-test: 33 positive/negative policy cases passed");
} else {
  const args = process.argv.slice(2);
  let base = "origin/main";
  let prBodyFile = "";
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--pr-body-file" && args[i + 1]) {
      prBodyFile = args[i + 1];
      i += 1;
    } else if (!args[i].startsWith("--")) {
      base = args[i];
    }
  }
  const prBody = prBodyFile ? readFileSync(prBodyFile, "utf8") : (process.env.PR_BODY ?? "");
  try {
    // Use Git's path list so empty, binary, and quoted additions are visible too.
    const addedPaths = diff(base, "--no-renames", "--diff-filter=A", "--name-only", "-z")
      .split("\0")
      .filter(Boolean);
    const currentRepo = detectCurrentRepo();
    const violations = [
      ...auditPatch(diff(base, "--unified=0"), addedPaths),
      ...(prBody ? auditPrBody(prBody, commitHasFile, currentRepo) : []),
    ];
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

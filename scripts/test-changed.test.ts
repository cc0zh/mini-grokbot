import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  collectCowSandboxChangedFiles,
  collectGitChangedFiles,
  normalizeRepoRelPath,
  parseCliArgs,
  planAffectedVerification,
} from "./test-changed.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_CHANGED_SCRIPT = path.join(REPO_ROOT, "scripts", "test-changed.mjs");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("test-changed native vitest related routing & diff collectors", () => {
  const tempDirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mgb-tc-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      if (!existsSync(dir)) continue;
      try {
        unlinkSync(path.join(dir, "node_modules"));
      } catch {}
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("routes config triggers, fixture changes, pure deletions, and surviving edits", () => {
    expect(normalizeRepoRelPath(" .\\src\\alpha\\mod.ts ")).toBe("src/alpha/mod.ts");
    expect(normalizeRepoRelPath("/scripts/test-changed.mjs")).toBe("scripts/test-changed.mjs");

    const live = new Set([
      "README.md",
      "src/alpha/mod.ts",
      "src/alpha/mod.test.ts",
      "src/alpha/types.d.ts",
      "src/server/memory/module.manifest.json",
      "scripts/architecture/cli.mjs",
      "scripts/architecture/contracts.mjs",
      ".github/workflows/ci.yml",
      "scripts/verify/fixtures/memory-v0-benchmark.json",
    ]);
    const fileExists = (rel: string) => live.has(rel);

    for (const trigger of [
      "package.json",
      "pnpm-lock.yaml",
      "tsconfig.json",
      "tsconfig.server.json",
      "biome.json",
      "vitest.config.ts",
      "src/server/infra/vitest-setup.ts",
      "src/server/infra/test-scope-fixture.ts",
      "src/web/happy-dom-fixture.ts",
      "scripts/verify/fixtures/memory-v0-benchmark.json",
    ]) {
      const plan = planAffectedVerification([trigger, "src/alpha/mod.ts"], { fileExists });
      expect(plan).toMatchObject({ vitestMode: "all", fullSuiteReason: trigger, relatedFiles: [] });
    }

    expect(planAffectedVerification(["src/old.ts", "README.md"], { fileExists })).toMatchObject({
      vitestMode: "all",
      fullSuiteReason: "deleted:src/old.ts",
      relatedFiles: [],
    });
    expect(planAffectedVerification(["docs/removed.md"], { fileExists })).toMatchObject({
      vitestMode: "none",
    });
    expect(
      planAffectedVerification(["src/old.ts", "src/alpha/mod.ts"], { fileExists }),
    ).toMatchObject({
      vitestMode: "all",
      fullSuiteReason: "deleted:src/old.ts",
    });

    const mixed = planAffectedVerification(
      ["src\\alpha\\mod.ts", "src\\alpha\\mod.test.ts", "src\\alpha\\types.d.ts", "README.md"],
      { fileExists },
    );
    expect(mixed).toMatchObject({
      vitestMode: "related",
      fullSuiteReason: null,
      archContractsReason: null,
      relatedFiles: ["src/alpha/mod.test.ts", "src/alpha/mod.ts"],
    });
    expect(planAffectedVerification(["README.md"], { fileExists })).toMatchObject({
      vitestMode: "none",
      archContractsReason: null,
    });

    for (const trigger of [
      "module.manifest.json",
      "src/server/memory/module.manifest.json",
      "scripts/architecture/cli.mjs",
      "scripts/architecture/contracts.mjs",
      ".github/workflows/ci.yml",
    ]) {
      expect(planAffectedVerification([trigger], { fileExists })).toMatchObject({
        vitestMode: "contracts",
        fullSuiteReason: null,
        archContractsReason: trigger,
        relatedFiles: [],
      });
    }

    expect(
      planAffectedVerification(["src/server/memory/module.manifest.json", "src/alpha/mod.ts"], {
        fileExists,
      }),
    ).toMatchObject({
      vitestMode: "related",
      fullSuiteReason: null,
      archContractsReason: "src/server/memory/module.manifest.json",
      relatedFiles: ["src/alpha/mod.ts"],
    });
  });

  describe("Git change collection", () => {
    let template: string;
    beforeAll(() => {
      template = mkdtempSync(path.join(tmpdir(), "mgb-git-template-"));
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", template, ...args], { stdio: "pipe" });
      mkdirSync(path.join(template, "src"));
      writeFileSync(path.join(template, "README.md"), "# base\n");
      writeFileSync(path.join(template, "src", "a.ts"), "export const v = 1;\n");
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@local.invalid");
      git("add", ".");
      git("commit", "-m", "init");
      git("checkout", "-b", "feat/x");
      writeFileSync(path.join(template, "src", "a.ts"), "export const v = 2;\n");
      git("commit", "-am", "update");
    });
    afterAll(() => rmSync(template, { recursive: true, force: true, maxRetries: 5 }));

    function checkout() {
      const repo = makeDir();
      cpSync(template, repo, { recursive: true });
      return repo;
    }

    it("falls back to the feature branch diff for a clean checkout", () => {
      const repo = checkout();
      const result = collectGitChangedFiles(undefined, repo);
      expect(result.label).toMatch(/^main \(/);
      expect(result.files).toEqual(["src/a.ts"]);
      expectDryBase(repo, "HEAD (merge-base ");
    });

    it("prefers @{upstream} before origin/main and main when configured", () => {
      const remote = makeDir();
      execFileSync("git", ["init", "--bare", remote], { stdio: "pipe" });

      const repo = checkout();
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
      git("remote", "add", "origin", remote);
      git("push", "-u", "origin", "feat/x");
      writeFileSync(path.join(repo, "src", "upstream-only.ts"), "export const u = 1;\n");
      git("add", ".");
      git("commit", "-m", "ahead of upstream");

      const result = collectGitChangedFiles(undefined, repo);
      expect(result.label).toMatch(/^@\{upstream\} \(/);
      expect(result.files).toEqual(["src/upstream-only.ts"]);
    });

    it("keeps non-ASCII staged and untracked paths intact with --base", () => {
      const repo = checkout();
      writeFileSync(path.join(repo, "src", "新增.ts"), "");
      execFileSync("git", ["-C", repo, "add", "."]);
      writeFileSync(path.join(repo, "src", "未跟踪.ts"), "");
      expect(collectGitChangedFiles("HEAD", repo).files).toEqual(["src/新增.ts", "src/未跟踪.ts"]);
    });

    it("does not attest execution when related tests are absent or skipped", () => {
      const repo = checkout();
      const script = path.join(repo, "scripts", "test-changed.mjs");
      cpSync(TEST_CHANGED_SCRIPT, script);
      writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
      symlinkSync(
        path.join(REPO_ROOT, "node_modules"),
        path.join(repo, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const run = () => {
        const result = spawnSync(process.execPath, [script, "--base", "HEAD"], {
          cwd: repo,
          encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "").verification;
      };
      expect(run()).toBe("no_tests");
      const test = path.join(repo, "src", "a.test.ts");
      writeFileSync(test, `import { it } from "vitest"; it.skip("skipped", () => {});`);
      expect(run()).toBe("no_tests");
      writeFileSync(test, `import { it } from "vitest"; it("runs", () => {});`);
      expect(run()).toBe("executed");
    });

    it("combines local edits and untracked files with the branch or explicit base", () => {
      const repo = checkout();
      writeFileSync(path.join(repo, "README.md"), "# next\n");
      writeFileSync(path.join(repo, "src", "b.ts"), "export const u = 1;\n");
      const wt = collectGitChangedFiles(undefined, repo);
      expect(wt.label).toBe("working tree vs HEAD");
      expect(wt.files).toEqual(["README.md", "src/b.ts"]);
      expect(wt.fallback?.().files).toEqual(["README.md", "src/a.ts", "src/b.ts"]);
      expect(collectGitChangedFiles("main", repo).files).toEqual([
        "README.md",
        "src/a.ts",
        "src/b.ts",
      ]);
    });
  });

  it("collects CoW sandbox changes from cow-baseline.json, linked origin, and fallback", () => {
    const cow = makeDir();
    mkdirSync(path.join(cow, ".desk"), { recursive: true });
    mkdirSync(path.join(cow, "src"), { recursive: true });
    const s = "export const s = 1;\n";
    writeFileSync(path.join(cow, "src", "stable.ts"), s);
    writeFileSync(path.join(cow, "src", "changed.ts"), "export const c = 2;\n");
    writeFileSync(path.join(cow, "src", "added.ts"), "export const a = 1;\n");
    for (const cache of [".vitest", ".worktrees", "memory", "workspaces"]) {
      mkdirSync(path.join(cow, cache));
      writeFileSync(path.join(cow, cache, "noise.ts"), "");
    }
    writeFileSync(path.join(cow, "desk.sqlite"), "db");
    writeFileSync(path.join(cow, ".env"), "K=V");
    writeFileSync(
      path.join(cow, ".desk", "cow-baseline.json"),
      JSON.stringify({
        baseManifest: {
          "src/stable.ts": { size: Buffer.byteLength(s), sha256: sha256(s) },
          "src/changed.ts": { size: Buffer.byteLength(s), sha256: sha256(s) },
          "src/deleted.ts": { size: 4, sha256: "00".repeat(32) },
        },
      }),
    );
    expect(collectCowSandboxChangedFiles(cow).files).toEqual([
      "src/added.ts",
      "src/changed.ts",
      "src/deleted.ts",
    ]);

    const origin = makeDir();
    mkdirSync(path.join(origin, "node_modules", "p"), { recursive: true });
    mkdirSync(path.join(origin, "src"), { recursive: true });
    writeFileSync(path.join(origin, "src", "stable.ts"), s);
    const linked = makeDir();
    mkdirSync(path.join(linked, "src"), { recursive: true });
    writeFileSync(path.join(linked, "src", "stable.ts"), s);
    writeFileSync(path.join(linked, "src", "extra.ts"), s);
    symlinkSync(
      path.join(origin, "node_modules"),
      path.join(linked, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(collectCowSandboxChangedFiles(linked).files).toEqual(["src/extra.ts"]);
    expect(collectCowSandboxChangedFiles(makeDir()).files).toEqual(["package.json"]);
  });

  function expectDryBase(root: string, label: string) {
    const script = path.join(root, "scripts", "test-changed.mjs");
    if (root !== REPO_ROOT) cpSync(TEST_CHANGED_SCRIPT, script);
    const dry = spawnSync(process.execPath, [script, "--dry", "--base", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`[test:changed] 基准：${label}`);
    expect(dry.stdout).toContain('"verification":"dry_run"');
  }

  it("enforces CLI --base validation and --dry contract", () => {
    expect(parseCliArgs(["--", "--dry", "--base", "origin/main"])).toEqual({
      ok: true,
      dry: true,
      baseRef: "origin/main",
    });
    expect(parseCliArgs(["--base"]).ok).toBe(false);
    expect(parseCliArgs(["--base", "--dry"]).ok).toBe(false);

    const bad = spawnSync(process.execPath, [TEST_CHANGED_SCRIPT, "--base"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr.trim()).toBe("[test:changed] Missing git ref after --base");
    for (const args of [["--unknown"], ["--base", "--dry"], ["--base="], ["--dry", "extra"]]) {
      const invalid = spawnSync(process.execPath, [TEST_CHANGED_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      expect(invalid.status, args.join(" ")).toBe(1);
      expect(invalid.stderr).toMatch(
        /\[test:changed\].*(Unknown option|Missing git ref|Unexpected argument)/,
      );
    }

    expectDryBase(makeDir(), "cow_isolated (full fallback)");
    expectDryBase(REPO_ROOT, existsSync(path.join(REPO_ROOT, ".git")) ? "HEAD" : "cow_isolated");
  });
});

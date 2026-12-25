import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { evaluateBudgets, normalizeCliArgs, renderMarkdown, runCli } from "./cli.mjs";

function initGitFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mgb-arch-cli-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (relPath, content) => {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  const addModule = (id, manifest = {}) => {
    write(
      `src/server/${id}/module.manifest.json`,
      JSON.stringify({ id, ports: [], db: [], tables: [], ...manifest }),
    );
    write(`src/server/${id}/module.ts`, `export const ${id}Id = "${id}";\n`);
  };
  write(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  git("init", "-q");
  const commit = (msg) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      msg,
    );
    return git("rev-parse", "HEAD");
  };
  return { dir, git, write, addModule, commit };
}

it("normalizes optional -- separator forwarded after subcommand", () => {
  expect(normalizeCliArgs(["report", "--", "--base", "HEAD~1", "--enforce-budgets"])).toEqual([
    "report",
    "--base",
    "HEAD~1",
    "--enforce-budgets",
  ]);
  expect(normalizeCliArgs(["report", "--base", "HEAD~1"])).toEqual(["report", "--base", "HEAD~1"]);
});

it("blocks when --enforce-budgets is enabled and unused signals or hardcodedModuleRefs exist", () => {
  const cleanAudit = {
    files: 5,
    modules: [],
    edges: [],
    violations: [],
    signals: [],
    hardcodedModuleRefs: 0,
  };
  expect(evaluateBudgets(cleanAudit, null, { enforce: true })).toMatchObject({
    enforced: true,
    ok: true,
    failures: [],
    warnings: [],
  });

  const signalAudit = { ...cleanAudit, signals: ["alpha: no direct reference to db.getTopic"] };
  const signalEnforced = evaluateBudgets(signalAudit, null, { enforce: true });
  expect(signalEnforced.ok).toBe(false);
  expect(signalEnforced.failures.map((f) => f.id)).toEqual(["unused-capability-signals"]);
  expect(evaluateBudgets(signalAudit, null, { enforce: false }).ok).toBe(true);

  const hardcodedAudit = { ...cleanAudit, hardcodedModuleRefs: 2 };
  const hardcodedEnforced = evaluateBudgets(hardcodedAudit, null, { enforce: true });
  expect(hardcodedEnforced.ok).toBe(false);
  expect(hardcodedEnforced.failures.map((f) => f.id)).toEqual(["hardcoded-module-refs"]);
});

it("emits non-blocking cross-module coupling warning when diff touches kernel and >=3 modules", () => {
  const cleanAudit = {
    files: 10,
    modules: [],
    edges: [],
    violations: [],
    signals: [],
    hardcodedModuleRefs: 0,
  };
  const couplingDiff = {
    parent: "abcdef1234567890",
    files: ["src/server/core/session.ts"],
    production: ["src/server/core/session.ts"],
    kernel: ["src/server/core/session.ts"],
    composition: [],
    modules: ["alpha", "beta", "gamma"],
    changes: [],
  };
  const budgets = evaluateBudgets(cleanAudit, couplingDiff, { enforce: true });
  expect(budgets.ok).toBe(true);
  expect(budgets.failures).toEqual([]);
  expect(budgets.warnings).toHaveLength(1);
  expect(budgets.warnings[0]).toMatchObject({
    id: "cross-module-kernel-coupling",
    blocking: false,
    kernelFiles: ["src/server/core/session.ts"],
    modules: ["alpha", "beta", "gamma"],
  });

  const md = renderMarkdown({ ...cleanAudit, diff: couplingDiff, budgets }, "report", false);
  expect(md).toContain("> [!WARNING]");
  expect(md).toContain("跨模块高耦合审查警告（非阻断 / Advisory）");
  expect(md).toContain("**PASS**");

  // Touching only 2 modules + kernel should NOT trigger the warning
  const twoModDiff = { ...couplingDiff, modules: ["alpha", "beta"] };
  expect(evaluateBudgets(cleanAudit, twoModDiff, { enforce: true }).warnings).toEqual([]);
});

it("runs end-to-end report with --enforce-budgets, baseline deltas, and coupling callout", () => {
  const { dir, write, addModule, commit } = initGitFixture();
  addModule("alpha");
  addModule("beta");
  addModule("gamma");
  write("src/server/core/kernel.ts", "export const k = 1;\n");
  write("src/server/app.ts", "export const app = 1;\n");
  const baseSha = commit("initial");

  // 1. Touch kernel + 3 modules cleanly -> PASS with non-blocking warning
  write("src/server/core/kernel.ts", "export const k = 2;\n");
  write("src/server/alpha/module.ts", 'export const alphaId = "alpha-v2";\n');
  write("src/server/beta/module.ts", 'export const betaId = "beta-v2";\n');
  write("src/server/gamma/module.ts", 'export const gammaId = "gamma-v2";\n');

  const passRun = runCli(
    ["report", "--", "--static-only", "--base", baseSha, "--enforce-budgets", "--out", "out-pass"],
    dir,
  );
  expect(passRun.failed).toBe(false);
  expect(passRun.report.budgets.ok).toBe(true);
  expect(passRun.report.budgets.warnings).toHaveLength(1);
  expect(passRun.report.diff.metrics.deltas).toMatchObject({
    violations: 0,
    signals: 0,
    hardcodedModuleRefs: 0,
  });
  expect(passRun.md).toContain("> [!WARNING]");
  expect(passRun.md).toContain("硬编码模块引用 (`hardcodedModuleRefs`)");
  expect(existsSync(path.join(dir, "out-pass/architecture.json"))).toBe(true);
  const parsedJson = JSON.parse(readFileSync(path.join(dir, "out-pass/architecture.json"), "utf8"));
  expect(parsedJson.hardcodedModuleRefs).toBe(0);
  expect(parsedJson.budgets.enforced).toBe(true);

  // 2. Introduce unused manifest db capability -> FAIL under --enforce-budgets, PASS without it
  addModule("alpha", { db: ["getTopic"] });
  const failSignalRun = runCli(
    ["report", "--static-only", "--base", baseSha, "--enforce-budgets", "--out", "out-signal"],
    dir,
  );
  expect(failSignalRun.failed).toBe(true);
  expect(failSignalRun.report.signals).toHaveLength(1);
  expect(failSignalRun.report.diff.metrics.deltas.signals).toBe(1);
  expect(failSignalRun.report.budgets.failures.map((f) => f.id)).toEqual([
    "unused-capability-signals",
  ]);
  expect(failSignalRun.md).toContain("**FAIL**");

  const observeOnlyRun = runCli(
    ["report", "--static-only", "--base", baseSha, "--out", "out-observe"],
    dir,
  );
  expect(observeOnlyRun.failed).toBe(false);

  // 3. Clear unused signal and introduce hardcoded module ref in app.ts -> FAIL
  addModule("alpha", { db: [] });
  write("src/server/app.ts", 'export const hardcoded = "alpha";\n');
  const failHardcodedRun = runCli(
    ["report", "--static-only", "--base", baseSha, "--enforce-budgets", "--out", "out-hardcoded"],
    dir,
  );
  expect(failHardcodedRun.failed).toBe(true);
  expect(failHardcodedRun.report.hardcodedModuleRefs).toBe(1);
  expect(failHardcodedRun.report.diff.metrics.deltas.hardcodedModuleRefs).toBe(1);
  expect(failHardcodedRun.report.budgets.failures.map((f) => f.id)).toEqual([
    "hardcoded-module-refs",
  ]);
});

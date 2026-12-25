import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { diff, history, summarize } from "./history.mjs";
import { scan } from "./scan.mjs";

it("keeps directional denominators, separates broad changes and ignores test-only commits", () => {
  const ids = ["aa", "bb", "cc", "dd", "ee"];
  const records = [["aa", "bb"], ["aa"], ids].map((names, i) => ({
    sha: String(i),
    files: names.map((n) => `src/server/${n}/module.ts`),
  }));
  records.push({
    sha: "test",
    files: ["src/server/aa/module.test.ts", "src/server/bb/x-fixture.ts"],
  });
  const s = summarize(records, ids);
  expect(s.sampleSize).toBe(2);
  expect(s.broad).toHaveLength(1);
  expect(s.pairs.map((p) => [p.from, p.conditional, p.jaccard])).toEqual([
    ["bb", 1, 0.5],
    ["aa", 0.5, 0.5],
  ]);
  expect(summarize([], ids).pairs).toEqual([]);
});

it("includes unstaged, staged and untracked changes without changing the index or accepting an unknown ref", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fitness history "));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  const write = (name, value) => {
    const f = path.join(dir, "src/server", name);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, value);
  };
  const base = { id: "aa", ports: [], db: [], tables: [] };
  write("aa/module.manifest.json", JSON.stringify(base));
  write("aa/module.ts", "export {}");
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
    "start",
  );
  expect(diff(dir, [base], "HEAD").files).toEqual([]);
  write("aa/module.ts", "export const n=1");
  git("add", ".");
  write("core/space name.ts", "export {}");
  const changed = { ...base, ports: ["dispatch"] };
  write("aa/module.manifest.json", JSON.stringify(changed));
  const stage = git("diff", "--cached");
  const result = diff(dir, [changed], "HEAD");
  expect(result.files).toHaveLength(3);
  expect(result.kernel).toEqual(["src/server/core/space name.ts"]);
  expect(result.changes[0].added).toEqual(["dispatch"]);
  expect(git("diff", "--cached")).toEqual(stage);
  expect(history(dir, ["aa"], 1).sampleSize).toBe(1);
  expect(() => diff(dir, [base], "missing")).toThrow();
});

it("computes baseline metric deltas and tracks builtin-modules.ts as composition", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fitness-metrics-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  git("init", "-q");
  const write = (relPath, value) => {
    const f = path.join(dir, relPath);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, value);
  };
  write(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  write("src/server/core/shared.ts", "export const s = 1;\n");
  write(
    "src/server/aa/module.manifest.json",
    JSON.stringify({ id: "aa", ports: [], db: [], tables: [] }),
  );
  write("src/server/aa/module.ts", "export const aa = 1;\n");
  write("src/server/app.ts", "export const app = 1;\n");
  write("src/server/builtin-modules.ts", "export const reg = [];\n");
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
    "base",
  );

  // Clean workspace: deltas are all zero
  const cleanAudit = scan(dir);
  const cleanDiff = diff(dir, cleanAudit.modules, "HEAD", cleanAudit);
  expect(cleanDiff.metrics.deltas).toEqual({
    files: 0,
    edges: 0,
    violations: 0,
    signals: 0,
    hardcodedModuleRefs: 0,
    moduleExternalRefs: [],
  });

  // Add external ref in module aa, unused signal, hardcoded ref in app.ts, and touch builtin-modules.ts
  write(
    "src/server/aa/module.manifest.json",
    JSON.stringify({ id: "aa", ports: [], db: ["getTopic"], tables: [] }),
  );
  write("src/server/aa/module.ts", 'import { s } from "../core/shared.js"; export const aa = s;\n');
  write("src/server/app.ts", 'export const leaked = "aa";\n');
  write(
    "src/server/builtin-modules.ts",
    'import { aa } from "./aa/module.js"; export const reg = [aa];\n',
  );

  const nextAudit = scan(dir);
  const nextDiff = diff(dir, nextAudit.modules, "HEAD", nextAudit);
  expect(nextDiff.composition).toEqual(
    expect.arrayContaining(["src/server/app.ts", "src/server/builtin-modules.ts"]),
  );
  expect(nextDiff.metrics.base).toMatchObject({
    violations: 0,
    signals: 0,
    hardcodedModuleRefs: 0,
  });
  expect(nextDiff.metrics.current).toMatchObject({
    violations: 1,
    signals: 1,
    hardcodedModuleRefs: 1,
  });
  expect(nextDiff.metrics.deltas).toEqual({
    files: 0,
    edges: 2,
    violations: 1,
    signals: 1,
    hardcodedModuleRefs: 1,
    moduleExternalRefs: [{ id: "aa", before: 0, after: 1, delta: 1 }],
  });
});

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { diff, history, summarize } from "./history.mjs";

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

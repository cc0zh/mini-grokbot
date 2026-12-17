import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkspaceManifestEntry } from "./workspace-fs.js";
import {
  compileGitignoreText,
  createWorkspaceIgnoreMatcher,
  filterManifestByWorkspaceIgnore,
  isMandatoryWorkspaceIgnored,
} from "./workspace-ignore.js";

describe("state/workspace-ignore .gitignore rules, !negation, nested hierarchies & mandatory ignores", () => {
  it("always ignores mandatory directories (.desk, .git, node_modules, .venv, .mgb-tmp), .traces, and .sqlite files", () => {
    for (const dir of [".desk", ".git", "node_modules", ".venv", ".mgb-tmp", "run.traces"]) {
      expect(isMandatoryWorkspaceIgnored(dir, true)).toBe(true);
    }
    expect(isMandatoryWorkspaceIgnored("desk.sqlite", false)).toBe(true);
    expect(isMandatoryWorkspaceIgnored("desk.sqlite-wal", false)).toBe(true);
    expect(isMandatoryWorkspaceIgnored("desk.sqlite-shm", false)).toBe(true);
    expect(isMandatoryWorkspaceIgnored("src", true)).toBe(false);
    expect(isMandatoryWorkspaceIgnored("calc.js", false)).toBe(false);
  });

  it("evaluates root and nested .gitignore patterns including comments, dir-only rules, ** globs, and !important.log negation", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-gitignore-"));
    try {
      mkdirSync(join(root, "src", "generated"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(
        join(root, ".gitignore"),
        [
          "# repo ignore",
          ".env",
          "dist/",
          "*.log",
          "!important.log",
          "**/temp?.tmp",
          "\\#literal-hash.txt",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(root, "src", ".gitignore"),
        ["generated/", "*.snap", "!keep.snap"].join("\n"),
        "utf8",
      );

      expect(compileGitignoreText("# comment\n\n  \n*.log\n!important.log")).toHaveLength(2);

      const matcher = createWorkspaceIgnoreMatcher(root);
      expect(matcher.isIgnored("src/calc.js", false)).toBe(false);
      expect(matcher.isIgnored("important.log", false)).toBe(false);
      expect(matcher.isIgnored("noise.log", false)).toBe(true);
      expect(matcher.isIgnored(".env", false)).toBe(true);
      expect(matcher.isIgnored("dist", true)).toBe(true);
      expect(matcher.isIgnored("dist/bundle.js", false)).toBe(true);
      expect(matcher.isIgnored("src/deep/temp1.tmp", false)).toBe(true);
      expect(matcher.isIgnored("#literal-hash.txt", false)).toBe(true);
      expect(matcher.isIgnored("src/generated/out.ts", false)).toBe(true);
      expect(matcher.isIgnored("src/a.snap", false)).toBe(true);
      expect(matcher.isIgnored("src/keep.snap", false)).toBe(false);
      expect(matcher.isIgnored(".desk/blobs/abc", false)).toBe(true);

      const entry: WorkspaceManifestEntry = { sha256: "a".repeat(64), size: 10, mtimeMs: 1 };
      const filtered = filterManifestByWorkspaceIgnore(root, {
        "src/calc.js": entry,
        "important.log": entry,
        "noise.log": entry,
        ".env": entry,
        "dist/bundle.js": entry,
      });
      expect(Object.keys(filtered).sort()).toEqual(["important.log", "src/calc.js"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

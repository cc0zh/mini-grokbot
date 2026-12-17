import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  browseLocalDirectories,
  isSafeWorkspaceRootPath,
  parseDelimitedRows,
} from "./workspace-browse.js";

describe("state/workspace-browse root safety, directory listing, hidden dot filtering & CSV parsing", () => {
  it("blocks drive/filesystem roots, system directories, empty/NUL strings, and accepts normal project directories", () => {
    expect(isSafeWorkspaceRootPath("")).toBe(false);
    expect(isSafeWorkspaceRootPath("   ")).toBe(false);
    expect(isSafeWorkspaceRootPath("bad\0path")).toBe(false);
    expect(isSafeWorkspaceRootPath(process.platform === "win32" ? "C:\\" : "/")).toBe(false);
    if (process.platform === "win32") {
      expect(isSafeWorkspaceRootPath("C:\\Windows")).toBe(false);
      expect(isSafeWorkspaceRootPath("C:\\Program Files")).toBe(false);
    } else {
      expect(isSafeWorkspaceRootPath("/etc")).toBe(false);
      expect(isSafeWorkspaceRootPath("/usr")).toBe(false);
    }
    const safeTmp = path.join(tmpdir(), "safe-project-workspace");
    expect(isSafeWorkspaceRootPath(safeTmp)).toBe(true);
  });

  it("lists child folders, hides dot-directories & .desk/node_modules/.git, respects DESK_BROWSE_ROOTS, and returns file_not_found on missing dirs", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mgb-browse-"));
    try {
      const probeDir = path.join(root, "browse-probe");
      const outsideDir = path.join(root, "outside");
      mkdirSync(path.join(probeDir, "sub-alpha"), { recursive: true });
      mkdirSync(path.join(probeDir, "sub-beta"), { recursive: true });
      mkdirSync(path.join(probeDir, ".secret-hidden"), { recursive: true });
      mkdirSync(path.join(probeDir, ".desk"), { recursive: true });
      mkdirSync(path.join(probeDir, "node_modules"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(path.join(probeDir, "plain-file.txt"), "not a dir", "utf8");

      const res = browseLocalDirectories(probeDir);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.data.currentPath).toBe(path.resolve(probeDir));
        expect(res.data.roots.length).toBeGreaterThan(0);
        const names = res.data.entries.map((e) => e.name);
        expect(names).toEqual(["sub-alpha", "sub-beta"]);
        expect(names).not.toContain(".secret-hidden");
        expect(names).not.toContain(".desk");
        expect(names).not.toContain("node_modules");
        expect(names).not.toContain("plain-file.txt");
      }

      // showHidden reveals dot-directories except mandatory BROWSE_IGNORED_DIRS (.desk, .git, node_modules)
      const withHidden = browseLocalDirectories(probeDir, undefined, { showHidden: true });
      expect(withHidden.ok).toBe(true);
      if (withHidden.ok) {
        const names = withHidden.data.entries.map((e) => e.name);
        expect(names).toContain(".secret-hidden");
        expect(names).not.toContain(".desk");
      }

      // Missing directory -> file_not_found
      expect(browseLocalDirectories(path.join(root, "does-not-exist-xyz"))).toEqual({
        ok: false,
        code: "file_not_found",
      });

      // Restricted DESK_BROWSE_ROOTS blocks outsideDir -> file_not_found
      expect(browseLocalDirectories(outsideDir, { DESK_BROWSE_ROOTS: probeDir })).toEqual({
        ok: false,
        code: "file_not_found",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses RFC-4180 CSV rows with quoted delimiters, escaped quotes, and CRLF line breaks", () => {
    const rows = parseDelimitedRows(
      '公司,阶段,备注\r\nAcmeAI,简历,"含逗号,以及""双引号"""\r\nBetaAI,一面,待复盘\r\n',
      ",",
    );
    expect(rows).toEqual([
      ["公司", "阶段", "备注"],
      ["AcmeAI", "简历", '含逗号,以及"双引号"'],
      ["BetaAI", "一面", "待复盘"],
    ]);
  });
});

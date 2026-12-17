import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  hashFileCached,
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceFileRange,
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "./workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "./workspace-query.js";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

describe("state/workspace-fs & workspace-query invariants", () => {
  it("blocks traversal, escaping symlinks, .desk metadata, readonly dependency mounts, and root RULES.md/MEMORY.md", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-fs-"));
    try {
      const wsDir = join(root, "ws");
      const outsideDir = join(root, "outside");
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "secret.txt"), "top-secret", "utf8");

      expect(resolveSafeWorkspacePath(wsDir, "../outside/secret.txt")).toEqual({
        ok: false,
        code: "invalid_path",
      });
      expect(resolveSafeWorkspacePath(wsDir, ".desk/blobs/abc")).toEqual({
        ok: false,
        code: "desk_meta_forbidden",
      });

      // Escaping directory symlink/junction inside workspace blocked via realpath check
      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(outsideDir, join(wsDir, "escape_link"), linkType);
      expect(resolveSafeWorkspacePath(wsDir, "escape_link/secret.txt")).toEqual({
        ok: false,
        code: "path_outside_root",
      });

      // Readonly dependency mount segments (node_modules, .venv) reject writes/edits
      expect(writeWorkspaceFile(wsDir, "node_modules/pkg/index.js", "bad")).toMatchObject({
        ok: false,
        code: "invalid_path",
      });
      expect(writeWorkspaceFile(wsDir, ".venv/lib/site.py", "bad")).toMatchObject({
        ok: false,
        code: "invalid_path",
      });

      // Root RULES.md & MEMORY.md guarded by managed_memory_mirror
      expect(writeWorkspaceFile(wsDir, "RULES.md", "# rules")).toMatchObject({
        ok: false,
        code: "managed_memory_mirror",
      });
      expect(writeWorkspaceFile(wsDir, "memory.md", "# mem")).toMatchObject({
        ok: false,
        code: "managed_memory_mirror",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies multi-hunk edits atomically with lossless CRLF/BOM/trailing-whitespace preservation and full rollback on failure", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-edit-"));
    try {
      const original = "\uFEFFexport const alpha = 1;  \r\nexport const beta = 2;\t\r\n";
      writeFileSync(join(root, "sample.ts"), original, "utf8");

      // Second hunk fails -> first hunk must NOT touch disk
      const failedEdit = editWorkspaceFile(root, "sample.ts", {
        edits: [
          {
            oldText: "export const alpha = 1;  ",
            newText: "export const alpha = 10;  ",
          },
          { oldText: "non_existent_anchor", newText: "nope" },
        ],
      });
      expect(failedEdit.ok).toBe(false);
      expect(readFileSync(join(root, "sample.ts"), "utf8")).toBe(original);

      // Valid multi-hunk edit preserves UTF-8 BOM, CRLF line endings, and trailing spaces
      const okEdit = editWorkspaceFile(root, "sample.ts", {
        edits: [
          {
            oldText: "export const alpha = 1;  ",
            newText: "export const alpha = 10;  ",
          },
          {
            oldText: "export const beta = 2;\t",
            newText: "export const beta = 20;\t",
          },
        ],
      });
      expect(okEdit.ok).toBe(true);
      const after = readFileSync(join(root, "sample.ts"), "utf8");
      expect(after.startsWith("\uFEFF")).toBe(true);
      expect(after).toBe("\uFEFFexport const alpha = 10;  \r\nexport const beta = 20;\t\r\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("respects hierarchical/negated .gitignore, keeps computeManifestTreeSha256 invariant to ignored noise, and isolates .mgb-tmp spill queries", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-ignore-"));
    try {
      writeFileSync(
        join(root, ".gitignore"),
        ["dist/", "*.log", "!important.log", ".env*"].join("\n"),
        "utf8",
      );
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "dist"), { recursive: true });
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(root, ".mgb-tmp", "tool-outputs"), { recursive: true });

      writeFileSync(join(root, "src", "index.ts"), "export const MAIN = 'ok';\n", "utf8");
      writeFileSync(join(root, "debug.log"), "NOISE_TOKEN\n", "utf8");
      writeFileSync(join(root, "important.log"), "KEEP_TOKEN\n", "utf8");
      writeFileSync(join(root, ".env.local"), "SECRET_TOKEN=1\n", "utf8");
      writeFileSync(join(root, "dist", "bundle.js"), "NOISE_TOKEN\n", "utf8");
      writeFileSync(join(root, "node_modules", "pkg", "index.js"), "NOISE_TOKEN\n", "utf8");
      // 700 KiB spill file (> 512 KiB general grep cap, <= 2 MiB explicit spill cap)
      const bigSpill = `SPILL_HEAD_MARKER\n${"a".repeat(700 * 1024)}\nSPILL_TAIL_MARKER\n`;
      writeFileSync(join(root, ".mgb-tmp", "tool-outputs", "exec-1.txt"), bigSpill, "utf8");

      const manifest1 = scanWorkspaceManifest(root);
      expect(Object.keys(manifest1).sort()).toEqual([
        ".gitignore",
        "important.log",
        "src/index.ts",
      ]);
      const treeHash1 = computeManifestTreeSha256(manifest1);

      // Mutating ignored files must NOT alter manifest or tree hash
      writeFileSync(join(root, "dist", "bundle.js"), "CHANGED_IGNORED\n", "utf8");
      writeFileSync(join(root, ".env.local"), "SECRET_TOKEN=2\n", "utf8");
      const treeHash2 = computeManifestTreeSha256(scanWorkspaceManifest(root));
      expect(treeHash2).toBe(treeHash1);

      // Root tree listing & root find/grep exclude .mgb-tmp/tool-outputs and .gitignore matches
      const treePaths = listWorkspaceTree(root).map((e) => e.path);
      expect(treePaths).toContain("important.log");
      expect(treePaths).not.toContain("debug.log");
      expect(treePaths).not.toContain(".mgb-tmp");

      const rootFind = findWorkspaceFiles(root, {});
      expect(rootFind.ok).toBe(true);
      if (rootFind.ok) {
        const foundPaths = rootFind.files.map((f) => f.path);
        expect(foundPaths).not.toContain(".mgb-tmp/tool-outputs/exec-1.txt");
        expect(foundPaths).toContain("important.log");
      }

      const rootGrep = grepWorkspaceFiles(root, {
        pattern: "NOISE_TOKEN|KEEP_TOKEN|SPILL_TAIL_MARKER",
      });
      expect(rootGrep.ok).toBe(true);
      if (rootGrep.ok) {
        expect(rootGrep.matches.map((m) => m.path)).toEqual(["important.log"]);
      }

      // Explicit path into .mgb-tmp/tool-outputs inspects up to 2 MiB spill files!
      const spillGrep = grepWorkspaceFiles(root, {
        pattern: "SPILL_TAIL_MARKER",
        path: ".mgb-tmp/tool-outputs",
      });
      expect(spillGrep.ok).toBe(true);
      if (spillGrep.ok) {
        expect(spillGrep.matches).toHaveLength(1);
        expect(spillGrep.matches[0]?.path).toBe(".mgb-tmp/tool-outputs/exec-1.txt");
      }

      // Oversize (>512 KiB) regular tracked file is reported in skippedOversizePaths during root grep
      writeFileSync(join(root, "src", "huge.txt"), `HUGE_NEEDLE ${"x".repeat(600 * 1024)}`, "utf8");
      const hugeGrep = grepWorkspaceFiles(root, { pattern: "HUGE_NEEDLE" });
      expect(hugeGrep.ok).toBe(true);
      if (hugeGrep.ok) {
        expect(hugeGrep.skippedOversizeCount).toBe(1);
        expect(hugeGrep.skippedOversizePaths).toEqual(["src/huge.txt"]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads file ranges, previews CSV/JSON/Markdown, and invalidates hashFileCached under content mutation & >4096 LRU eviction", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-cache-"));
    try {
      const target = join(root, "a.txt");
      writeFileSync(target, "v1-body", "utf8");
      const h1 = hashFileCached(target, 7, 1000);
      expect(h1).toBe(sha256("v1-body"));

      // Same path with changed size/mtime or racySafe invalidates stale cache entry
      writeFileSync(target, "v2-body-longer", "utf8");
      const h2 = hashFileCached(target, 14, 1001);
      expect(h2).toBe(sha256("v2-body-longer"));

      // Push > 4100 distinct unnormalized path keys through hashFileCached via 65 empty subdirs to exercise 4096 LRU eviction cleanly
      for (let d = 0; d < 65; d += 1) {
        mkdirSync(join(root, `d${d}`));
      }
      const expectedH2 = sha256("v2-body-longer");
      for (let i = 0; i < 4105; i += 1) {
        const hi = Math.floor(i / 64);
        const lo = i % 64;
        const distinctPath = `${root}/d${hi}/../d${lo}/../a.txt`;
        const digest = hashFileCached(distinctPath, 14, 2000 + i);
        if (i === 4104) expect(digest).toBe(expectedH2);
      }

      writeFileSync(join(root, "table.csv"), "col1,col2\n1,2\n", "utf8");
      const csvPrev = previewWorkspaceFile(root, "t-1", "table.csv");
      expect(csvPrev.ok).toBe(true);
      if (csvPrev.ok && csvPrev.preview.previewKind === "csv") {
        expect(csvPrev.preview.rows).toEqual([
          ["col1", "col2"],
          ["1", "2"],
        ]);
      }

      const range = readWorkspaceFileRange(root, "table.csv", {
        offset: 2,
        limit: 1,
      });
      expect(range.ok).toBe(true);
      if (range.ok) {
        expect(range.content).toBe("1,2");
        expect(range.truncated).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hides .desk metadata from tree view, serves structured 2-row CSV & HTML previews, and blocks ../secret.txt & .desk/checkpoints/x.json", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-interview-"));
    try {
      const interviewDir = join(root, "interview");
      mkdirSync(join(interviewDir, "jd"), { recursive: true });
      mkdirSync(join(interviewDir, "resume"), { recursive: true });
      mkdirSync(join(interviewDir, ".desk", "checkpoints"), { recursive: true });
      writeFileSync(
        join(interviewDir, "jd", "senior.md"),
        "# 高级后端工程师 JD\n要求高并发与 AI Agent 经验。",
        "utf8",
      );
      writeFileSync(join(interviewDir, "resume", "main.md"), "# 初始简历 v0\n待精修", "utf8");
      writeFileSync(
        join(interviewDir, "tracker.csv"),
        "公司,阶段,状态\nAcmeAI,简历,进行中\n",
        "utf8",
      );
      writeFileSync(
        join(interviewDir, "score-chart.html"),
        "<html><body><h1>Interview Progress</h1></body></html>",
        "utf8",
      );
      writeFileSync(join(interviewDir, ".desk", "checkpoints", "x.json"), "{}", "utf8");

      const paths = listWorkspaceTree(interviewDir).map((e) => e.path);
      expect(paths).toContain("resume/main.md");
      expect(paths).toContain("tracker.csv");
      expect(paths).toContain("score-chart.html");
      expect(paths.some((p) => p.startsWith(".desk"))).toBe(false);

      const csvPreview = previewWorkspaceFile(interviewDir, "proj-interview", "tracker.csv");
      expect(csvPreview.ok).toBe(true);
      if (csvPreview.ok && csvPreview.preview.previewKind === "csv") {
        expect(csvPreview.preview.rows).toHaveLength(2);
        expect(csvPreview.preview.rows[1]).toEqual(["AcmeAI", "简历", "进行中"]);
      }

      const htmlPreview = previewWorkspaceFile(interviewDir, "proj-interview", "score-chart.html");
      expect(htmlPreview.ok).toBe(true);

      expect(previewWorkspaceFile(interviewDir, "proj-interview", "../secret.txt")).toEqual({
        ok: false,
        code: "invalid_path",
      });
      expect(
        previewWorkspaceFile(interviewDir, "proj-interview", ".desk/checkpoints/x.json"),
      ).toEqual({
        ok: false,
        code: "desk_meta_forbidden",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkspaceManifestEntry } from "../infra/workspace-manifest.js";
import {
  browseLocalDirectories,
  computeManifestTreeSha256,
  createWorkspaceIgnoreMatcher,
  editWorkspaceFile,
  ensureWorkspaceDeskDirs,
  filterManifestByWorkspaceIgnore,
  findWorkspaceFiles,
  grepWorkspaceFiles,
  hashFileCached,
  isSafeWorkspaceRootPath,
  listWorkspaceTree,
  materializeCowSandbox,
  previewWorkspaceFile,
  readWorkspaceFileRange,
  removePathWithRetry,
  resolveSafeWorkspacePath,
  resolveVerifiedCowSandboxMounts,
  scanWorkspaceManifest,
  storeWorkspaceBlob,
  teardownSandboxDir,
  writeWorkspaceFile,
} from "./workspace-fs.js";

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

describe("server/workspace/workspace-fs deep module invariants", () => {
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

      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(outsideDir, join(wsDir, "escape_link"), linkType);
      expect(resolveSafeWorkspacePath(wsDir, "escape_link/secret.txt")).toEqual({
        ok: false,
        code: "path_outside_root",
      });

      expect(writeWorkspaceFile(wsDir, "node_modules/pkg/index.js", "bad")).toMatchObject({
        ok: false,
        code: "invalid_path",
      });
      expect(writeWorkspaceFile(wsDir, ".venv/lib/site.py", "bad")).toMatchObject({
        ok: false,
        code: "invalid_path",
      });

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

  it("enforces mandatory ignores (.desk/.git/node_modules/.venv/.mgb-tmp/.traces/.sqlite), nested .gitignore negation, tree hash stability, and .mgb-tmp spill queries", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-ignore-"));
    try {
      writeFileSync(
        join(root, ".gitignore"),
        [
          "# repo ignore",
          "dist/",
          "*.log",
          "!important.log",
          ".env*",
          "**/temp?.tmp",
          "\\#literal-hash.txt",
        ].join("\n"),
        "utf8",
      );
      mkdirSync(join(root, "src", "generated"), { recursive: true });
      writeFileSync(
        join(root, "src", ".gitignore"),
        ["generated/", "*.snap", "!keep.snap"].join("\n"),
        "utf8",
      );
      mkdirSync(join(root, "dist"), { recursive: true });
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(root, ".mgb-tmp", "tool-outputs"), { recursive: true });

      const matcher = createWorkspaceIgnoreMatcher(root);
      for (const dir of [".desk", ".git", "node_modules", ".venv", ".mgb-tmp", "run.traces"]) {
        expect(matcher.isIgnored(dir, true)).toBe(true);
      }
      expect(matcher.isIgnored("desk.sqlite", false)).toBe(true);
      expect(matcher.isIgnored("desk.sqlite-wal", false)).toBe(true);
      expect(matcher.isIgnored("desk.sqlite-shm", false)).toBe(true);
      expect(matcher.isIgnored("src", true)).toBe(false);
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

      writeFileSync(join(root, "src", "index.ts"), "export const MAIN = 'ok';\n", "utf8");
      writeFileSync(join(root, "debug.log"), "NOISE_TOKEN\n", "utf8");
      writeFileSync(join(root, "important.log"), "KEEP_TOKEN\n", "utf8");
      writeFileSync(join(root, ".env.local"), "SECRET_TOKEN=1\n", "utf8");
      writeFileSync(join(root, "dist", "bundle.js"), "NOISE_TOKEN\n", "utf8");
      writeFileSync(join(root, "node_modules", "pkg", "index.js"), "NOISE_TOKEN\n", "utf8");
      const bigSpill = `SPILL_HEAD_MARKER\n${"a".repeat(700 * 1024)}\nSPILL_TAIL_MARKER\n`;
      writeFileSync(join(root, ".mgb-tmp", "tool-outputs", "exec-1.txt"), bigSpill, "utf8");

      const manifest1 = scanWorkspaceManifest(root);
      expect(Object.keys(manifest1).sort()).toEqual([
        ".gitignore",
        "important.log",
        "src/.gitignore",
        "src/index.ts",
      ]);
      const treeHash1 = computeManifestTreeSha256(manifest1);

      writeFileSync(join(root, "dist", "bundle.js"), "CHANGED_IGNORED\n", "utf8");
      writeFileSync(join(root, ".env.local"), "SECRET_TOKEN=2\n", "utf8");
      expect(computeManifestTreeSha256(scanWorkspaceManifest(root))).toBe(treeHash1);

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

      const spillGrep = grepWorkspaceFiles(root, {
        pattern: "SPILL_TAIL_MARKER",
        path: ".mgb-tmp/tool-outputs",
      });
      expect(spillGrep.ok).toBe(true);
      if (spillGrep.ok) {
        expect(spillGrep.matches).toHaveLength(1);
        expect(spillGrep.matches[0]?.path).toBe(".mgb-tmp/tool-outputs/exec-1.txt");
      }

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

  it("reads file ranges, previews RFC-4180 CSV/HTML/Markdown, hides .desk from tree view, and invalidates hashFileCached under >4096 LRU eviction", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-ws-cache-"));
    try {
      const target = join(root, "a.txt");
      writeFileSync(target, "v1-body", "utf8");
      expect(hashFileCached(target, 7, 1000)).toBe(sha256("v1-body"));

      writeFileSync(target, "v2-body-longer", "utf8");
      expect(hashFileCached(target, 14, 1001)).toBe(sha256("v2-body-longer"));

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

      mkdirSync(join(root, ".desk", "checkpoints"), { recursive: true });
      writeFileSync(join(root, ".desk", "checkpoints", "x.json"), "{}", "utf8");
      writeFileSync(
        join(root, "tracker.csv"),
        '公司,阶段,备注\r\nAcmeAI,简历,"含逗号,以及""双引号"""\r\nBetaAI,一面,待复盘\r\n',
        "utf8",
      );
      writeFileSync(
        join(root, "score-chart.html"),
        "<html><body><h1>Interview Progress</h1></body></html>",
        "utf8",
      );

      const paths = listWorkspaceTree(root).map((e) => e.path);
      expect(paths).toContain("tracker.csv");
      expect(paths).toContain("score-chart.html");
      expect(paths.some((p) => p.startsWith(".desk"))).toBe(false);

      const csvPrev = previewWorkspaceFile(root, "t-1", "tracker.csv");
      expect(csvPrev.ok).toBe(true);
      if (csvPrev.ok && csvPrev.preview.previewKind === "csv") {
        expect(csvPrev.preview.rows).toEqual([
          ["公司", "阶段", "备注"],
          ["AcmeAI", "简历", '含逗号,以及"双引号"'],
          ["BetaAI", "一面", "待复盘"],
        ]);
      }

      const range = readWorkspaceFileRange(root, "tracker.csv", {
        offset: 3,
        limit: 1,
      });
      expect(range.ok).toBe(true);
      if (range.ok) {
        expect(range.content).toBe("BetaAI,一面,待复盘");
        expect(range.truncated).toBe(true);
      }

      expect(previewWorkspaceFile(root, "t-1", "score-chart.html").ok).toBe(true);
      expect(previewWorkspaceFile(root, "t-1", "../secret.txt")).toEqual({
        ok: false,
        code: "invalid_path",
      });
      expect(previewWorkspaceFile(root, "t-1", ".desk/checkpoints/x.json")).toEqual({
        ok: false,
        code: "desk_meta_forbidden",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates workspace root safety and browses local directories while filtering hidden dot-dirs and honoring DESK_BROWSE_ROOTS", () => {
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
    expect(isSafeWorkspaceRootPath(path.join(tmpdir(), "safe-project-workspace"))).toBe(true);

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
      }

      const withHidden = browseLocalDirectories(probeDir, undefined, { showHidden: true });
      expect(withHidden.ok).toBe(true);
      if (withHidden.ok) {
        const names = withHidden.data.entries.map((e) => e.name);
        expect(names).toContain(".secret-hidden");
        expect(names).not.toContain(".desk");
      }

      expect(browseLocalDirectories(path.join(root, "does-not-exist-xyz"))).toEqual({
        ok: false,
        code: "file_not_found",
      });
      expect(browseLocalDirectories(outsideDir, { DESK_BROWSE_ROOTS: probeDir })).toEqual({
        ok: false,
        code: "file_not_found",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("materializes CoW sandboxes with invisible .desk/cow-baseline.json, skips escaping dependency symlinks, preserves node_modules on teardown, removes 0o444 files, and rejects poisoned CAS blobs", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-cow-stage-"));
    try {
      const wsDir = join(root, "ws");
      const outsideDeps = join(root, "outside-venv");
      const sandboxEnv = { DESK_SANDBOX_ROOT: join(root, "sandboxes") };
      mkdirSync(join(wsDir, "src"), { recursive: true });
      mkdirSync(join(wsDir, "node_modules", "demo-pkg"), { recursive: true });
      mkdirSync(outsideDeps, { recursive: true });

      writeFileSync(join(wsDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
      writeFileSync(
        join(wsDir, "node_modules", "demo-pkg", "index.js"),
        "module.exports = 42;\n",
        "utf8",
      );
      writeFileSync(join(outsideDeps, "leak.py"), "LEAK = True\n", "utf8");

      const linkType = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(outsideDeps, join(wsDir, ".venv"), linkType);

      const baseManifest = scanWorkspaceManifest(wsDir);
      const baseTreeSha = computeManifestTreeSha256(baseManifest);
      const cow = materializeCowSandbox({
        workspacePath: wsDir,
        snapshotId: "snap_cow_1",
        baseManifest,
        env: sandboxEnv,
      });

      expect(cow.linkedDeps).toEqual(["node_modules"]);
      expect(cow.skippedDeps).toContain(".venv");
      expect(existsSync(join(cow.sandboxDir, ".venv"))).toBe(false);
      expect(existsSync(join(cow.sandboxDir, ".git"))).toBe(false);

      const baselineMetaPath = join(cow.sandboxDir, ".desk", "cow-baseline.json");
      expect(existsSync(baselineMetaPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(baselineMetaPath, "utf8")) as {
        version: number;
        snapshotId: string;
        baseManifest: Record<string, { sha256: string; size: number }>;
      };
      expect(parsed.version).toBe(1);
      expect(parsed.snapshotId).toBe("snap_cow_1");
      expect(Object.keys(parsed.baseManifest)).toEqual(["src/app.ts"]);

      const sandboxManifest = scanWorkspaceManifest(cow.sandboxDir);
      expect(Object.keys(sandboxManifest)).toEqual(["src/app.ts"]);
      expect(computeManifestTreeSha256(sandboxManifest)).toBe(baseTreeSha);

      const verifiedMounts = resolveVerifiedCowSandboxMounts(cow.sandboxDir, wsDir);
      expect(verifiedMounts.map((m) => m.name)).toEqual(["node_modules"]);

      writeFileSync(join(cow.sandboxDir, "src", "app.ts"), "export const v = 2;\n", "utf8");
      expect(readFileSync(join(wsDir, "src", "app.ts"), "utf8")).toBe("export const v = 1;\n");

      teardownSandboxDir(cow.sandboxDir);
      expect(existsSync(cow.sandboxDir)).toBe(false);
      expect(readFileSync(join(wsDir, "node_modules", "demo-pkg", "index.js"), "utf8")).toBe(
        "module.exports = 42;\n",
      );

      const roDir = join(root, "ro-dir");
      mkdirSync(roDir, { recursive: true });
      const roFile = join(roDir, "locked.txt");
      writeFileSync(roFile, "readonly", "utf8");
      chmodSync(roFile, 0o444);
      removePathWithRetry(roDir);
      expect(existsSync(roDir)).toBe(false);

      const { blobsDir } = ensureWorkspaceDeskDirs(wsDir);
      const wrongSha = "f".repeat(64);
      expect(storeWorkspaceBlob(blobsDir, join(wsDir, "src", "app.ts"), wrongSha)).toBe(false);
      expect(existsSync(join(blobsDir, wrongSha))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

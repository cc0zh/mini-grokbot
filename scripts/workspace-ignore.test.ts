import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { SnapshotMergePolicy } from "../src/server/workspace/snapshots.js";
import {
  computeManifestTreeSha256,
  createWorkspaceIgnoreMatcher,
  findWorkspaceFiles,
  scanWorkspaceManifest,
} from "../src/server/workspace/workspace-fs.js";
import {
  computeHostWorkspaceTreeSha256,
  scanHostWorkspaceManifest,
} from "./lib/self-host-verify.mjs";

it("keeps nested Git exclusions, mandatory guards and tree hashes identical across both scanners", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mgb-ignore-"));
  const root = join(tmp, "ws");
  const put = (rel: string, body = rel) => {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  try {
    put(
      ".gitignore",
      [
        "*.log",
        "pkg/cache/",
        "pkg/private/",
        "closed/",
        "!closed/keep",
        "only-dir/",
        "/root-only",
        "a[0-9].txt",
        "\\!literal",
        "Case.ts",
        "!**/.desk/",
        "!**/.git/",
        "!**/.venv/",
        "!**/node_modules/",
        "!**/.mgb-tmp/",
        "!**/*.traces/",
        "!**/*.sqlite*",
      ].join("\r\n"),
    );
    put("pkg/.gitignore", "!cache/\n!keep.log\n/drop\n!*.sqlite*\n");
    put("pkg/sub/.gitignore", "keep.log\n");
    const visible = [
      ".gitignore",
      "pkg/.gitignore",
      "pkg/sub/.gitignore",
      "pkg/keep.log",
      "pkg/cache/ok",
      "pkg/sub/drop",
      "pkg/root-only",
      "only-dir",
      "aX.txt",
      "case.ts",
      "pkg/foo.sqlite.test.ts",
    ];
    for (const file of visible.slice(3)) put(file);
    const hidden = [
      "root-only",
      "pkg/drop",
      "pkg/cache/old.log",
      "pkg/private/secret",
      "pkg/.desk/hidden",
      "pkg/sub/keep.log",
      "closed/keep",
      "closed/.gitignore",
      "pkg/only-dir/inside",
      "a4.txt",
      "!literal",
      "pkg/state.sqlite",
      "pkg/state.sqlite-wal",
      "pkg/state.sqlite-shm",
      "pkg/state.sqlite-journal",
      "pkg/other.SQLITE-WAL",
      ...[".desk", ".git", ".venv", "node_modules", ".mgb-tmp", "a.traces"].map(
        (d) => `pkg/${d}/keep.log`,
      ),
    ];
    for (const file of hidden) put(file, "!keep\n");
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "outside");
    const linkKind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outside, join(root, "outside"), linkKind);
    symlinkSync(join(root, "pkg/.desk"), join(root, "alias"), linkKind);
    symlinkSync(join(root, "pkg"), join(root, "pkg/sub/back"), linkKind);
    symlinkSync(join(root, "pkg/cache"), join(root, "shared"), linkKind);
    visible.push("shared/ok");

    const matcher = createWorkspaceIgnoreMatcher(root);
    for (const file of [
      "alias/hidden",
      "outside/secret",
      "pkg/sub/back/keep.log",
      "../outside/secret",
    ]) {
      expect(matcher.isIgnored(file, false), file).toBe(true);
    }
    for (const file of hidden) expect(matcher.isIgnored(file, false), file).toBe(true);
    for (const file of visible) expect(matcher.isIgnored(file, false), file).toBe(false);
    const manifest = scanWorkspaceManifest(root);
    expect(Object.keys(manifest).sort()).toEqual(visible.sort());
    expect(scanHostWorkspaceManifest(root)).toEqual(manifest);
    expect(computeHostWorkspaceTreeSha256(root)).toBe(computeManifestTreeSha256(manifest));
    expect(findWorkspaceFiles(root, { pattern: "*.TS" })).toMatchObject({
      ok: true,
      files: [{ path: "case.ts" }, { path: "pkg/foo.sqlite.test.ts" }],
    });
    expect(SnapshotMergePolicy.matchesWriteScope("case.ts", ["*.TS"])).toBe(false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { materializeCowSandbox, teardownSandboxDir } from "./workspace-cow-sandbox.js";
import { computeManifestTreeSha256, scanWorkspaceManifest } from "./workspace-fs.js";

describe("materializeCowSandbox baseline metadata & isolation", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists .desk/cow-baseline.json without polluting workspace manifest or tree hash", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mgb-cow-unit-"));
    tempRoots.push(root);
    const workspaceDir = path.join(root, "ws");
    const sandboxRoot = path.join(root, "sandboxes");
    mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    mkdirSync(path.join(workspaceDir, "node_modules", "pkg-a"), {
      recursive: true,
    });
    writeFileSync(
      path.join(workspaceDir, "src", "calc.ts"),
      "export const add = (a: number, b: number) => a + b;\n",
    );
    writeFileSync(
      path.join(workspaceDir, "node_modules", "pkg-a", "index.js"),
      "export default 1;\n",
    );

    const baseManifest = scanWorkspaceManifest(workspaceDir);
    const baseTreeSha = computeManifestTreeSha256(baseManifest);

    const cow = materializeCowSandbox({
      workspacePath: workspaceDir,
      snapshotId: "snap-unit-001",
      baseManifest,
      env: { DESK_SANDBOX_ROOT: sandboxRoot },
    });

    try {
      expect(existsSync(path.join(cow.sandboxDir, ".git"))).toBe(false);
      expect(cow.linkedDeps).toContain("node_modules");

      const baselineMetaPath = path.join(cow.sandboxDir, ".desk", "cow-baseline.json");
      expect(existsSync(baselineMetaPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(baselineMetaPath, "utf8")) as {
        version: number;
        snapshotId: string;
        baseManifest: Record<string, { sha256: string; size: number }>;
      };
      expect(parsed.version).toBe(1);
      expect(parsed.snapshotId).toBe("snap-unit-001");
      expect(Object.keys(parsed.baseManifest)).toEqual(["src/calc.ts"]);
      expect(parsed.baseManifest["src/calc.ts"]?.sha256).toBe(baseManifest["src/calc.ts"]?.sha256);

      // .desk/cow-baseline.json must remain completely invisible to scanWorkspaceManifest & tree hash
      const sandboxManifest = scanWorkspaceManifest(cow.sandboxDir);
      expect(Object.keys(sandboxManifest)).toEqual(["src/calc.ts"]);
      expect(computeManifestTreeSha256(sandboxManifest)).toBe(baseTreeSha);
    } finally {
      teardownSandboxDir(cow.sandboxDir);
    }

    expect(existsSync(cow.sandboxDir)).toBe(false);
    expect(existsSync(path.join(workspaceDir, "node_modules", "pkg-a", "index.js"))).toBe(true);
  });
});

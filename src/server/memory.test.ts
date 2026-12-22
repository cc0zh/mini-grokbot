import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatMemoryBlock,
  isRulesFilePath,
  RulesWriteForbiddenError,
  readMemorySnapshot,
  writeMemoryFileForAgent,
  writeRulesFileHumanOnly,
} from "./memory/memory.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fp-mem-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("file-based memory (zero SQL tables)", () => {
  it("reads/writes MEMORY.md and tracks fingerprint changes when RULES.md updates", () => {
    const ws = makeTempDir();
    const globalDir = makeTempDir();

    const empty = readMemorySnapshot(ws, globalDir);
    expect(formatMemoryBlock(empty)).toBe("");

    writeRulesFileHumanOnly({
      scope: "workspace",
      workspacePath: ws,
      content: "Never touch production DB.",
    });
    writeMemoryFileForAgent({
      scope: "workspace",
      workspacePath: ws,
      content: "Repo uses pnpm 10.",
      mode: "replace",
    });
    writeMemoryFileForAgent({
      scope: "workspace",
      workspacePath: ws,
      content: "Tests run via vitest.",
      mode: "append",
    });

    const snap = readMemorySnapshot(ws, globalDir);
    expect(snap.fingerprint).not.toBe(empty.fingerprint);
    expect(snap.workspaceRules).toContain("Never touch production DB.");
    expect(snap.workspaceMemory).toContain("Repo uses pnpm 10.\nTests run via vitest.");
    expect(readFileSync(path.join(ws, ".desk", "RULES.md"), "utf8")).toContain(
      "Never touch production DB.",
    );
  });

  it("hard-blocks agents from writing RULES.md", () => {
    const ws = makeTempDir();
    expect(isRulesFilePath(".desk/RULES.md")).toBe(true);
    expect(isRulesFilePath("rules.md")).toBe(true);
    expect(isRulesFilePath(".desk/MEMORY.md")).toBe(false);

    expect(() =>
      writeMemoryFileForAgent({
        scope: "workspace",
        workspacePath: ws,
        content: "sneaky override",
        targetFileName: ".desk/RULES.md",
      }),
    ).toThrow(RulesWriteForbiddenError);
  });
});

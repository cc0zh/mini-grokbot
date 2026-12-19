import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

describe("engineering CLI input errors", () => {
  it.each([
    ["audit-diff", ["--unknown"], "--unknown"],
    ["audit-diff", ["--pr-body-file"], "--pr-body-file"],
    ["audit-diff", ["--pr-body-file="], "--pr-body-file"],
    ["audit-diff", ["--pr-body-file", "--self-test"], "--pr-body-file"],
    ["audit-diff", ["HEAD", "HEAD"], "base ref"],
    ["replay-trace", ["list", "--unknown"], "--unknown"],
    ["replay-trace", ["verify", "extra"], "Unexpected extra trace argument"],
    ["replay-trace", ["inspect", "sample", "--real-exec"], "require replay"],
    ["replay-trace", ["replay", "sample", "--name", "test"], "requires promote"],
    ["replay-trace", ["promote", "sample", "--name", "../escape"], "--name"],
    ["replay-trace", ["list", "--dir", "--real-exec"], "--dir"],
    ["replay-trace", ["inspect", "sample", "--dir"], "--dir"],
    ["replay-trace", ["promote", "sample", "--name"], "--name"],
    ["replay-trace", ["promote", "sample", "--name="], "--name"],
  ])("%s rejects %j", (script, args, diagnostic) => {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, `${script}.mjs`), ...args],
      {
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(diagnostic);
    expect(result.stdout).toBe("");
  });
});

it("cold-starts the trace CLI for listing, inspection and missing promotion names", () => {
  const trace = (...args) =>
    spawnSync(process.execPath, ["scripts/replay-trace.mjs", ...args], {
      cwd: join(import.meta.dirname, ".."),
      encoding: "utf8",
      timeout: 15_000,
    });
  const dir = mkdtempSync(join(tmpdir(), "mgb-cli-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "recent"));
  const file = join(dir, "recent", "worker-file-edit.trace.json");
  copyFileSync(join(import.meta.dirname, "verify", "traces", "worker-file-edit.trace.json"), file);
  const list = trace("list", "--dir", dir);
  expect(list.status).toBe(0);
  expect(list.stdout).toContain("Trace directory:");
  expect(list.stdout).toContain("[RECENT]");
  const inspect = trace("inspect", file);
  expect(inspect.status).toBe(0);
  expect(inspect.stdout).toContain("=== Trace Inspect: worker-file-edit.trace.json ===");
  expect(trace("inspect", "worker-file-edit", "--dir", dir).stdout).toEqual(inspect.stdout);
  const missing = trace("--", "promote", file, "--name");
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim()).toBe(
    "trace error: Provide --name <case-slug> (alphanumeric, hyphens, underscores)",
  );
});

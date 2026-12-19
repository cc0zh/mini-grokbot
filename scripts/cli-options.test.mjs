import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("engineering CLI input errors", () => {
  it.each([
    ["audit-diff", ["--unknown"], "--unknown"],
    ["audit-diff", ["--pr-body-file"], "--pr-body-file"],
    ["audit-diff", ["--pr-body-file="], "--pr-body-file"],
    ["audit-diff", ["--pr-body-file", "--self-test"], "--pr-body-file"],
    ["audit-diff", ["HEAD", "HEAD"], "base ref"],
    ["replay-trace", ["list", "--unknown"], "--unknown"],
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

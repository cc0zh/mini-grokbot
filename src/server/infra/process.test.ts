import { expect, it } from "vitest";
import { captureProcess } from "./process.js";

it("does not spawn after cancellation and bounds both output streams", async () => {
  const req = {
    command: process.execPath,
    cwd: process.cwd(),
    args: ["-e", "process.stdout.write('abc'.repeat(30000));process.stderr.write('test')"],
  };
  const aborted = await captureProcess({ ...req, signal: AbortSignal.abort() });
  expect(aborted).toMatchObject({ ok: false, exitCode: -1, stdout: "", stderr: "aborted" });
  expect(await captureProcess(req, 3)).toMatchObject({ ok: true, stdout: "abc", stderr: "tes" });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listIncidents, replayTraceBundle, verifyTrace } from "./trace-replay-engine.mjs";

it.concurrent.each(listIncidents())("replays %s with its own service and clock", async (file) => {
  const diff = await verifyTrace(file);
  expect(diff.statusMatch).toBe(true);
  if (diff.virtualElapsedMs >= 120_000) expect(diff.replayElapsedMs).toBeLessThan(3000);
});

it("ignores embedded real-exec permission in a manual replay", async () => {
  const file = join(
    import.meta.dirname,
    "traces",
    "oversized-tool-output-spill-inspect.trace.json",
  );
  const bundle = JSON.parse(readFileSync(file, "utf8"));
  expect(bundle.replayOptions.realExec).toBe(true);
  const { diff, requests } = await replayTraceBundle(bundle);
  expect(diff.spilledOutputRelPath).toBeNull();
  expect(JSON.stringify(requests[1].messages.at(-1))).toContain("tape_exhausted");
});

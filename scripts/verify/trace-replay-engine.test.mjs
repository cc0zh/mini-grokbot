import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { replayTraceBundle } from "./trace-replay-engine.mjs";

const TRACES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "traces");

function loadPromotedTrace(filename) {
  return JSON.parse(readFileSync(path.join(TRACES_DIR, filename), "utf8"));
}

describe("Offline streaming & context fault replay suite (virtual clock + real production engine)", () => {
  it("1. survives 135,000ms pre-first-token SSE ': keepalive' silent heartbeats (> 120s idle_model) in sub-second wall time", async () => {
    const bundle = loadPromotedTrace("sse-pretoken-keepalive-long-think.trace.json");
    const { diff, replayed } = await replayTraceBundle(bundle);
    expect(diff.statusMatch).toBe(true);
    expect(replayed.recordedOutcome.status).toBe("done");
    expect(replayed.recordedOutcome.replyText).toBe(
      "Completed deep reasoning after pre-token keepalive stream.",
    );
    expect(diff.virtualElapsedMs).toBeGreaterThanOrEqual(135_000);
    expect(diff.replayElapsedMs).toBeLessThan(3_000);
  });

  it("2. recovers from mid-stream TCP abrupt EOF half-chunk disconnect via transient stream retry without leaking partial text", async () => {
    const bundle = loadPromotedTrace("midstream-tcp-eof-retry-recovery.trace.json");
    const { diff, replayed } = await replayTraceBundle(bundle);
    expect(diff.statusMatch).toBe(true);
    expect(replayed.recordedOutcome.status).toBe("done");
    expect(diff.consumedServerFrames).toBe(2);
    expect(replayed.recordedOutcome.replyText).toBe("Recovered cleanly after mid-stream TCP EOF.");
    expect(replayed.recordedOutcome.replyText).not.toContain("DISCARDED_PARTIAL_PREFIX");
    expect(diff.virtualElapsedMs).toBeGreaterThanOrEqual(300);
  });

  it("3. spills oversized (>64 KiB / 2,400 lines) script output to .mgb-tmp/tool-outputs and retrieves omitted middle lines cleanly", async () => {
    const bundle = loadPromotedTrace("oversized-tool-output-spill-inspect.trace.json");
    const { diff, replayed } = await replayTraceBundle(bundle);
    expect(diff.statusMatch).toBe(true);
    expect(replayed.recordedOutcome.status).toBe("done");
    expect(diff.spilledOutputRelPath).toMatch(/^\.mgb-tmp\/tool-outputs\/exec-.*\.log$/);
    expect(replayed.recordedOutcome.changedFiles).toEqual([]);
    const scriptRecord = replayed.externalTape.projectScripts[0];
    expect(scriptRecord?.result?.outputTruncated).toBe(true);
    expect(scriptRecord?.result?.spilledOutputPath).toBe(diff.spilledOutputRelPath);
  });

  it("4. reconciles working tree SHA-256 advancement caused by self-formatting scripts: true after re-verify on H2, false if left on stale H1", async () => {
    const reconciled = await replayTraceBundle(
      loadPromotedTrace("self-formatting-script-tree-hash-reconcile.trace.json"),
    );
    expect(reconciled.diff.statusMatch).toBe(true);
    expect(reconciled.diff.treeVerifiedMatch).toBe(true);
    expect(reconciled.replayed.recordedOutcome.changedFiles).toEqual(["src/calc.ts"]);
    expect(reconciled.replayed.recordedOutcome.receipt?.treeVerified).toBe(true);
    expect(reconciled.replayed.recordedOutcome.receipt?.verificationStatus).toBe("passed");
    expect(reconciled.replayed.recordedOutcome.receipt?.verifiedTreeSha256).toMatch(
      /^[0-9a-f]{64}$/,
    );

    // Verify self-formatting script advancing H1 -> H2 actually changed postExecTreeSha256 across runs
    const h1Sha = reconciled.replayed.externalTape.projectScripts[0]?.result?.postExecTreeSha256;
    const h2Sha = reconciled.replayed.externalTape.projectScripts[1]?.result?.postExecTreeSha256;
    expect(h1Sha).toMatch(/^[0-9a-f]{64}$/);
    expect(h2Sha).toMatch(/^[0-9a-f]{64}$/);
    expect(h2Sha).not.toBe(h1Sha);
    expect(reconciled.replayed.recordedOutcome.receipt?.verifiedTreeSha256).toBe(h2Sha);

    // Negative boundary: skipping re-test after formatter mutates H1 -> H2 MUST invalidate H1 and keep treeVerified: false
    const stale = await replayTraceBundle(
      loadPromotedTrace("self-formatting-stale-hash-unverified.trace.json"),
    );
    expect(stale.diff.statusMatch).toBe(true);
    expect(stale.diff.treeVerifiedMatch).toBe(true);
    expect(stale.replayed.recordedOutcome.receipt?.treeVerified).toBe(false);
    expect(stale.replayed.recordedOutcome.receipt?.verificationStatus).toBe("unverified");
  });

  it("5. classifies mid-run HTTP 400 context_length_exceeded as permanent context_overflow without wasting transient retries", async () => {
    const bundle = loadPromotedTrace("context-window-overflow-compaction.trace.json");
    const { diff, replayed } = await replayTraceBundle(bundle);
    expect(diff.statusMatch).toBe(true);
    expect(diff.failureCodeMatch).toBe(true);
    expect(replayed.recordedOutcome.status).toBe("error");
    expect(replayed.recordedOutcome.failureCode).toBe("context_overflow");
    expect(replayed.recordedOutcome.receipt?.blocker).toBe("context_overflow");
    expect(diff.consumedServerFrames).toBe(2);
  });

  it("6. aborts silent zero-keepalive SSE hangs past 120,000ms via real RunWatchdog (watchdog_idle_model) in sub-second wall time", async () => {
    const bundle = loadPromotedTrace("sse-silent-hang-watchdog-timeout.trace.json");
    const { diff, replayed } = await replayTraceBundle(bundle);
    expect(diff.statusMatch).toBe(true);
    expect(diff.failureCodeMatch).toBe(true);
    expect(diff.livenessReasonMatch).toBe(true);
    expect(replayed.recordedOutcome.status).toBe("stalled");
    expect(replayed.recordedOutcome.failureCode).toBe("timeout");
    expect(replayed.recordedOutcome.livenessReason).toBe("watchdog_idle_model");
    expect(diff.virtualElapsedMs).toBeGreaterThanOrEqual(120_000);
    expect(diff.replayElapsedMs).toBeLessThan(3_000);
  });

  it("7. dynamically scans scripts/verify/traces/*.trace.json (all 8+ bundles) and replays every promoted trace not already covered above", async () => {
    expect(existsSync(TRACES_DIR)).toBe(true);
    const alreadyCovered = new Set([
      "sse-pretoken-keepalive-long-think.trace.json",
      "midstream-tcp-eof-retry-recovery.trace.json",
      "oversized-tool-output-spill-inspect.trace.json",
      "self-formatting-script-tree-hash-reconcile.trace.json",
      "self-formatting-stale-hash-unverified.trace.json",
      "context-window-overflow-compaction.trace.json",
      "sse-silent-hang-watchdog-timeout.trace.json",
    ]);
    const promotedFiles = readdirSync(TRACES_DIR)
      .filter((f) => f.endsWith(".trace.json"))
      .sort();
    expect(promotedFiles.length).toBeGreaterThanOrEqual(8);
    for (const covered of alreadyCovered) {
      expect(promotedFiles).toContain(covered);
    }
    const remaining = promotedFiles.filter((f) => !alreadyCovered.has(f));
    expect(remaining.length).toBeGreaterThanOrEqual(1);
    for (const filename of remaining) {
      const bundle = loadPromotedTrace(filename);
      const { diff, replayed } = await replayTraceBundle(bundle);
      expect(diff.statusMatch, `${filename} statusMatch`).toBe(true);
      expect(replayed.recordedOutcome.changedFiles, `${filename} changedFiles`).toEqual(
        bundle.recordedOutcome.changedFiles,
      );
    }
  });
});

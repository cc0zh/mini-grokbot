import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { runProperty } from "../infra/pbt-test-fixture.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createSessionStore } from "./session-store.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
const INHERITED_READS_MAX_CHARS = 20_000;

interface SliceSeedingSample {
  readonly idx: number;
  readonly chunkChars: number;
  readonly divergeMode: "modify" | "delete";
}

function* shrinkSliceSeedingSample(s: SliceSeedingSample): Iterable<SliceSeedingSample> {
  if (s.chunkChars > 6_500) {
    yield { ...s, chunkChars: 6_500 };
  }
  if (s.divergeMode === "delete") {
    yield { ...s, divergeMode: "modify" };
  }
}

describe("collectInheritedReadSlices CAS slice caps, secret filtering & SHA-256 drift verification", () => {
  it("workflow-predecessor-cas-slice-caps-and-sha-mismatch-filtering", async () => {
    await runProperty(
      "workflow-predecessor-cas-slice-caps-and-sha-mismatch-filtering",
      IS_FORMAL_FULL ? 18 : 3,
      (rng, idx): SliceSeedingSample => ({
        idx,
        chunkChars: 6_500 + Math.floor(rng() * 2_500),
        divergeMode: rng() > 0.5 ? "modify" : "delete",
      }),
      (s) => {
        const root = mkdtempSync(join(tmpdir(), "mgb-pbt-wf-seed-"));
        const wsDir = join(root, "ws");
        const sandboxDir = join(root, "cow-sandbox");
        mkdirSync(join(wsDir, "src"), { recursive: true });
        mkdirSync(join(wsDir, "tests"), { recursive: true });
        mkdirSync(join(sandboxDir, "src"), { recursive: true });
        mkdirSync(join(sandboxDir, "tests"), { recursive: true });
        const db = openDatabase(IS_FORMAL_FULL ? join(root, "desk.sqlite") : ":memory:");
        const store = createSessionStore(db, root);
        try {
          const topic = store.createTopic({
            title: `WfSeedTopic-${s.idx}`,
            workspacePath: wsDir,
            autoDispatch: true,
          });
          const readBody = `export const READ_CONST = "read_ok_${s.idx}";\n`;
          const grepBody = `export const GREP_CONST = "grep_ok_${s.idx}";\n`;
          const staleBody = `export const STALE_CONST = "upstream_old_${s.idx}";\n`;
          const testBody = `import assert from "node:assert/strict";\nassert.equal(1 + 1, 2); // test_${s.idx}\n`;
          const big1 = `export const BIG1 = "${"X".repeat(s.chunkChars)}";\n`;
          const big2 = `export const BIG2 = "${"Y".repeat(s.chunkChars)}";\n`;
          const big3 = `export const BIG3 = "${"Z".repeat(s.chunkChars)}";\n`;
          const big4 = `export const BIG4 = "${"W".repeat(s.chunkChars)}";\n`;

          for (const base of [wsDir, sandboxDir]) {
            writeFileSync(join(base, ".gitignore"), "ignored.tmp\n", "utf8");
            writeFileSync(join(base, "src", "read.mjs"), readBody, "utf8");
            writeFileSync(join(base, "src", "grep.mjs"), grepBody, "utf8");
            writeFileSync(join(base, "src", "stale.mjs"), staleBody, "utf8");
            writeFileSync(join(base, "tests", "added.test.mjs"), testBody, "utf8");
            writeFileSync(join(base, ".env.production"), "TOKEN=secret_val\n", "utf8");
            writeFileSync(join(base, "ignored.tmp"), "skip_me\n", "utf8");
            writeFileSync(join(base, "src", "big1.mjs"), big1, "utf8");
            writeFileSync(join(base, "src", "big2.mjs"), big2, "utf8");
            writeFileSync(join(base, "src", "big3.mjs"), big3, "utf8");
            writeFileSync(join(base, "src", "big4.mjs"), big4, "utf8");
          }

          const parentAnchor = store.createWorkerSession({
            topicId: topic.id,
            name: "ParentAnchor",
          });
          const scout = store.createWorkerSession({
            topicId: topic.id,
            sessionKind: "subagent",
            parentThreadId: parentAnchor.id,
            agentType: "scout",
            name: "UpstreamScout",
            workerState: "done",
          });
          const scoutRun = store.startRun({
            threadId: scout.id,
            submissionId: `scout-run-${s.idx}`,
            userText: "scout workspace",
            ownerKind: "system",
          });
          store.receipts.recordTurnExecutions({
            threadId: scout.id,
            runId: scoutRun.runId,
            workspacePath: wsDir,
            executionRootDir: wsDir,
            executions: [
              {
                seq: 1,
                toolCallId: "c1",
                toolName: "read_project_file",
                args: { path: "src/big1.mjs" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, path: "src/big1.mjs", content: big1 }),
              },
              {
                seq: 2,
                toolCallId: "c2",
                toolName: "read_project_file",
                args: { path: "src/big2.mjs" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, path: "src/big2.mjs", content: big2 }),
              },
              {
                seq: 3,
                toolCallId: "c3",
                toolName: "read_project_file",
                args: { path: "src/big3.mjs" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, path: "src/big3.mjs", content: big3 }),
              },
              {
                seq: 4,
                toolCallId: "c4",
                toolName: "read_project_file",
                args: { path: "src/big4.mjs" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, path: "src/big4.mjs", content: big4 }),
              },
              {
                seq: 5,
                toolCallId: "c5",
                toolName: "read_project_file",
                args: { path: "src/stale.mjs" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, path: "src/stale.mjs", content: staleBody }),
              },
              {
                seq: 6,
                toolCallId: "c6",
                toolName: "grep_project_files",
                args: { pattern: "GREP_CONST" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({
                  ok: true,
                  matches: [
                    { path: "src/grep.mjs", line: 1, text: grepBody.trim() },
                    { path: ".env.production", line: 1, text: "TOKEN=secret_val" },
                  ],
                  truncated: false,
                }),
              },
              {
                seq: 7,
                toolCallId: "c7",
                toolName: "read_project_file",
                args: { path: "src/read.mjs" },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({ ok: true, path: "src/read.mjs", content: readBody }),
              },
            ],
          });

          const tester = store.createWorkerSession({
            topicId: topic.id,
            sessionKind: "subagent",
            parentThreadId: parentAnchor.id,
            agentType: "tester",
            name: "UpstreamTester",
            workerState: "done",
          });
          const testerRun = store.startRun({
            threadId: tester.id,
            submissionId: `tester-run-${s.idx}`,
            userText: "write tests",
            ownerKind: "system",
          });
          store.receipts.recordTurnExecutions({
            threadId: tester.id,
            runId: testerRun.runId,
            workspacePath: wsDir,
            executionRootDir: sandboxDir,
            executions: [
              {
                seq: 1,
                toolCallId: "t1",
                toolName: "write_project_file",
                args: { path: "tests/added.test.mjs", content: testBody },
                ok: true,
                durationMs: 1,
                rawOutput: JSON.stringify({
                  ok: true,
                  path: "tests/added.test.mjs",
                  size: testBody.length,
                }),
              },
            ],
          });

          if (s.divergeMode === "modify") {
            writeFileSync(
              join(sandboxDir, "src", "stale.mjs"),
              "export const STALE_CONST = 'diverged';\n",
              "utf8",
            );
          } else {
            unlinkSync(join(sandboxDir, "src", "stale.mjs"));
          }

          const slices = store.receipts.collectInheritedReadSlices({
            threadIds: [tester.id, scout.id],
            validRunIds: new Set([scoutRun.runId, testerRun.runId]),
            workspacePath: wsDir,
            childExecutionRootDir: sandboxDir,
            includeWrittenFiles: true,
            maxTotalChars: INHERITED_READS_MAX_CHARS,
          });
          const paths = slices.map((sl) => sl.path);
          assert.equal(paths[0], "tests/added.test.mjs");
          assert(paths.includes("src/read.mjs"));
          assert(paths.includes("src/grep.mjs"));
          assert(!paths.includes("src/stale.mjs"));
          assert(!paths.includes(".env.production"));
          assert(!paths.includes("ignored.tmp"));

          const totalBudgetUsed =
            140 + slices.reduce((sum, sl) => sum + sl.content.length + sl.path.length + 96, 0);
          assert(slices.length > 0 && totalBudgetUsed <= INHERITED_READS_MAX_CHARS);
          const combined = slices.map((sl) => sl.content).join("\n");
          assert(combined.includes(`test_${s.idx}`));
          assert(combined.includes(`read_ok_${s.idx}`));
          assert(combined.includes(`grep_ok_${s.idx}`));
          assert(!combined.includes("upstream_old_"));
          assert(!combined.includes("secret_val"));
        } finally {
          db.close();
          rmSync(root, RM_OPTS);
        }
      },
      shrinkSliceSeedingSample,
    );
  });
});

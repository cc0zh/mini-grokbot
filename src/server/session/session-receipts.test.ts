import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { readWorkspaceFileRange } from "../workspace/workspace-fs.js";
import { createSessionStore, type SessionStore } from "./session-store.js";
import type { ToolExecutionCapture } from "./session-types.js";

const RM_OPTS = { recursive: true, force: true, maxRetries: 8, retryDelay: 50 };

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ReadOp {
  readonly offset?: number;
  readonly limit?: number;
}

function shrinkReadOps(
  ops: readonly ReadOp[],
  predicateFails: (candidate: readonly ReadOp[]) => boolean,
): readonly ReadOp[] {
  let current = [...ops];
  let improved = true;
  while (improved && current.length > 1) {
    improved = false;
    for (
      let step = Math.max(1, Math.floor(current.length / 2));
      step >= 1;
      step = Math.floor(step / 2)
    ) {
      for (let i = 0; i + step <= current.length; i += 1) {
        const next = [...current.slice(0, i), ...current.slice(i + step)];
        if (next.length > 0 && predicateFails(next)) {
          current = next;
          improved = true;
          break;
        }
      }
      if (improved) break;
      if (step === 1) break;
    }
  }
  return current;
}

function withWorkspaceStore<T>(
  fn: (ctx: {
    dir: string;
    wsDir: string;
    store: SessionStore;
    threadId: string;
    runId: string;
  }) => T,
): T {
  const dir = mkdtempSync(path.join(tmpdir(), "mgb-read-seeding-"));
  const wsDir = path.join(dir, "ws");
  mkdirSync(path.join(wsDir, "src"), { recursive: true });
  const db = openDatabase(":memory:");
  const store = createSessionStore(db, dir);
  try {
    const topic = store.createTopic({
      title: "Read Seeding Suite",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      memoryDoc: "",
      workspacePath: wsDir,
    });
    const scout = store.createWorkerSession({
      topicId: topic.id,
      name: "Scout",
      sessionKind: "coworker",
      agentType: "scout",
      workerState: "running",
    });
    const run = store.startRun({
      threadId: scout.id,
      submissionId: "sub-read-seed",
      userText: "inspect workspace files",
      ownerKind: "secretary",
    });
    return fn({ dir, wsDir, store, threadId: scout.id, runId: run.runId });
  } finally {
    db.close();
    rmSync(dir, RM_OPTS);
  }
}

function makeRealReadCapture(
  wsDir: string,
  seq: number,
  relPath: string,
  opts?: { offset?: number; limit?: number },
): ToolExecutionCapture {
  const res = readWorkspaceFileRange(wsDir, relPath, opts);
  if (!res.ok) {
    throw new Error(`unexpected read failure for ${relPath}: ${res.code}`);
  }
  const args: Record<string, unknown> = { path: relPath };
  if (opts?.offset !== undefined) args.offset = opts.offset;
  if (opts?.limit !== undefined) args.limit = opts.limit;
  return {
    seq,
    toolCallId: `call_read_${seq}`,
    toolName: "read_project_file",
    args,
    ok: true,
    durationMs: 2,
    rawOutput: JSON.stringify(res),
  };
}

describe("session-receipts CAS read-set seeding, pagination & freshness invariants", () => {
  it("default 200-line or byte-truncated reads do NOT discard deeper paginated slices", () => {
    withWorkspaceStore(({ wsDir, store, threadId, runId }) => {
      const lines = Array.from(
        { length: 600 },
        (_, i) => `export const DEEP_LINE_${i + 1} = "line_payload_${i + 1}";`,
      );
      writeFileSync(path.join(wsDir, "src", "paged600.ts"), lines.join("\n"), "utf8");

      const giantDisk = `export const HUGE = "${"X".repeat(60_000)}";\nexport const LINE2 = "tail_2";\n`;
      writeFileSync(path.join(wsDir, "src", "giant.ts"), giantDisk, "utf8");

      store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath: wsDir,
        executions: [
          makeRealReadCapture(wsDir, 1, "src/paged600.ts"),
          makeRealReadCapture(wsDir, 2, "src/paged600.ts", { offset: 401, limit: 200 }),
          {
            seq: 3,
            toolCallId: "call_giant_1",
            toolName: "read_project_file",
            args: { path: "src/giant.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/giant.ts",
              content: giantDisk.slice(0, 48 * 1024),
            }),
          },
          makeRealReadCapture(wsDir, 4, "src/giant.ts", { offset: 2, limit: 1 }),
        ],
      });

      const slices = store.receipts.collectInheritedReadSlices({
        threadId,
        validRunIds: new Set([runId]),
        workspacePath: wsDir,
        childExecutionRootDir: wsDir,
        maxTotalChars: 120_000,
      });

      const coveredLines = new Set<number>();
      for (const sl of slices.filter((s) => s.path === "src/paged600.ts")) {
        const split = sl.content.split("\n");
        expect(split.length).toBe(sl.endLine - sl.startLine + 1);
        for (let ln = sl.startLine; ln <= sl.endLine; ln += 1) {
          coveredLines.add(ln);
          expect(split[ln - sl.startLine]).toBe(lines[ln - 1]);
        }
      }
      expect(coveredLines.has(1)).toBe(true);
      expect(coveredLines.has(200)).toBe(true);
      expect(coveredLines.has(401)).toBe(true);
      expect(coveredLines.has(600)).toBe(true);
      expect(coveredLines.has(250)).toBe(false);

      const giantSlices = slices.filter((s) => s.path === "src/giant.ts");
      expect(giantSlices.some((s) => s.startLine === 2 && s.content.includes("tail_2"))).toBe(true);
    });
  });

  it("adjacent pages with minor line overlap retain the shorter page's non-overlapping lines in both directions", () => {
    withWorkspaceStore(({ wsDir, store, threadId, runId }) => {
      const linesA = Array.from(
        { length: 240 },
        (_, i) => `export const A_${i + 1} = "forward_overlap_${i + 1}";`,
      );
      const linesB = Array.from(
        { length: 240 },
        (_, i) => `export const B_${i + 1} = "reverse_overlap_${i + 1}";`,
      );
      writeFileSync(path.join(wsDir, "src", "overlap-forward.ts"), linesA.join("\n"), "utf8");
      writeFileSync(path.join(wsDir, "src", "overlap-reverse.ts"), linesB.join("\n"), "utf8");

      store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath: wsDir,
        executions: [
          makeRealReadCapture(wsDir, 1, "src/overlap-forward.ts", { offset: 1, limit: 140 }),
          makeRealReadCapture(wsDir, 2, "src/overlap-forward.ts", { offset: 131, limit: 70 }),
          makeRealReadCapture(wsDir, 3, "src/overlap-reverse.ts", { offset: 40, limit: 70 }),
          makeRealReadCapture(wsDir, 4, "src/overlap-reverse.ts", { offset: 100, limit: 140 }),
        ],
      });

      const slices = store.receipts.collectInheritedReadSlices({
        threadId,
        validRunIds: new Set([runId]),
        workspacePath: wsDir,
        childExecutionRootDir: wsDir,
        maxTotalChars: 45_000,
      });

      const checkExactDisjointCoverage = (
        relPath: string,
        sourceLines: string[],
        minLn: number,
        maxLn: number,
      ) => {
        const fileSlices = slices.filter((s) => s.path === relPath);
        const seen = new Set<number>();
        for (const sl of fileSlices) {
          const split = sl.content.split("\n");
          expect(split.length).toBe(sl.endLine - sl.startLine + 1);
          for (let ln = sl.startLine; ln <= sl.endLine; ln += 1) {
            expect(seen.has(ln)).toBe(false);
            seen.add(ln);
            expect(split[ln - sl.startLine]).toBe(sourceLines[ln - 1]);
          }
        }
        for (let ln = minLn; ln <= maxLn; ln += 1) {
          expect(seen.has(ln)).toBe(true);
        }
      };

      checkExactDisjointCoverage("src/overlap-forward.ts", linesA, 1, 200);
      checkExactDisjointCoverage("src/overlap-reverse.ts", linesB, 40, 239);
    });
  });

  it("trailing short read neither hoists an older file's large read ahead of a newer primary file nor evicts substantive reads under tight budget", () => {
    withWorkspaceStore(({ wsDir, store, threadId, runId }) => {
      const secondaryLines = Array.from(
        { length: 200 },
        (_, i) => `export const SEC_${i + 1} = "${"S".repeat(52)}_${i + 1}";`,
      );
      const primaryLines = Array.from(
        { length: 170 },
        (_, i) => `export const PRI_${i + 1} = "${"P".repeat(52)}_${i + 1}";`,
      );
      writeFileSync(path.join(wsDir, "src", "secondary.ts"), secondaryLines.join("\n"), "utf8");
      writeFileSync(path.join(wsDir, "src", "primary.ts"), primaryLines.join("\n"), "utf8");

      store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath: wsDir,
        executions: [
          makeRealReadCapture(wsDir, 1, "src/secondary.ts", { offset: 1, limit: 200 }),
          makeRealReadCapture(wsDir, 2, "src/primary.ts"),
          makeRealReadCapture(wsDir, 3, "src/secondary.ts", { offset: 1, limit: 6 }),
        ],
      });

      const slices = store.receipts.collectInheritedReadSlices({
        threadId,
        validRunIds: new Set([runId]),
        workspacePath: wsDir,
        childExecutionRootDir: wsDir,
        maxTotalChars: 20_000,
      });

      expect(slices[0]?.path).toBe("src/primary.ts");
      expect(slices[0]?.content).toBe(primaryLines.join("\n"));
    });

    withWorkspaceStore(({ wsDir, store, threadId, runId }) => {
      const coreLines = Array.from(
        { length: 40 },
        (_, i) => `export const CORE_${i + 1} = "${"C".repeat(30)}_${i + 1}";`,
      );
      const peekLines = Array.from(
        { length: 120 },
        (_, i) => `export const PEEK_${i + 1} = "${"K".repeat(35)}_${i + 1}";`,
      );
      const coreFull = coreLines.join("\n");
      writeFileSync(path.join(wsDir, "src", "core.ts"), coreFull, "utf8");
      writeFileSync(path.join(wsDir, "src", "peek.ts"), peekLines.join("\n"), "utf8");

      const tightBudget = 140 + coreFull.length + "src/core.ts".length + 96 + 40;

      store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath: wsDir,
        executions: [
          makeRealReadCapture(wsDir, 1, "src/core.ts"),
          makeRealReadCapture(wsDir, 2, "src/peek.ts", { offset: 1, limit: 8 }),
        ],
      });

      const slices = store.receipts.collectInheritedReadSlices({
        threadId,
        validRunIds: new Set([runId]),
        workspacePath: wsDir,
        childExecutionRootDir: wsDir,
        maxTotalChars: tightBudget,
      });

      const coreSlice = slices.find((s) => s.path === "src/core.ts");
      expect(coreSlice).toBeDefined();
      expect(coreSlice?.content).toBe(coreFull);
    });
  });

  it("Property (with shrinking): arbitrary random paginated & overlapping read sequences preserve exact line-union coverage without duplication", () => {
    const rng = createRng(0x20261216);
    const totalFileLines = 460;
    const sourceLines = Array.from(
      { length: totalFileLines },
      (_, i) => `export const PROP_LN_${i + 1} = "val_${i + 1}";`,
    );
    const fullText = sourceLines.join("\n");

    withWorkspaceStore(({ wsDir, store, threadId: baseThreadId, runId: initRunId }) => {
      store.completeRun({ threadId: baseThreadId, runId: initRunId, replyText: "init" });
      const topicId = store.getWorkerSession(baseThreadId)?.topicId ?? "";
      writeFileSync(path.join(wsDir, "src", "prop.ts"), fullText, "utf8");
      let seqRun = 0;

      const checkSequence = (ops: readonly ReadOp[]): boolean => {
        seqRun += 1;
        const trialWorker = store.createWorkerSession({
          topicId,
          name: `Prop-${seqRun}`,
          sessionKind: "coworker",
        });
        const threadId = trialWorker.id;
        const { runId } = store.startRun({
          threadId,
          submissionId: `prop-sub-${seqRun}`,
          userText: `prop-trial-${seqRun}`,
          ownerKind: "human",
        });
        const executions = ops.map((op, idx) =>
          makeRealReadCapture(
            wsDir,
            idx + 1,
            "src/prop.ts",
            op.offset === undefined && op.limit === undefined
              ? undefined
              : {
                  ...(op.offset !== undefined ? { offset: op.offset } : {}),
                  ...(op.limit !== undefined ? { limit: op.limit } : {}),
                },
          ),
        );
        store.receipts.recordTurnExecutions({
          threadId,
          runId,
          workspacePath: wsDir,
          executions,
        });
        store.completeRun({ threadId, runId, replyText: "ok" });

        const expectedUnion = new Set<number>();
        for (const cap of executions) {
          const parsed = JSON.parse(cap.rawOutput) as {
            ok: boolean;
            startLine: number;
            endLine: number;
          };
          if (parsed.ok && parsed.endLine >= parsed.startLine && parsed.endLine > 0) {
            for (let ln = parsed.startLine; ln <= parsed.endLine; ln += 1) {
              expectedUnion.add(ln);
            }
          }
        }

        const slices = store.receipts.collectInheritedReadSlices({
          threadId,
          validRunIds: new Set([runId]),
          workspacePath: wsDir,
          childExecutionRootDir: wsDir,
          maxTotalChars: 60_000,
        });

        const actualUnion = new Set<number>();
        for (const sl of slices) {
          if (sl.path !== "src/prop.ts") return false;
          const split = sl.content.split("\n");
          if (split.length !== sl.endLine - sl.startLine + 1) return false;
          for (let ln = sl.startLine; ln <= sl.endLine; ln += 1) {
            if (actualUnion.has(ln)) return false;
            if (split[ln - sl.startLine] !== sourceLines[ln - 1]) return false;
            actualUnion.add(ln);
          }
        }

        if (actualUnion.size !== expectedUnion.size) return false;
        for (const ln of expectedUnion) {
          if (!actualUnion.has(ln)) return false;
        }
        return true;
      };

      for (let trial = 0; trial < 32; trial += 1) {
        const opCount = 2 + Math.floor(rng() * 6);
        const ops: ReadOp[] = [];
        for (let k = 0; k < opCount; k += 1) {
          const mode = rng();
          if (mode < 0.22) {
            ops.push({});
          } else if (mode < 0.65) {
            const offset = 1 + Math.floor(rng() * (totalFileLines - 10));
            const limit = 8 + Math.floor(rng() * 195);
            ops.push({ offset, limit });
          } else {
            const prev = ops.at(-1);
            const baseStart = prev?.offset ?? 1;
            const baseLen = prev?.limit ?? 200;
            const overlap = 1 + Math.floor(rng() * 25);
            const offset = Math.max(1, Math.min(totalFileLines, baseStart + baseLen - overlap));
            const limit = 15 + Math.floor(rng() * 160);
            ops.push({ offset, limit });
          }
        }

        if (!checkSequence(ops)) {
          const shrunk = shrinkReadOps(ops, (cand) => !checkSequence(cand));
          throw new Error(
            `Random pagination/overlap invariant failed on trial ${trial}; shrunk minimal counterexample (${shrunk.length} ops): ${JSON.stringify(shrunk)}`,
          );
        }
      }
    });
  });

  it("preserves SHA-256 verification, timeline isolation, preview unwrap, sensitive/traversal filtering, grep fallback, written-file seeding, and budget head-trimming", () => {
    withWorkspaceStore(({ wsDir, store, threadId, runId }) => {
      mkdirSync(path.join(wsDir, "certs"), { recursive: true });
      writeFileSync(path.join(wsDir, ".gitignore"), "ignored.log\n", "utf8");
      const freshText = 'export const FRESH = "ok_v1";\n';
      const staleText = 'export const STALE = "before_edit";\n';
      const grepOnlyText = Array.from(
        { length: 40 },
        (_, i) => `export const GREP_LN_${i + 1} = ${i + 1};`,
      ).join("\n");
      const writtenText = 'export const WRITTEN_SPEC = "spec_v1";\n';
      const largeCapLines = Array.from(
        { length: 160 },
        (_, i) => `export const CAP_${i + 1} = "${"C".repeat(40)}_${i + 1}";`,
      );
      const largeCapText = largeCapLines.join("\n");

      writeFileSync(path.join(wsDir, "src", "fresh.ts"), freshText, "utf8");
      writeFileSync(path.join(wsDir, "src", "stale.ts"), staleText, "utf8");
      writeFileSync(path.join(wsDir, "src", "grep-only.ts"), grepOnlyText, "utf8");
      writeFileSync(path.join(wsDir, "src", "written.ts"), writtenText, "utf8");
      writeFileSync(path.join(wsDir, "src", "cap.ts"), largeCapText, "utf8");
      writeFileSync(path.join(wsDir, ".env.local"), "SECRET=1\n", "utf8");
      writeFileSync(path.join(wsDir, "certs", "server.pem"), "PRIVATE_KEY_PEM\n", "utf8");
      writeFileSync(path.join(wsDir, "ignored.log"), "noise\n", "utf8");

      const previewWrapped = JSON.stringify({
        workspacePath: wsDir,
        preview: { path: "src/fresh.ts", kind: "text", truncated: false, content: freshText },
      });

      const recorded = store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath: wsDir,
        executions: [
          makeRealReadCapture(wsDir, 1, "src/cap.ts"),
          {
            seq: 2,
            toolCallId: "c_write",
            toolName: "write_project_file",
            args: { path: "src/written.ts", content: writtenText },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({ ok: true, path: "src/written.ts" }),
          },
          makeRealReadCapture(wsDir, 3, ".env.local"),
          makeRealReadCapture(wsDir, 4, "certs/server.pem"),
          makeRealReadCapture(wsDir, 5, "ignored.log"),
          makeRealReadCapture(wsDir, 6, "src/stale.ts"),
          {
            seq: 7,
            toolCallId: "c_preview",
            toolName: "read_project_file",
            args: { path: "src/fresh.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: previewWrapped,
          },
          {
            seq: 8,
            toolCallId: "c_grep",
            toolName: "grep_project_files",
            args: { pattern: "GREP_LN_10" },
            ok: true,
            durationMs: 3,
            rawOutput: JSON.stringify({
              ok: true,
              matches: [
                { path: "src/fresh.ts", line: 1, text: freshText.trim() },
                { path: "./src/grep-only.ts", line: 10, text: "export const GREP_LN_10 = 10;" },
                { path: "../escape.ts", line: 1, text: "escaped" },
              ],
            }),
          },
        ],
      });

      const previewReceipt = recorded.find((r) => r.seq === 7);
      const inspectedPreview = store.receipts.inspect(
        { receiptId: previewReceipt?.receiptId ?? "" },
        wsDir,
      );
      expect(inspectedPreview.ok).toBe(true);
      if (inspectedPreview.ok) {
        expect(inspectedPreview.content).toContain('export const FRESH = "ok_v1";');
      }

      writeFileSync(
        path.join(wsDir, "src", "stale.ts"),
        "export const STALE = 'mutated';\n",
        "utf8",
      );

      const budget = 6_500;
      const slices = store.receipts.collectInheritedReadSlices({
        threadId,
        validRunIds: new Set([runId]),
        workspacePath: wsDir,
        childExecutionRootDir: wsDir,
        includeWrittenFiles: true,
        maxTotalChars: budget,
      });

      const paths = slices.map((s) => s.path);
      expect(paths[0]).toBe("src/fresh.ts");
      expect(paths).toContain("src/written.ts");
      expect(paths).toContain("src/cap.ts");
      expect(paths).not.toContain("src/stale.ts");
      expect(paths).not.toContain(".env.local");
      expect(paths).not.toContain("certs/server.pem");
      expect(paths).not.toContain("ignored.log");
      expect(paths).not.toContain("../escape.ts");
      expect(slices.filter((s) => s.path === "src/fresh.ts")).toHaveLength(1);

      const capSlice = slices.find((s) => s.path === "src/cap.ts");
      expect(capSlice?.content.endsWith("\n... [truncated for handoff budget]")).toBe(true);

      unlinkSync(path.join(wsDir, "src", "written.ts"));
      const generousSlices = store.receipts.collectInheritedReadSlices({
        threadId,
        validRunIds: new Set([runId]),
        workspacePath: wsDir,
        childExecutionRootDir: wsDir,
        includeWrittenFiles: true,
        maxTotalChars: 25_000,
      });
      expect(generousSlices.map((s) => s.path)).not.toContain("src/written.ts");
      expect(generousSlices.map((s) => s.path)).toContain("src/grep-only.ts");
    });
  });

  it("keeps read-only turn receipts in SQLite while preserving inspection from replay_text", () => {
    withWorkspaceStore(({ wsDir, store, threadId, runId }) => {
      const [recorded] = store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath: wsDir,
        persistWorkspaceFiles: false,
        executions: [
          {
            seq: 1,
            toolCallId: "readonly-receipt",
            toolName: "inspect_receipt",
            args: { receipt_id: "r" },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify({ output: "SQLite-only receipt" }),
          },
        ],
      });
      expect(recorded?.outputBlobId).toBe("");
      expect(existsSync(path.join(wsDir, ".desk", "blobs"))).toBe(false);
      const inspected = store.receipts.inspect({ receiptId: recorded?.receiptId ?? "" }, wsDir);
      expect(inspected).toMatchObject({
        ok: true,
        content: expect.stringContaining("SQLite-only receipt"),
      });
    });
  });
});

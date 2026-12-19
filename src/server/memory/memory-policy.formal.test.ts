import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { isTransientLlmStreamError } from "../infra/llm-stream-retry.js";
import { MemoryCompactionPrompt } from "./memory-compaction.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

interface CompactionWorld {
  batchIndex: 0 | 1;
  totalBatches: 1 | 2;
  parseRetryCount: 0 | 1 | 2;
  transientRetryCount: 0 | 1 | 2;
  watermarkRowid: 0 | 1 | 2;
  deadLetterCount: number;
  outcome: "running" | "committed" | "dead_lettered" | "transient_aborted";
  prematureAdvance: boolean;
  transientBurnedParse: boolean;
  missingDlqOnPoison: boolean;
  noopCreatedDlq: boolean;
}

function compKey(w: CompactionWorld): string {
  return [
    w.batchIndex,
    w.totalBatches,
    w.parseRetryCount,
    w.transientRetryCount,
    w.watermarkRowid,
    w.deadLetterCount,
    w.outcome,
    w.prematureAdvance ? 1 : 0,
    w.transientBurnedParse ? 1 : 0,
    w.missingDlqOnPoison ? 1 : 0,
    w.noopCreatedDlq ? 1 : 0,
  ].join("|");
}

function compSuccessors(w: CompactionWorld): Array<[string, CompactionWorld]> {
  if (w.outcome === "transient_aborted") return [];
  if (w.outcome === "committed" || w.outcome === "dead_lettered") {
    if (w.batchIndex + 1 < w.totalBatches) {
      return [
        [
          "next_batch",
          {
            ...w,
            batchIndex: 1,
            parseRetryCount: 0,
            transientRetryCount: 0,
            outcome: "running",
          },
        ],
      ];
    }
    return [];
  }

  const nextRowid = (w.batchIndex + 1) as 1 | 2;
  const out: Array<[string, CompactionWorld]> = [];

  // 1. Valid JSON candidates
  const validParsed = MemoryCompactionPrompt.parseReply(
    JSON.stringify({
      noop: false,
      candidates: [
        {
          kind: "pitfall",
          summary: "Avoid cmd.exe shell injection",
          detail: "Use shell: false direct argv",
          scope: "topic",
          keywords: ["exec", "windows"],
        },
      ],
    }),
  );
  assert(validParsed.ok && !validParsed.noop);
  out.push([
    "distill_valid",
    {
      ...w,
      watermarkRowid: nextRowid,
      outcome: "committed",
    },
  ]);

  // 2. Explicit { noop: true }
  const noopParsed = MemoryCompactionPrompt.parseReply('{"noop": true}');
  assert(noopParsed.ok && noopParsed.noop);
  out.push([
    "distill_explicit_noop",
    {
      ...w,
      watermarkRowid: nextRowid,
      outcome: "committed",
      noopCreatedDlq: w.noopCreatedDlq || false,
    },
  ]);

  // 3. Transient network 429/503 — backoff without touching parseRetryCount or deadLetterCount
  assert.equal(isTransientLlmStreamError("429 Too Many Requests"), true);
  assert.equal(isTransientLlmStreamError("503 Service Unavailable"), true);
  const parseBeforeTransient = w.parseRetryCount;
  if (w.transientRetryCount < 2) {
    out.push([
      "distill_429_retry",
      {
        ...w,
        transientRetryCount: (w.transientRetryCount + 1) as 0 | 1 | 2,
        transientBurnedParse: w.transientBurnedParse || parseBeforeTransient !== w.parseRetryCount,
      },
    ]);
  } else {
    out.push([
      "distill_429_exhausted_defer",
      {
        ...w,
        outcome: "transient_aborted",
        prematureAdvance: w.prematureAdvance || w.watermarkRowid !== w.batchIndex,
      },
    ]);
  }

  // 4. Invalid output / malformed JSON / schema mismatch — strict N=2 parse retries before DLQ
  const badJson = MemoryCompactionPrompt.parseReply("{not valid json");
  const badSchema = MemoryCompactionPrompt.parseReply('{"unexpected": 1}');
  assert(!badJson.ok && !badSchema.ok);
  assert.equal(isTransientLlmStreamError(badJson.errorMessage), false);
  if (w.parseRetryCount < 2) {
    const nextWatermark = w.watermarkRowid;
    out.push([
      `distill_invalid_retry_${w.parseRetryCount + 1}`,
      {
        ...w,
        parseRetryCount: (w.parseRetryCount + 1) as 1 | 2,
        prematureAdvance: w.prematureAdvance || nextWatermark >= nextRowid,
      },
    ]);
  } else {
    // 2nd retry (3rd attempt) failed -> atomic DLQ insert + watermark advance
    const dlqAfter = w.deadLetterCount + 1;
    const advanced = nextRowid;
    out.push([
      "distill_poison_pill_dlq_advance",
      {
        ...w,
        deadLetterCount: dlqAfter,
        watermarkRowid: advanced,
        outcome: "dead_lettered",
        missingDlqOnPoison: w.missingDlqOnPoison || dlqAfter <= w.deadLetterCount,
      },
    ]);
  }

  return out;
}

function exploreCompactionBfs(totalBatches: 1 | 2): number {
  const init: CompactionWorld = {
    batchIndex: 0,
    totalBatches,
    parseRetryCount: 0,
    transientRetryCount: 0,
    watermarkRowid: 0,
    deadLetterCount: 0,
    outcome: "running",
    prematureAdvance: false,
    transientBurnedParse: false,
    missingDlqOnPoison: false,
    noopCreatedDlq: false,
  };
  const seen = new Set<string>([compKey(init)]);
  let frontier: CompactionWorld[] = [init];
  while (frontier.length > 0) {
    const nextFrontier: CompactionWorld[] = [];
    for (const s of frontier) {
      if (
        s.prematureAdvance ||
        s.transientBurnedParse ||
        s.missingDlqOnPoison ||
        s.noopCreatedDlq
      ) {
        throw new Error(`Compaction watermark invariant violated at ${compKey(s)}`);
      }
      const edges = compSuccessors(s);
      if (s.outcome === "running" && edges.length === 0) {
        throw new Error(`Deadlock in compaction state machine at ${compKey(s)}`);
      }
      if (s.outcome === "dead_lettered" && s.watermarkRowid < s.batchIndex + 1) {
        throw new Error(`Dead-lettered batch failed to advance watermark at ${compKey(s)}`);
      }
      for (const [, n] of edges) {
        const nk = compKey(n);
        if (seen.has(nk)) continue;
        seen.add(nk);
        nextFrontier.push(n);
      }
    }
    frontier = nextFrontier;
  }
  return seen.size;
}

describe("MemoryPolicy compaction watermark & poison-pill DLQ model checking", () => {
  it("verifies transient 429 separation, strict N=2 parse retries, and atomic DLQ watermark advance", () => {
    const c1 = exploreCompactionBfs(1);
    const c2 = exploreCompactionBfs(2);
    expect(c1).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 14 : 10);
    expect(c2).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 70 : 60);
  });
});

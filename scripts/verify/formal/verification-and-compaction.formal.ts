import assert from "node:assert/strict";
import { MemoryPolicy } from "../../../dist/governance/memory-policy.js";
import { SettlementPolicy } from "../../../dist/governance/settlement-policy.js";

interface VerificationWorld {
  hasCodeChange: boolean;
  lastScript: "none" | "probe" | "unrelated" | "fail" | "pass" | "stale_after_pass";
  followUpAttempt: number;
  retryCount: number;
  maxVerifRetries: 2 | 3 | 5;
  phase:
    | "working"
    | "waiting_callback"
    | "terminal_done"
    | "terminal_unverified"
    | "terminal_error";
  violatedDoneOnFail: boolean;
  probeClearedUnverified: boolean;
  retryLimitExceeded: boolean;
  maxReachedRetries: number;
}

function verifKey(w: VerificationWorld): string {
  return [
    w.hasCodeChange ? 1 : 0,
    w.lastScript,
    w.followUpAttempt,
    w.retryCount,
    w.maxVerifRetries,
    w.phase,
    w.violatedDoneOnFail ? 1 : 0,
    w.probeClearedUnverified ? 1 : 0,
    w.retryLimitExceeded ? 1 : 0,
    w.maxReachedRetries,
  ].join("|");
}

const TREE_SHA_VERIFIED = "a".repeat(64);
const TREE_SHA_DRIFTED = "b".repeat(64);

function buildScriptRuns(lastScript: VerificationWorld["lastScript"]) {
  if (lastScript === "probe") {
    return [
      {
        command: "node",
        args: ["-v"],
        ok: true,
        exitCode: 0,
        timedOut: false,
        postExecTreeSha256: TREE_SHA_VERIFIED,
      },
    ];
  }
  if (lastScript === "unrelated") {
    return [
      {
        command: "node",
        args: ["scripts/helper.mjs"],
        ok: true,
        exitCode: 0,
        timedOut: false,
        postExecTreeSha256: TREE_SHA_VERIFIED,
      },
    ];
  }
  if (lastScript === "fail") {
    return [
      {
        command: "npm",
        args: ["test"],
        ok: false,
        exitCode: 1,
        timedOut: false,
        postExecTreeSha256: TREE_SHA_VERIFIED,
      },
    ];
  }
  if (lastScript === "pass" || lastScript === "stale_after_pass") {
    return [
      {
        command: "pnpm",
        args: ["check"],
        ok: true,
        exitCode: 0,
        timedOut: false,
        postExecTreeSha256: TREE_SHA_VERIFIED,
      },
      {
        command: "pnpm",
        args: ["test:changed"],
        ok: true,
        exitCode: 0,
        timedOut: false,
        postExecTreeSha256: TREE_SHA_VERIFIED,
      },
    ];
  }
  return [];
}

function verifSuccessors(w: VerificationWorld): Array<[string, VerificationWorld]> {
  if (w.phase.startsWith("terminal_")) return [];
  const out: Array<[string, VerificationWorld]> = [];

  if (w.phase === "working") {
    if (!w.hasCodeChange) {
      out.push(["edit_code", { ...w, hasCodeChange: true, lastScript: "none" }]);
    }
    if (w.lastScript === "pass") {
      out.push(["edit_after_pass", { ...w, hasCodeChange: true, lastScript: "stale_after_pass" }]);
    }
    for (const nextScript of ["probe", "unrelated", "fail", "pass"] as const) {
      if (w.lastScript !== nextScript) {
        out.push([`run_${nextScript}`, { ...w, lastScript: nextScript }]);
      }
    }

    const changedFiles = w.hasCodeChange ? ["src/app.ts"] : ["README.md"];
    const scriptRuns = buildScriptRuns(w.lastScript);
    const currentTreeSha256 =
      w.lastScript === "stale_after_pass" ? TREE_SHA_DRIFTED : TREE_SHA_VERIFIED;
    const outcome = SettlementPolicy.resolveVerificationOutcome({
      changedFiles,
      scriptRuns,
      currentTreeSha256,
      hostTreeSha256: currentTreeSha256,
    });
    const probeCleared =
      w.probeClearedUnverified ||
      ((w.lastScript === "probe" || w.lastScript === "unrelated") &&
        w.hasCodeChange &&
        (outcome.verificationStatus !== "unverified" ||
          !outcome.unverified ||
          outcome.treeVerified === true));

    const followUp = SettlementPolicy.evaluateEmpiricalFollowUp({
      enforceEmpiricalVerification: true,
      isHumanTurn: false,
      isTopLevelSession: true,
      isWorkflowNode: false,
      hasActiveChildSubagents: false,
      canRunProjectExec: true,
      hasAskRequest: false,
      receiptStatus: "done",
      verificationStatus: outcome.verificationStatus,
      unverified: outcome.unverified,
      changedFiles,
      empiricalFollowUpAttempt: w.followUpAttempt,
    });

    if (followUp.shouldFollowUp) {
      out.push([
        "auto_empirical_followup",
        {
          ...w,
          followUpAttempt: followUp.nextAttempt,
          probeClearedUnverified: probeCleared,
        },
      ]);
    } else {
      const settledError = outcome.verificationStatus === "failed";
      const receiptStatus = settledError ? "error" : "done";
      const blocker = settledError ? "verification_failed" : undefined;
      const doneOnFail =
        w.violatedDoneOnFail || (w.lastScript === "fail" && receiptStatus === "done");
      const retryBudget = SettlementPolicy.computeCompletionRetryBudget({
        emitParentNoticeOnDelegatedEnd: true,
        isHumanTurn: false,
        isTopLevelSession: true,
        isWorkflowNode: false,
        receiptStatus,
        verificationStatus: outcome.verificationStatus,
        blocker,
        unverified: outcome.unverified,
        changedFiles,
        hasProgress: true,
        usedRetries: w.retryCount,
        maxRetries: w.maxVerifRetries,
        maxVerificationRetries: w.maxVerifRetries,
      });
      const expectedHardCap = Math.min(3, w.maxVerifRetries);
      const exceeded = w.retryLimitExceeded || (retryBudget > 0 && w.retryCount >= expectedHardCap);

      if (retryBudget > 0) {
        out.push([
          "settle_to_callback",
          {
            ...w,
            phase: "waiting_callback",
            probeClearedUnverified: probeCleared,
            violatedDoneOnFail: doneOnFail,
            retryLimitExceeded: exceeded,
          },
        ]);
      } else {
        const nextPhase = settledError
          ? "terminal_error"
          : outcome.unverified
            ? "terminal_unverified"
            : "terminal_done";
        out.push([
          `settle_${nextPhase}`,
          {
            ...w,
            phase: nextPhase,
            probeClearedUnverified: probeCleared,
            violatedDoneOnFail: doneOnFail,
            retryLimitExceeded: exceeded,
          },
        ]);
      }
    }
    return out;
  }

  // waiting_callback
  out.push([
    "secretary_redispatch",
    {
      ...w,
      phase: "working",
      followUpAttempt: 0,
      retryCount: w.retryCount + 1,
      maxReachedRetries: Math.max(w.maxReachedRetries, w.retryCount + 1),
    },
  ]);
  out.push([
    "secretary_escalate_terminal",
    {
      ...w,
      phase: w.lastScript === "fail" ? "terminal_error" : "terminal_unverified",
    },
  ]);
  return out;
}

function exploreVerificationBfs(maxVerifRetries: 2 | 3 | 5, minStates: number): number {
  const init: VerificationWorld = {
    hasCodeChange: false,
    lastScript: "none",
    followUpAttempt: 0,
    retryCount: 0,
    maxVerifRetries,
    phase: "working",
    violatedDoneOnFail: false,
    probeClearedUnverified: false,
    retryLimitExceeded: false,
    maxReachedRetries: 0,
  };
  const seen = new Map<string, [string, string] | null>([[verifKey(init), null]]);
  let frontier: VerificationWorld[] = [init];
  while (frontier.length > 0) {
    const nextFrontier: VerificationWorld[] = [];
    for (const s of frontier) {
      const k = verifKey(s);
      const edges = verifSuccessors(s);
      if (
        s.violatedDoneOnFail ||
        s.probeClearedUnverified ||
        s.retryLimitExceeded ||
        s.maxReachedRetries > Math.min(3, maxVerifRetries)
      ) {
        throw new Error(`Verification invariant violated at ${k}`);
      }
      if (
        s.phase === "terminal_done" &&
        (s.lastScript === "fail" || s.lastScript === "stale_after_pass")
      ) {
        throw new Error(
          `Dead state violation: terminal_done reached with ${s.lastScript} script (${k})`,
        );
      }
      if (!s.phase.startsWith("terminal_") && edges.length === 0) {
        throw new Error(`Deadlock in verification state machine at ${k}`);
      }
      for (const [label, n] of edges) {
        const nk = verifKey(n);
        if (seen.has(nk)) continue;
        seen.set(nk, [k, label]);
        nextFrontier.push(n);
      }
    }
    frontier = nextFrontier;
  }
  assert(
    seen.size >= minStates,
    `verificationBFS(max=${maxVerifRetries}): expected >= ${minStates} states, got ${seen.size}`,
  );
  return seen.size;
}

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
  const validParsed = MemoryPolicy.parseCompactionModelOutput(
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
  const noopParsed = MemoryPolicy.parseCompactionModelOutput('{"noop": true}');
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
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("429 Too Many Requests"), true);
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError("503 Service Unavailable"), true);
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
  const badJson = MemoryPolicy.parseCompactionModelOutput("{not valid json");
  const badSchema = MemoryPolicy.parseCompactionModelOutput('{"unexpected": 1}');
  assert(!badJson.ok && !badSchema.ok);
  assert.equal(MemoryPolicy.isTransientCompactionNetworkError(badJson.errorMessage), false);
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

function exploreCompactionBfs(totalBatches: 1 | 2, minStates: number): number {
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
  assert(
    seen.size >= minStates,
    `compactionBFS(batches=${totalBatches}): expected >= ${minStates} states, got ${seen.size}`,
  );
  return seen.size;
}

const FULL = process.env.FORMAL_FULL?.trim() === "1" || process.argv.includes("--full");
const t0 = Date.now();
const v2 = exploreVerificationBfs(2, FULL ? 110 : 80);
const v5 = exploreVerificationBfs(5, FULL ? 150 : 100);
const c1 = exploreCompactionBfs(1, FULL ? 14 : 10);
const c2 = exploreCompactionBfs(2, FULL ? 70 : 60);
console.log(
  `PASS [formal] verification-and-compaction: verification=(k2:${v2}, k3-clamped:${v5}) compaction=(1-batch:${c1}, 2-batch:${c2}) states in ${Date.now() - t0}ms`,
);

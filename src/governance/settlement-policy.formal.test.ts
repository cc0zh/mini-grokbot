import { describe, expect, it } from "vitest";
import { SettlementPolicy } from "./settlement-policy.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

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

function exploreVerificationBfs(maxVerifRetries: 2 | 3 | 5): number {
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
  return seen.size;
}

describe("SettlementPolicy verification & retry state-space model checking", () => {
  it("verifies empirical follow-up, tree-hash drift rejection, and hard retry cap (k=2 and k=5 clamped to 3)", () => {
    const v2 = exploreVerificationBfs(2);
    const v5 = exploreVerificationBfs(5);
    expect(v2).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 110 : 80);
    expect(v5).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 150 : 100);
  });
});

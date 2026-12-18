import { describe, expect, it } from "vitest";
import {
  type AskRelayState,
  createInitialAskRelayState,
  decideAskRoute,
  projectLiveAskRelayState,
  SettlementPolicy,
  transitionAskRelay,
} from "./session-settlement.js";

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

/* -------------------------------------------------------------------------- */
/* 1. AskRelayKernel Bounded State-Space Model Checking                       */
/* -------------------------------------------------------------------------- */

interface InFlightSecretaryAction {
  kind: "secretary_answer" | "secretary_escalate_human";
  askId: number;
  expectedEpoch: number;
}

interface InFlightHumanDecision {
  askId: number;
  decision: "approve" | "cancel";
}

interface World {
  kernel: AskRelayState;
  nextAskId: number;
  asksIssued: number;
  cancelsLeft: number;
  inFlightSecretary: InFlightSecretaryAction[];
  inFlightHuman: InFlightHumanDecision[];
  hasStaleReviewCard: boolean;
  staleAccepted: boolean;
  mustAskHumanViolated: boolean;
  finishedWhileBlocked: boolean;
  validSecretaryRejected: boolean;
  earlyHumanResolveAccepted: boolean;
}

interface ExploreConfig {
  name: string;
  maxAsks: number;
  maxCancels: number;
  maxInFlight: number;
  includeStandaloneWorker: boolean;
  minStates: number;
}

function keyOf(w: World): string {
  const k = w.kernel;
  const ask = k.activeAsk
    ? `${k.activeAsk.askId}:${k.activeAsk.epoch}:${k.activeAsk.mustAskHuman ? 1 : 0}:${k.activeAsk.status}`
    : "-";
  const sec = w.inFlightSecretary
    .map((a) => `${a.kind[10]}:${a.askId}:${a.expectedEpoch}`)
    .sort()
    .join(",");
  const hum = w.inFlightHuman
    .map((a) => `${a.decision[0]}:${a.askId}`)
    .sort()
    .join(",");
  return [
    k.workerPhase,
    ask,
    k.epoch,
    k.mailboxPending ? 1 : 0,
    k.openAttention ? 1 : 0,
    k.resumeCount,
    k.lastResolution,
    w.asksIssued,
    w.cancelsLeft,
    sec,
    hum,
    w.hasStaleReviewCard ? 1 : 0,
    w.staleAccepted ? 1 : 0,
    w.mustAskHumanViolated ? 1 : 0,
    w.finishedWhileBlocked ? 1 : 0,
    w.validSecretaryRejected ? 1 : 0,
    w.earlyHumanResolveAccepted ? 1 : 0,
  ].join("|");
}

function cloneWorld(w: World): World {
  return structuredClone(w);
}

function successors(w: World, cfg: ExploreConfig): [label: string, next: World][] {
  const out: [string, World][] = [];
  const k = w.kernel;
  const terminal = k.workerPhase === "done" || k.workerPhase === "canceled";

  if (!terminal && !w.hasStaleReviewCard && k.workerPhase === "running" && k.activeAsk === null) {
    const next = cloneWorld(w);
    next.hasStaleReviewCard = true;
    out.push(["residual_ready_for_review", next]);
  }

  if (!terminal && w.asksIssued < cfg.maxAsks) {
    const askVariants: Array<{
      label: string;
      mustAskHuman: boolean;
      hasSecretaryOwner: boolean;
    }> = [
      {
        label: `worker_ask(#${w.nextAskId}, relay)`,
        mustAskHuman: false,
        hasSecretaryOwner: true,
      },
      {
        label: `worker_ask(#${w.nextAskId}, must_human)`,
        mustAskHuman: true,
        hasSecretaryOwner: true,
      },
    ];
    if (cfg.includeStandaloneWorker) {
      askVariants.push({
        label: `worker_ask(#${w.nextAskId}, no_owner)`,
        mustAskHuman: false,
        hasSecretaryOwner: false,
      });
    }
    for (const v of askVariants) {
      const next = cloneWorld(w);
      const askId = next.nextAskId;
      const route = decideAskRoute({
        mustAskHuman: v.mustAskHuman,
        hasSecretaryOwner: v.hasSecretaryOwner,
      });
      const res = transitionAskRelay(next.kernel, {
        type: "worker_ask",
        askId,
        mustAskHuman: v.mustAskHuman,
        hasSecretaryOwner: v.hasSecretaryOwner,
      });
      if (res.accepted) {
        next.kernel = res.next;
        next.nextAskId += 1;
        next.asksIssued += 1;
        if (
          (v.mustAskHuman || route === "human_attention") &&
          next.kernel.workerPhase === "waiting_secretary"
        ) {
          next.mustAskHumanViolated = true;
        }
        out.push([v.label, next]);
      }
    }
  }

  if (k.workerPhase === "running" && k.activeAsk?.status === "pending_human_settle") {
    const settleNext = cloneWorld(w);
    const settleRes = transitionAskRelay(settleNext.kernel, {
      type: "worker_settle_ask",
    });
    if (settleRes.accepted) {
      settleNext.kernel = settleRes.next;
      out.push(["worker_settle_ask", settleNext]);
    }
    for (const decision of ["approve", "cancel"] as const) {
      const probe = transitionAskRelay(k, {
        type: "human_resolve",
        askId: k.activeAsk.askId,
        decision,
      });
      if (probe.accepted) {
        const bad = cloneWorld(w);
        bad.earlyHumanResolveAccepted = true;
        out.push([`probe_early_human_${decision}(#${k.activeAsk.askId})`, bad]);
      }
    }
  }

  const activeForSecretary = k.activeAsk;
  if (
    k.workerPhase === "waiting_secretary" &&
    activeForSecretary !== null &&
    w.inFlightSecretary.length < cfg.maxInFlight
  ) {
    for (const kind of ["secretary_answer", "secretary_escalate_human"] as const) {
      const dup = w.inFlightSecretary.some(
        (x) =>
          x.kind === kind &&
          x.askId === activeForSecretary.askId &&
          x.expectedEpoch === activeForSecretary.epoch,
      );
      if (dup) continue;
      const next = cloneWorld(w);
      next.inFlightSecretary.push({
        kind,
        askId: activeForSecretary.askId,
        expectedEpoch: activeForSecretary.epoch,
      });
      out.push([
        `enqueue_${kind}(#${activeForSecretary.askId}, ep=${activeForSecretary.epoch})`,
        next,
      ]);
    }
  }

  for (let i = 0; i < w.inFlightSecretary.length; i += 1) {
    const act = w.inFlightSecretary[i];
    if (!act) continue;
    const next = cloneWorld(w);
    next.inFlightSecretary.splice(i, 1);
    const shouldBeStale =
      next.kernel.workerPhase !== "waiting_secretary" ||
      next.kernel.activeAsk === null ||
      next.kernel.activeAsk.status !== "pending_secretary" ||
      next.kernel.activeAsk.askId !== act.askId ||
      next.kernel.epoch !== act.expectedEpoch;
    const res = transitionAskRelay(next.kernel, {
      type: act.kind,
      askId: act.askId,
      expectedEpoch: act.expectedEpoch,
    });
    if (!shouldBeStale && next.kernel.activeAsk !== null) {
      const liveOpenItems = [
        ...(next.hasStaleReviewCard
          ? [
              {
                status: "open",
                type: "READY_FOR_REVIEW" as const,
                workerSessionId: "worker-1",
                payload: { summary: "previous turn review" },
              },
            ]
          : []),
        ...(next.kernel.openAttention
          ? [
              {
                status: "open",
                type: "NEED_DECISION" as const,
                workerSessionId: "worker-1",
                payload: { summary: "escalated" },
              },
            ]
          : []),
      ];
      const projected = projectLiveAskRelayState({
        workerId: "worker-1",
        workerState: "waiting_user",
        currentEpoch: next.kernel.epoch,
        openAttentionItems: liveOpenItems,
        targetRelay: {
          id: next.kernel.activeAsk.askId,
          workerEpoch: next.kernel.activeAsk.epoch,
          status:
            next.kernel.activeAsk.status === "pending_secretary"
              ? "pending_secretary"
              : "escalated_human",
        },
      });
      const liveRes = transitionAskRelay(projected, {
        type: act.kind,
        askId: act.askId,
        expectedEpoch: act.expectedEpoch,
      });
      if (!liveRes.accepted) {
        next.validSecretaryRejected = true;
      }
    }
    next.kernel = res.next;
    if (shouldBeStale && res.accepted) {
      next.staleAccepted = true;
    }
    out.push([`deliver_${act.kind}(#${act.askId}, ep=${act.expectedEpoch})`, next]);
  }

  const activeForHuman = k.activeAsk;
  if (
    k.workerPhase === "waiting_human" &&
    activeForHuman !== null &&
    w.inFlightHuman.length < cfg.maxInFlight
  ) {
    for (const decision of ["approve", "cancel"] as const) {
      const dup = w.inFlightHuman.some(
        (x) => x.decision === decision && x.askId === activeForHuman.askId,
      );
      if (dup) continue;
      const next = cloneWorld(w);
      next.inFlightHuman.push({ askId: activeForHuman.askId, decision });
      out.push([`enqueue_human_${decision}(#${activeForHuman.askId})`, next]);
    }
  }

  for (let i = 0; i < w.inFlightHuman.length; i += 1) {
    const act = w.inFlightHuman[i];
    if (!act) continue;
    const next = cloneWorld(w);
    next.inFlightHuman.splice(i, 1);
    const shouldBeStale =
      next.kernel.workerPhase !== "waiting_human" ||
      next.kernel.activeAsk === null ||
      next.kernel.activeAsk.askId !== act.askId ||
      !next.kernel.openAttention;
    const res = transitionAskRelay(next.kernel, {
      type: "human_resolve",
      askId: act.askId,
      decision: act.decision,
    });
    next.kernel = res.next;
    if (shouldBeStale && res.accepted) {
      next.staleAccepted = true;
    }
    out.push([`deliver_human_${act.decision}(#${act.askId})`, next]);
  }

  if (!terminal && w.cancelsLeft > 0) {
    const next = cloneWorld(w);
    const res = transitionAskRelay(next.kernel, { type: "worker_cancel" });
    if (res.accepted) {
      next.kernel = res.next;
      next.cancelsLeft -= 1;
      out.push(["worker_cancel", next]);
    }
  }

  if (!terminal) {
    const next = cloneWorld(w);
    const wasBlocked = next.kernel.workerPhase !== "running" || next.kernel.activeAsk !== null;
    const res = transitionAskRelay(next.kernel, { type: "worker_finish" });
    if (res.accepted) {
      next.kernel = res.next;
      if (wasBlocked) next.finishedWhileBlocked = true;
      out.push(["worker_finish", next]);
    }
  }

  return out;
}

function violation(w: World, outgoingCount: number): string | null {
  const k = w.kernel;
  if (w.mustAskHumanViolated) return "SAFETY: mustAskHuman=true routed to waiting_secretary";
  if (w.staleAccepted) return "SAFETY: stale/wrong-epoch secretary or human action was accepted";
  if (w.finishedWhileBlocked) return "SAFETY: worker_finish accepted while blocked on ask";
  if (w.validSecretaryRejected) {
    return "SAFETY: valid secretary action rejected despite only non-blocking READY_FOR_REVIEW";
  }
  if (w.earlyHumanResolveAccepted) {
    return "SAFETY: human_resolve accepted before worker_settle_ask";
  }
  if (k.mailboxPending && k.openAttention) {
    return "SAFETY: mailboxPending and openAttention are both true";
  }
  if (k.workerPhase === "waiting_secretary") {
    if (k.activeAsk?.status !== "pending_secretary" || !k.mailboxPending || k.openAttention) {
      return "SAFETY: waiting_secretary state inconsistent with activeAsk/mailbox/attention";
    }
  }
  if (k.workerPhase === "waiting_human") {
    if (k.activeAsk?.status !== "escalated_human" || !k.openAttention || k.mailboxPending) {
      return "SAFETY: waiting_human state inconsistent with activeAsk/attention/mailbox";
    }
  }
  if (k.workerPhase === "running") {
    const validAsk = k.activeAsk === null || k.activeAsk.status === "pending_human_settle";
    if (!validAsk || k.mailboxPending || k.openAttention) {
      return "SAFETY: running worker exposed openAttention/mailboxPending or invalid activeAsk";
    }
  }
  if (k.workerPhase === "done" || k.workerPhase === "canceled") {
    if (k.activeAsk !== null || k.mailboxPending || k.openAttention) {
      return `CONVERGENCE: terminal phase ${k.workerPhase} leaked activeAsk/mailbox/attention`;
    }
  } else if (outgoingCount === 0) {
    return `LIVENESS: deadlock in non-terminal phase ${k.workerPhase}`;
  }
  if (k.resumeCount > w.asksIssued) {
    return `SAFETY: resumeCount (${k.resumeCount}) exceeded asksIssued (${w.asksIssued})`;
  }
  return null;
}

function explore(cfg: ExploreConfig): {
  states: number;
  counterexample?: string;
} {
  const init: World = {
    kernel: createInitialAskRelayState(),
    nextAskId: 1,
    asksIssued: 0,
    cancelsLeft: cfg.maxCancels,
    inFlightSecretary: [],
    inFlightHuman: [],
    hasStaleReviewCard: false,
    staleAccepted: false,
    mustAskHumanViolated: false,
    finishedWhileBlocked: false,
    validSecretaryRejected: false,
    earlyHumanResolveAccepted: false,
  };
  const parent = new Map<string, [prevKey: string, label: string] | null>([[keyOf(init), null]]);
  let frontier: World[] = [init];
  while (frontier.length > 0) {
    const nextFrontier: World[] = [];
    for (const s of frontier) {
      const k = keyOf(s);
      const edges = successors(s, cfg);
      const broken = violation(s, edges.length);
      if (broken) {
        const trace: string[] = [];
        for (let at = parent.get(k); at; at = parent.get(at[0])) trace.unshift(at[1]);
        return {
          states: parent.size,
          counterexample: [...trace.map((t, i) => `${i + 1}. ${t}`), `=> ${broken}`].join("\n"),
        };
      }
      for (const [label, n] of edges) {
        const nk = keyOf(n);
        if (parent.has(nk)) continue;
        parent.set(nk, [k, label]);
        nextFrontier.push(n);
      }
    }
    frontier = nextFrontier;
  }
  return { states: parent.size };
}

const askRelayConfigs: readonly ExploreConfig[] = IS_FORMAL_FULL
  ? [
      {
        name: "ask-relay-full",
        maxAsks: 4,
        maxCancels: 1,
        maxInFlight: 3,
        includeStandaloneWorker: true,
        minStates: 3000,
      },
      {
        name: "ask-relay-stale-storm",
        maxAsks: 3,
        maxCancels: 2,
        maxInFlight: 4,
        includeStandaloneWorker: false,
        minStates: 1000,
      },
    ]
  : [
      {
        name: "ask-relay-fast",
        maxAsks: 3,
        maxCancels: 1,
        maxInFlight: 3,
        includeStandaloneWorker: true,
        minStates: 500,
      },
    ];

/* -------------------------------------------------------------------------- */
/* 2. SettlementPolicy Verification & Retry State-Space Model Checking        */
/* -------------------------------------------------------------------------- */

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

describe("session-settlement bounded state-space model checking", () => {
  for (const cfg of askRelayConfigs) {
    it(`verifies safety, epoch fencing, and liveness invariants for ${cfg.name}`, () => {
      const result = explore(cfg);
      expect(result.counterexample).toBeUndefined();
      expect(result.states).toBeGreaterThan(cfg.minStates);
    });
  }

  it("verifies empirical follow-up, tree-hash drift rejection, and hard retry cap (k=2 and k=5 clamped to 3)", () => {
    const v2 = exploreVerificationBfs(2);
    const v5 = exploreVerificationBfs(5);
    expect(v2).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 110 : 80);
    expect(v5).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 150 : 100);
  });
});

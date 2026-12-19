import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../infra/sqlite-executor.js";
import { computeManifestTreeSha256, scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { DispatchPolicy } from "./session-policies.js";
import {
  projectLiveAskRelayState,
  ReceiptSynthesisPolicy,
  resolveEmpiricalSettlementOutcome,
  TurnKernel,
  transitionAskRelay,
} from "./session-settlement.js";
import { createSessionStore } from "./session-store.js";
import type { ObservedScriptRun } from "./session-types.js";

const IS_FORMAL_FULL = process.env.FORMAL_FULL === "1";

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
  kernel: ReturnType<typeof projectLiveAskRelayState>;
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
          (v.mustAskHuman || !v.hasSecretaryOwner) &&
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
    kernel: projectLiveAskRelayState({
      workerId: "worker",
      workerState: "running",
      currentEpoch: 1,
      openAttentionItems: [],
      targetRelay: { id: 0, workerEpoch: 1, status: "answered" },
    }),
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
/* 2. Verification and retry state space        */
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

function passed(command: string, tree: string, args?: string[]): ObservedScriptRun {
  return {
    command,
    ...(args && { args }),
    ok: true,
    exitCode: 0,
    timedOut: false,
    postExecTreeSha256: tree,
  };
}

function buildScriptRuns(lastScript: VerificationWorld["lastScript"], tree: string) {
  switch (lastScript) {
    case "none":
      return [];
    case "probe":
      return [passed("node", tree, ["-v"])];
    case "unrelated":
      return [passed("node", tree, ["scripts/helper.mjs"])];
    case "fail":
      return [{ ...passed("npm", tree, ["test"]), ok: false, exitCode: 1 }];
    case "pass":
    case "stale_after_pass":
      return [passed("pnpm", tree, ["check"]), passed("pnpm", tree, ["test:changed"])];
  }
}

function synthesize(
  scriptRuns: readonly ObservedScriptRun[],
  currentTreeSha256: string,
  changedFiles = ["src/app.ts"],
) {
  return ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
    topicTitle: "Verification",
    status: "completed",
    finalTurnText: "done",
    lastAnyTurnText: "done",
    errorMessage: null,
    evidence: {
      dispatchedWorkers: [],
      verificationNotes: [],
      askRequest: null,
      scriptRuns,
      changedFiles,
      currentTreeSha256,
    },
  }).receipt;
}

function createVerificationWorld(workspacePath: string) {
  const db = openDatabase(":memory:");
  const store = createSessionStore(db);
  const topic = store.createTopic({
    title: "Verification",
    workspacePath,
    capabilityPackIds: ["project_exec"],
  });
  const worker = store.createWorkerSession({ topicId: topic.id, name: "worker" });
  const tree = computeManifestTreeSha256(scanWorkspaceManifest(workspacePath));
  return {
    close: () => db.close(),
    settle(w: VerificationWorld) {
      const current = w.lastScript === "stale_after_pass" ? "b".repeat(64) : tree;
      const changed = w.hasCodeChange ? ["src/app.ts"] : ["README.md"];
      const receipt = synthesize(buildScriptRuns(w.lastScript, tree), current, changed);
      store.mailbox.setAutoRetryCount(worker.id, w.retryCount);
      return resolveEmpiricalSettlementOutcome({
        store,
        topic,
        worker,
        env: { DESK_VERIFICATION_RETRY_BUDGET: String(w.maxVerifRetries) },
        turn: {
          runId: "formal",
          ownerKind: "secretary",
          empiricalFollowUpAttempt: w.followUpAttempt,
        },
        prepared: {
          toolSpec: { plane: "data", topic, toolHandlers: {} },
          replayReceipts: [],
          internalState: { baselineManifest: null, workflowRunId: null },
        },
        capabilities: DispatchPolicy.resolveCapabilities("coworker"),
        preparedCompletion: null,
        finalReceipt: receipt,
        hasAskRequest: false,
        toolExecutions: [],
      });
    },
  };
}

type Settle = ReturnType<typeof createVerificationWorld>["settle"];

function verifSuccessors(w: VerificationWorld, settle: Settle): Array<[string, VerificationWorld]> {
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

    const { finalReceipt: outcome, followUp, retryBudget } = settle(w);
    const probeCleared =
      w.probeClearedUnverified ||
      ((w.lastScript === "probe" || w.lastScript === "unrelated") &&
        w.hasCodeChange &&
        (outcome.verificationStatus !== "unverified" ||
          !outcome.unverified ||
          outcome.treeVerified === true));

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
      const settledError = outcome.status === "error";
      const doneOnFail = w.violatedDoneOnFail || (w.lastScript === "fail" && !settledError);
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

function exploreVerificationBfs(maxVerifRetries: 2 | 3 | 5, settle: Settle): number {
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
      const edges = verifSuccessors(s, settle);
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
    const root = mkdtempSync(join(tmpdir(), "settlement-"));
    writeFileSync(join(root, "README.md"), "verify");
    const world = createVerificationWorld(root);
    try {
      const v2 = exploreVerificationBfs(2, world.settle);
      const v5 = exploreVerificationBfs(5, world.settle);
      expect(v2).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 110 : 80);
      expect(v5).toBeGreaterThanOrEqual(IS_FORMAL_FULL ? 150 : 100);
    } finally {
      world.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("requires successful static and test evidence for the same final tree across command forms", () => {
  const tree = "a".repeat(64);
  const stale = "b".repeat(64);
  const check = passed("pnpm check", tree);
  const test = passed("pnpm test:changed", tree);
  for (const command of [
    "pnpm check",
    "pnpm test",
    "pnpm --version",
    "node scripts/helper.mjs",
    'pnpm "test',
    "pnpm test && echo passed",
    "sh -c test",
  ]) {
    expect(synthesize([passed(command, tree)], tree).treeVerified, command).toBe(false);
  }
  for (const scripts of [
    [check, test],
    [passed('pnpm.cmd --filter "app one" run "verify:ci"', tree)],
    [passed("pnpm", tree, ["--filter", "app one", "run", "verify:ci"])],
    [
      passed("pnpm typecheck", tree),
      passed("pnpm lint", tree),
      passed('node "tests/two words.test.mjs"', tree),
    ],
  ]) {
    expect(synthesize(scripts, tree)).toMatchObject({
      treeVerified: true,
      verifiedTreeSha256: tree,
    });
    expect(synthesize(scripts, stale).treeVerified).toBe(false);
  }
  expect(synthesize([check, { ...test, postExecTreeSha256: stale }], tree).treeVerified).toBe(
    false,
  );
  expect(synthesize([{ ...test, ok: false, exitCode: 1 }, check], tree).verificationStatus).toBe(
    "failed",
  );
});

it("coalesces identical parent notices but still delivers a wake upgrade", () => {
  const baseUpdate = {
    kind: "worker_done" as const,
    wakeSecretary: false,
    targetSessionId: "secretary",
    topicId: "t-1",
    topicTitle: "Topic 1",
    workerSessionId: "w-1",
    workerName: "Worker 1",
    summary: "Done work",
    blocker: null,
    retryBudget: 0,
    originalTask: "do work",
    timestamp: "2026-12-15T00:00:00.000Z",
  };
  const first = TurnKernel.decideNoticeCoalescing("secretary", null, baseUpdate);
  expect(first.action).toBe("upsert");
  const noop = TurnKernel.decideNoticeCoalescing(
    "secretary",
    { fingerprint: first.fingerprint, wake: false },
    baseUpdate,
  );
  expect(noop.action).toBe("coalesce_noop");
  const wakeUpgrade = TurnKernel.decideNoticeCoalescing(
    "secretary",
    { fingerprint: first.fingerprint, wake: false },
    { ...baseUpdate, wakeSecretary: true },
  );
  expect(wakeUpgrade.action).toBe("upsert");
  if (wakeUpgrade.action === "upsert") {
    expect(wakeUpgrade.effects).toEqual([{ type: "drain_mailbox", threadId: "secretary" }]);
  }
});

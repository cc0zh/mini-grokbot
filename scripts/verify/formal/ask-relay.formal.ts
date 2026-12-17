import assert from "node:assert/strict";
import {
  type AskRelayState,
  createInitialAskRelayState,
  decideAskRoute,
  projectLiveAskRelayState,
  transitionAskRelay,
} from "../../../dist/governance/ask-relay-kernel.js";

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

  // 0. Optional residual non-blocking READY_FOR_REVIEW card from a prior completed turn
  if (!terminal && !w.hasStaleReviewCard && k.workerPhase === "running" && k.activeAsk === null) {
    const next = cloneWorld(w);
    next.hasStaleReviewCard = true;
    out.push(["residual_ready_for_review", next]);
  }

  // 1. Worker ask actions (normal relay, mustAskHuman, and optional non-secretary owner)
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

  // 1b. Settle deferred human_attention ask atomically at turn completion; probe premature human resolve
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

  // 2. Secretary observes pending relay and queues async answer / escalate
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

  // 3. Deliver any in-flight secretary action (may arrive on time OR stale after cancel/resume)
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

  // 4. Human observes open attention and queues approve / cancel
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

  // 5. Deliver any in-flight human decision (may arrive on time OR stale after cancel)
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

  // 6. Worker cancel (can race with waiting_secretary, waiting_human, or running)
  if (!terminal && w.cancelsLeft > 0) {
    const next = cloneWorld(w);
    const res = transitionAskRelay(next.kernel, { type: "worker_cancel" });
    if (res.accepted) {
      next.kernel = res.next;
      next.cancelsLeft -= 1;
      out.push(["worker_cancel", next]);
    }
  }

  // 7. Worker finish (also probed while blocked to assert guard)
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

const FULL = process.env.FORMAL_FULL?.trim() === "1" || process.argv.includes("--full");

const configs: ExploreConfig[] = FULL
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

for (const cfg of configs) {
  const started = Date.now();
  const result = explore(cfg);
  const elapsedMs = Date.now() - started;
  assert.equal(
    result.counterexample,
    undefined,
    `Formal violation in ${cfg.name}:\n${result.counterexample ?? ""}`,
  );
  assert(
    result.states > cfg.minStates,
    `${cfg.name}: expected > ${cfg.minStates} states, got ${result.states}`,
  );
  console.log(`PASS [formal] ${cfg.name}: ${result.states} states explored in ${elapsedMs}ms`);
}

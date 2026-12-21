import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelTransport, sseText } from "../http/openai-stream-fixture.js";
import { createTurnProject } from "../http/turn-service-fixture.js";
import { ALL_TOOL_POLICY_VIEW } from "../tools/registry.js";
import { resolveWorkerPolicy, type WorkerToolResolutionOptions } from "../tools/tool-core.js";
import { computeManifestTreeSha256, scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { projectLiveAskRelayState, transitionAskRelay } from "./session-decisions.js";
import { DispatchPolicy } from "./session-policies.js";
import {
  ReceiptSynthesisPolicy,
  resolveEmpiricalSettlementOutcome,
  TurnKernel,
} from "./session-settlement.js";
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

function passed(
  command: string,
  tree: string,
  args?: string[],
  verificationResult?: ObservedScriptRun["verificationResult"],
): ObservedScriptRun {
  return {
    command,
    ...(args && { args }),
    ok: true,
    exitCode: 0,
    timedOut: false,
    ...(verificationResult ? { verificationResult } : {}),
    postExecTreeSha256: tree,
  };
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

describe("session-settlement bounded state-space model checking", () => {
  for (const cfg of askRelayConfigs) {
    it(`verifies safety, epoch fencing, and liveness invariants for ${cfg.name}`, () => {
      const result = explore(cfg);
      expect(result.counterexample).toBeUndefined();
      expect(result.states).toBeGreaterThan(cfg.minStates);
    });
  }

  it("settles each evidence, follow-up and persisted retry boundary against the real workspace", async () => {
    const files = { "app.ts": "export const n = 1;" };
    const llmFetch = modelTransport(() => sseText("ok"));
    const fx = await createTurnProject(llmFetch, { files, capabilityPackIds: ["project_exec"] });
    const { store, topic, workspace } = fx;
    const worker = await fx.createWorker({ topicId: topic.id, name: "worker" });
    const tree = computeManifestTreeSha256(scanWorkspaceManifest(workspace));
    const valid = [passed("pnpm", tree, ["check"]), passed("pnpm", tree, ["test:changed"])];
    const evidence = {
      none: [],
      probe: [passed("node", tree, ["-v"])],
      unrelated: [passed("node", tree, ["scripts/helper.mjs"])],
      fail: [{ ...passed("npm", tree, ["test"]), ok: false, exitCode: 1 }],
      pass: valid,
      stale: valid,
    };
    function settle(
      receipt: ReturnType<typeof synthesize>,
      attempt: number,
      budget: number,
      options: WorkerToolResolutionOptions = {},
    ) {
      return resolveEmpiricalSettlementOutcome({
        store,
        topic,
        worker,
        env: { DESK_VERIFICATION_RETRY_BUDGET: String(budget) },
        turn: { runId: "formal", ownerKind: "secretary", empiricalFollowUpAttempt: attempt },
        prepared: {
          toolSpec: {
            plane: "data",
            topic,
            toolHandlers: {},
            policy: resolveWorkerPolicy(ALL_TOOL_POLICY_VIEW, topic.capabilityPackIds, options),
          },
          replayReceipts: [],
          internalState: { baselineManifest: null, workflowRunId: null },
        },
        capabilities: DispatchPolicy.resolveCapabilities("coworker"),
        preparedCompletion: { markDone: true, enrichedReceipt: receipt },
        finalReceipt: receipt,
        hasAskRequest: false,
        toolExecutions: [],
      });
    }

    for (const options of [
      { allowedPacks: [] },
      { agentType: "reviewer" },
      { sandboxMode: "readonly_shared" },
    ] as const) {
      for (const scripts of [evidence.none, evidence.fail]) {
        const receipt = synthesize(scripts, tree, ["app.ts"]);
        const result = settle(receipt, 0, 2, options);
        expect(result.followUp.shouldFollowUp).toBe(false);
        expect(result.retryBudget).toBe(0);
        expect(result.finalReceipt).toMatchObject({
          status: "done",
          verificationStatus: scripts.length ? "failed" : "unverified",
          treeVerified: false,
        });
      }
    }

    for (const [kind, scripts] of Object.entries(evidence)) {
      for (const file of ["app.ts", "README.md"]) {
        const current = kind === "stale" ? "b".repeat(64) : tree;
        const receipt = synthesize(scripts, current, [file]);
        const failed = kind === "fail";
        const needsVerification = failed || (file === "app.ts" && kind !== "pass");
        for (const budget of IS_FORMAL_FULL ? [1, 2, 3, 4, 5] : [2, 5]) {
          for (let used = 0; used <= budget + 1; used++) {
            store.mailbox.setAutoRetryCount(worker.id, used);
            const label = `${kind} ${file} used=${used} budget=${budget}`;
            const initial = settle(receipt, 0, budget);
            expect(initial.followUp.shouldFollowUp, label).toBe(needsVerification);
            expect(initial.retryBudget, label).toBe(0);
            if (initial.followUp.shouldFollowUp) {
              expect(initial.followUp).toMatchObject({ nextAttempt: 1, carryChangedFiles: [file] });
              expect(initial.preparedCompletion?.markDone).toBe(false);
            }
            const final = settle(receipt, 1, budget);
            expect(final.followUp.shouldFollowUp, label).toBe(false);
            expect(final.finalReceipt.status, label).toBe(failed ? "error" : "done");
            if (failed) expect(final.finalReceipt.blocker).toBe("verification_failed");
            if (needsVerification) {
              expect(final.finalReceipt.verificationStatus, label).toBe(
                failed ? "failed" : "unverified",
              );
              expect(final.finalReceipt.unverified, label).toBeTruthy();
              expect(final.finalReceipt.treeVerified, label).toBe(false);
            }
            if (kind === "pass") expect(final.finalReceipt.verifiedTreeSha256).toBe(tree);
            expect(final.retryBudget, label).toBe(
              Number(needsVerification && used < Math.min(3, budget)),
            );
          }
        }
      }
    }

    const verified = synthesize(valid, tree, ["app.ts"]);
    expect(verified.treeVerified).toBe(true);
    writeFileSync(join(workspace, "app.ts"), "export const n = 2;");
    const drifted = settle(verified, 0, 2);
    expect(drifted.finalReceipt).toMatchObject({
      treeVerified: false,
      verificationStatus: "unverified",
    });
    expect(drifted.finalReceipt.verifiedTreeSha256).toBeUndefined();
    expect(drifted.followUp.shouldFollowUp).toBe(true);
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
  expect(synthesize([passed("npm", tree, ["ci"])], tree).treeVerified).toBe(false);
  expect(
    synthesize([passed("pnpm", tree, ["test:changed", "--dry"], "dry_run")], tree).treeVerified,
  ).toBe(false);
  expect(synthesize([passed("pnpm", tree, ["test:changed"], "no_tests")], tree).treeVerified).toBe(
    false,
  );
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

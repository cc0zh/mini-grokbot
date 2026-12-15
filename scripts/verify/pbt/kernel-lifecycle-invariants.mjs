import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import {
  projectLiveAskRelayState,
  transitionAskRelay,
} from "../../../dist/governance/ask-relay-kernel.js";
import { ReceiptSynthesisPolicy } from "../../../dist/governance/content-policies.js";
import {
  AttentionPolicy,
  DispatchPolicy,
  FailurePolicy,
  LivenessPolicy,
  SchedulePolicy,
} from "../../../dist/governance/execution-policies.js";
import { TurnKernel } from "../../../dist/governance/turn-kernel.js";
import { isTurnLive, stopWorkerOp } from "../../../dist/orchestration/desk-actions.js";
import { DeskEventBus } from "../../../dist/orchestration/desk-events.js";
import { LiveHandleRegistry } from "../../../dist/orchestration/live-handles.js";
import { resolveRoleSpec } from "../../../dist/orchestration/role-specs.js";
import { buildCompactHandoffSummary } from "../../../dist/orchestration/session-handoff.js";
import { deliverSignal } from "../../../dist/orchestration/session-mailbox.js";
import { reconcileOrphansOnStartupOp } from "../../../dist/orchestration/startup-recovery.js";
import { TaskWatchdog } from "../../../dist/orchestration/task-watchdog.js";
import { resolveWindowsNodeCliShim } from "../../../dist/runtime/project-exec.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  bumpThreadEpoch,
  getThreadEpoch,
  MailboxStore,
} from "../../../dist/state/mailbox-store.js";
import { listMemoryItems } from "../../../dist/state/memory.js";
import { ReceiptStore } from "../../../dist/state/receipt-store.js";
import { SessionStore } from "../../../dist/state/session-store.js";
import { ensureTaskMeta, getTaskMeta } from "../../../dist/state/task-meta.js";
import { runProperty } from "../pbt-harness.mjs";

function verifyTurnKernelPureReducers() {
  runProperty(
    "turn-kernel-human-admission-preemption-steer-and-idempotency",
    32,
    (rng, idx) => ({
      sessionKind: ["secretary", "coworker", "subagent"][idx % 3],
      epoch: 1 + Math.floor(rng() * 50),
      hasActive: rng() > 0.25,
      activeOwner: ["human", "system", "secretary", "schedule"][idx % 4],
      hasLiveHandle: rng() > 0.35,
      canSteerLive: rng() > 0.4,
      replayCase: ["none", "same", "mismatch"][idx % 3],
      text: `command-${idx}-${Math.floor(rng() * 1000)}`,
    }),
    (s) => {
      const existingSubmissionText =
        s.replayCase === "none" ? null : s.replayCase === "same" ? s.text : `other-${s.text}`;
      const decision = TurnKernel.decideHumanAdmission(
        {
          threadExists: true,
          threadId: `th-${s.epoch}`,
          sessionKind: s.sessionKind,
          topicId: s.sessionKind !== "secretary" ? "topic-1" : null,
          currentEpoch: s.epoch,
          activeRun: s.hasActive ? { runId: "run-active", ownerKind: s.activeOwner } : null,
          hasLiveHandle: s.hasLiveHandle,
          canSteerLive: s.hasLiveHandle && s.canSteerLive,
          existingSubmissionText,
        },
        { submissionId: "sub-1", text: s.text },
      );

      if (s.replayCase === "same") {
        assert.equal(decision.kind, "replay");
      } else if (s.replayCase === "mismatch") {
        assert.equal(decision.kind, "conflict");
        assert.equal(decision.status, 409);
      } else if (!s.hasActive) {
        assert.equal(decision.kind, "admit_turn");
        assert.equal(decision.preemptActiveRunId, null);
        assert.equal(decision.nextEpoch, s.epoch + 1);
      } else if (s.activeOwner === "human" || (s.sessionKind !== "secretary" && s.hasLiveHandle)) {
        assert.equal(
          decision.kind,
          s.hasLiveHandle && s.canSteerLive ? "steered_live" : "queued_turn",
        );
      } else {
        assert.equal(decision.kind, "admit_turn", "human focus must preempt background run");
        assert.equal(decision.preemptActiveRunId, "run-active");
        assert.equal(decision.nextEpoch, s.epoch + 1);
      }
    },
  );

  runProperty(
    "turn-kernel-fingerprint-interrupt-coalescing-and-completion-effects",
    24,
    (rng, idx) => ({
      kind: ["worker_done", "worker_waiting_user", "worker_error"][idx % 3],
      topicId: `topic-${idx}`,
      workerId: `worker-${idx}`,
      summary: `Completed step #${idx} (${Math.floor(rng() * 500)})`,
      wake1: rng() > 0.5,
      wake2: rng() > 0.5,
      isHuman: rng() > 0.5,
    }),
    (s) => {
      const update = {
        kind: s.kind,
        wakeSecretary: s.wake1,
        topicId: s.topicId,
        topicTitle: "Topic",
        workerSessionId: s.workerId,
        workerName: "Worker",
        summary: s.summary,
        blocker: null,
        timestamp: "2026-12-10T00:00:00.000Z",
      };
      const first = TurnKernel.decideNoticeCoalescing("secretary", null, update);
      assert.equal(first.action, "upsert");
      assert.equal(first.effects.length, s.wake1 ? 1 : 0);

      const duplicate = TurnKernel.decideNoticeCoalescing(
        "secretary",
        { fingerprint: first.fingerprint, wake: first.wake },
        { ...update, wakeSecretary: s.wake2 },
      );
      if (first.wake || !s.wake2) {
        assert.equal(duplicate.action, "coalesce_noop", "identical fingerprint must coalesce");
      } else {
        assert.equal(duplicate.action, "upsert", "wake=false -> wake=true must escalate wake");
        assert.equal(duplicate.wake, true);
      }

      const caps = DispatchPolicy.resolveCapabilities("coworker");
      const synthesized = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
        topicTitle: "Topic",
        status: "completed",
        finalTurnText: s.summary,
        lastAnyTurnText: s.summary,
        errorMessage: null,
        evidence: {
          dispatchedWorkers: [],
          changedFiles: ["notes/out.md"],
          verificationNotes: ["node check.js: ok (exit 0)"],
          askRequest: null,
        },
      });
      assert.equal(synthesized.receipt.status, "done");
      assert.deepEqual(synthesized.receipt.changedFiles, ["notes/out.md"]);

      const reduced = TurnKernel.reduceTurnCompletion(
        {
          threadId: s.workerId,
          sessionKind: "coworker",
          runId: "run-1",
          currentEpoch: 5,
          ownerKind: s.isHuman ? "human" : "secretary",
          capabilities: caps,
          topicId: s.topicId,
          topicTitle: "Topic",
          workerName: "Worker",
          parentThreadId: "secretary",
          originalTask: "task",
          receipt: synthesized.receipt,
          checkpointId: "cp-1",
          needsMirrorSync: true,
          escalated: false,
          blockedToolAttempts: [],
          childDispatches: [],
          createdAttentionId: null,
        },
        "2026-12-10T00:00:00.000Z",
      );
      assert.equal(reduced.nextEpoch, 6);
      assert.equal(reduced.nextWorkerState, "done");
      assert.equal(reduced.parentNotice !== null, !s.isHuman);
      assert(reduced.effects.some((e) => e.type === "emit_sse" && e.event === "desk.run_finished"));
      assert(reduced.effects.some((e) => e.type === "roll_compaction" && e.epoch === 6));
    },
  );
}

function verifyFailureLivenessAttentionAndSchedulePolicies() {
  runProperty(
    "failure-and-liveness-policy-invariants",
    24,
    (rng, idx) => ({
      kind: idx % 4,
      suffix: Math.floor(rng() * 10_000),
      role: idx % 2 === 0 ? "coworker" : "secretary",
      startMs: 1_000_000 + Math.floor(rng() * 50_000),
      idleLimit: 5_000 + Math.floor(rng() * 10_000),
      maxTurns: 2 + Math.floor(rng() * 4),
    }),
    (s) => {
      const transientGatewaySamples = [
        `HTTP 429 rate limit exceeded #${s.suffix}`,
        `HTTP 503 service unavailable #${s.suffix}`,
        `500 status code (no body)`,
        `HTTP 500 Internal Server Error #${s.suffix}`,
        `status: 500 upstream error #${s.suffix}`,
        `${520 + (s.suffix % 10)} status code (no body)`,
        `TypeError: fetch failed #${s.suffix}`,
      ];
      const messages = [
        `maximum context length exceeded (prompt has ${s.suffix} tokens)`,
        transientGatewaySamples[s.suffix % transientGatewaySamples.length],
        `Request was aborted by user #${s.suffix}`,
        `522 status code (no body)`,
      ];
      const classified = FailurePolicy.classify(messages[s.kind], "error");
      if (s.kind === 0) {
        assert.equal(classified.failReason, "context_overflow");
        assert.equal(classified.isRetryable, true);
        assert.equal(classified.retryBudget, 1);
        assert.equal(classified.shouldTriggerCompaction, true);
        assert.equal(FailurePolicy.classify(messages[0], null, null, 1, 1).retryBudget, 0);
      } else if (s.kind === 2) {
        assert.equal(classified.failReason, "interrupted");
        assert.equal(classified.retryBudget, 0);
      } else {
        assert.equal(classified.isRetryable, true);
        assert.equal(classified.retryBudget, 1);
        assert.equal(classified.blocker, "TRANSIENT_UPSTREAM_TIMEOUT");
        assert.equal(
          FailurePolicy.classify(messages[s.kind], "error", null, 1, 1).retryBudget,
          0,
          "exhausted retry slot must clamp transient retryBudget to 0",
        );
      }

      const bareInternal500 = FailurePolicy.classify("Unexpected payload count 500 in reducer");
      assert.equal(bareInternal500.failReason, "internal_error");
      assert.equal(bareInternal500.isRetryable, false);
      assert.equal(bareInternal500.retryBudget, 0);
      assert.equal(bareInternal500.blocker, "background_worker_error");

      const reduced522 = TurnKernel.reduceTurnFailure(
        {
          threadId: `wrk-${s.suffix}`,
          sessionKind: "coworker",
          runId: `run-${s.suffix}`,
          currentEpoch: 3,
          ownerKind: "secretary",
          capabilities: DispatchPolicy.resolveCapabilities("coworker"),
          topicId: "topic-522",
          topicTitle: "Lease Lock Audit",
          workerName: "Worker",
          parentThreadId: "secretary",
          originalTask: "audit lease lock",
          rawError: "522 status code (no body)",
          stopReason: "error",
          livenessReason: null,
          aborted: false,
          usedRetries: 0,
          maxRetries: 1,
          blockedToolAttempts: [],
        },
        "2026-12-12T12:03:45.638Z",
      );
      assert.equal(reduced522.failReason, "model_error");
      assert.equal(reduced522.retryBudget, 1);
      assert.equal(reduced522.parentNotice?.update.blocker, "TRANSIENT_UPSTREAM_TIMEOUT");
      assert.equal(reduced522.parentNotice?.update.retryBudget, 1);

      const budgetAbortFirst = FailurePolicy.classify(null, null, "llm_turn_budget_exceeded", 0, 1);
      assert.equal(budgetAbortFirst.failReason, "model_output_truncated");
      assert.equal(budgetAbortFirst.retryBudget, 1);
      assert.equal(
        FailurePolicy.classify(null, null, "tool_call_budget_exceeded", 1, 1).retryBudget,
        0,
      );

      const state0 = LivenessPolicy.createState({
        threadId: `th-${s.startMs}`,
        sessionKind: s.role,
        nowMs: s.startMs,
        limits: {
          idleWindowMs: {
            idle_model: s.idleLimit,
            idle_text: s.idleLimit,
            idle_tool: s.idleLimit,
          },
          maxLlmTurns: s.maxTurns,
        },
      });
      assert.equal(
        LivenessPolicy.reduce(state0, {
          type: "tick",
          nowMs: s.startMs + s.idleLimit - 1,
        }).decision,
        "continue",
      );
      const atDeadline = LivenessPolicy.reduce(state0, {
        type: "tick",
        nowMs: s.startMs + s.idleLimit,
      });
      assert.equal(atDeadline.decision.action, "abort");
    },
  );

  runProperty(
    "attention-dispatch-and-schedule-policies",
    24,
    (rng, idx) => ({
      workerId: `w-${idx}-${Math.floor(rng() * 100)}`,
      autoDispatch: rng() > 0.5,
      humanActive: rng() > 0.5,
      focusLeaseActive: rng() > 0.5,
      sameDigest: rng() > 0.5,
      nowMs: 1_750_000_000_000 + Math.floor(rng() * 100_000),
    }),
    (s) => {
      const donePlan = AttentionPolicy.decideMutations({
        kind: "worker_receipt",
        receiptStatus: "done",
        isHumanTurn: s.humanActive,
        payload: { summary: s.workerId },
      });
      assert(donePlan.dismissTypes.includes("STALLED_OR_ERROR"));
      assert.equal(donePlan.create?.type ?? null, s.humanActive ? null : "READY_FOR_REVIEW");
      assert.equal(
        AttentionPolicy.isBlocking({
          status: "open",
          type: "READY_FOR_REVIEW",
          payload: { summary: s.workerId },
        }),
        false,
      );
      assert.equal(
        AttentionPolicy.isBlocking({
          status: "open",
          type: "READY_FOR_REVIEW",
          payload: { summary: s.workerId, workflowRunId: "wf-1" },
        }),
        true,
      );
      assert.equal(
        AttentionPolicy.isBlocking({
          status: "open",
          type: "NEED_DECISION",
          payload: { summary: s.workerId },
        }),
        true,
      );

      const activeHumans = s.humanActive ? new Set([s.workerId]) : new Set();
      const decision = DispatchPolicy.evaluateApproval({
        topic: { autoDispatch: s.autoDispatch },
        targetWorker: { id: s.workerId },
        topicWorkers: [{ id: s.workerId }],
        requestedBy: "secretary",
        activeHumanTurnWorkerIds: activeHumans,
      });
      assert.equal(
        decision,
        s.humanActive ? "deny" : s.autoDispatch ? "allow" : "require_approval",
      );

      // A1: non-blocking READY_FOR_REVIEW must not force waiting_human on pending_secretary ask
      const nonBlockingProjected = projectLiveAskRelayState({
        workerId: s.workerId,
        workerState: "waiting_user",
        currentEpoch: 3,
        openAttentionItems: [
          {
            status: "open",
            type: "READY_FOR_REVIEW",
            workerSessionId: s.workerId,
            payload: { summary: "prior turn" },
          },
        ],
        targetRelay: { id: 17, workerEpoch: 3, status: "pending_secretary" },
      });
      assert.equal(nonBlockingProjected.workerPhase, "waiting_secretary");
      assert.equal(nonBlockingProjected.openAttention, false);
      assert.equal(
        transitionAskRelay(nonBlockingProjected, {
          type: "secretary_answer",
          askId: 17,
          expectedEpoch: 3,
        }).accepted,
        true,
      );

      const blockingProjected = projectLiveAskRelayState({
        workerId: s.workerId,
        workerState: "waiting_user",
        currentEpoch: 3,
        openAttentionItems: [
          {
            status: "open",
            type: "NEED_DECISION",
            workerSessionId: s.workerId,
            payload: { summary: "blocking" },
          },
        ],
        targetRelay: { id: 17, workerEpoch: 3, status: "pending_secretary" },
      });
      assert.equal(blockingProjected.workerPhase, "waiting_human");
      assert.equal(blockingProjected.openAttention, true);

      // A4: deferred human_attention NEED_DECISION settles atomically with attention_updated
      const caps = resolveRoleSpec("coworker").capabilities;
      const deferredReduction = TurnKernel.reduceTurnCompletion(
        {
          threadId: s.workerId,
          sessionKind: "coworker",
          runId: "run-ask",
          currentEpoch: 4,
          ownerKind: "secretary",
          capabilities: caps,
          topicId: "topic-1",
          topicTitle: "Topic",
          workerName: "Worker",
          parentThreadId: "secretary",
          originalTask: "task",
          receipt: {
            status: "waiting_user",
            summary: "[Topic] Q",
            needs_user_input: "Q",
          },
          checkpointId: null,
          needsMirrorSync: false,
          escalated: true,
          decisionOptions: ["A", "B"],
          blockedToolAttempts: [],
          childDispatches: [],
          createdAttentionId: null,
          humanAskEscalation: {
            askId: "ask_1234",
            question: "Q",
            options: ["A", "B"],
          },
        },
        "2026-12-14T00:00:00.000Z",
      );
      assert.equal(deferredReduction.attentionPlan?.create?.type, "NEED_DECISION");
      assert.equal(deferredReduction.attentionPlan?.create?.payload.summary, "[ask_1234] Q");
      assert.equal(
        "suggestedAction" in (deferredReduction.attentionPlan?.create?.payload ?? {}),
        false,
      );
      const validRecReduction = TurnKernel.reduceTurnCompletion(
        {
          threadId: s.workerId,
          sessionKind: "coworker",
          runId: "run-ask-rec-valid",
          currentEpoch: 4,
          ownerKind: "secretary",
          capabilities: caps,
          topicId: "topic-1",
          topicTitle: "Topic",
          workerName: "Worker",
          parentThreadId: "secretary",
          originalTask: "task",
          receipt: {
            status: "waiting_user",
            summary: "[Topic] Q",
            needs_user_input: "Q",
          },
          checkpointId: null,
          needsMirrorSync: false,
          escalated: true,
          decisionOptions: ["A", "B"],
          blockedToolAttempts: [],
          childDispatches: [],
          createdAttentionId: null,
          humanAskEscalation: {
            askId: "ask_rec1",
            question: "Q",
            options: ["A", "B"],
            recommendedIndex: 1,
          },
        },
        "2026-12-14T00:00:00.000Z",
      );
      assert.equal(validRecReduction.attentionPlan?.create?.payload.suggestedAction, "B");
      for (const badIdx of [-1, 5]) {
        const oobRecReduction = TurnKernel.reduceTurnCompletion(
          {
            threadId: s.workerId,
            sessionKind: "coworker",
            runId: `run-ask-rec-oob-${badIdx}`,
            currentEpoch: 4,
            ownerKind: "secretary",
            capabilities: caps,
            topicId: "topic-1",
            topicTitle: "Topic",
            workerName: "Worker",
            parentThreadId: "secretary",
            originalTask: "task",
            receipt: {
              status: "waiting_user",
              summary: "[Topic] Q",
              needs_user_input: "Q",
            },
            checkpointId: null,
            needsMirrorSync: false,
            escalated: true,
            decisionOptions: ["A", "B"],
            blockedToolAttempts: [],
            childDispatches: [],
            createdAttentionId: null,
            humanAskEscalation: {
              askId: "ask_oob",
              question: "Q",
              options: ["A", "B"],
              recommendedIndex: badIdx,
            },
          },
          "2026-12-14T00:00:00.000Z",
        );
        assert.equal(
          "suggestedAction" in (oobRecReduction.attentionPlan?.create?.payload ?? {}),
          false,
        );
      }
      assert(
        deferredReduction.effects.some(
          (e) => e.type === "emit_desk_update" && e.reason === "attention_updated",
        ),
      );
      const relayOnlyReduction = TurnKernel.reduceTurnCompletion(
        {
          threadId: s.workerId,
          sessionKind: "coworker",
          runId: "run-ask-relay",
          currentEpoch: 4,
          ownerKind: "secretary",
          capabilities: caps,
          topicId: "topic-1",
          topicTitle: "Topic",
          workerName: "Worker",
          parentThreadId: "secretary",
          originalTask: "task",
          receipt: {
            status: "waiting_user",
            summary: "[Topic] Q",
            needs_user_input: "Q",
          },
          checkpointId: null,
          needsMirrorSync: false,
          escalated: true,
          blockedToolAttempts: [],
          childDispatches: [],
          createdAttentionId: null,
        },
        "2026-12-14T00:00:00.000Z",
      );
      assert.equal(relayOnlyReduction.attentionPlan?.create ?? null, null);
      const truncatedAskOutcome = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
        topicTitle: "Topic",
        status: "truncated",
        finalTurnText: "",
        lastAnyTurnText: "",
        errorMessage: "llm_turn_budget_exceeded",
        evidence: {
          dispatchedWorkers: [],
          changedFiles: [],
          verificationNotes: [],
          askRequest: {
            askId: "ask_trunc",
            route: "human_attention",
            question: "Q",
            options: ["A"],
            receiptIds: [],
            mustAskHuman: true,
          },
        },
      });
      assert.equal(truncatedAskOutcome.receipt.status, "waiting_user");

      const tick = SchedulePolicy.evaluateTick({
        schedule: {
          id: `sc-${s.workerId}`,
          topicId: "t1",
          workerSessionId: s.workerId,
          kind: "recurring",
          cronExpr: "every:15m",
          status: "active",
          lastDigestHash: s.sameDigest ? "h-same" : "h-old",
        },
        topic: { id: "t1", autoDispatch: s.autoDispatch },
        topicWorkers: [{ id: s.workerId, workerState: "idle" }],
        digestHash: "h-same",
        nowMs: s.nowMs,
        focusLeaseExpiresAtMs: s.focusLeaseActive ? s.nowMs + 60_000 : null,
        activeHumanTurnWorkerIds: activeHumans,
      });
      if (s.focusLeaseActive) assert.equal(tick.action, "backoff");
      else if (s.humanActive) assert.equal(tick.action, "skip");
      else if (s.sameDigest) assert.equal(tick.action, "noop");
      else assert.equal(tick.action, "fire");
    },
  );
}

function verifySqliteWalFencingAndMailboxStore() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-kernel-"));
  try {
    const db = openDatabase(join(dir, "kernel.sqlite"));
    const store = new SessionStore(db);
    store.ensureSecretarySession();
    const topic = store.createTopic({ title: "Kernel PBT Topic" });
    const worker = store.createWorkerSession({
      topicId: topic.id,
      name: "Worker-A",
    });
    const handles = new LiveHandleRegistry();

    runProperty(
      "sqlite-fenced-epochs-reject-zombie-writes-and-mailbox-compare-delete",
      16,
      (rng, idx) => ({
        ownerKind: ["human", "secretary", "schedule", "system"][idx % 4],
        execOps: 1 + Math.floor(rng() * 3),
        steerPayload: `steer-${idx}-${Math.floor(rng() * 999)}`,
        registerSteer: rng() > 0.35,
        mutateNoticeMidTurn: rng() > 0.5,
      }),
      (s) => {
        const epochBefore = getThreadEpoch(db, worker.id);
        const activeEpoch = bumpThreadEpoch(db, worker.id);
        assert.equal(activeEpoch, epochBefore + 1);

        const { runId } = store.startRun({
          threadId: worker.id,
          submissionId: `sub-${s.steerPayload}`,
          userText: s.steerPayload,
          ownerKind: s.ownerKind,
        });
        assert.equal(store.hasRunningWorkerOrExecOnTopic(topic.id), true);
        assert.equal(store.getActiveRunInfo(worker.id)?.ownerKind, s.ownerKind);

        for (let i = 0; i < s.execOps; i += 1) store.adjustRunActiveExecCount(worker.id, runId, 1);
        assert.equal(store.getActiveRunInfo(worker.id)?.activeExecCount, s.execOps);
        for (let i = 0; i < s.execOps; i += 1) store.adjustRunActiveExecCount(worker.id, runId, -1);
        assert.equal(store.getActiveRunInfo(worker.id)?.activeExecCount, 0);

        // Stale epoch commit must be rejected cleanly with zero mutation
        const zombieCommit = store.fencedTransaction(worker.id, activeEpoch - 1, () => {
          store.failRun(worker.id, runId, "internal_error");
          return "mutated";
        });
        assert.equal(zombieCommit.committed, false);
        assert.equal(store.getActiveRunId(worker.id), runId, "zombie epoch must not mutate run");

        const controller = new AbortController();
        const delivered = [];
        handles.register({
          threadId: worker.id,
          runId,
          epoch: activeEpoch,
          controller,
        });
        if (s.registerSteer) {
          handles.setSteerHandler(worker.id, runId, (text) => {
            delivered.push(text);
            return true;
          });
        }
        const steered = handles.trySteer(worker.id, s.steerPayload);
        assert.equal(steered, s.registerSteer);
        if (s.registerSteer) assert.deepEqual(delivered, [s.steerPayload]);

        handles.release(worker.id, runId);
        const validCommit = store.fencedTransaction(worker.id, activeEpoch, () =>
          store.completeRun({
            threadId: worker.id,
            runId,
            replyText: "done",
          }),
        );
        assert.equal(validCommit.committed, true);
        assert.equal(validCommit.value.author, "assistant");
        assert.equal(store.hasRunningWorkerOrExecOnTopic(topic.id), false);

        // Mailbox Compare-And-Delete by (id, fingerprint) preserves concurrent fingerprint updates
        const fp1 = `fp1-${s.steerPayload}`;
        MailboxStore.upsertParentNotice(db, {
          targetThreadId: "secretary",
          dedupKey: `worker:${worker.id}`,
          fingerprint: fp1,
          wake: true,
          update: {
            kind: "worker_done",
            wakeSecretary: true,
            topicId: topic.id,
            topicTitle: topic.title,
            workerSessionId: worker.id,
            workerName: worker.name,
            summary: s.steerPayload,
            blocker: null,
            timestamp: "2026-12-10T00:00:00.000Z",
          },
        });
        const row1 = MailboxStore.listParentNotices(db, "secretary")[0];
        assert(row1);
        if (s.mutateNoticeMidTurn) {
          MailboxStore.upsertParentNotice(db, {
            targetThreadId: "secretary",
            dedupKey: `worker:${worker.id}`,
            fingerprint: `fp2-${s.steerPayload}`,
            wake: true,
            update: { ...row1.update, summary: "newer concurrent result" },
          });
          MailboxStore.deleteParentNoticeIfFingerprint(db, row1.id, fp1);
          assert.equal(
            MailboxStore.listParentNotices(db, "secretary").length,
            1,
            "concurrent notice with newer fingerprint must survive Compare-And-Delete",
          );
          MailboxStore.clearParentNoticesForTarget(db, "secretary");
        } else {
          MailboxStore.deleteParentNoticeIfFingerprint(db, row1.id, fp1);
          assert.equal(MailboxStore.listParentNotices(db, "secretary").length, 0);
        }
      },
    );

    db.close();
  } finally {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {}
  }
}

function verifyMidTurnCompleteMediationFencing() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-mediation-"));
  try {
    const wsDir = join(dir, "ws");
    mkdirSync(wsDir, { recursive: true });
    const db = openDatabase(join(dir, "mediation.sqlite"));
    const store = new DeskStore(db);
    store.ensureSecretarySession();
    const topic = store.createTopic({
      title: "Mediation Topic",
      workspacePath: wsDir,
      autoDispatch: true,
    });
    const worker = store.createWorkerSession({
      topicId: topic.id,
      name: "Worker-Mediated",
      workerState: "running",
    });
    ensureTaskMeta(db, {
      taskId: worker.id,
      stage: "调研",
      originText: "initial",
    });

    const emittedUpdates = [];
    const liveHandles = new LiveHandleRegistry();
    const events = new DeskEventBus();
    const ctx = {
      store,
      driver: {
        getPaidLlmCallCount: () => 0,
        formatDeskUpdates: () => "",
        formatDeskDispatch: () => "",
        executeTurn: async () => {
          throw new Error("unused_in_handler_pbt");
        },
      },
      events,
      env: {},
      globalMemoryDir: null,
      defaultWorkspacesDir: dir,
      liveHandles,
      createTopic: (input) => ({ ...store.createTopic(input), workers: [] }),
      isClosed: () => false,
      readWatchdogLimits: () => ({
        idleWindowMs: {
          idle_model: 45_000,
          idle_text: 30_000,
          idle_tool: 25_000,
        },
        runTimeoutMs: 240_000,
        chainTimeoutMs: 360_000,
        stallThresholdMs: 120_000,
      }),
      touchTopicFocusLease: (_tid, nowMs = Date.now()) => nowMs + 60_000,
      emitUpdate: (reason, refs) => emittedUpdates.push({ reason, refs }),
      emitStreamEvent: () => {},
      enqueueParentNotice: () => {},
      drainMailbox: () => {},
      runGuarded: (_label, fn) => {
        fn().catch(() => {});
      },
      spawnDelegatedTurn: async () => {},
    };

    const secSpec = resolveRoleSpec("secretary");
    const wrkSpec = resolveRoleSpec("coworker");

    runProperty(
      "mid-turn-complete-mediation-rejects-all-stale-epoch-tool-mutations",
      16,
      (rng, idx) => ({
        tag: `t-${idx}-${Math.floor(rng() * 10_000)}`,
        bumpSteps: 1 + Math.floor(rng() * 3),
      }),
      (s) => {
        // 1. Control-plane handlers must reject every mutation once secretary epoch advances
        store.failAllRunningRuns("secretary", "interrupted");
        const secEpoch = bumpThreadEpoch(db, "secretary");
        const secRun = store.startRun({
          threadId: "secretary",
          submissionId: `sec-sub-${s.tag}`,
          userText: `ctrl-${s.tag}`,
          ownerKind: "human",
        });
        const secTurn = {
          threadId: "secretary",
          sessionKind: "secretary",
          runId: secRun.runId,
          epoch: secEpoch,
          ownerKind: "human",
          inputText: `ctrl-${s.tag}`,
          inputMessageId: secRun.inputMessage.id,
        };
        const secPrepared = secSpec.prepareTurnInput(ctx, secTurn);
        assert.equal(isTurnLive(ctx, "secretary", secEpoch), true);

        for (let b = 0; b < s.bumpSteps; b += 1) bumpThreadEpoch(db, "secretary");
        assert.equal(isTurnLive(ctx, "secretary", secEpoch), false);

        const topicsBefore = store.listTopics().length;
        const workersBefore = store.listWorkerSessions(topic.id).length;
        const schedulesBefore = store.listSchedules(topic.id).length;
        const memBefore = listMemoryItems(db, { scope: "all" }).length;
        emittedUpdates.length = 0;

        const hCtrl = secPrepared.toolSpec.handlers;
        assert.deepEqual(hCtrl.createTopic({ title: `Zombie-${s.tag}` }), {
          ok: false,
          code: "stale_epoch",
        });
        assert.deepEqual(
          hCtrl.dispatchWorker({
            topicId: topic.id,
            task: `zombie-dispatch-${s.tag}`,
          }),
          { accepted: false, code: "stale_epoch" },
        );
        assert.deepEqual(
          hCtrl.steerWorker?.({
            workerSessionId: worker.id,
            instruction: "zombie-steer",
          }),
          { ok: false, accepted: false, code: "stale_epoch" },
        );
        assert.deepEqual(hCtrl.stopWorker({ workerSessionId: worker.id }), {
          accepted: false,
          code: "stale_epoch",
        });
        assert.deepEqual(
          hCtrl.manageSchedule({
            action: "create",
            topicId: topic.id,
            kind: "recurring",
            cronExpr: "every:15m",
            taskPrompt: `zombie-sched-${s.tag}`,
          }),
          { ok: false, code: "stale_epoch" },
        );
        assert.equal("memoryUpsert" in hCtrl, false);
        assert.deepEqual(
          hCtrl.replyWorkerAsk?.({
            askId: `zombie-ask-id-${s.tag}`,
            answer: "must be rejected",
          }),
          { ok: false, accepted: false, code: "stale_epoch" },
        );

        assert.equal(store.listTopics().length, topicsBefore);
        assert.equal(store.listWorkerSessions(topic.id).length, workersBefore);
        assert.equal(store.listSchedules(topic.id).length, schedulesBefore);
        assert.equal(listMemoryItems(db, { scope: "all" }).length, memBefore);
        assert.equal(store.getWorkerSession(worker.id)?.workerState, "running");
        assert.equal(emittedUpdates.length, 0);
        store.failRun("secretary", secRun.runId, "interrupted");

        // 2. Data-plane handlers must reject every mutation once worker epoch advances
        store.failAllRunningRuns(worker.id, "interrupted");
        store.updateWorkerState(worker.id, "running");
        const wrkEpoch = bumpThreadEpoch(db, worker.id);
        const wrkRun = store.startRun({
          threadId: worker.id,
          submissionId: `wrk-sub-${s.tag}`,
          userText: `work-${s.tag}`,
          ownerKind: "secretary",
        });
        const wrkTurn = {
          threadId: worker.id,
          sessionKind: "coworker",
          runId: wrkRun.runId,
          epoch: wrkEpoch,
          ownerKind: "secretary",
          inputText: `work-${s.tag}`,
          inputMessageId: wrkRun.inputMessage.id,
        };
        const wrkPrepared = wrkSpec.prepareTurnInput(ctx, wrkTurn);
        assert.equal(isTurnLive(ctx, worker.id, wrkEpoch), true);

        for (let b = 0; b < s.bumpSteps; b += 1) bumpThreadEpoch(db, worker.id);
        assert.equal(isTurnLive(ctx, worker.id, wrkEpoch), false);

        const openAttnBefore = store.listAttentionItems({
          status: "open",
        }).length;
        const stageBefore = getTaskMeta(db, worker.id)?.stage;
        emittedUpdates.length = 0;

        assert.deepEqual(hCtrl.dismissCoworker?.({ workerSessionId: worker.id }), {
          ok: false,
          accepted: false,
          code: "stale_epoch",
        });
        const hData = wrkPrepared.toolSpec.handlers;
        assert.deepEqual(
          hData.spawnSubagent?.({
            brief: "zombie-sub",
            prompt: "must not spawn",
          }),
          {
            accepted: false,
            code: "unavailable",
            reason: "stale_epoch",
          },
        );
        assert.equal("memoryUpsert" in hData, false);
        assert.deepEqual(hData.ask?.({ question: `zombie-ask-${s.tag}`, mustAskHuman: true }), {
          accepted: false,
          route: "human_attention",
          code: "stale_epoch",
        });
        hData.onExecStart?.();
        assert.equal(store.getActiveRunInfo(worker.id)?.activeExecCount, 0);
        assert.equal(getTaskMeta(db, worker.id)?.activeExecCount, 0);
        hData.onExecEnd?.();

        assert.equal(getTaskMeta(db, worker.id)?.stage, stageBefore);
        assert.equal(listMemoryItems(db, { scope: "all" }).length, memBefore);
        assert.equal(store.listAttentionItems({ status: "open" }).length, openAttnBefore);
        assert.equal(emittedUpdates.length, 0);
        store.failRun(worker.id, wrkRun.runId, "interrupted");
      },
    );

    db.close();
  } finally {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {}
  }
}

function verifyUnifiedWorkerResetCancelsAskRelaysAcrossAllPaths() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-reset-"));
  try {
    const db = openDatabase(join(dir, "reset.sqlite"));
    const store = new DeskStore(db);
    store.ensureSecretarySession();
    const topic = store.createTopic({
      title: "Reset Topic",
      autoDispatch: true,
    });
    const liveHandles = new LiveHandleRegistry();
    const events = new DeskEventBus();
    const ctx = {
      store,
      driver: {
        getPaidLlmCallCount: () => 0,
        formatDeskUpdates: () => "",
        formatDeskDispatch: () => "",
        executeTurn: async () => {
          throw new Error("unused");
        },
      },
      events,
      env: {},
      globalMemoryDir: null,
      defaultWorkspacesDir: dir,
      liveHandles,
      createTopic: (input) => ({ ...store.createTopic(input), workers: [] }),
      isClosed: () => false,
      readWatchdogLimits: () => ({
        idleWindowMs: {
          idle_model: 45_000,
          idle_text: 30_000,
          idle_tool: 25_000,
        },
        runTimeoutMs: 240_000,
        chainTimeoutMs: 360_000,
        stallThresholdMs: 5_000,
      }),
      touchTopicFocusLease: (_tid, nowMs = Date.now()) => nowMs + 60_000,
      emitUpdate: () => {},
      emitStreamEvent: () => {},
      enqueueParentNotice: () => {},
      drainMailbox: () => {},
      runGuarded: (_label, fn) => {
        fn().catch(() => {});
      },
      spawnDelegatedTurn: async () => {},
    };
    const watchdog = new TaskWatchdog(ctx, { stallThresholdMs: 5_000 });

    runProperty(
      "all-five-worker-interruption-paths-fence-epoch-and-cancel-pending-ask-relays",
      15,
      (_rng, idx) => ({
        pathKind: ["stop", "human_preempt", "rewind_reset", "startup_orphan", "watchdog_stall"][
          idx % 5
        ],
        idx,
      }),
      (s) => {
        const worker = store.createWorkerSession({
          topicId: topic.id,
          name: `W-${s.idx}`,
          workerState: "running",
        });
        ensureTaskMeta(db, {
          taskId: worker.id,
          stage: null,
          originText: "work",
        });
        const epoch0 = store.mailbox.bumpThreadEpoch(worker.id);
        store.startRun({
          threadId: worker.id,
          submissionId: `sub-init-${s.idx}`,
          userText: "initial delegated task",
          ownerKind: "secretary",
        });
        const askId = `ask_${s.idx}`;
        store.mailbox.upsertWorkerAskRelay({
          targetThreadId: "secretary",
          askId,
          workerSessionId: worker.id,
          topicId: topic.id,
          question: `Need help #${s.idx}?`,
          options: ["A", "B"],
          receiptIds: [],
          workerEpoch: epoch0,
          status: "pending_secretary",
        });
        assert.equal(store.mailbox.listWorkerAskRelays(worker.id, true).length, 1);

        if (s.pathKind === "stop") {
          const res = stopWorkerOp(ctx, worker.id);
          assert.equal(res.status, 200);
        } else if (s.pathKind === "human_preempt") {
          const res = deliverSignal(ctx, worker.id, "human takeover", "human", {
            submissionId: `hum-${s.idx}`,
          });
          assert.equal(res.ok, true);
          store.failAllRunningRuns(worker.id, "interrupted");
          store.updateWorkerState(worker.id, "paused");
        } else if (s.pathKind === "rewind_reset") {
          store.transaction(() => {
            store.resetWorkerExecutionInTx(worker.id, {
              failRunningReason: "interrupted",
              resetAutoRetry: true,
              nextWorkerState: "idle",
            });
          });
        } else if (s.pathKind === "startup_orphan") {
          reconcileOrphansOnStartupOp(ctx);
        } else {
          watchdog.tick(Date.now() + 60_000);
        }

        assert(
          store.mailbox.getThreadEpoch(worker.id) > epoch0,
          `epoch must advance on ${s.pathKind}`,
        );
        assert.equal(
          store.mailbox.listWorkerAskRelays(worker.id, true).length,
          0,
          `pending ask relay must be canceled on ${s.pathKind}`,
        );
        const allRelays = store.mailbox.listWorkerAskRelays(worker.id, false);
        assert.equal(allRelays[0]?.status, "canceled");
      },
    );

    db.close();
  } finally {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {}
  }
}

function verifyWindowsCmdShimProgressHandoffAndAnomalyPrecision() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-win-handoff-"));
  try {
    const fakeNodeDir = join(dir, "node-install");
    const bundledNpmCli = join(fakeNodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(path.dirname(bundledNpmCli), { recursive: true });
    writeFileSync(bundledNpmCli, "// npm cli entrypoint\n");
    const fakeNodeExe = join(fakeNodeDir, "node.exe");
    writeFileSync(fakeNodeExe, "");

    const wsDir = join(dir, "ws");
    const localBinDir = join(wsDir, "node_modules", ".bin");
    const pkgBinFile = join(wsDir, "node_modules", "@demo", "runner", "bin", "cli.js");
    mkdirSync(localBinDir, { recursive: true });
    mkdirSync(path.dirname(pkgBinFile), { recursive: true });
    writeFileSync(pkgBinFile, "// runner cli\n");
    writeFileSync(
      join(localBinDir, "demo-runner.cmd"),
      [
        "@SETLOCAL",
        `@SET "NODE_PATH=${join(wsDir, "node_modules", ".pnpm", "node_modules")};%NODE_PATH%"`,
        '"%~dp0\\node.exe"  "%~dp0\\..\\@demo\\runner\\bin\\cli.js" %*',
      ].join("\r\n"),
    );

    const nativePathDir = join(dir, "native-bin");
    mkdirSync(nativePathDir, { recursive: true });
    writeFileSync(join(nativePathDir, "git.exe"), "");
    writeFileSync(join(nativePathDir, "git.cmd"), '"%~dp0\\git-cli.js" %*');

    const npmResolved = resolveWindowsNodeCliShim({
      rawBin: "npm",
      argList: ["test"],
      rootDir: wsDir,
      platform: "win32",
      nodeExecPath: fakeNodeExe,
      pathEnv: nativePathDir,
    });
    assert.deepEqual(npmResolved, {
      execBin: fakeNodeExe,
      execArgs: [bundledNpmCli, "test"],
    });

    const fakeCfgJson = join(localBinDir, "runner-cfg.json");
    writeFileSync(fakeCfgJson, "{}\n");
    writeFileSync(
      join(localBinDir, "demo-runner.cmd"),
      [
        "@SETLOCAL",
        `@SET "RUNNER_CFG=%~dp0\\runner-cfg.json"`,
        `@SET "NODE_PATH=${join(wsDir, "node_modules", ".pnpm", "node_modules")};%NODE_PATH%"`,
        '"%~dp0\\node.exe"  "%~dp0\\..\\@demo\\runner\\bin\\cli.js" %*',
      ].join("\r\n"),
    );

    const localShimResolved = resolveWindowsNodeCliShim({
      rawBin: "demo-runner",
      argList: ["--check"],
      rootDir: wsDir,
      platform: "win32",
      nodeExecPath: fakeNodeExe,
      pathEnv: nativePathDir,
    });
    assert.equal(localShimResolved?.execBin, fakeNodeExe);
    assert.deepEqual(localShimResolved?.execArgs, [pkgBinFile, "--check"]);
    assert(localShimResolved?.extraNodePath?.includes(".pnpm"));

    const explicitRelShimResolved = resolveWindowsNodeCliShim({
      rawBin: "node_modules\\.bin\\demo-runner.cmd",
      argList: ["--version"],
      rootDir: wsDir,
      platform: "win32",
      nodeExecPath: fakeNodeExe,
      pathEnv: nativePathDir,
    });
    assert.equal(explicitRelShimResolved?.execBin, fakeNodeExe);
    assert.deepEqual(explicitRelShimResolved?.execArgs, [pkgBinFile, "--version"]);

    // Subagent (workflow internal node & depth-2 subagent) failure never leaks direct parentNotice, attentionPlan, or retryBudget
    const subagentCaps = DispatchPolicy.resolveCapabilities("subagent");
    assert.equal(subagentCaps.emitParentNoticeOnDelegatedEnd, false);
    assert.equal(subagentCaps.emitDirectAttention, false);
    const subagentOverflowFailure = TurnKernel.reduceTurnFailure(
      {
        threadId: "sub-wf-node-1",
        sessionKind: "subagent",
        runId: "run-sub-1",
        currentEpoch: 1,
        ownerKind: "system",
        capabilities: subagentCaps,
        topicId: "topic-1",
        topicTitle: "Topic",
        workerName: "WF-Node",
        parentThreadId: "secretary",
        originalTask: "run node",
        rawError: "maximum context length exceeded",
        stopReason: "error",
        livenessReason: null,
        aborted: false,
        usedRetries: 0,
        maxRetries: 1,
        blockedToolAttempts: [],
      },
      "2026-12-12T00:00:00.000Z",
    );
    assert.equal(subagentOverflowFailure.parentNotice, null);
    assert.equal(subagentOverflowFailure.attentionPlan, null);
    assert.equal(subagentOverflowFailure.retryBudget, 0);

    // Budget continuation progress guard blocks 0-edit spinning loops
    assert.equal(
      FailurePolicy.hasProgressForBudgetRetry({
        changedFilesCount: 0,
        okToolCount: 12,
        anomalies: ["high_reread_churn"],
      }),
      false,
    );
    assert.equal(
      FailurePolicy.hasProgressForBudgetRetry({
        changedFilesCount: 1,
        okToolCount: 4,
        anomalies: ["high_reread_churn"],
      }),
      true,
    );

    const nativeGitResolved = resolveWindowsNodeCliShim({
      rawBin: "git",
      argList: ["status"],
      rootDir: wsDir,
      platform: "win32",
      nodeExecPath: fakeNodeExe,
      pathEnv: nativePathDir,
    });
    assert.equal(nativeGitResolved, null, "native .exe on PATH must not be hijacked by .cmd");

    // Multi-roll handoff summary preserves modifiedFiles, receipt anchors, and hard rules
    const roll1 = buildCompactHandoffSummary(
      [
        {
          id: "m1",
          author: "user",
          text: "必须保持零外部依赖",
          createdAt: "2026-12-10T00:00:00Z",
        },
      ],
      null,
      "上下文达到窗口上限自动滚动",
      {
        modifiedFiles: ["src/a.mjs"],
        recentReceiptAnchors: ["#r_run1_1 write_project_file(src/a.mjs) [ok]"],
      },
    );
    const roll2 = buildCompactHandoffSummary(
      [
        {
          id: "m2",
          author: "user",
          text: "继续修复第二个模块",
          createdAt: "2026-12-10T00:01:00Z",
        },
      ],
      roll1,
      "上下文达到窗口上限自动滚动",
      {
        modifiedFiles: ["src/b.mjs"],
        recentReceiptAnchors: ["#r_run2_2 run_project_script(npm test) [failed]"],
      },
    );
    assert(roll2.includes("src/a.mjs") && roll2.includes("src/b.mjs"));
    assert(roll2.includes("#r_run2_2"));
    assert(roll2.includes("必须保持零外部依赖"));

    // Multi-run verification digest leads with final pass status
    const multiNoteReceipt = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
      topicTitle: "Topic",
      status: "completed",
      finalTurnText: "修复完成",
      lastAnyTurnText: "修复完成",
      errorMessage: null,
      evidence: {
        dispatchedWorkers: [],
        changedFiles: ["src/a.mjs"],
        verificationNotes: ["npm test: failed (exit 1)", "npm test: ok (exit 0)"],
        askRequest: null,
      },
    });
    assert(
      multiNoteReceipt.receipt.verification?.startsWith("最终验证通过 (npm test: ok (exit 0))"),
    );

    // Distinct pre-edit script probes do not false-positive repeated_failure_streak
    const db = openDatabase(join(dir, "anomaly.sqlite"));
    const store = new SessionStore(db);
    store.ensureSecretarySession();
    const topic = store.createTopic({
      title: "Anomaly Topic",
      workspacePath: wsDir,
    });
    const w1 = store.createWorkerSession({
      topicId: topic.id,
      name: "W-Baseline",
    });
    const run1 = store.startRun({
      threadId: w1.id,
      submissionId: "sub-base-1",
      userText: "probe",
      ownerKind: "secretary",
    });
    ReceiptStore.recordTurnExecutions(db, {
      threadId: w1.id,
      runId: run1.runId,
      workspacePath: wsDir,
      fallbackBlobDir: dir,
      executions: [
        {
          seq: 1,
          toolCallId: "c1",
          toolName: "run_project_script",
          args: { command: "node --test a.test.mjs" },
          ok: false,
          durationMs: 10,
          rawOutput: '{"ok":false,"exitCode":1}',
        },
        {
          seq: 2,
          toolCallId: "c2",
          toolName: "run_project_script",
          args: { command: "node --test b.test.mjs" },
          ok: false,
          durationMs: 10,
          rawOutput: '{"ok":false,"exitCode":1}',
        },
        {
          seq: 3,
          toolCallId: "c3",
          toolName: "run_project_script",
          args: { command: "node --test c.test.mjs" },
          ok: false,
          durationMs: 10,
          rawOutput: '{"ok":false,"exitCode":1}',
        },
      ],
    });
    const statsBaseline = ReceiptStore.computeSessionStats(db, w1.id);
    assert(
      !statsBaseline?.anomalies.includes("repeated_failure_streak"),
      "3 distinct pre-edit TDD baseline script probes must not trigger repeated_failure_streak",
    );

    const w2 = store.createWorkerSession({
      topicId: topic.id,
      name: "W-SameFail",
    });
    const run2 = store.startRun({
      threadId: w2.id,
      submissionId: "sub-same-1",
      userText: "repeat",
      ownerKind: "secretary",
    });
    ReceiptStore.recordTurnExecutions(db, {
      threadId: w2.id,
      runId: run2.runId,
      workspacePath: wsDir,
      fallbackBlobDir: dir,
      executions: [1, 2, 3].map((seq) => ({
        seq,
        toolCallId: `s${seq}`,
        toolName: "run_project_script",
        args: { command: "node --test broken.test.mjs" },
        ok: false,
        durationMs: 10,
        rawOutput: '{"ok":false,"exitCode":1}',
      })),
    });
    const statsSame = ReceiptStore.computeSessionStats(db, w2.id);
    assert(
      statsSame?.anomalies.includes("repeated_failure_streak"),
      "3 consecutive identical command failures must trigger repeated_failure_streak",
    );
    db.close();
  } finally {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {}
  }
}

function verifyScheduleExternalDigestsPolicyInvariants() {
  const baseInput = {
    schedule: {
      topicId: "topic-ext-1",
      workerSessionId: "worker-patrol-1",
      taskPrompt: "check external sources",
      updatedAt: "2026-12-16T00:00:00.000Z",
    },
    topicTitle: "External Probe Topic",
    rules: [{ source: "owner", summary: "rule-a" }],
    experiences: [{ source: "owner", summary: "exp-a" }],
    workers: [
      {
        id: "worker-patrol-1",
        workerState: "done",
        lastReceipt: { summary: "self ignored" },
      },
      {
        id: "worker-other-2",
        workerState: "done",
        lastReceipt: { summary: "peer kept" },
      },
    ],
    workspaceDigest: "ws-sha-1",
  };

  // 1. Omitted / null / empty / blank-only externalDigests must produce byte-identical legacy output
  const baselineJson = SchedulePolicy.serializeDigestInput(baseInput);
  assert.equal("externalDigests" in JSON.parse(baselineJson), false);
  for (const emptyVariant of [
    undefined,
    null,
    {},
    {
      "": "val",
      "   ": "val2",
      validKey: "",
      blankVal: "  \t\n ",
      nilVal: null,
      undefVal: undefined,
    },
  ]) {
    const out = SchedulePolicy.serializeDigestInput({
      ...baseInput,
      externalDigests: emptyVariant,
    });
    assert.equal(
      out,
      baselineJson,
      "empty/blank externalDigests must omit field for 100% legacy last_digest_hash compatibility",
    );
  }

  // 2. UTF-16 code-unit ordering (never localeCompare and never V8 numeric index reordering)
  const utf16Sample = {
    a: "va",
    Z: "vZ",
    2: "v2",
    10: "v10",
    "\u00e9": "ve-acute",
    z: "vz",
    "!head": "vhead",
  };
  const parsedUtf16 = JSON.parse(
    SchedulePolicy.serializeDigestInput({
      ...baseInput,
      externalDigests: utf16Sample,
    }),
  );
  assert.deepEqual(parsedUtf16.externalDigests, [
    ["!head", "vhead"],
    ["10", "v10"],
    ["2", "v2"],
    ["Z", "vZ"],
    ["a", "va"],
    ["z", "vz"],
    ["\u00e9", "ve-acute"],
  ]);

  // 3. Permutations & trim-collision convergence (largest raw UTF-16 code-unit key with non-empty value wins)
  // Raw keys trimming to "probe": " probe" (0x20...) < "probe" (0x70...) < "probe " (0x70..., len 6) < "probe\t" (0x70..., 0x09 vs 0x20: 0x09 < 0x20!)
  // Note: "probe\t" (char 5 = 0x09) < "probe " (char 5 = 0x20), while "probe\u00a0" (char 5 = 0xa0, trimmed by .trim()) > "probe "!
  // And an even larger raw key "probe\u2003" with blank value "   " must be filtered out before convergence.
  const collisionEntries = [
    [" probe ", "from-leading-space"],
    ["probe", "from-exact"],
    ["probe\t", "from-tab"],
    ["probe ", "from-trailing-space"],
    ["probe\u2003", "   "],
    ["other", "  keep-trimmed-val  "],
  ];

  runProperty(
    "schedule-external-digests-permutation-and-trim-collision-determinism",
    24,
    (rng) => {
      const shuffled = [...collisionEntries];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = shuffled[i];
        shuffled[i] = shuffled[j];
        shuffled[j] = tmp;
      }
      return shuffled;
    },
    (shuffled) => {
      const dict = {};
      for (const [k, v] of shuffled) dict[k] = v;
      const serialized = SchedulePolicy.serializeDigestInput({
        ...baseInput,
        externalDigests: dict,
      });
      const parsed = JSON.parse(serialized);
      assert.deepEqual(parsed.externalDigests, [
        ["other", "keep-trimmed-val"],
        ["probe", "from-trailing-space"],
      ]);
    },
  );
}

export default async function verifyKernelLifecycleInvariants() {
  verifyTurnKernelPureReducers();
  verifyFailureLivenessAttentionAndSchedulePolicies();
  verifySqliteWalFencingAndMailboxStore();
  verifyMidTurnCompleteMediationFencing();
  verifyUnifiedWorkerResetCancelsAskRelaysAcrossAllPaths();
  verifyWindowsCmdShimProgressHandoffAndAnomalyPrecision();
  verifyScheduleExternalDigestsPolicyInvariants();
}

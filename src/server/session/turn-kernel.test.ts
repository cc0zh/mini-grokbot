import { describe, expect, it } from "vitest";
import { WORKER_RECEIPT_STATUSES } from "../../shared/session-protocol.js";
import { DispatchPolicy } from "./execution-policies.js";
import {
  createInitialAskRelayState,
  projectLiveAskRelayState,
  transitionAskRelay,
} from "./session-settlement.js";
import { RECEIPT_OUTCOME_TABLE, TurnKernel } from "./turn-kernel.js";

describe("governance/turn-kernel & ask-relay-kernel invariants", () => {
  it("decides human turn admission idempotently, steers/queues live runs, and preempts background secretary runs", () => {
    expect(
      TurnKernel.decideHumanAdmission(
        {
          threadExists: false,
          threadId: "missing",
          sessionKind: "coworker",
          topicId: "t-1",
          currentEpoch: 0,
          activeRun: null,
          canSteerLive: false,
          existingSubmissionText: null,
        },
        { submissionId: "sub-1", text: "hi" },
      ),
    ).toEqual({ kind: "not_found", status: 404, code: "thread_not_found" });

    expect(
      TurnKernel.decideHumanAdmission(
        {
          threadExists: true,
          threadId: "w-1",
          sessionKind: "coworker",
          topicId: "t-1",
          currentEpoch: 2,
          activeRun: null,
          canSteerLive: false,
          existingSubmissionText: "same text",
        },
        { submissionId: "sub-1", text: "same text" },
      ),
    ).toEqual({ kind: "replay" });

    expect(
      TurnKernel.decideHumanAdmission(
        {
          threadExists: true,
          threadId: "w-1",
          sessionKind: "coworker",
          topicId: "t-1",
          currentEpoch: 2,
          activeRun: null,
          canSteerLive: false,
          existingSubmissionText: "original text",
        },
        { submissionId: "sub-1", text: "different text" },
      ),
    ).toEqual({ kind: "conflict", status: 409, code: "submission_conflict" });

    expect(
      TurnKernel.decideHumanAdmission(
        {
          threadExists: true,
          threadId: "secretary",
          sessionKind: "secretary",
          topicId: null,
          currentEpoch: 4,
          activeRun: { runId: "r-bg", ownerKind: "system" },
          canSteerLive: false,
          existingSubmissionText: null,
        },
        { submissionId: "sub-2", text: "urgent human turn" },
      ),
    ).toEqual({ kind: "admit_turn", preemptActiveRunId: "r-bg", nextEpoch: 5 });

    expect(
      TurnKernel.decideHumanAdmission(
        {
          threadExists: true,
          threadId: "w-1",
          sessionKind: "coworker",
          topicId: "t-1",
          currentEpoch: 4,
          activeRun: { runId: "r-worker", ownerKind: "secretary" },
          hasLiveHandle: true,
          canSteerLive: true,
          existingSubmissionText: null,
        },
        { submissionId: "sub-3", text: "steer worker" },
      ),
    ).toEqual({ kind: "steered_live" });
  });

  it("coalesces identical mailbox notices while preserving wake upgrades, and reduces completion & failure effects", () => {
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
    // Wake upgrade from wake=false -> wakeSecretary=true MUST upsert and emit drain_mailbox!
    const wakeUpgrade = TurnKernel.decideNoticeCoalescing(
      "secretary",
      { fingerprint: first.fingerprint, wake: false },
      { ...baseUpdate, wakeSecretary: true },
    );
    expect(wakeUpgrade.action).toBe("upsert");
    if (wakeUpgrade.action === "upsert") {
      expect(wakeUpgrade.effects).toEqual([{ type: "drain_mailbox", threadId: "secretary" }]);
    }

    const coworkerCaps = DispatchPolicy.resolveCapabilities("coworker");
    const subagentCaps = DispatchPolicy.resolveCapabilities("subagent");

    // Completion with humanAskEscalation maps recommendedIndex -> suggestedAction
    const escDone = TurnKernel.reduceTurnCompletion(
      {
        threadId: "w-1",
        sessionKind: "coworker",
        runId: "r-1",
        currentEpoch: 3,
        ownerKind: "secretary",
        capabilities: coworkerCaps,
        topicId: "t-1",
        topicTitle: "Topic 1",
        workerName: "Worker 1",
        parentThreadId: "secretary",
        originalTask: "implement auth",
        receipt: {
          status: "waiting_user",
          summary: "Need DB choice",
          needs_user_input: "Pick DB",
        },
        checkpointId: null,
        needsMirrorSync: false,
        escalated: false,
        blockedToolAttempts: [],
        childDispatches: [],
        createdAttentionId: null,
        humanAskEscalation: {
          askId: "ask_1",
          question: "Pick DB",
          options: ["SQLite", "Postgres"],
          recommendedIndex: 0,
        },
      },
      "2026-12-15T00:00:00.000Z",
    );
    expect(escDone.nextWorkerState).toBe("waiting_user");
    expect(escDone.attentionPlan?.create?.type).toBe("NEED_DECISION");
    expect(
      (escDone.attentionPlan?.create?.payload as { suggestedAction?: string } | undefined)
        ?.suggestedAction,
    ).toBe("SQLite");

    // In-session empirical follow-up suppresses premature attention/parentNotice and spawns follow-up turn
    const followUp = TurnKernel.reduceTurnCompletion(
      {
        threadId: "w-1",
        sessionKind: "coworker",
        runId: "r-2",
        currentEpoch: 4,
        ownerKind: "secretary",
        capabilities: coworkerCaps,
        topicId: "t-1",
        topicTitle: "Topic 1",
        workerName: "Worker 1",
        parentThreadId: "secretary",
        originalTask: "fix bug",
        receipt: {
          status: "done",
          summary: "Edited src/a.ts",
          changedFiles: ["src/a.ts"],
          verificationStatus: "unverified",
          unverified: "未运行项目脚本验证",
        },
        checkpointId: "cp-1",
        needsMirrorSync: false,
        escalated: false,
        blockedToolAttempts: [],
        childDispatches: [],
        createdAttentionId: null,
        inSessionFollowUp: {
          prompt: "run verification",
          nextAttempt: 1,
          carriedChangedFiles: ["src/a.ts"],
        },
      },
      "2026-12-15T00:00:00.000Z",
    );
    expect(followUp.nextWorkerState).toBe("running");
    expect(followUp.attentionPlan).toBeNull();
    expect(followUp.parentNotice).toBeNull();
    expect(followUp.effects.some((e) => e.type === "spawn_turn")).toBe(true);

    // Progress-bearing model_error grants retryBudget=1 for coworker, 0 for 403 config error, and null parentNotice for subagent
    const progressFail = TurnKernel.reduceTurnFailure(
      {
        threadId: "w-1",
        sessionKind: "coworker",
        runId: "r-3",
        currentEpoch: 5,
        ownerKind: "secretary",
        capabilities: coworkerCaps,
        topicId: "t-1",
        topicTitle: "Topic 1",
        workerName: "Worker 1",
        parentThreadId: "secretary",
        originalTask: "fix bug",
        rawError: "model_error: unexpected stream disconnect",
        stopReason: "error",
        livenessReason: null,
        aborted: false,
        usedRetries: 0,
        maxRetries: 1,
        hasBudgetProgress: true,
        evidence: {
          changedFiles: ["src/a.ts"],
          currentTreeSha256: "b".repeat(64),
          scriptRuns: [
            {
              seq: 1,
              command: "pnpm",
              args: ["test"],
              ok: true,
              exitCode: 0,
              timedOut: false,
              postExecTreeSha256: "a".repeat(64),
            },
          ],
        },
        blockedToolAttempts: [],
      },
      "2026-12-15T00:00:00.000Z",
    );
    expect(progressFail.retryBudget).toBe(1);
    expect(progressFail.parentNotice?.update.retryBudget).toBe(1);
    expect(progressFail.receipt?.treeVerified).toBe(false);

    const configFail = TurnKernel.reduceTurnFailure(
      {
        threadId: "w-1",
        sessionKind: "coworker",
        runId: "r-4",
        currentEpoch: 6,
        ownerKind: "secretary",
        capabilities: coworkerCaps,
        topicId: "t-1",
        topicTitle: "Topic 1",
        workerName: "Worker 1",
        parentThreadId: "secretary",
        originalTask: "fix bug",
        rawError: "HTTP 403 Forbidden",
        stopReason: "error",
        livenessReason: null,
        aborted: false,
        usedRetries: 0,
        maxRetries: 1,
        hasBudgetProgress: true,
        blockedToolAttempts: [],
      },
      "2026-12-15T00:00:00.000Z",
    );
    expect(configFail.failReason).toBe("model_config");
    expect(configFail.retryBudget).toBe(0);

    const subFail = TurnKernel.reduceTurnFailure(
      {
        threadId: "sub-1",
        sessionKind: "subagent",
        runId: "r-5",
        currentEpoch: 1,
        ownerKind: "system",
        capabilities: subagentCaps,
        topicId: "t-1",
        topicTitle: "Topic 1",
        workerName: "Sub 1",
        parentThreadId: "w-1",
        originalTask: "sub task",
        rawError: "HTTP 503 Service Unavailable",
        stopReason: "error",
        livenessReason: null,
        aborted: false,
        usedRetries: 0,
        maxRetries: 1,
        blockedToolAttempts: [],
      },
      "2026-12-15T00:00:00.000Z",
    );
    expect(subFail.parentNotice).toBeNull();
    expect(subFail.attentionPlan).toBeNull();
  });

  it("enforces pure AskRelay state machine transitions and ignores non-blocking READY_FOR_REVIEW attention", () => {
    let state = createInitialAskRelayState();
    const ask1 = transitionAskRelay(state, {
      type: "worker_ask",
      askId: 10,
      mustAskHuman: false,
      hasSecretaryOwner: true,
    });
    expect(ask1.accepted).toBe(true);
    state = ask1.next;
    expect(state.workerPhase).toBe("waiting_secretary");

    // Stale epoch rejected
    expect(
      transitionAskRelay(state, {
        type: "secretary_answer",
        askId: 10,
        expectedEpoch: 999,
      }).accepted,
    ).toBe(false);

    // Escalate to human -> human approve -> finish
    const esc = transitionAskRelay(state, {
      type: "secretary_escalate_human",
      askId: 10,
      expectedEpoch: state.epoch,
    });
    expect(esc.accepted).toBe(true);
    state = esc.next;
    expect(state.workerPhase).toBe("waiting_human");
    expect(state.openAttention).toBe(true);

    const humanOk = transitionAskRelay(state, {
      type: "human_resolve",
      askId: 10,
      decision: "approve",
    });
    expect(humanOk.accepted).toBe(true);
    expect(humanOk.next.workerPhase).toBe("running");
    expect(humanOk.next.resumeCount).toBe(1);

    const fin = transitionAskRelay(humanOk.next, { type: "worker_finish" });
    expect(fin.accepted).toBe(true);
    expect(fin.next.workerPhase).toBe("done");

    // Live SQLite projection ignores plain READY_FOR_REVIEW card so pending_secretary stays waiting_secretary
    const projected = projectLiveAskRelayState({
      workerId: "w-1",
      workerState: "waiting_user",
      currentEpoch: 2,
      openAttentionItems: [
        {
          status: "open",
          type: "READY_FOR_REVIEW",
          workerSessionId: "w-1",
          payload: { summary: "prior unread" },
        },
      ],
      targetRelay: {
        id: 7,
        workerEpoch: 2,
        status: "pending_secretary",
      },
    });
    expect(projected.workerPhase).toBe("waiting_secretary");
    expect(projected.openAttention).toBe(false);
  });

  it("maps every WORKER_RECEIPT_STATUSES key exhaustively through RECEIPT_OUTCOME_TABLE", () => {
    expect(Object.keys(RECEIPT_OUTCOME_TABLE).sort()).toEqual([...WORKER_RECEIPT_STATUSES].sort());
    expect(RECEIPT_OUTCOME_TABLE.done).toEqual({
      workerState: "done",
      noticeKind: "worker_done",
      sseFinishStatus: "completed",
    });
  });
});

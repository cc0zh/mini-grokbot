import { describe, expect, it } from "vitest";
import {
  AttentionPolicy,
  DispatchPolicy,
  FailurePolicy,
  LivenessPolicy,
  SchedulePolicy,
} from "./execution-policies.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("governance/execution-policies & liveness-policy invariants", () => {
  it("classifies transient HTTP 429/500/503/522 vs config 401/403/404 vs context overflow and redacts credentials", () => {
    expect(FailurePolicy.classify("HTTP 429 Too Many Requests", null, null, 0, 1)).toMatchObject({
      failReason: "model_error",
      isRetryable: true,
      retryBudget: 1,
    });
    expect(FailurePolicy.classify("500 Internal Server Error", null, null, 0, 1)).toMatchObject({
      failReason: "model_error",
      isRetryable: true,
      retryBudget: 1,
    });
    expect(FailurePolicy.classify("HTTP 522 connection timed out", null, null, 0, 1)).toMatchObject(
      {
        failReason: "timeout",
        isRetryable: true,
        retryBudget: 1,
      },
    );
    // Bare number 500 in non-HTTP internal message must NOT be misclassified as transient HTTP 500
    expect(
      FailurePolicy.classify("Processed 500 items then hit invariant bug", null, null, 0, 1),
    ).toMatchObject({
      failReason: "internal_error",
      isRetryable: false,
      retryBudget: 0,
    });
    expect(
      FailurePolicy.classify("HTTP 403 circuit_breaker forbidden", null, null, 0, 1),
    ).toMatchObject({
      failReason: "model_config",
      isRetryable: false,
      retryBudget: 0,
    });
    expect(FailurePolicy.classify("HTTP 404 model endpoint missing").failReason).toBe(
      "model_config",
    );
    expect(
      FailurePolicy.classify("maximum context length exceeded", null, null, 0, 1),
    ).toMatchObject({
      failReason: "context_overflow",
      isRetryable: true,
      shouldTriggerCompaction: true,
    });
    expect(FailurePolicy.classify(null, null, "llm_turn_budget_exceeded", 0, 1)).toMatchObject({
      failReason: "model_output_truncated",
      isRetryable: true,
      retryBudget: 1,
      blocker: "llm_turn_budget_exceeded",
    });

    expect(
      FailurePolicy.hasProgressForBudgetRetry({
        changedFilesCount: 0,
        okToolCount: 3,
        anomalies: ["high_reread_churn"],
      }),
    ).toBe(false);
    expect(
      FailurePolicy.hasProgressForBudgetRetry({
        changedFilesCount: 1,
        okToolCount: 1,
        anomalies: ["high_reread_churn"],
      }),
    ).toBe(true);

    const sampleKeyA = ["s", "k-sampleSecretValue1234567890"].join("");
    const samplePat = ["github", "pat", "sampleValue123456789012345"].join("_");
    const rawDetail = `model_error: 401 Authorization: Bearer ${sampleKeyA} token=${samplePat} https://admin:pw99@api.local/v1?api_key=sekretVal`;
    const sanitized = FailurePolicy.sanitizeFailureDetail(rawDetail);
    expect(sanitized).not.toContain(sampleKeyA);
    expect(sanitized).not.toContain(samplePat);
    expect(sanitized).not.toContain("pw99");
    expect(sanitized).not.toContain("sekretVal");
  });

  it("enforces LivenessPolicy progress-leased renewal (240s->900s), parallel failure coalescing, 3rd warn/4th abort, and loop guards", () => {
    const start = 1_000_000;
    let st = LivenessPolicy.createState({
      threadId: "w-1",
      sessionKind: "coworker",
      nowMs: start,
    });
    expect(st.runLeaseDeadlineMs).toBe(start + 240_000);
    expect(st.hardRunDeadlineMs).toBe(start + 900_000);

    // Distinct ok tool executions renew lease up to 900s hard wall
    for (let step = 1; step <= 4; step += 1) {
      const now = start + step * 180_000;
      const r1 = LivenessPolicy.reduce(st, {
        type: "tool_execution_start",
        cause: "tool",
        nowMs: now,
      });
      expect(r1.decision).toBe("continue");
      const r2 = LivenessPolicy.reduce(r1.state, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: true,
        targetKey: `src/f${step}.ts`,
        observationHash: `obs-${step}`,
        nowMs: now + 1_000,
      });
      expect(r2.decision).toBe("continue");
      st = r2.state;
    }
    expect(st.leaseRenewalCount).toBeGreaterThan(0);
    expect(st.runLeaseDeadlineMs).toBe(start + 900_000);
    // Hard wall at 900s cannot be exceeded even with stream_keepalive
    const keepalive = LivenessPolicy.reduce(st, {
      type: "stream_keepalive",
      cause: "model",
      nowMs: start + 890_000,
    });
    expect(keepalive.decision).toBe("continue");
    const hardWall = LivenessPolicy.reduce(keepalive.state, {
      type: "tick",
      nowMs: start + 900_000,
    });
    expect(hardWall.decision).toEqual({
      action: "abort",
      reason: "watchdog_run_hard",
    });

    // Parallel tool failures in the SAME LLM turn coalesce to +1 failureStreak, while 3rd turn warns and 4th aborts
    let fst = LivenessPolicy.createState({
      threadId: "w-fail",
      sessionKind: "coworker",
      nowMs: 0,
    });
    for (let turn = 1; turn <= 3; turn += 1) {
      fst = LivenessPolicy.reduce(fst, {
        type: "turn_start",
        cause: "model",
        nowMs: turn * 100,
      }).state;
      const e1 = LivenessPolicy.reduce(fst, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: false,
        targetKey: `a-${turn}`,
        nowMs: turn * 100 + 10,
      });
      if (turn < 3) {
        expect(e1.decision).toBe("continue");
      } else {
        expect(e1.decision).toEqual({
          action: "warn",
          reason: "repeated_failure_streak_warning",
        });
      }
      // Second parallel error in same turn must NOT bump streak further
      const e2 = LivenessPolicy.reduce(e1.state, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: false,
        targetKey: `b-${turn}`,
        nowMs: turn * 100 + 20,
      });
      expect(e2.state.failureStreak).toBe(turn);
      fst = LivenessPolicy.reduce(e2.state, {
        type: "turn_end",
        cause: "model",
        nowMs: turn * 100 + 30,
      }).state;
    }
    fst = LivenessPolicy.reduce(fst, {
      type: "turn_start",
      cause: "model",
      nowMs: 500,
    }).state;
    const fourthFail = LivenessPolicy.reduce(fst, {
      type: "tool_execution_end",
      cause: "model",
      toolOk: false,
      targetKey: "a-4",
      nowMs: 510,
    });
    expect(fourthFail.decision).toEqual({
      action: "abort",
      reason: "repeated_failure_streak",
    });

    // 4 identical (action, observationHash) triggers no_progress_loop
    let loopSt = LivenessPolicy.createState({
      threadId: "w-loop",
      sessionKind: "coworker",
      nowMs: 0,
    });
    for (let k = 1; k <= 3; k += 1) {
      const res = LivenessPolicy.reduce(loopSt, {
        type: "tool_execution_end",
        cause: "model",
        toolOk: true,
        targetKey: `t-${k}`,
        observationHash: "same-obs",
        nowMs: k * 10,
      });
      expect(res.decision).toBe("continue");
      loopSt = res.state;
    }
    const fourthSameObs = LivenessPolicy.reduce(loopSt, {
      type: "tool_execution_end",
      cause: "model",
      toolOk: true,
      targetKey: "t-4",
      observationHash: "same-obs",
      nowMs: 40,
    });
    expect(fourthSameObs.decision).toEqual({
      action: "abort",
      reason: "no_progress_loop",
    });
  });

  it("evaluates AttentionPolicy, DispatchPolicy, and SchedulePolicy digest permutation invariance", () => {
    expect(
      AttentionPolicy.isBlocking({
        status: "open",
        type: "READY_FOR_REVIEW",
        payload: {},
      }),
    ).toBe(false);
    expect(
      AttentionPolicy.isBlocking({
        status: "open",
        type: "READY_FOR_REVIEW",
        payload: { workflowRunId: "wf-1" },
      }),
    ).toBe(true);
    expect(
      AttentionPolicy.isBlocking({
        status: "open",
        type: "NEED_DECISION",
        payload: {},
      }),
    ).toBe(true);

    expect(
      DispatchPolicy.evaluateApproval({
        topic: { autoDispatch: true },
        targetWorker: { id: "w-1" },
        topicWorkers: [{ id: "w-1" }],
        requestedBy: "secretary",
        activeHumanTurnWorkerIds: new Set(["w-1"]),
      }),
    ).toBe("deny");

    expect(SchedulePolicy.parseCadence("every:15m")).toEqual({
      type: "interval",
      intervalMs: 900_000,
    });
    expect(SchedulePolicy.parseCadence("30 9 * * *")).toEqual({
      type: "daily",
      hour: 9,
      minute: 30,
    });

    const tickNoop = SchedulePolicy.evaluateTick({
      schedule: {
        id: "s-1",
        topicId: "t-1",
        workerSessionId: "w-patrol",
        kind: "recurring",
        cronExpr: "every:10m",
        status: "active",
        lastDigestHash: "digest-same",
      },
      topic: { id: "t-1", autoDispatch: true },
      topicWorkers: [{ id: "w-patrol", workerState: "done" }],
      digestHash: "digest-same",
      nowMs: 1_700_000_000_000,
    });
    expect(tickNoop.action).toBe("noop");

    // Permutation & trim-collision determinism + patrol self-receipt & inferred-memory exclusion
    const rng = makeRng(0x5c4ed001);
    const baseEntries: Array<[string, string]> = [
      ["probe_z", "val_z"],
      ["probe_a", "val_a"],
      ["probe_Ａ", "fullwidth"],
      ["probe_🚀", "astral"],
      [" collision ", "padded_raw"],
      ["collision", "exact_raw"],
    ];
    const baseline = SchedulePolicy.serializeDigestInput({
      schedule: {
        topicId: "t-1",
        workerSessionId: "w-patrol",
        taskPrompt: "check health",
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      topicTitle: "Ops",
      rules: [
        { source: "owner", summary: "owner rule" },
        { source: "compaction", summary: "ignored inferred" },
      ],
      experiences: [
        { source: "owner", summary: "owner exp" },
        { source: "agent", summary: "ignored agent exp" },
      ],
      workers: [
        {
          id: "w-patrol",
          workerState: "done",
          lastReceipt: { summary: "self patrol receipt" },
        },
        {
          id: "w-peer",
          workerState: "done",
          lastReceipt: { summary: "peer receipt" },
        },
      ],
      externalDigests: Object.fromEntries(baseEntries),
    });
    expect(baseline).not.toContain("self patrol receipt");
    expect(baseline).not.toContain("ignored agent exp");
    expect(baseline).toContain("peer receipt");

    for (let trial = 0; trial < 24; trial += 1) {
      const perm = [...baseEntries];
      for (let i = perm.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const left = perm[i];
        const right = perm[j];
        if (!left || !right) continue;
        perm[i] = right;
        perm[j] = left;
      }
      const candidate = SchedulePolicy.serializeDigestInput({
        schedule: {
          topicId: "t-1",
          workerSessionId: "w-patrol",
          taskPrompt: "check health",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
        topicTitle: "Ops",
        rules: [{ source: "owner", summary: "owner rule" }],
        experiences: [{ source: "owner", summary: "owner exp" }],
        workers: [
          {
            id: "w-patrol",
            workerState: "done",
            lastReceipt: { summary: `changed-self-${trial}` },
          },
          {
            id: "w-peer",
            workerState: "done",
            lastReceipt: { summary: "peer receipt" },
          },
        ],
        externalDigests: Object.fromEntries(perm),
      });
      expect(candidate).toBe(baseline);
    }
  });
});

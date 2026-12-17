import { describe, expect, it } from "vitest";
import { SnapshotMergePolicy } from "../workspace/snapshot-policy.js";
import { DispatchPolicy } from "./execution-policies.js";
import { SettlementPolicy } from "./settlement-policy.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("governance/settlement-policy & snapshot-policy invariants", () => {
  it("classifies prose-only vs executable paths, rejects trivial probes, and invalidates verification after post-pass edits or tree drift", () => {
    for (const prose of [
      "README.md",
      "docs/design.mdx",
      "notes/todo.txt",
      "CHANGELOG",
      "LICENSE",
    ]) {
      expect(SettlementPolicy.isProseOnlyPath(prose)).toBe(true);
    }
    for (const code of ["src/index.ts", "package.json", "config/app.yaml", "scripts/check.mjs"]) {
      expect(SettlementPolicy.isProseOnlyPath(code)).toBe(false);
    }

    // Trivial probes never count as substantive verification commands
    for (const probe of [
      ["node", ["-v"]],
      ["npm", ["--version"]],
      ["git", ["status"]],
      ["echo", ["ok"]],
      ["pwd", []],
      ["node", ["-e", "console.log(1+1)"]],
    ] as const) {
      expect(SettlementPolicy.isSubstantiveVerificationCommand(probe[0], probe[1])).toBe(false);
    }

    const probeOutcome = SettlementPolicy.resolveVerificationOutcome({
      changedFiles: ["src/app.ts"],
      scriptRuns: [
        {
          seq: 1,
          command: "node",
          args: ["-v"],
          ok: true,
          exitCode: 0,
          timedOut: false,
        },
      ],
    });
    expect(probeOutcome.verificationStatus).toBe("unverified");
    expect(probeOutcome.treeVerified).toBe(false);

    // Failed script run yields verificationStatus: "failed" and treeVerified: false
    const failedOutcome = SettlementPolicy.resolveVerificationOutcome({
      changedFiles: ["src/app.ts"],
      scriptRuns: [
        {
          seq: 1,
          command: "pnpm",
          args: ["test"],
          ok: false,
          exitCode: 1,
          timedOut: false,
        },
      ],
    });
    expect(failedOutcome.verificationStatus).toBe("failed");
    expect(failedOutcome.treeVerified).toBe(false);

    // Post-pass tree-hash drift MUST downgrade to unverified & treeVerified: false
    const driftedOutcome = SettlementPolicy.resolveVerificationOutcome({
      changedFiles: ["src/app.ts"],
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
    });
    expect(driftedOutcome.verificationStatus).toBe("unverified");
    expect(driftedOutcome.treeVerified).toBe(false);

    // Post-pass executable file mutation (seq > scriptSeq) without tree hash also downgrades to unverified
    const postWriteOutcome = SettlementPolicy.resolveVerificationOutcome({
      changedFiles: ["src/app.ts"],
      fileMutations: [{ seq: 3, path: "src/app.ts" }],
      scriptRuns: [
        {
          seq: 2,
          command: "pnpm",
          args: ["test"],
          ok: true,
          exitCode: 0,
          timedOut: false,
        },
      ],
    });
    expect(postWriteOutcome.verificationStatus).toBe("unverified");
    expect(postWriteOutcome.treeVerified).toBe(false);
  });

  it("enforces single-turn empirical follow-up bound, retry budget cap (<=3), and tester red-test exemption", () => {
    const rng = makeRng(0x5e771e01);
    const coworkerCaps = DispatchPolicy.resolveCapabilities("coworker");

    for (let idx = 0; idx < 32; idx += 1) {
      const includeExec = rng() > 0.35;
      const isHumanTurn = rng() < 0.2;
      const isWorkflowNode = rng() < 0.15;
      const hasActiveChildSubagents = rng() < 0.15;
      const canRunProjectExec = rng() > 0.2;
      const hasAskRequest = rng() < 0.15;
      const hasVerification = rng() < 0.25;
      const attempt = idx % 3;
      const changedFiles = includeExec ? ["README.md", "src/app.ts"] : ["README.md"];

      const decision = SettlementPolicy.evaluateEmpiricalFollowUp({
        enforceEmpiricalVerification: coworkerCaps.enforceEmpiricalVerification,
        isHumanTurn,
        isTopLevelSession: true,
        isWorkflowNode,
        hasActiveChildSubagents,
        canRunProjectExec,
        hasAskRequest,
        receiptStatus: "done",
        unverified: hasVerification ? undefined : "未运行项目脚本验证",
        changedFiles,
        empiricalFollowUpAttempt: attempt,
      });

      const expected =
        includeExec &&
        !hasVerification &&
        !isHumanTurn &&
        !isWorkflowNode &&
        !hasActiveChildSubagents &&
        canRunProjectExec &&
        !hasAskRequest &&
        attempt === 0;
      expect(decision.shouldFollowUp).toBe(expected);
    }

    // Retry budget caps at MAX_VERIFICATION_RETRY_BUDGET = 3
    expect(
      SettlementPolicy.computeCompletionRetryBudget({
        emitParentNoticeOnDelegatedEnd: true,
        isHumanTurn: false,
        isTopLevelSession: true,
        isWorkflowNode: false,
        receiptStatus: "error",
        verificationStatus: "failed",
        blocker: "verification_failed",
        hasProgress: true,
        usedRetries: 2,
        maxRetries: 1,
        maxVerificationRetries: 99,
      }),
    ).toBe(1);
    expect(
      SettlementPolicy.computeCompletionRetryBudget({
        emitParentNoticeOnDelegatedEnd: true,
        isHumanTurn: false,
        isTopLevelSession: true,
        isWorkflowNode: false,
        receiptStatus: "error",
        verificationStatus: "failed",
        blocker: "verification_failed",
        hasProgress: true,
        usedRetries: 3,
        maxRetries: 1,
        maxVerificationRetries: 99,
      }),
    ).toBe(0);

    // Tester writing red tests is exempted from forced verification_failed error
    expect(
      SettlementPolicy.shouldForceVerificationFailureError({
        hasAskRequest: false,
        verificationStatus: "failed",
        isWorkflowNode: false,
        agentType: "tester",
      }),
    ).toBe(false);
    expect(
      SettlementPolicy.shouldForceVerificationFailureError({
        hasAskRequest: false,
        verificationStatus: "failed",
        isWorkflowNode: false,
        agentType: "worker",
      }),
    ).toBe(true);
  });

  it("enforces SnapshotMergePolicy writeScope globs, child capability attenuation, and cascading drop IDs", () => {
    const scope = ["tests/**", "**/*.test.ts", "**/*.spec.ts"];
    expect(SnapshotMergePolicy.matchesWriteScope("tests/unit/a.ts", scope)).toBe(true);
    expect(SnapshotMergePolicy.matchesWriteScope("src/state/db.test.ts", scope)).toBe(true);
    expect(SnapshotMergePolicy.matchesWriteScope("src/state/db.ts", scope)).toBe(false);
    expect(SnapshotMergePolicy.matchesWriteScope("../tests/escape.test.ts", scope)).toBe(false);

    // Monotonic depth & capability pack subset validation
    expect(
      SnapshotMergePolicy.validateChildCapabilities({
        parentDepth: 2,
        childDepth: 3,
        parentPacks: ["project_fs"],
      }),
    ).toMatchObject({ ok: false, code: "depth_limit_exceeded" });

    expect(
      SnapshotMergePolicy.validateChildCapabilities({
        parentDepth: 1,
        childDepth: 2,
        parentPacks: ["project_fs"],
        requestedPacks: ["project_fs", "web_search_fetch"],
      }),
    ).toMatchObject({ ok: false, code: "capability_pack_escalation" });

    expect(
      SnapshotMergePolicy.validateChildCapabilities({
        parentDepth: 1,
        childDepth: 2,
        parentPacks: ["project_fs", "project_exec"],
        requestedPacks: ["project_exec"],
      }),
    ).toEqual({ ok: true, allowedPacks: ["project_exec"] });

    expect(
      SnapshotMergePolicy.computeCascadingDropIds("s-root", [
        { id: "s-root", parentSnapshotId: null },
        { id: "s-c1", parentSnapshotId: "s-root" },
        { id: "s-c2", parentSnapshotId: "s-c1" },
        { id: "s-sibling", parentSnapshotId: null },
      ]),
    ).toEqual(["s-root", "s-c1", "s-c2"]);
  });
});

import { describe, expect, it } from "vitest";
import {
  classifyVerificationCommand,
  resolveFailureVerificationFields,
  resolveVerificationOutcome,
} from "./verification-outcome.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

describe("verification-outcome empirical treeVerified settlement", () => {
  it("rejects single unrelated non-probe script exit 0 from claiming treeVerified: true", () => {
    const helperOutcome = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_A,
      hostTreeSha256: SHA_A,
      scriptRuns: [
        {
          command: "node",
          args: ["scripts/dev-helper.mjs"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
      ],
    });
    expect(helperOutcome.treeVerified).toBe(false);
    expect(helperOutcome.verifiedTreeSha256).toBeUndefined();
    expect(helperOutcome.verificationStatus).toBe("unverified");
    expect(helperOutcome.unverified).toBeTruthy();

    const buildOnlyOutcome = resolveVerificationOutcome({
      changedFiles: ["src/runtime/tools.ts"],
      currentTreeSha256: SHA_A,
      hostTreeSha256: SHA_A,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["build"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
      ],
    });
    expect(buildOnlyOutcome.treeVerified).toBe(false);
    expect(buildOnlyOutcome.verificationStatus).toBe("unverified");
  });

  it("requires BOTH static check (typecheck + lint/arch) AND affected tests for source changes", () => {
    const checkOnly = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_A,
      hostTreeSha256: SHA_A,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
      ],
    });
    expect(checkOnly.treeVerified).toBe(false);
    expect(checkOnly.verificationStatus).toBe("unverified");

    const testOnly = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_A,
      hostTreeSha256: SHA_A,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
      ],
    });
    expect(testOnly.treeVerified).toBe(false);
    expect(testOnly.verificationStatus).toBe("unverified");

    const typecheckWithoutLint = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_A,
      hostTreeSha256: SHA_A,
      scriptRuns: [
        {
          command: "tsc",
          args: ["--noEmit"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_A,
        },
      ],
    });
    expect(typecheckWithoutLint.treeVerified).toBe(false);
    expect(typecheckWithoutLint.verificationStatus).toBe("unverified");
  });

  it("invalidates treeVerified whenever working tree SHA-256 drifts after check or test, or host read-only hash mismatches", () => {
    // 1. Both passed at SHA_A, then file edited to SHA_B
    const postEditDrifted = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_A,
        },
      ],
    });
    expect(postEditDrifted.treeVerified).toBe(false);
    expect(postEditDrifted.verifiedTreeSha256).toBeUndefined();
    expect(postEditDrifted.verificationStatus).toBe("unverified");
    expect(postEditDrifted.unverified).toContain("末次写后复验");

    // 2. Self-formatting script advances tree SHA_A -> SHA_B after tests passed on SHA_A
    const selfFormattedSplitHash = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_A,
        },
        {
          command: "pnpm",
          args: ["check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(selfFormattedSplitHash.treeVerified).toBe(false);
    expect(selfFormattedSplitHash.verifiedTreeSha256).toBeUndefined();
    expect(selfFormattedSplitHash.verificationStatus).toBe("unverified");

    // 3. Host read-only hash review detects mismatch against claimed currentTreeSha256
    const hostMismatch = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_C,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_B,
        },
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(hostMismatch.treeVerified).toBe(false);
    expect(hostMismatch.verifiedTreeSha256).toBeUndefined();
    expect(hostMismatch.verificationStatus).toBe("unverified");

    // 4. Text-only verificationNotes without direct tool_observation scriptRuns cannot get treeVerified: true
    const notesOnly = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      verificationNotes: ["pnpm check: ok (exit 0)", "pnpm test:changed: ok (exit 0)"],
    });
    expect(notesOnly.treeVerified).toBe(false);
    expect(notesOnly.verificationStatus).toBe("unverified");
  });

  it("yields treeVerified: true only when direct tool observations prove both static check and affected tests passed on latest SHA-256 matching host read-only hash", () => {
    expect(classifyVerificationCommand("pnpm", ["check"]).satisfiesStaticCheck).toBe(true);
    expect(classifyVerificationCommand("pnpm", ["test:changed"]).satisfiesTests).toBe(true);

    const unifiedVerified = resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 1,
          postExecTreeSha256: SHA_A,
        },
        {
          command: "pnpm",
          args: ["run", "check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_B,
        },
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(unifiedVerified.verificationStatus).toBe("passed");
    expect(unifiedVerified.treeVerified).toBe(true);
    expect(unifiedVerified.verifiedTreeSha256).toBe(SHA_B);
    expect(unifiedVerified.unverified).toBeUndefined();

    // Split static check commands (tsc --noEmit + biome check) + target vitest suite at SHA_B
    const splitComboVerified = resolveVerificationOutcome({
      changedFiles: ["src/governance/verification-outcome.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      scriptRuns: [
        {
          command: "tsc",
          args: ["--noEmit"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 1,
          postExecTreeSha256: SHA_B,
        },
        {
          command: "pnpm",
          args: ["lint"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_B,
        },
        {
          command: "vitest",
          args: ["run", "src/governance/verification-outcome.test.ts"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(splitComboVerified.verificationStatus).toBe("passed");
    expect(splitComboVerified.treeVerified).toBe(true);
    expect(splitComboVerified.verifiedTreeSha256).toBe(SHA_B);

    // Failing test at SHA_B cannot be masked by running passing pnpm check afterwards at SHA_B
    const maskedFail = resolveFailureVerificationFields({
      changedFiles: ["src/governance/verification-outcome.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: false,
          exitCode: 1,
          timedOut: false,
          seq: 1,
          postExecTreeSha256: SHA_B,
        },
        {
          command: "pnpm",
          args: ["check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(maskedFail.verificationStatus).toBe("failed");
    expect(maskedFail.treeVerified).toBe(false);
    expect(maskedFail.verifiedTreeSha256).toBeUndefined();
  });
});

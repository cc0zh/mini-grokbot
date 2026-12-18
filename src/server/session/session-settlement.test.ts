import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { WORKER_RECEIPT_STATUSES } from "../../shared/session-protocol.js";
import { ALL_DEFINED_TOOLS } from "../tools/registry.js";
import { createTopicCapabilityRegistry, defineToolSet } from "../tools/tool-core.js";
import { SnapshotMergePolicy } from "../workspace/snapshots.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createAgentTurnDriver } from "./session-driver.js";
import { DispatchPolicy } from "./session-policies.js";
import {
  createInitialAskRelayState,
  projectLiveAskRelayState,
  SettlementPolicy,
  TurnKernel,
  transitionAskRelay,
} from "./session-settlement.js";
import type { SessionStore } from "./session-store.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { dismissCoworkerOp, stopWorkerOp } from "./worker-lifecycle.js";

function isNoticeTargetClaimable(store: SessionStore, threadId: string): boolean {
  if (store.getActiveRunId(threadId)) return false;
  if (threadId === "secretary") {
    store.ensureSecretarySession();
    return true;
  }
  const kind = store.getThreadKind(threadId);
  if (!kind) return false;
  if (kind === "secretary") return true;
  const worker = store.getWorkerSession(threadId);
  if (!worker || worker.workerState === "paused" || worker.dismissedAt !== null) return false;
  return store.mailbox.listWorkerAskRelays(threadId, true).length === 0;
}

const SETTLEMENT_TOOL_IDS = new Set([
  "dispatch_worker",
  "dispatch_workflow",
  "list_topics",
  "reply_worker_ask",
  "session_stats",
  "session_activity",
  "session_read",
  "inspect_receipt",
  "memory_read",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "run_project_script",
  "spawn_subagent",
  "ask",
]);
const { tools: unifiedTools, policyView: unifiedPolicyView } = defineToolSet(
  ALL_DEFINED_TOOLS.filter((t) => SETTLEMENT_TOOL_IDS.has(t.descriptor.id)),
);

import {
  makeSseChunksResponse,
  readWireMsgText as readMsgText,
  sseText,
  sseToolCall,
  sseTools,
  type WireReq,
} from "./driver-test-fixture.js";

async function waitForEventPredicate(
  fx: ReturnType<typeof createNarrowRuntimeContextFixture>,
  predicate: () => boolean,
): Promise<void> {
  if (predicate()) return;
  const ac = new AbortController();
  const cursor = fx.events.cursor();
  try {
    for await (const _evt of fx.events.follow(cursor, ac.signal)) {
      if (predicate()) {
        ac.abort();
        return;
      }
    }
  } finally {
    ac.abort();
  }
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

describe("session-settlement policy, treeVerified proof, empirical follow-up & ask relay", () => {
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];
  const origFetch = globalThis.fetch;

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches quoted shell-free commands to explicit argv and denies malformed evidence", () => {
    const classify = SettlementPolicy.classifyVerificationCommand;
    expect(classify('pnpm.cmd --filter "app one" run "verify:ci"')).toEqual(
      classify("pnpm", ["--filter", "app one", "run", "verify:ci"]),
    );
    expect(classify('node "tests/two words.test.mjs"').satisfiesTests).toBe(true);
    expect(classify('node -e "console.log(1 + 2)"').isSubstantive).toBe(false);
    for (const command of [
      'pnpm "test',
      "pnpm test && echo passed",
      "node .desk/x.test.mjs",
      "sh -c test",
    ]) {
      expect(classify(command), command).toMatchObject({
        isSubstantive: false,
        satisfiesTests: false,
      });
    }
  });

  it("classifies prose-only vs executable paths, rejects probes/unrelated single scripts, and requires both static check and tests on latest SHA-256", () => {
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
    for (const probe of [
      ["node", ["-v"]],
      ["npm", ["--version"]],
      ["git", ["status"]],
      ["echo", ["ok"]],
      ["pwd", []],
      ["node", ["-e", "console.log(1+1)"]],
    ] as const) {
      expect(SettlementPolicy.classifyVerificationCommand(probe[0], probe[1]).isSubstantive).toBe(
        false,
      );
    }

    // Single unrelated script or build-only script cannot claim treeVerified: true
    for (const [cmd, argv] of [
      ["node", ["scripts/dev-helper.mjs"]],
      ["pnpm", ["build"]],
      ["pnpm", ["check"]],
      ["pnpm", ["test:changed"]],
    ] as const) {
      const partial = SettlementPolicy.resolveVerificationOutcome({
        changedFiles: ["src/governance/tool-gate.ts"],
        currentTreeSha256: SHA_A,
        hostTreeSha256: SHA_A,
        scriptRuns: [
          {
            command: cmd,
            args: argv,
            ok: true,
            exitCode: 0,
            timedOut: false,
            seq: 2,
            postExecTreeSha256: SHA_A,
          },
        ],
      });
      expect(partial.treeVerified).toBe(false);
      expect(partial.verifiedTreeSha256).toBeUndefined();
      expect(partial.verificationStatus).toBe("unverified");
    }

    // tsc without lint/arch also insufficient
    expect(
      SettlementPolicy.resolveVerificationOutcome({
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
      }).treeVerified,
    ).toBe(false);

    // Post-pass tree drift, split hash, host mismatch, post-pass fileMutations, and notes-only all stay unverified
    const postEditDrifted = SettlementPolicy.resolveVerificationOutcome({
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
    expect(postEditDrifted.verificationStatus).toBe("unverified");
    expect(postEditDrifted.unverified).toContain("末次写后复验");

    expect(
      SettlementPolicy.resolveVerificationOutcome({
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
      }).treeVerified,
    ).toBe(false);

    expect(
      SettlementPolicy.resolveVerificationOutcome({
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
      }).treeVerified,
    ).toBe(false);

    expect(
      SettlementPolicy.resolveVerificationOutcome({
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
      }).verificationStatus,
    ).toBe("unverified");

    expect(
      SettlementPolicy.resolveVerificationOutcome({
        changedFiles: ["src/governance/tool-gate.ts"],
        currentTreeSha256: SHA_B,
        hostTreeSha256: SHA_B,
        verificationNotes: ["pnpm check: ok (exit 0)", "pnpm test:changed: ok (exit 0)"],
      }).treeVerified,
    ).toBe(false);

    // Unified & split static + test passes at SHA_B matching host SHA_B -> treeVerified: true
    expect(
      SettlementPolicy.classifyVerificationCommand("pnpm", ["check"]).satisfiesStaticCheck,
    ).toBe(true);
    expect(
      SettlementPolicy.classifyVerificationCommand("pnpm", ["test:changed"]).satisfiesTests,
    ).toBe(true);

    const unifiedVerified = SettlementPolicy.resolveVerificationOutcome({
      changedFiles: ["src/governance/tool-gate.ts"],
      currentTreeSha256: SHA_B,
      hostTreeSha256: SHA_B,
      scriptRuns: [
        {
          command: "pnpm",
          args: ["run", "check"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 1,
          postExecTreeSha256: SHA_B,
        },
        {
          command: "pnpm",
          args: ["test:changed"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 2,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(unifiedVerified).toMatchObject({
      verificationStatus: "passed",
      treeVerified: true,
      verifiedTreeSha256: SHA_B,
    });
    expect(unifiedVerified.unverified).toBeUndefined();

    const splitComboVerified = SettlementPolicy.resolveVerificationOutcome({
      changedFiles: ["src/server/session/session-settlement.ts"],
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
          args: ["run", "src/server/session/session-settlement.test.ts"],
          ok: true,
          exitCode: 0,
          timedOut: false,
          seq: 3,
          postExecTreeSha256: SHA_B,
        },
      ],
    });
    expect(splitComboVerified).toMatchObject({
      verificationStatus: "passed",
      treeVerified: true,
      verifiedTreeSha256: SHA_B,
    });

    // Failing test at SHA_B cannot be masked by later passing static check at SHA_B
    const maskedFail = SettlementPolicy.resolveFailureVerificationFields({
      changedFiles: ["src/server/session/session-settlement.ts"],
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

  it("enforces single-turn empirical follow-up bound, retry budget cap (<=3), tester red-test exemption, and SnapshotMergePolicy invariants", () => {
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

    const scope = ["tests/**", "**/*.test.ts", "**/*.spec.ts"];
    expect(SnapshotMergePolicy.matchesWriteScope("tests/unit/a.ts", scope)).toBe(true);
    expect(SnapshotMergePolicy.matchesWriteScope("src/state/db.test.ts", scope)).toBe(true);
    expect(SnapshotMergePolicy.matchesWriteScope("src/state/db.ts", scope)).toBe(false);
    expect(SnapshotMergePolicy.matchesWriteScope("../tests/escape.test.ts", scope)).toBe(false);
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
      SnapshotMergePolicy.computeCascadingDropIds("s-root", [
        { id: "s-root", parentSnapshotId: null },
        { id: "s-c1", parentSnapshotId: "s-root" },
        { id: "s-c2", parentSnapshotId: "s-c1" },
        { id: "s-sibling", parentSnapshotId: null },
      ]),
    ).toEqual(["s-root", "s-c1", "s-c2"]);
  });

  it("enforces empirical auto-verify vs prose fast-path, post-edit treeSha256 re-verify, callback_target_locked, spawn_subagent read seeding, failure tree-hash proof, and DESK_VERIFICATION_RETRY_BUDGET=2 cap", async () => {
    const dir = makeTempDir("mgb-empirical-ops-");
    const wsAuto = path.join(dir, "ws-auto-verify");
    const wsCallback = path.join(dir, "ws-callback-lock");
    const wsSeed = path.join(dir, "ws-subagent-seed");
    const wsK2 = path.join(dir, "ws-verif-k2");
    for (const ws of [wsAuto, wsCallback, wsSeed, wsK2]) mkdirSync(ws, { recursive: true });

    writeFileSync(
      path.join(wsK2, "check-fail.mjs"),
      'console.error("UNIT_TEST_FAILED_BUG"); process.exit(1);\n',
      "utf8",
    );

    const writeDirectNodeGateFixtures = (ws: string, targetRel: string) => {
      mkdirSync(path.join(ws, "tools", "typescript", "bin"), {
        recursive: true,
      });
      mkdirSync(path.join(ws, "scripts"), { recursive: true });
      writeFileSync(
        path.join(ws, "tools", "typescript", "bin", "tsc.mjs"),
        `await import("../../../${targetRel}");\n`,
        "utf8",
      );
      writeFileSync(
        path.join(ws, "scripts", "arch-check.mjs"),
        `await import("../${targetRel}");\n`,
        "utf8",
      );
    };

    for (const ws of [wsAuto, wsCallback]) {
      writeDirectNodeGateFixtures(ws, "calc.mjs");
      writeFileSync(path.join(ws, "calc.mjs"), "export const double = (n) => n + 1;\n", "utf8");
      writeFileSync(
        path.join(ws, "calc.test.mjs"),
        [
          'import assert from "node:assert/strict";',
          'import { double } from "./calc.mjs";',
          "assert.equal(double(4), 8);",
        ].join("\n"),
        "utf8",
      );
    }

    writeFileSync(
      path.join(wsSeed, "fresh.mjs"),
      'export const FRESH_MARKER = "fresh_cas_slice_v1";\n',
      "utf8",
    );
    writeFileSync(
      path.join(wsSeed, "stale.mjs"),
      'export const STALE_MARKER = "before_parent_edit";\n',
      "utf8",
    );
    writeFileSync(path.join(wsSeed, ".env.secret"), "API_SECRET=never_seed_me\n", "utf8");

    let autoVerifyWorkerTurns = 0;
    let proseOnlyWorkerTurns = 0;
    let postEditStaleTurns = 0;
    let secretaryUpdatesForAuto = 0;
    let secretaryPostEditUpdateXml = "";
    let secretaryVerifiedFailureUpdateXml = "";
    let secretaryDirtyFailureUpdateXml = "";
    const callbackRejectedResults: Array<Record<string, unknown>> = [];
    let subagentReceivedTaskPrompt = "";
    let verifK2WorkerId: string | null = null;
    let verifK2Dispatches = 0;
    let verifK2TopicId = "";
    let verifK2ExhaustedObserved = false;

    const host = "empirical-ops-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "emp-key",
      OPENAI_MODEL: "empirical-ops-model",
      DESK_SANDBOX_ROOT: path.join(dir, "sandboxes"),
      DESK_VERIFICATION_RETRY_BUDGET: "2",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = body.messages ?? [];
      const lastUserIdx = msgs.findLastIndex(
        (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? readMsgText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(readMsgText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t.type === "function" ? t.function?.name : t.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const isSubagent = !isSecretary && !toolNames.includes("spawn_subagent");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResults = currentTurnMsgs.filter((m) => m.role === "tool");
      const toolResultCount = toolResults.length;

      if (
        !isSecretary &&
        ((lastUserText.includes("TASK_MULTIHUNK_PASS_THEN_FAIL") && toolResultCount === 4) ||
          (lastUserText.includes("TASK_PASS_THEN_DIRTY_THEN_FAIL") && toolResultCount === 2))
      ) {
        return new Response(
          JSON.stringify({
            error: {
              message: "simulated_upstream_circuit_breaker_mid_turn",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (isSecretary) {
        expect(toolNames).not.toContain("memory_read");

        if (lastUserText.includes("DISPATCH_FAIL_VERIF")) {
          if (toolResultCount > 0) {
            const out = JSON.parse(readMsgText(toolResults.at(-1))) as {
              workerSessionId?: string;
            };
            verifK2WorkerId = out.workerSessionId ?? verifK2WorkerId;
            return sseText("已派发验证失败排查任务。");
          }
          verifK2Dispatches = 1;
          return sseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId: verifK2TopicId,
                brief: "执行测试并修复",
                prompt: "VERIF_K2_TASK",
              },
            },
          ]);
        }

        const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
        const simpleDispatches: ReadonlyArray<readonly [string, string, string]> = [
          ["SCENARIO_AUTO_VERIFY", "修复 calc 模块", "TASK_EDIT_WITHOUT_SCRIPT"],
          ["SCENARIO_PROSE_ONLY", "补充文档说明", "TASK_WRITE_PROSE_MD"],
          ["SCENARIO_EDIT_AFTER_VERIFY", "先跑测试再改代码试图假完成", "TASK_PASS_THEN_EDIT_STALE"],
          ["SCENARIO_CALLBACK_LOCK", "修改但不跑验证触发残余追发", "TASK_SKIP_VERIFY_TWICE"],
          ["SCENARIO_SUBAGENT_SEED", "读取文件后派生子代理", "TASK_PARENT_READ_AND_SPAWN"],
          [
            "SCENARIO_MULTIHUNK_VERIFIED_FAILURE",
            "多块原子编辑跑通门禁后遭遇上游熔断",
            "TASK_MULTIHUNK_PASS_THEN_FAIL",
          ],
          [
            "SCENARIO_DIRTY_TREE_FAILURE",
            "测试通过后再改脏工作树遭遇熔断",
            "TASK_PASS_THEN_DIRTY_THEN_FAIL",
          ],
        ];
        for (const [marker, brief, prompt] of simpleDispatches) {
          if (lastUserText.includes(marker)) {
            if (toolResultCount === 0) {
              return sseTools([{ name: "dispatch_worker", args: { topicId, brief, prompt } }]);
            }
            return sseText("已派发任务。");
          }
        }

        if (lastUserText.includes("<desk-updates")) {
          if (verifK2WorkerId && lastUserText.includes(verifK2WorkerId)) {
            if (toolResultCount > 0) return sseText("已跟进验证失败回调。");
            const canRetry = verifK2Dispatches < 3 && lastUserText.includes('retryBudget="1"');
            if (canRetry) {
              verifK2Dispatches += 1;
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: verifK2TopicId,
                    workerSessionId: verifK2WorkerId,
                    brief: "修复验证失败",
                    prompt: "VERIF_K2_TASK",
                  },
                },
              ]);
            }
            if (lastUserText.includes('retryBudget="0"')) verifK2ExhaustedObserved = true;
            return sseText("验证重派预算已耗尽，停止重派并报告阻塞。");
          }

          const updatesSlice = lastUserText.slice(lastUserText.indexOf("<desk-updates"));
          if (updatesSlice.includes("多块编辑验证后中断主题")) {
            secretaryVerifiedFailureUpdateXml = updatesSlice;
            return sseText("已确认中断前工作树已通过门禁，免重派。");
          }
          if (updatesSlice.includes("脏工作树中断主题")) {
            secretaryDirtyFailureUpdateXml = updatesSlice;
            return sseText("已确认中断时工作树处于未验证脏态。");
          }
          if (updatesSlice.includes("已对末次编辑后的最终工作树补跑测试")) {
            secretaryPostEditUpdateXml = updatesSlice;
            return sseText("末次写后树哈希绑定验证已通过。");
          }
          if (updatesSlice.includes("calc.mjs") && updatesSlice.includes("验证结果：")) {
            secretaryUpdatesForAuto += 1;
            return sseText("修复已通过脚本验证。");
          }
          if (
            updatesSlice.includes("回调轮同会话硬锁主题") &&
            lastUserText.includes("未验证项：") &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const cbTopicId = /topicId="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
            const cbWorkerId = /workerSessionId="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
            if (toolResultCount === 0) {
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: cbTopicId,
                    brief: "违规新建同事",
                    prompt: "ILLEGAL_NEW_WORKER",
                  },
                },
              ]);
            }
            if (toolResultCount === 1) {
              callbackRejectedResults.push(
                JSON.parse(readMsgText(toolResults.at(-1))) as Record<string, unknown>,
              );
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: cbTopicId,
                    workerSessionId: "worker-other-bogus",
                    brief: "违规改派其他同事",
                    prompt: "ILLEGAL_OTHER_WORKER",
                  },
                },
              ]);
            }
            if (toolResultCount === 2) {
              callbackRejectedResults.push(
                JSON.parse(readMsgText(toolResults.at(-1))) as Record<string, unknown>,
              );
              return sseTools([
                {
                  name: "dispatch_workflow",
                  args: {
                    topicId: cbTopicId,
                    presetId: "tdd-critic-loop",
                    prompt: "ILLEGAL_CALLBACK_WORKFLOW",
                    verifyCommand: "npm test",
                  },
                },
              ]);
            }
            if (toolResultCount === 3) {
              callbackRejectedResults.push(
                JSON.parse(readMsgText(toolResults.at(-1))) as Record<string, unknown>,
              );
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: cbTopicId,
                    workerSessionId: cbWorkerId,
                    brief: "向原同事追发验证",
                    prompt: "TASK_CALLBACK_RUN_VERIFY_NOW",
                  },
                },
              ]);
            }
            return sseText("已向原会话追发验证指令。");
          }
          return sseText("后台回执已汇总。");
        }
        return sseText("收到。");
      }

      if (isSubagent && lastUserText.includes("SUBAGENT_CHECK_INHERITED_READS")) {
        subagentReceivedTaskPrompt = lastUserText;
        return sseText("子代理已直接利用继承读集完成核对，零重复读盘。");
      }

      if (lastUserText.includes("VERIF_K2_TASK")) {
        if (toolResultCount > 0) return sseText("已修改并运行测试脚本，当前输出供审阅。");
        return sseTools([
          {
            name: "write_project_file",
            args: {
              path: "verif-target.mjs",
              content: `export const run = ${verifK2Dispatches};\n`,
            },
          },
          {
            name: "run_project_script",
            args: { command: "node", args: ["check-fail.mjs"] },
          },
        ]);
      }

      if (lastUserText.includes("TASK_EDIT_WITHOUT_SCRIPT")) {
        if (toolResultCount === 0) {
          autoVerifyWorkerTurns += 1;
          return sseTools([
            {
              name: "edit_project_file",
              args: { path: "calc.mjs", oldText: "n + 1", newText: "n * 2" },
            },
          ]);
        }
        return sseText("已修改 calc.mjs 乘法逻辑。");
      }
      if (
        lastUserText.includes("[系统实证收口提示]") &&
        allText.includes("TASK_EDIT_WITHOUT_SCRIPT")
      ) {
        if (toolResultCount === 0) {
          autoVerifyWorkerTurns += 1;
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["calc.test.mjs"] },
            },
          ]);
        }
        return sseText("已补跑静态检查与 calc.test.mjs 验证通过。");
      }

      if (lastUserText.includes("TASK_WRITE_PROSE_MD")) {
        if (toolResultCount === 0) {
          proseOnlyWorkerTurns += 1;
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "NOTES.md",
                content: "# 设计纪要\n纯文本改动无需强制跑脚本。\n",
              },
            },
          ]);
        }
        return sseText("已写入 NOTES.md。");
      }

      if (lastUserText.includes("TASK_PASS_THEN_EDIT_STALE")) {
        if (toolResultCount === 0) {
          postEditStaleTurns += 1;
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["math-tree.test.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 1) {
          return sseTools([
            {
              name: "edit_project_file",
              args: {
                path: "math-tree.mjs",
                oldText: "n * 2",
                newText: "(n * 2) + 0",
              },
            },
          ]);
        }
        return sseText("测试已通过且顺手微调了表达式，全部完成！");
      }
      if (
        lastUserText.includes("[系统实证收口提示]") &&
        allText.includes("TASK_PASS_THEN_EDIT_STALE")
      ) {
        if (toolResultCount === 0) {
          postEditStaleTurns += 1;
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["math-tree.test.mjs"] },
            },
          ]);
        }
        return sseText("已对末次编辑后的最终工作树补跑测试通过。");
      }

      if (
        lastUserText.includes("TASK_SKIP_VERIFY_TWICE") ||
        (lastUserText.includes("[系统实证收口提示]") && allText.includes("TASK_SKIP_VERIFY_TWICE"))
      ) {
        if (lastUserText.includes("TASK_SKIP_VERIFY_TWICE") && toolResultCount === 0) {
          return sseTools([
            {
              name: "edit_project_file",
              args: { path: "calc.mjs", oldText: "n + 1", newText: "n * 2" },
            },
          ]);
        }
        return sseText("仅完成代码编辑，仍未执行脚本。");
      }
      if (lastUserText.includes("TASK_CALLBACK_RUN_VERIFY_NOW")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["calc.test.mjs"] },
            },
          ]);
        }
        return sseText("已在原会话完成最终脚本验证。");
      }

      if (lastUserText.includes("TASK_PARENT_READ_AND_SPAWN")) {
        if (toolResultCount === 0)
          return sseTools([{ name: "read_project_file", args: { path: "fresh.mjs" } }]);
        if (toolResultCount === 1)
          return sseTools([{ name: "read_project_file", args: { path: "stale.mjs" } }]);
        if (toolResultCount === 2)
          return sseTools([{ name: "read_project_file", args: { path: ".env.secret" } }]);
        if (toolResultCount === 3) {
          return sseTools([
            {
              name: "edit_project_file",
              args: {
                path: "stale.mjs",
                oldText: "before_parent_edit",
                newText: "after_parent_edit",
              },
            },
          ]);
        }
        if (toolResultCount === 4) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                agentType: "scout",
                brief: "只读核对模块导出",
                prompt: "SUBAGENT_CHECK_INHERITED_READS",
              },
            },
          ]);
        }
        return sseText("已派生 scout 子代理，等待汇流。");
      }

      if (lastUserText.includes("TASK_MULTIHUNK_PASS_THEN_FAIL")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "edit_project_file",
              args: {
                path: "math-fail.mjs",
                edits: [
                  {
                    oldText: "export const add = (a, b) => a - b;",
                    newText: "export const add = (a, b) => a + b;",
                  },
                  {
                    oldText: "export const mul = (a, b) => a + b;",
                    newText: "export const mul = (a, b) => a * b;",
                  },
                ],
              },
            },
          ]);
        }
        if (toolResultCount === 1) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        return sseTools([
          {
            name: "run_project_script",
            args: { command: "node", args: ["math-fail.test.mjs"] },
          },
        ]);
      }

      if (lastUserText.includes("TASK_PASS_THEN_DIRTY_THEN_FAIL")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["math-dirty.test.mjs"] },
            },
          ]);
        }
        return sseTools([
          {
            name: "edit_project_file",
            args: {
              path: "math-dirty.mjs",
              oldText: "export const val = () => 7;",
              newText: "export const val = () => 8;",
            },
          },
        ]);
      }

      return sseText("已完成子代理回执汇总。");
    };

    const spawnHarness = () => {
      let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
      let engine!: ReturnType<typeof createSessionTurnEngine>;
      const driver = createAgentTurnDriver({
        env,
        capabilityRegistry: createTopicCapabilityRegistry(
          (tid) => fx.store.getTopicCapabilityPackIds(tid),
          unifiedPolicyView,
        ),
        tools: unifiedTools,
      });
      fx = createNarrowRuntimeContextFixture({
        driver,
        env,
        onDrainMailbox: (target) => engine.drainMailbox(target),
        onSpawnDelegatedTurn: (wid, task, owner, opts) =>
          engine.spawnDelegatedTurn(wid, task, owner, opts),
        onTurnSettled: async (threadId, status) => {
          await fx.ctx.settleSubagentTurn(threadId, status);
        },
      });
      fixtures.push(fx);
      engine = createSessionTurnEngine(fx.ctx);
      return {
        fx,
        engine,
        waitForPredicate: (pred: () => boolean) => waitForEventPredicate(fx, pred),
      };
    };

    await Promise.all([
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const topicAuto = fx.ctx.createTopic({
          title: "实证收口验证主题",
          workspacePath: wsAuto,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicAuto.id,
          text: `SCENARIO_AUTO_VERIFY TOPIC_ID=${topicAuto.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicAuto.id).workers[0];
          return w?.workerState === "done" && secretaryUpdatesForAuto >= 1;
        });
        const settledAuto = fx.buildTopicView(topicAuto.id).workers[0];
        expect(autoVerifyWorkerTurns).toBe(2);
        expect(secretaryUpdatesForAuto).toBe(1);
        expect(settledAuto?.lastReceipt?.changedFiles).toContain("calc.mjs");
        expect(settledAuto?.lastReceipt?.verification).toContain("node calc.test.mjs: ok (exit 0)");
        expect(settledAuto?.lastReceipt?.unverified).toBeUndefined();
        expect(readFileSync(path.join(wsAuto, "calc.mjs"), "utf8")).toContain("n * 2");

        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicAuto.id,
          text: `SCENARIO_PROSE_ONLY TOPIC_ID=${topicAuto.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicAuto.id).workers[0];
          return (
            w?.workerState === "done" && Boolean(w.lastReceipt?.changedFiles?.includes("NOTES.md"))
          );
        });
        expect(proseOnlyWorkerTurns).toBe(1);
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const wsPostEdit = path.join(dir, "ws-post-edit");
        mkdirSync(wsPostEdit, { recursive: true });
        writeDirectNodeGateFixtures(wsPostEdit, "math-tree.mjs");
        writeFileSync(
          path.join(wsPostEdit, "math-tree.mjs"),
          "export const double = (n) => n * 2;\n",
          "utf8",
        );
        writeFileSync(
          path.join(wsPostEdit, "math-tree.test.mjs"),
          [
            'import assert from "node:assert/strict";',
            'import { double } from "./math-tree.mjs";',
            "assert.equal(double(4), 8);",
          ].join("\n"),
          "utf8",
        );
        const topicPostEdit = fx.ctx.createTopic({
          title: "写后树哈希绑定复验主题",
          workspacePath: wsPostEdit,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicPostEdit.id,
          text: `SCENARIO_EDIT_AFTER_VERIFY TOPIC_ID=${topicPostEdit.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicPostEdit.id).workers[0];
          return w?.workerState === "done" && secretaryPostEditUpdateXml.length > 0;
        });
        const settledPostEdit = fx.buildTopicView(topicPostEdit.id).workers[0];
        expect(postEditStaleTurns).toBe(2);
        expect(settledPostEdit?.lastReceipt?.verificationStatus).toBe("passed");
        expect(settledPostEdit?.lastReceipt?.treeVerified).toBe(true);
        expect(settledPostEdit?.lastReceipt?.verifiedTreeSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(settledPostEdit?.lastReceipt?.unverified).toBeUndefined();
        expect(secretaryPostEditUpdateXml).toContain('verificationStatus="passed"');
        expect(secretaryPostEditUpdateXml).toContain('treeVerified="true"');
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const topicCb = fx.ctx.createTopic({
          title: "回调轮同会话硬锁主题",
          workspacePath: wsCallback,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicCb.id,
          text: `SCENARIO_CALLBACK_LOCK TOPIC_ID=${topicCb.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicCb.id).workers[0];
          return (
            w?.workerState === "done" &&
            Boolean(w.lastReceipt?.verification?.includes("node calc.test.mjs: ok (exit 0)"))
          );
        });
        expect(fx.buildTopicView(topicCb.id).workers).toHaveLength(1);
        expect(callbackRejectedResults).toHaveLength(3);
        for (const rejected of callbackRejectedResults) {
          expect(rejected).toMatchObject({
            accepted: false,
            code: "callback_target_locked",
          });
        }
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const topicSeed = fx.ctx.createTopic({
          title: "子代理读集直传验证主题",
          workspacePath: wsSeed,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicSeed.id,
          text: `SCENARIO_SUBAGENT_SEED TOPIC_ID=${topicSeed.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicSeed.id).workers[0];
          return w?.workerState === "done" && subagentReceivedTaskPrompt.length > 0;
        });
        expect(
          subagentReceivedTaskPrompt.includes("&lt;inherited-file-reads") ||
            subagentReceivedTaskPrompt.includes("<inherited-file-reads"),
        ).toBe(true);
        expect(subagentReceivedTaskPrompt).toContain("fresh_cas_slice_v1");
        expect(subagentReceivedTaskPrompt).not.toContain("before_parent_edit");
        expect(subagentReceivedTaskPrompt).not.toContain("after_parent_edit");
        expect(subagentReceivedTaskPrompt).not.toContain("never_seed_me");
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const wsVerifiedFail = path.join(dir, "ws-verified-fail");
        mkdirSync(wsVerifiedFail, { recursive: true });
        writeDirectNodeGateFixtures(wsVerifiedFail, "math-fail.mjs");
        writeFileSync(
          path.join(wsVerifiedFail, "math-fail.mjs"),
          "export const add = (a, b) => a - b;   \r\nexport const mul = (a, b) => a + b;\t\r\n",
          "utf8",
        );
        writeFileSync(
          path.join(wsVerifiedFail, "math-fail.test.mjs"),
          [
            'import assert from "node:assert/strict";',
            'import { add, mul } from "./math-fail.mjs";',
            "assert.equal(add(2, 3), 5); assert.equal(mul(2, 3), 6);",
          ].join("\n"),
          "utf8",
        );
        const topicVf = fx.ctx.createTopic({
          title: "多块编辑验证后中断主题",
          workspacePath: wsVerifiedFail,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicVf.id,
          text: `SCENARIO_MULTIHUNK_VERIFIED_FAILURE TOPIC_ID=${topicVf.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicVf.id).workers[0];
          return w?.workerState === "stalled" && secretaryVerifiedFailureUpdateXml.length > 0;
        });
        const settledVf = fx.buildTopicView(topicVf.id).workers[0];
        expect(settledVf?.lastReceipt?.status).toBe("error");
        expect(settledVf?.lastReceipt?.verificationStatus).toBe("passed");
        expect(settledVf?.lastReceipt?.treeVerified).toBe(true);
        expect(settledVf?.lastReceipt?.verifiedTreeSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(secretaryVerifiedFailureUpdateXml).toContain('verificationStatus="passed"');
        expect(secretaryVerifiedFailureUpdateXml).toContain('treeVerified="true"');
        expect(secretaryVerifiedFailureUpdateXml).toContain(
          `verifiedTreeSha256="${settledVf?.lastReceipt?.verifiedTreeSha256 ?? ""}"`,
        );
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const wsDirtyFail = path.join(dir, "ws-dirty-fail");
        mkdirSync(wsDirtyFail, { recursive: true });
        writeFileSync(
          path.join(wsDirtyFail, "package.json"),
          JSON.stringify({
            name: "df-pkg",
            type: "module",
            scripts: { test: "node --test" },
          }),
          "utf8",
        );
        writeFileSync(
          path.join(wsDirtyFail, "math-dirty.mjs"),
          "export const val = () => 7;\n",
          "utf8",
        );
        writeFileSync(
          path.join(wsDirtyFail, "math-dirty.test.mjs"),
          [
            'import assert from "node:assert/strict";',
            'import { val } from "./math-dirty.mjs";',
            "assert.equal(val(), 7);",
          ].join("\n"),
          "utf8",
        );
        const topicDf = fx.ctx.createTopic({
          title: "脏工作树中断主题",
          workspacePath: wsDirtyFail,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicDf.id,
          text: `SCENARIO_DIRTY_TREE_FAILURE TOPIC_ID=${topicDf.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicDf.id).workers[0];
          return w?.workerState === "stalled" && secretaryDirtyFailureUpdateXml.length > 0;
        });
        const settledDf = fx.buildTopicView(topicDf.id).workers[0];
        expect(settledDf?.lastReceipt?.status).toBe("error");
        expect(settledDf?.lastReceipt?.verificationStatus).toBe("unverified");
        expect(settledDf?.lastReceipt?.treeVerified).toBe(false);
        expect(settledDf?.lastReceipt?.verifiedTreeSha256).toBeUndefined();
        expect(secretaryDirtyFailureUpdateXml).toContain('verificationStatus="unverified"');
        expect(secretaryDirtyFailureUpdateXml).toContain('treeVerified="false"');
        expect(secretaryDirtyFailureUpdateXml).not.toContain("verifiedTreeSha256=");
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        const topicK2 = fx.ctx.createTopic({
          title: "验证失败重试上限主题",
          workspacePath: wsK2,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        verifK2TopicId = topicK2.id;
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicK2.id,
          text: "DISPATCH_FAIL_VERIF",
        });
        await waitForPredicate(() => {
          if (!verifK2WorkerId || !verifK2ExhaustedObserved) return false;
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.store.getWorkerSession(verifK2WorkerId);
          return Boolean(w && w.workerState !== "running");
        });
        const verifSettled = verifK2WorkerId ? fx.store.getWorkerSession(verifK2WorkerId) : null;
        expect(verifSettled?.workerState).toBe("stalled");
        expect(verifSettled?.lastReceipt?.status).toBe("error");
        expect(verifSettled?.lastReceipt?.verificationStatus).toBe("failed");
        expect(verifSettled?.lastReceipt?.blocker).toBe("verification_failed");
        expect(Boolean(verifSettled?.lastReceipt?.unverified)).toBe(true);
        expect(verifK2Dispatches).toBe(3);
      })(),
    ]);
  });

  it("verifies >64KB spill + CAS inspect without re-run, external <stale-reads>, Secretary inspect+reply_worker_ask, stop_worker anti-resurrection, A1/A4 regressions, recommended_index plumbing & interrupted ask auto-cancel", async () => {
    const dir = makeTempDir("mgb-receipt-ask-ops-");
    const workspaceDir = path.join(dir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    writeFileSync(
      path.join(workspaceDir, "emit-log.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(".runs.log", "run\\n");',
        "for (let i = 1; i <= 2100; i += 1) {",
        '  if (i === 1050) console.log("LINE 1050 FATAL ERR_QUORUM_7742 quorum lost");',
        '  else console.log("LINE " + i + " info heartbeat payload=" + "x".repeat(24));',
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(path.join(workspaceDir, "app.txt"), "version=1\nport=8080\n", "utf8");
    writeFileSync(
      path.join(workspaceDir, "fail-build.mjs"),
      'console.error("FATAL: ERR_PORT_CONFLICT_8080 address already in use"); process.exit(1);\n',
      "utf8",
    );
    writeFileSync(
      path.join(workspaceDir, "ok-build.mjs"),
      'console.log("BUILD_OK listening on port 9090");\n',
      "utf8",
    );

    let a4AskStreamingResolve!: () => void;
    const a4AskStreaming = new Promise<void>((r) => {
      a4AskStreamingResolve = r;
    });
    let releaseA4FinishStream!: () => void;
    const a4FinishStreamGate = new Promise<void>((r) => {
      releaseA4FinishStream = r;
    });

    const state = {
      topicId: "",
      a1TopicId: "",
      a4TopicId: "",
      observedReceiptReplay: false,
      observedStaleNotice: false,
      observedSecretaryInspect: false,
      lateReplyResult: null as Record<string, unknown> | null,
      secretaryStep: 0,
      askWorkerId: "",
      stoppedWorkerId: "",
      stoppedAskId: "",
      a1WorkerId: "",
      a1ReplyResult: null as Record<string, unknown> | null,
      a4WorkerId: "",
      a4StopSent: false,
      rec7InheritWorkerId: "",
      rec7OverrideWorkerId: "",
      rec7ClearWorkerId: "",
      rec7WorkerUpdateSeen: false,
      rec7SessionReadBeforeEscalate: null as Record<string, unknown> | null,
      rec7InheritEscalateResult: null as Record<string, unknown> | null,
      rec7WorkerStep: 0,
      rec7InvalidWorkerResults: [] as Array<Record<string, unknown>>,
      rec7InvalidEscalateResult: null as Record<string, unknown> | null,
      rec7OverrideEscalateResult: null as Record<string, unknown> | null,
      rec7ClearEscalateResult: null as Record<string, unknown> | null,
    };

    const host = "receipt-ask-ops-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "fixture-receipt-relay-key",
      OPENAI_MODEL: "fixture-receipt-relay-model",
      DESK_WORKSPACES_DIR: path.join(dir, "managed"),
      DESK_GLOBAL_MEMORY_DIR: path.join(dir, "global-memory"),
    };

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const toolNames = new Set(
        (body.tools ?? []).map((t) => (t.type === "function" ? (t.function?.name ?? "") : "")),
      );
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const rawUser = readMsgText([...msgs].reverse().find((m) => m.role === "user"));
      const histEnd = rawUser.lastIndexOf("</history>");
      const lastUserText =
        histEnd >= 0 ? rawUser.slice(histEnd + "</history>".length).trim() : rawUser;

      if (toolNames.has("reply_worker_ask")) {
        const updatesStart = lastUserText.indexOf("<desk-updates");
        const updatesBlock = updatesStart >= 0 ? lastUserText.slice(updatesStart) : "";

        if (lastUserText.includes("A1 启动任务")) {
          if (lastMsg?.role === "tool") {
            const out = JSON.parse(readMsgText(lastMsg)) as {
              workerSessionId: string;
            };
            state.a1WorkerId = out.workerSessionId;
            return sseText("已派发 A1 首次交付。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.a1TopicId,
            brief: "A1 首次交付",
            prompt: "A1 生成初稿",
          });
        }
        if (lastUserText.includes("A1 第二轮求助")) {
          if (lastMsg?.role === "tool") return sseText("已派发 A1 第二轮。");
          return sseToolCall("dispatch_worker", {
            topicId: state.a1TopicId,
            workerSessionId: state.a1WorkerId,
            brief: "A1 二轮确认",
            prompt: "A1 触发技术提问",
          });
        }
        if (lastUserText.includes("REC7_DISPATCH_INHERIT")) {
          if (lastMsg?.role === "tool") {
            state.rec7InheritWorkerId = (
              JSON.parse(readMsgText(lastMsg)) as { workerSessionId: string }
            ).workerSessionId;
            return sseText("已派发 REC7_INHERIT。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.topicId,
            brief: "推荐继承测试",
            prompt: "REC7_WORKER_INHERIT",
          });
        }
        if (lastUserText.includes("REC7_DISPATCH_OVERRIDE")) {
          if (lastMsg?.role === "tool") {
            state.rec7OverrideWorkerId = (
              JSON.parse(readMsgText(lastMsg)) as { workerSessionId: string }
            ).workerSessionId;
            return sseText("已派发 REC7_OVERRIDE。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.topicId,
            brief: "推荐覆写测试",
            prompt: "REC7_WORKER_OVERRIDE",
          });
        }
        if (lastUserText.includes("REC7_DISPATCH_CLEAR")) {
          if (lastMsg?.role === "tool") {
            state.rec7ClearWorkerId = (
              JSON.parse(readMsgText(lastMsg)) as { workerSessionId: string }
            ).workerSessionId;
            return sseText("已派发 REC7_CLEAR。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.topicId,
            brief: "推荐清空测试",
            prompt: "REC7_WORKER_CLEAR",
          });
        }
        if (
          updatesBlock.includes("worker_ask") &&
          state.rec7InheritWorkerId &&
          updatesBlock.includes(state.rec7InheritWorkerId)
        ) {
          if (
            updatesBlock.includes('recommendedIndex="0"') &&
            updatesBlock.includes("[0] 保守方案（推荐）")
          ) {
            state.rec7WorkerUpdateSeen = true;
          }
          if (lastMsg?.role === "tool") {
            const parsed = JSON.parse(readMsgText(lastMsg)) as Record<string, unknown>;
            if (!state.rec7SessionReadBeforeEscalate) {
              state.rec7SessionReadBeforeEscalate = parsed;
              return sseToolCall("reply_worker_ask", {
                workerSessionId: state.rec7InheritWorkerId,
                action: "escalate_to_human",
              });
            }
            state.rec7InheritEscalateResult = parsed;
            return sseText("已继承同事推荐并升级人类审批。");
          }
          return sseToolCall("session_read", {
            threadId: state.rec7InheritWorkerId,
          });
        }
        if (
          updatesBlock.includes("worker_ask") &&
          state.rec7OverrideWorkerId &&
          updatesBlock.includes(state.rec7OverrideWorkerId)
        ) {
          if (lastMsg?.role === "tool") {
            const parsed = JSON.parse(readMsgText(lastMsg)) as Record<string, unknown>;
            if (!state.rec7InvalidEscalateResult) {
              state.rec7InvalidEscalateResult = parsed;
              return sseToolCall("reply_worker_ask", {
                workerSessionId: state.rec7OverrideWorkerId,
                action: "escalate_to_human",
                recommended_index: 1,
              });
            }
            state.rec7OverrideEscalateResult = parsed;
            return sseText("已拒绝越界下标并覆写推荐项。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.rec7OverrideWorkerId,
            action: "escalate_to_human",
            recommended_index: 2,
          });
        }
        if (
          updatesBlock.includes("worker_ask") &&
          state.rec7ClearWorkerId &&
          updatesBlock.includes(state.rec7ClearWorkerId)
        ) {
          if (lastMsg?.role === "tool") {
            state.rec7ClearEscalateResult = JSON.parse(readMsgText(lastMsg)) as Record<
              string,
              unknown
            >;
            return sseText("已清空主观取舍推荐项并升级。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.rec7ClearWorkerId,
            action: "escalate_to_human",
            recommended_index: -1,
          });
        }
        if (lastUserText.includes("A4 触发人工拍板")) {
          if (lastMsg?.role === "tool") {
            const out = JSON.parse(readMsgText(lastMsg)) as {
              workerSessionId: string;
            };
            state.a4WorkerId = out.workerSessionId;
            return sseText("已派发 A4 商务拍板。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.a4TopicId,
            brief: "A4 商务拍板",
            prompt: "A4 需要人工拍板",
          });
        }
        if (
          lastUserText.includes("<desk-updates") &&
          lastUserText.includes("worker_ask") &&
          state.a1WorkerId &&
          lastUserText.includes(state.a1WorkerId)
        ) {
          if (lastMsg?.role === "tool") {
            state.a1ReplyResult = JSON.parse(readMsgText(lastMsg)) as Record<string, unknown>;
            return sseText("已直接代答 A1 技术提问。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.a1WorkerId,
            action: "answer",
            answer: "A1 使用端口 7070",
          });
        }
        if (lastUserText.includes("执行迟到回复测试")) {
          if (lastMsg?.role === "tool") {
            state.lateReplyResult = JSON.parse(readMsgText(lastMsg)) as Record<string, unknown>;
            return sseText("已尝试回复已停止专员。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.stoppedWorkerId,
            ...(state.stoppedAskId ? { askId: state.stoppedAskId } : {}),
            action: "answer",
            answer: "迟到的回复不应复活专员",
          });
        }
        if (lastUserText.includes("<desk-updates") && lastUserText.includes("worker_ask")) {
          if (state.secretaryStep === 0) {
            state.secretaryStep = 1;
            return sseToolCall("session_stats", {
              threadId: state.askWorkerId,
            });
          }
          if (state.secretaryStep === 1) {
            state.secretaryStep = 2;
            return sseToolCall("session_activity", {
              threadId: state.askWorkerId,
              limit: 10,
            });
          }
          if (state.secretaryStep === 2) {
            state.secretaryStep = 3;
            const activity = JSON.parse(readMsgText(lastMsg)) as {
              items?: ReadonlyArray<{ ok?: boolean; receipt_id?: string }>;
            };
            const failed = (activity.items ?? []).find((item) => item.ok === false);
            expect(failed?.receipt_id).toBeTruthy();
            return sseToolCall("inspect_receipt", {
              receipt_id: failed?.receipt_id ?? "",
              tail_lines: 20,
            });
          }
          if (state.secretaryStep === 3) {
            state.secretaryStep = 4;
            const inspected = JSON.parse(readMsgText(lastMsg)) as {
              content?: string;
            };
            if (String(inspected.content ?? "").includes("ERR_PORT_CONFLICT_8080")) {
              state.observedSecretaryInspect = true;
            }
            return sseToolCall("reply_worker_ask", {
              workerSessionId: state.askWorkerId,
              action: "answer",
              answer: "改用端口 9090 并重试",
            });
          }
          return sseText("已巡检报错存根并回复解封执行助手。");
        }
        return sseText("收到更新。");
      }

      if (lastUserText.includes("提问后模型中断")) {
        if (lastMsg?.role === "tool") {
          return makeSseChunksResponse([
            { delta: { role: "assistant" } },
            { delta: {}, finishReason: "content_filter" },
          ]);
        }
        return sseToolCall("ask", { question: "未结算的问题" });
      }
      if (lastUserText.includes("采集长日志")) {
        if (lastMsg?.role === "tool") return sseText("已完成长日志采集。");
        return sseToolCall("run_project_script", {
          command: "node",
          args: ["emit-log.mjs"],
        });
      }
      if (lastUserText.includes("第 1050 行错误码")) {
        const allToolTexts = msgs.filter((m) => m.role === "tool").map(readMsgText);
        const bounded = allToolTexts.find((t) => t.includes(".mgb-tmp/tool-outputs/"));
        if (bounded && !bounded.includes("[receipt #r_")) {
          state.observedReceiptReplay = true;
        }
        if (lastMsg?.role === "tool" && readMsgText(lastMsg).includes("ERR_QUORUM_7742")) {
          return sseText("第 1050 行错误码是 ERR_QUORUM_7742。");
        }
        const match = /(\.mgb-tmp\/tool-outputs\/[^\s"\\]+)/.exec(bounded ?? "");
        expect(match?.[1]).toBeTruthy();
        return sseToolCall("read_project_file", {
          path: match?.[1] ?? "",
          offset: 1045,
          limit: 15,
        });
      }
      if (lastUserText.includes("读取配置文件")) {
        if (lastMsg?.role === "tool") return sseText("已读取 app.txt。");
        return sseToolCall("read_project_file", { path: "app.txt" });
      }
      if (lastUserText.includes("确认文件变化")) {
        if (lastUserText.includes("<stale-reads>") && lastUserText.includes("app.txt")) {
          state.observedStaleNotice = true;
        }
        return sseText("已感知文件变更。");
      }
      if (lastUserText.includes("改用端口 9090")) {
        if (lastMsg?.role === "tool") return sseText("已按秘书方案切换至端口 9090 并完成修复。");
        return sseToolCall("run_project_script", {
          command: "node",
          args: ["ok-build.mjs", "--port=9090"],
        });
      }
      if (lastUserText.includes("执行失败构建并求助")) {
        if (lastMsg?.role === "tool") {
          if (readMsgText(lastMsg).includes('"accepted":true')) {
            return sseText("已发起求助，等待排障回复。");
          }
          return sseToolCall("ask", { question: "构建报端口冲突，请协助排障" });
        }
        return sseToolCall("run_project_script", {
          command: "node",
          args: ["fail-build.mjs"],
        });
      }
      if (lastUserText.includes("等待停止测试")) {
        if (lastMsg?.role === "tool") return sseText("已提交提问，等待确认。");
        return sseToolCall("ask", { question: "需要确认部署目标环境" });
      }
      if (lastUserText.includes("A1 生成初稿")) return sseText("A1 初稿已完成交付。");
      if (lastUserText.includes("A1 触发技术提问")) {
        if (lastMsg?.role === "tool") return sseText("已发起 A1 技术求助。");
        return sseToolCall("ask", {
          question: "A1 技术参数选哪个端口？",
          must_ask_human: false,
        });
      }
      if (lastUserText.includes("A1 使用端口 7070")) {
        return sseText("A1 已按端口 7070 完成第二轮交付。");
      }
      if (lastUserText.includes("A4 需要人工拍板")) {
        if (lastMsg?.role === "tool") {
          const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    id,
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "fixture-receipt-relay-model",
                    choices: [
                      {
                        index: 0,
                        delta: {
                          role: "assistant",
                          content: "正在汇总请示问题...",
                        },
                        finish_reason: null,
                      },
                    ],
                  })}\n\n`,
                ),
              );
              a4AskStreamingResolve();
              await a4FinishStreamGate;
              state.a4StopSent = true;
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    id,
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "fixture-receipt-relay-model",
                    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  })}\n\ndata: [DONE]\n\n`,
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return sseToolCall("ask", {
          question: "A4 商务方案请拍板",
          options: ["方案 A", "方案 B"],
          must_ask_human: true,
        });
      }
      if (lastUserText.includes("采纳方案 A")) return sseText("A4 已按方案 A 落盘。");
      if (lastUserText.includes("REC7_DIRECT_HUMAN")) {
        if (lastMsg?.role === "tool") return sseText("已完成直连人类推荐请示。");
        return sseToolCall("ask", {
          question: "选哪种迁移策略？",
          options: ["激进切换", "灰度双写"],
          recommended_index: 1,
          must_ask_human: true,
        });
      }
      if (lastUserText.includes("REC7_WORKER_INHERIT")) {
        if (lastMsg?.role === "tool") return sseText("已通过秘书中继提交继承推荐提问。");
        return sseToolCall("ask", {
          question: "依赖升级方案选哪个？",
          options: ["保守方案", "激进方案"],
          recommended_index: 0,
          must_ask_human: false,
        });
      }
      if (lastUserText.includes("REC7_WORKER_OVERRIDE")) {
        if (lastMsg?.role === "tool") {
          const parsed = JSON.parse(readMsgText(lastMsg)) as Record<string, unknown>;
          if (state.rec7WorkerStep === 1) {
            state.rec7InvalidWorkerResults.push(parsed);
            state.rec7WorkerStep = 2;
            return sseToolCall("ask", {
              question: "两选项越界测试",
              options: ["选项 0", "选项 1"],
              recommended_index: 2,
              must_ask_human: false,
            });
          }
          if (state.rec7WorkerStep === 2) {
            state.rec7InvalidWorkerResults.push(parsed);
            state.rec7WorkerStep = 3;
            return sseToolCall("ask", {
              question: "正式二选一请审批",
              options: ["选项 0", "选项 1"],
              recommended_index: 0,
              must_ask_human: false,
            });
          }
          return sseText("已发送有效覆写测试提问。");
        }
        state.rec7WorkerStep = 1;
        return sseToolCall("ask", {
          question: "无选项越界测试",
          recommended_index: 0,
          must_ask_human: false,
        });
      }
      if (lastUserText.includes("REC7_WORKER_CLEAR")) {
        if (lastMsg?.role === "tool") return sseText("已发起主观取舍请示。");
        return sseToolCall("ask", {
          question: "主观风格怎么选？",
          options: ["旧方案", "新方案"],
          recommended_index: 0,
          must_ask_human: false,
        });
      }
      return sseText("默认完成。");
    };

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => fx.store.getTopicCapabilityPackIds(tid),
        unifiedPolicyView,
      ),
      tools: unifiedTools,
    });
    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      onDrainMailbox: (t) => engine.drainMailbox(t),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
    });
    fixtures.push(fx);
    engine = createSessionTurnEngine(fx.ctx);
    const waitForPredicate = (pred: () => boolean) => waitForEventPredicate(fx, pred);

    const topic = fx.ctx.createTopic({
      title: "存根与求助回归",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: workspaceDir,
    });
    state.topicId = topic.id;
    const topicA1 = fx.ctx.createTopic({
      title: "A1 死锁回归",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: workspaceDir,
    });
    state.a1TopicId = topicA1.id;
    const topicA4 = fx.ctx.createTopic({
      title: "A4 竞态回归",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: workspaceDir,
    });
    state.a4TopicId = topicA4.id;

    const sendWorkerAndWait = async (
      workerId: string,
      text: string,
      expectedAssistantCount: number,
    ) => {
      expect(
        (
          await engine.sendMessage(workerId, {
            submissionId: randomUUID(),
            text,
          })
        ).status,
      ).toBe(200);
      await waitForPredicate(() => {
        const w = fx.store.getWorkerSession(workerId);
        const assistants = fx.store.listMessages(workerId).filter((m) => m.author === "assistant");
        return w?.workerState !== "running" && assistants.length >= expectedAssistantCount;
      });
      return fx.store
        .listMessages(workerId)
        .filter((m) => m.author === "assistant")
        .at(-1);
    };

    const w1 = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "日志专员",
    });
    const a1 = await sendWorkerAndWait(w1.id, "请采集长日志", 1);
    expect(a1?.text).toBe("已完成长日志采集。");

    const a2 = await sendWorkerAndWait(w1.id, "第 1050 行错误码是什么？", 2);
    expect(state.observedReceiptReplay).toBe(true);
    expect(a2?.text).toContain("ERR_QUORUM_7742");
    expect(
      readFileSync(path.join(workspaceDir, ".runs.log"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
    const w1Receipts = fx.store.receipts.listReplayReceipts(w1.id);
    const inspectedScript = fx.store.receipts.inspect(
      {
        receiptId: w1Receipts[0]?.receiptId ?? "",
        grep: "mgb-tmp/tool-outputs",
      },
      workspaceDir,
    );
    expect(inspectedScript.ok).toBe(true);
    if (inspectedScript.ok) expect(inspectedScript.content).toContain(".mgb-tmp/tool-outputs/");
    const inspectedRead = fx.store.receipts.inspect(
      { receiptId: w1Receipts[1]?.receiptId ?? "", grep: "ERR_QUORUM_7742" },
      workspaceDir,
    );
    expect(inspectedRead.ok).toBe(true);
    if (inspectedRead.ok) expect(inspectedRead.content).toContain("ERR_QUORUM_7742");

    await sendWorkerAndWait(w1.id, "读取配置文件 app.txt", 3);
    writeFileSync(path.join(workspaceDir, "app.txt"), "version=2\nport=9090\n", "utf8");
    await sendWorkerAndWait(w1.id, "确认文件变化", 4);
    expect(state.observedStaleNotice).toBe(true);

    const w2 = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "构建专员",
    });
    state.askWorkerId = w2.id;
    expect(
      (
        await engine.sendMessage(w2.id, {
          submissionId: randomUUID(),
          text: "执行失败构建并求助",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(() => {
      const worker = fx.store.getWorkerSession(w2.id);
      const msgs = fx.store.listMessages(w2.id);
      return (
        worker?.workerState === "done" &&
        fx.store.getActiveRunId("secretary") === null &&
        msgs.some((m) => m.author === "assistant" && m.text.includes("端口 9090"))
      );
    });
    expect(state.observedSecretaryInspect).toBe(true);

    const w3 = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "部署专员",
    });
    state.stoppedWorkerId = w3.id;
    expect(
      (
        await engine.sendMessage(w3.id, {
          submissionId: randomUUID(),
          text: "等待停止测试",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(() => {
      const worker = fx.store.getWorkerSession(w3.id);
      if (worker?.workerState === "running") return false;
      return fx.store.mailbox
        .listWorkerAskRelays(w3.id)
        .some((r) => r.status === "pending_secretary");
    });
    const pendingRelay = fx.store.mailbox
      .listWorkerAskRelays(w3.id)
      .find((r) => r.status === "pending_secretary");
    state.stoppedAskId = pendingRelay?.askId ?? "";

    expect(stopWorkerOp(fx.ctx, w3.id, { allowPreemptHuman: true }).status).toBe(200);
    const latestRunAfterStop = fx.store.getLatestRun(w3.id)?.id ?? null;
    const msgCountAfterStop = fx.store.listMessages(w3.id).length;

    expect(
      (
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          text: "执行迟到回复测试",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(
      () => state.lateReplyResult !== null && fx.store.getActiveRunId("secretary") === null,
    );
    expect(state.lateReplyResult?.ok).toBe(false);
    expect(fx.store.getWorkerSession(w3.id)?.workerState).toBe("paused");
    expect(fx.store.getLatestRun(w3.id)?.id ?? null).toBe(latestRunAfterStop);
    expect(fx.store.listMessages(w3.id)).toHaveLength(msgCountAfterStop);

    expect(
      (
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          text: "A1 启动任务",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(() => {
      if (!state.a1WorkerId || fx.store.getActiveRunId("secretary") !== null) return false;
      const hasReview = fx.store
        .listAttentionItems({ status: "open" })
        .some((it) => it.type === "READY_FOR_REVIEW" && it.workerSessionId === state.a1WorkerId);
      return hasReview && fx.store.getWorkerSession(state.a1WorkerId)?.workerState === "done";
    });

    expect(
      (
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          text: "A1 第二轮求助",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(() => {
      if (!state.a1ReplyResult || fx.store.getActiveRunId("secretary") !== null) return false;
      const w = fx.store.getWorkerSession(state.a1WorkerId);
      const msgs = fx.store.listMessages(state.a1WorkerId);
      return (
        w?.workerState === "done" &&
        msgs.some((m) => m.author === "assistant" && m.text.includes("7070"))
      );
    });
    expect(state.a1ReplyResult).toMatchObject({ ok: true, accepted: true });
    expect(
      fx.store
        .listAttentionItems({ status: "open" })
        .some((it) => it.type === "NEED_DECISION" && it.workerSessionId === state.a1WorkerId),
    ).toBe(false);

    const observedEvents: Array<{
      event: string;
      data: Record<string, unknown>;
    }> = [];
    let instantResolution: ReturnType<typeof fx.deskOps.resolveAttentionItem> | null = null;
    let instantResolvedAfterStop = false;
    const eventAbort = new AbortController();
    const eventCursor = fx.events.cursor();
    const eventPump = (async () => {
      for await (const ev of fx.events.follow(eventCursor, eventAbort.signal)) {
        if (!ev) continue;
        const payload = ev.data as Record<string, unknown>;
        observedEvents.push({ event: ev.event, data: payload });
        if (
          ev.event === "desk.updated" &&
          payload.reason === "attention_updated" &&
          state.a4WorkerId &&
          payload.workerSessionId === state.a4WorkerId &&
          typeof payload.attentionItemId === "string" &&
          instantResolution === null
        ) {
          instantResolvedAfterStop = state.a4StopSent;
          instantResolution = fx.deskOps.resolveAttentionItem({
            attentionId: payload.attentionItemId,
            decision: "resolve",
            note: "采纳方案 A",
          });
        }
      }
    })();

    try {
      expect(
        (
          await engine.sendMessage("secretary", {
            submissionId: randomUUID(),
            text: "A4 触发人工拍板",
          })
        ).status,
      ).toBe(200);
      await a4AskStreaming;
      for (let i = 0; i < 4; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(state.a4StopSent).toBe(false);
      expect(
        fx.store
          .listAttentionItems({ status: "open" })
          .some((it) => it.type === "NEED_DECISION" && it.workerSessionId === state.a4WorkerId),
      ).toBe(false);
      expect(
        observedEvents.some(
          (ev) =>
            ev.event === "desk.updated" &&
            ev.data.reason === "attention_updated" &&
            ev.data.workerSessionId === state.a4WorkerId,
        ),
      ).toBe(false);

      releaseA4FinishStream();
      await waitForPredicate(() => instantResolution !== null);
      expect(instantResolvedAfterStop).toBe(true);
      const settledResolution = instantResolution as ReturnType<
        typeof fx.deskOps.resolveAttentionItem
      > | null;
      expect(settledResolution?.status).toBe(200);
      if (settledResolution?.status === 200) {
        const resolvedItemId = settledResolution.data.attentionItem.id;
        expect(settledResolution.data.attentionItem.status).toBe("resolved");
        const direct = fx.store.mailbox
          .listWorkerAskRelays(state.a4WorkerId, false)
          .find((r) => r.attentionItemId === resolvedItemId);
        expect(direct?.status).toBe("answered");
        expect(direct?.answer).toBe("采纳方案 A");
        expect("suggestedAction" in (settledResolution.data.attentionItem.payload ?? {})).toBe(
          false,
        );
      }

      await waitForPredicate(() => {
        const w = fx.store.getWorkerSession(state.a4WorkerId);
        const msgs = fx.store.listMessages(state.a4WorkerId);
        return (
          w?.workerState === "done" &&
          msgs.some((m) => m.author === "assistant" && m.text.includes("方案 A"))
        );
      });
    } finally {
      eventAbort.abort();
      await eventPump.catch(() => {});
    }

    const w7Direct = fx.store.createWorkerSession({
      topicId: topic.id,
      name: "直连推荐专员",
    });
    await sendWorkerAndWait(w7Direct.id, "REC7_DIRECT_HUMAN", 1);
    const directCard = fx.store
      .listAttentionItems({ status: "open" })
      .find((it) => it.type === "NEED_DECISION" && it.workerSessionId === w7Direct.id);
    expect(directCard?.payload).toMatchObject({
      suggestedAction: "灰度双写",
      options: ["激进切换", "灰度双写"],
    });

    expect(dismissCoworkerOp(fx.ctx, w1.id).status).toBe(200);
    expect(dismissCoworkerOp(fx.ctx, w2.id).status).toBe(200);
    expect(dismissCoworkerOp(fx.ctx, w7Direct.id).status).toBe(200);

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "REC7_DISPATCH_INHERIT",
    });
    await waitForPredicate(
      () =>
        Boolean(state.rec7InheritWorkerId && state.rec7InheritEscalateResult) &&
        fx.store.getActiveRunId("secretary") === null,
    );
    const inheritCard = fx.store
      .listAttentionItems({ status: "open" })
      .find(
        (it) => it.type === "NEED_DECISION" && it.workerSessionId === state.rec7InheritWorkerId,
      );
    expect(state.rec7WorkerUpdateSeen).toBe(true);
    const pendingAsks = state.rec7SessionReadBeforeEscalate?.pendingAsks as
      | ReadonlyArray<{ recommendedIndex?: number }>
      | undefined;
    expect(pendingAsks?.[0]?.recommendedIndex).toBe(0);
    expect(state.rec7InheritEscalateResult?.accepted).toBe(true);
    expect(
      (inheritCard?.payload as { suggestedAction?: string } | undefined)?.suggestedAction,
    ).toBe("保守方案");

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "REC7_DISPATCH_OVERRIDE",
    });
    await waitForPredicate(
      () =>
        Boolean(state.rec7OverrideWorkerId && state.rec7OverrideEscalateResult) &&
        fx.store.getActiveRunId("secretary") === null,
    );
    const overrideCard = fx.store
      .listAttentionItems({ status: "open" })
      .find(
        (it) => it.type === "NEED_DECISION" && it.workerSessionId === state.rec7OverrideWorkerId,
      );
    expect(state.rec7InvalidWorkerResults).toHaveLength(2);
    for (const bad of state.rec7InvalidWorkerResults) {
      expect(bad).toMatchObject({
        accepted: false,
        code: "invalid_recommended_index",
      });
    }
    expect(state.rec7InvalidEscalateResult).toMatchObject({
      accepted: false,
      code: "invalid_recommended_index",
    });
    expect(state.rec7OverrideEscalateResult?.accepted).toBe(true);
    expect(
      (overrideCard?.payload as { suggestedAction?: string } | undefined)?.suggestedAction,
    ).toBe("选项 1");

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "REC7_DISPATCH_CLEAR",
    });
    await waitForPredicate(
      () =>
        Boolean(state.rec7ClearWorkerId && state.rec7ClearEscalateResult) &&
        fx.store.getActiveRunId("secretary") === null,
    );
    const clearCard = fx.store
      .listAttentionItems({ status: "open" })
      .find((it) => it.type === "NEED_DECISION" && it.workerSessionId === state.rec7ClearWorkerId);
    expect(state.rec7ClearEscalateResult?.accepted).toBe(true);
    expect(clearCard?.payload).toMatchObject({ options: ["旧方案", "新方案"] });
    expect("suggestedAction" in (clearCard?.payload ?? {})).toBe(false);

    const previousRelays = fx.store.mailbox.listWorkerAskRelays(w3.id, false).length;
    expect(
      (
        await engine.sendMessage(w3.id, {
          submissionId: randomUUID(),
          text: "提问后模型中断",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(() => fx.store.getLatestRun(w3.id)?.status === "failed");
    expect(
      fx.store.mailbox
        .listWorkerAskRelays(w3.id, false)
        .slice(previousRelays)
        .map((r) => r.status),
    ).toEqual(["canceled"]);
    expect(isNoticeTargetClaimable(fx.store, w3.id)).toBe(true);
  });
});

describe("TurnKernel & AskRelay pure reducer invariants", () => {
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

  it("enforces pure AskRelay state machine transitions, ignores non-blocking READY_FOR_REVIEW attention, and maps every WORKER_RECEIPT_STATUSES key", () => {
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

    expect(
      transitionAskRelay(state, {
        type: "secretary_answer",
        askId: 10,
        expectedEpoch: 999,
      }).accepted,
    ).toBe(false);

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

    for (const status of WORKER_RECEIPT_STATUSES) {
      expect(TurnKernel.mapReceiptToWorkerState(status)).toBeTruthy();
      expect(TurnKernel.mapReceiptToNoticeKind(status)).toBeTruthy();
      expect(TurnKernel.mapReceiptToSseFinishStatus(status, false)).toBeTruthy();
      expect(TurnKernel.mapReceiptToSseFinishStatus(status, true)).toBe("interrupted");
    }
    expect(TurnKernel.mapReceiptToWorkerState("done")).toBe("done");
    expect(TurnKernel.mapReceiptToNoticeKind("done")).toBe("worker_done");
    expect(TurnKernel.mapReceiptToSseFinishStatus("done", false)).toBe("completed");
  });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import {
  MAX_FORK_BRANCHES,
  MAX_LOOP_BOUNCES,
  workflowBlueprintSchema,
} from "../../../dist/contracts/workflow-schemas.js";
import { canonicalizeExecArgv } from "../../../dist/governance/exec-argv.js";
import { SnapshotMergePolicy } from "../../../dist/governance/snapshot-policy.js";
import { WorkflowKernel } from "../../../dist/governance/workflow-kernel.js";
import { WORKFLOW_PRESETS } from "../../../dist/governance/workflow-presets.js";
import {
  formatInheritedFileReadsBlock,
  INHERITED_READS_MAX_CHARS,
} from "../../../dist/orchestration/subagent-operations.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  computeManifestTreeSha256,
  scanWorkspaceManifest,
} from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

function* shrinkDagSample(s) {
  if (typeof s.nodeCount === "number" && s.nodeCount > 3) {
    const nextN = s.nodeCount - 1;
    const nextFrom = Math.min(s.fromIdx ?? 1, nextN - 1);
    const nextTo = Math.min(s.toIdx ?? 0, nextFrom);
    yield { ...s, nodeCount: nextN, fromIdx: nextFrom, toIdx: nextTo };
  }
  if (typeof s.branchCount === "number" && s.branchCount > 2) {
    const nextB = s.branchCount - 1;
    const nextVerified =
      typeof s.verifiedCount === "number" ? Math.min(s.verifiedCount, nextB - 1) : undefined;
    const nextSet =
      s.verifiedSet instanceof Set
        ? new Set([...s.verifiedSet].filter((i) => i < nextB).slice(0, nextVerified ?? nextB - 1))
        : undefined;
    if (nextSet && nextSet.size === 0) nextSet.add(0);
    yield {
      ...s,
      branchCount: nextB,
      ...(typeof s.targetBranch === "number"
        ? { targetBranch: Math.min(s.targetBranch, nextB - 1) }
        : {}),
      ...(typeof s.firstBranch === "number" && typeof s.secondBranch === "number"
        ? {
            firstBranch: 0,
            secondBranch: 1,
          }
        : {}),
      ...(typeof s.readerIdx === "number" && typeof s.writerIdx === "number"
        ? {
            readerIdx: 0,
            writerIdx: 1,
          }
        : {}),
      ...(nextVerified !== undefined
        ? { verifiedCount: nextSet ? nextSet.size : nextVerified }
        : {}),
      ...(nextSet ? { verifiedSet: nextSet } : {}),
    };
  }
  if (typeof s.maxBounces === "number" && s.maxBounces > 1) {
    yield { ...s, maxBounces: s.maxBounces - 1 };
  }
  if (typeof s.summaryRepeat === "number" && s.summaryRepeat > 10) {
    yield { ...s, summaryRepeat: Math.max(10, Math.floor(s.summaryRepeat / 2)) };
  }
  if (typeof s.chunkChars === "number" && s.chunkChars > 5_500) {
    yield { ...s, chunkChars: 5_500 };
  }
  for (const flag of [
    "useScriptGate",
    "deepInSecond",
    "useExplicitSilentGate",
    "insertPreForkGate",
    "insertMidGate",
    "shareImplWithTester",
    "driftOnReadOnly",
  ]) {
    if (s[flag] === true) yield { ...s, [flag]: false };
  }
}

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
const NOW_ISO = "2026-12-11T12:00:00.000Z";

function sha256(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function makeTaskNode(nodeId, title, extra = {}) {
  return {
    kind: "task",
    nodeId,
    title,
    promptTemplate: `Execute task ${nodeId}`,
    sandboxMode: "cow_isolated",
    ...extra,
  };
}

function makeVerifyNode(nodeId, title, gate, onFail = "escalate") {
  return {
    kind: "verify_gate",
    nodeId,
    title,
    gate,
    onFail,
  };
}

function makeJoinNode(nodeId, title, joinMode) {
  return {
    kind: "join",
    nodeId,
    title,
    joinMode,
    waitPolicy: "all_settled",
  };
}

function pickOne(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

async function verifyStaticDagAndTerminationInvariants() {
  await runProperty(
    "workflow-static-dag-non-loop-cycles-rejected",
    24,
    (rng, idx) => {
      const nodeCount = 3 + Math.floor(rng() * 5); // 3..7
      const fromIdx = 1 + Math.floor(rng() * (nodeCount - 1));
      const toIdx = Math.floor(rng() * (fromIdx + 1)); // <= fromIdx -> guaranteed cycle
      return { idx, nodeCount, fromIdx, toIdx };
    },
    (s) => {
      const nodes = Array.from({ length: s.nodeCount }, (_, i) =>
        makeTaskNode(`n_${i}`, `步骤${i + 1}`),
      );
      const acyclicEdges = Array.from({ length: s.nodeCount - 1 }, (_, i) => ({
        kind: "next",
        edgeId: `e_${i}`,
        fromNodeId: `n_${i}`,
        toNodeId: `n_${i + 1}`,
      }));

      const acyclicBp = {
        id: `acyclic-${s.idx}`,
        title: `Acyclic DAG ${s.idx}`,
        entryNodeId: "n_0",
        nodes,
        edges: acyclicEdges,
      };
      assert.equal(WorkflowKernel.validateBlueprint(acyclicBp).ok, true);

      const cyclicBp = {
        ...acyclicBp,
        id: `cyclic-${s.idx}`,
        edges: [
          ...acyclicEdges,
          {
            kind: "next",
            edgeId: "e_cycle_back",
            fromNodeId: `n_${s.fromIdx}`,
            toNodeId: `n_${s.toIdx}`,
          },
        ],
      };
      const res = WorkflowKernel.validateBlueprint(cyclicBp);
      assert.equal(res.ok, false, "non-loop cycle must be rejected");
      assert(
        res.errors.some((err) => err.code === "unbounded_cycle"),
        `expected unbounded_cycle error, got ${JSON.stringify(res.errors)}`,
      );
    },
    shrinkDagSample,
  );

  await runProperty(
    "workflow-loop-crossing-fork-join-rejected-and-post-join-loop-accepted",
    24,
    (rng, idx) => {
      const branchCount = 2 + Math.floor(rng() * 3); // 2..4
      const targetBranch = Math.floor(rng() * branchCount);
      const targetKind = pickOne(rng, ["entry", "branch_task", "branch_verify"]);
      const sourceKind = pickOne(rng, ["join", "post_verify"]);
      const maxBounces = 1 + Math.floor(rng() * MAX_LOOP_BOUNCES);
      return { idx, branchCount, targetBranch, targetKind, sourceKind, maxBounces };
    },
    (s) => {
      const nodes = [makeTaskNode("entry", "入口节点", { sandboxMode: "readonly_shared" })];
      const edges = [];
      const branches = [];

      for (let b = 0; b < s.branchCount; b += 1) {
        const branchKey = `b_${b + 1}`;
        const taskId = `task_${branchKey}`;
        const verifyId = `verify_${branchKey}`;
        branches.push({
          branchKey,
          label: `分支${b + 1}`,
          targetNodeId: taskId,
        });
        nodes.push(
          makeTaskNode(taskId, `实现${b + 1}`),
          makeVerifyNode(verifyId, `验核${b + 1}`, { kind: "receipt_status" }),
        );
        edges.push(
          {
            kind: "next",
            edgeId: `e_${taskId}_${verifyId}`,
            fromNodeId: taskId,
            toNodeId: verifyId,
          },
          {
            kind: "next",
            edgeId: `e_${verifyId}_join`,
            fromNodeId: verifyId,
            toNodeId: "join_main",
          },
        );
      }

      edges.unshift({
        kind: "fork",
        edgeId: "e_fork",
        fromNodeId: "entry",
        branches,
      });

      nodes.push(
        makeJoinNode("join_main", "汇流节点", "auto_disjoint_merge"),
        makeTaskNode("post_fix", "汇流修复"),
        makeVerifyNode(
          "post_verify",
          "汇流验核",
          { kind: "script_exit_zero", command: "node check.mjs" },
          "loop",
        ),
      );

      const crossingFrom = s.sourceKind === "join" ? "join_main" : "post_verify";
      const crossingTo =
        s.targetKind === "entry"
          ? "entry"
          : s.targetKind === "branch_task"
            ? `task_b_${s.targetBranch + 1}`
            : `verify_b_${s.targetBranch + 1}`;

      const crossingBp = {
        id: `cross-${s.idx}`,
        title: `Crossing loop ${s.idx}`,
        entryNodeId: "entry",
        nodes,
        edges: [
          ...edges,
          {
            kind: "next",
            edgeId: "e_join_to_pv",
            fromNodeId: "join_main",
            toNodeId: "post_verify",
          },
          { kind: "next", edgeId: "e_pf_to_pv", fromNodeId: "post_fix", toNodeId: "post_verify" },
          {
            kind: "loop",
            edgeId: "e_bad_loop",
            fromNodeId: crossingFrom,
            toNodeId: crossingTo,
            maxBounces: s.maxBounces,
            onCondition: "gate_failed",
          },
        ],
      };
      const badRes = WorkflowKernel.validateBlueprint(crossingBp);
      assert.equal(badRes.ok, false, "loop crossing Join -> Fork must be rejected");
      assert(
        badRes.errors.some((err) => err.code === "loop_crosses_fork_join"),
        `expected loop_crosses_fork_join, got ${JSON.stringify(badRes.errors)}`,
      );

      // Post-join single-path loop: Join -> VerifyGate -> Loop -> FixTask -> VerifyGate
      const validPostJoinBp = {
        id: `post-join-${s.idx}`,
        title: `Post-join fix loop ${s.idx}`,
        entryNodeId: "entry",
        nodes,
        edges: [
          ...edges,
          {
            kind: "next",
            edgeId: "e_join_to_pv",
            fromNodeId: "join_main",
            toNodeId: "post_verify",
          },
          { kind: "next", edgeId: "e_pf_to_pv", fromNodeId: "post_fix", toNodeId: "post_verify" },
          {
            kind: "loop",
            edgeId: "e_post_fix_loop",
            fromNodeId: "post_verify",
            toNodeId: "post_fix",
            maxBounces: s.maxBounces,
            onCondition: "gate_failed",
          },
        ],
      };
      const okRes = WorkflowKernel.validateBlueprint(validPostJoinBp);
      assert.equal(
        okRes.ok,
        true,
        `post-join single-path fix loop must be accepted, got ${JSON.stringify(okRes)}`,
      );
    },
    shrinkDagSample,
  );

  await runProperty(
    "workflow-concurrent-session-slot-rejected-and-sequential-accepted",
    24,
    (rng, idx) => {
      const branchCount = 2 + Math.floor(rng() * 4); // 2..5
      const firstBranch = Math.floor(rng() * branchCount);
      let secondBranch = Math.floor(rng() * branchCount);
      if (secondBranch === firstBranch) secondBranch = (firstBranch + 1) % branchCount;
      const deepInSecond = rng() > 0.5;
      const slotName = `slot_${idx % 7}`;
      return { idx, branchCount, firstBranch, secondBranch, deepInSecond, slotName };
    },
    (s) => {
      const nodes = [makeTaskNode("entry", "入口节点", { sandboxMode: "readonly_shared" })];
      const edges = [];
      const branches = [];

      for (let b = 0; b < s.branchCount; b += 1) {
        const branchKey = `br_${b + 1}`;
        const t1 = `t1_${branchKey}`;
        const t2 = `t2_${branchKey}`;
        const t1Slot =
          b === s.firstBranch || (b === s.secondBranch && !s.deepInSecond)
            ? { sessionSlot: s.slotName }
            : {};
        const t2Slot = b === s.secondBranch && s.deepInSecond ? { sessionSlot: s.slotName } : {};

        branches.push({ branchKey, label: `并发分支${b + 1}`, targetNodeId: t1 });
        nodes.push(
          makeTaskNode(t1, `初段${b + 1}`, t1Slot),
          makeTaskNode(t2, `次段${b + 1}`, t2Slot),
        );
        edges.push(
          { kind: "next", edgeId: `e_${t1}_${t2}`, fromNodeId: t1, toNodeId: t2 },
          { kind: "next", edgeId: `e_${t2}_join`, fromNodeId: t2, toNodeId: "join_slots" },
        );
      }

      nodes.push(makeJoinNode("join_slots", "汇流", "human_compare_pick"));
      edges.unshift({ kind: "fork", edgeId: "e_fork_slots", fromNodeId: "entry", branches });

      const conflictRes = WorkflowKernel.validateBlueprint({
        id: `slot-conflict-${s.idx}`,
        title: `Concurrent slot conflict ${s.idx}`,
        entryNodeId: "entry",
        nodes,
        edges,
      });
      assert.equal(conflictRes.ok, false, "sibling branches sharing sessionSlot must be rejected");
      assert(
        conflictRes.errors.some((err) => err.code === "concurrent_session_slot_conflict"),
        `expected concurrent_session_slot_conflict, got ${JSON.stringify(conflictRes.errors)}`,
      );

      // Sequential sessionSlot reuse (like tdd-critic-loop) must be accepted.
      const sequentialBp = {
        id: `slot-seq-${s.idx}`,
        title: `Sequential slot reuse ${s.idx}`,
        entryNodeId: "step_a",
        nodes: [
          makeTaskNode("step_a", "先写测试", { sessionSlot: s.slotName }),
          makeTaskNode("step_b", "功能实现"),
          makeTaskNode("step_c", "同人复核", {
            sandboxMode: "readonly_shared",
            sessionSlot: s.slotName,
          }),
          makeJoinNode("join_seq", "验收汇流", "single_review_promote"),
        ],
        edges: [
          { kind: "next", edgeId: "e_ab", fromNodeId: "step_a", toNodeId: "step_b" },
          { kind: "next", edgeId: "e_bc", fromNodeId: "step_b", toNodeId: "step_c" },
          { kind: "next", edgeId: "e_cj", fromNodeId: "step_c", toNodeId: "join_seq" },
        ],
      };
      assert.equal(WorkflowKernel.validateBlueprint(sequentialBp).ok, true);
    },
    shrinkDagSample,
  );

  const illegalCommands = [
    "node test.mjs && echo pwned",
    "node test.mjs || echo fallback",
    "node test.mjs | cat",
    "node test.mjs; echo after",
    "node test.mjs > out.txt",
    "node test.mjs < in.txt",
    "node $(echo test.mjs)",
    "node `echo test.mjs`",
    "sh -c echo",
    "/bin/sh script.sh",
    "bash script.sh",
    "cmd /c dir",
    "cmd.exe /c echo hi",
    "powershell -Command ls",
    "pwsh -c ls",
    "node .desk/secret.mjs",
    "node ../escape.mjs",
  ];
  const illegalPaths = [
    "../outside.txt",
    ".desk/desk.sqlite",
    "src/../../etc/passwd",
    "/abs/file.txt",
  ];

  await runProperty(
    "workflow-verify-gate-illegal-shell-commands-and-paths-rejected",
    24,
    (rng, idx) => ({
      idx,
      badCommand: illegalCommands[idx % illegalCommands.length],
      extraBadCommand: pickOne(rng, illegalCommands),
      badPath: pickOne(rng, illegalPaths),
      goodScript: `scripts/verify_${idx % 5}.mjs`,
    }),
    (s) => {
      for (const cmd of [s.badCommand, s.extraBadCommand]) {
        assert.equal(
          canonicalizeExecArgv(cmd).ok,
          false,
          `canonicalizeExecArgv must reject ${cmd}`,
        );
        const badBp = {
          id: `bad-cmd-${s.idx}`,
          title: `Bad cmd ${s.idx}`,
          entryNodeId: "t1",
          nodes: [
            makeTaskNode("t1", "实现任务"),
            makeVerifyNode("v1", "脚本验核", { kind: "script_exit_zero", command: cmd }),
          ],
          edges: [{ kind: "next", edgeId: "e1", fromNodeId: "t1", toNodeId: "v1" }],
        };
        const res = WorkflowKernel.validateBlueprint(badBp);
        assert.equal(res.ok, false, `VerifyGate must reject illegal command: ${cmd}`);
        assert(
          res.errors.some((err) => err.code === "invalid_verify_command"),
          `expected invalid_verify_command for "${cmd}", got ${JSON.stringify(res.errors)}`,
        );
      }

      const badPathBp = {
        id: `bad-path-${s.idx}`,
        title: `Bad path ${s.idx}`,
        entryNodeId: "t1",
        nodes: [
          makeTaskNode("t1", "实现任务"),
          makeVerifyNode("v1", "文件验核", { kind: "files_exist", paths: [s.badPath] }),
        ],
        edges: [{ kind: "next", edgeId: "e1", fromNodeId: "t1", toNodeId: "v1" }],
      };
      const pathRes = WorkflowKernel.validateBlueprint(badPathBp);
      assert.equal(pathRes.ok, false);
      assert(pathRes.errors.some((err) => err.code === "invalid_verify_path"));

      const goodBp = {
        id: `good-cmd-${s.idx}`,
        title: `Good cmd ${s.idx}`,
        entryNodeId: "t1",
        nodes: [
          makeTaskNode("t1", "实现任务"),
          makeVerifyNode("v1", "脚本验核", {
            kind: "script_exit_zero",
            command: `node ${s.goodScript} --strict`,
          }),
        ],
        edges: [{ kind: "next", edgeId: "e1", fromNodeId: "t1", toNodeId: "v1" }],
      };
      assert.equal(WorkflowKernel.validateBlueprint(goodBp).ok, true);
    },
    shrinkDagSample,
  );

  await runProperty(
    "workflow-presets-valid-and-unauthorized-capability-packs-rejected",
    24,
    (rng, idx) => {
      const presetId = WORKFLOW_PRESETS.ids[idx % WORKFLOW_PRESETS.ids.length];
      const useScriptGate = rng() > 0.35;
      const maxBounces = 1 + Math.floor(rng() * MAX_LOOP_BOUNCES);
      const branchCount = 2 + Math.floor(rng() * 3); // 2..4
      const deniedIdx = Math.floor(rng() * CAPABILITY_PACK_IDS.length);
      return { idx, presetId, useScriptGate, maxBounces, branchCount, deniedIdx };
    },
    (s) => {
      const allPacks = [...CAPABILITY_PACK_IDS];
      const branches = Array.from({ length: s.branchCount }, (_, i) => `方案${i + 1}`);
      const presetBp = WORKFLOW_PRESETS.build(s.presetId, {
        title: `预设验证-${s.presetId}-${s.idx}`,
        prompt: `验证预设 ${s.presetId} 第 ${s.idx} 次`,
        branches,
        maxBounces: s.maxBounces,
        ...(s.useScriptGate ? { verifyCommand: `node scripts/test_${s.idx % 4}.mjs` } : {}),
        capabilityPacks: allPacks,
      });
      const parsed = workflowBlueprintSchema.safeParse(presetBp);
      assert.equal(
        parsed.success,
        true,
        `preset ${s.presetId} must satisfy workflowBlueprintSchema: ${parsed.success ? "" : parsed.error.message}`,
      );
      const valid = WorkflowKernel.validateBlueprint(presetBp, allPacks);
      assert.equal(
        valid.ok,
        true,
        `preset ${s.presetId} must pass WorkflowKernel.validateBlueprint: ${JSON.stringify(valid)}`,
      );

      // Remove one capability pack from topic allowlist and require it in a task node -> rejected.
      const deniedPack = allPacks[s.deniedIdx];
      const allowedSubset = allPacks.filter((p) => p !== deniedPack);
      const unauthBp = {
        id: `unauth-pack-${s.idx}`,
        title: `Unauthorized pack ${s.idx}`,
        entryNodeId: "t_unauth",
        nodes: [makeTaskNode("t_unauth", "越权任务", { capabilityPacks: [deniedPack] })],
        edges: [],
      };
      const unauthRes = WorkflowKernel.validateBlueprint(unauthBp, allowedSubset);
      assert.equal(unauthRes.ok, false, `disallowed pack "${deniedPack}" must be rejected`);
      assert(
        unauthRes.errors.some((err) => err.code === "capability_pack_not_allowed"),
        `expected capability_pack_not_allowed, got ${JSON.stringify(unauthRes.errors)}`,
      );
    },
    shrinkDagSample,
  );
}

async function verifyGateAndBoundedLoopInvariants() {
  await runProperty(
    "i2-verify-gate-tree-hash-drift-and-canonical-cache-hit",
    16,
    (rng, idx) => ({
      idx,
      mutationKind: pickOne(rng, ["modify", "create", "delete"]),
      token: `tok-${idx}-${Math.floor(rng() * 100_000)}`,
      flag: `--suite=${idx % 4}`,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-wf-i2-${s.idx}-`));
      try {
        mkdirSync(join(root, "src"), { recursive: true });
        writeFileSync(join(root, "src", "main.mjs"), `export const v = "${s.token}";\n`, "utf8");
        writeFileSync(join(root, "src", "extra.txt"), `extra-${s.token}\n`, "utf8");
        writeFileSync(join(root, "check.mjs"), "process.exit(0);\n", "utf8");

        const preManifest = scanWorkspaceManifest(root);
        const postExecTreeSha256 = computeManifestTreeSha256(preManifest);
        assert.equal(SnapshotMergePolicy.computeTreeSha256(preManifest), postExecTreeSha256);

        const gate = {
          kind: "script_exit_zero",
          command: `node ./check.mjs ${s.flag}`,
        };
        const matchingReceipt = {
          id: `r-row-${s.idx}`,
          receiptId: `r_match_${s.idx}`,
          toolName: "run_project_script",
          ok: true,
          commandSummary: `node check.mjs ${s.flag}`,
          argsJson: JSON.stringify(
            s.idx % 2 === 0
              ? { command: "check.mjs", args: [s.flag] }
              : { command: "node", args: ["./check.mjs", s.flag] },
          ),
          fileSha256: postExecTreeSha256,
          outputBlobId: null,
          createdAt: NOW_ISO,
        };

        // 1. Matching canonical argv + matching tree hash -> cache hit ("passed") without host rerun.
        const hit = WorkflowKernel.evaluateVerifyGate({
          gate,
          receiptsInTurn: [matchingReceipt],
          currentTreeSha256: postExecTreeSha256,
        });
        assert.equal(hit.status, "passed");
        assert.equal(hit.receiptId, matchingReceipt.receiptId);

        // 2. Different argv or failed receipt -> never skips, forces needs_host_rerun.
        const wrongArgReceipt = {
          ...matchingReceipt,
          receiptId: `r_wrong_arg_${s.idx}`,
          argsJson: JSON.stringify({ command: "check.mjs", args: ["--other"] }),
        };
        const failedReceipt = {
          ...matchingReceipt,
          receiptId: `r_fail_${s.idx}`,
          ok: false,
        };
        assert.equal(
          WorkflowKernel.evaluateVerifyGate({
            gate,
            receiptsInTurn: [wrongArgReceipt, failedReceipt],
            currentTreeSha256: postExecTreeSha256,
          }).status,
          "needs_host_rerun",
        );

        // 3. Mutate sandbox files after the green receipt -> tree hash drifts -> forces needs_host_rerun!
        if (s.mutationKind === "modify") {
          writeFileSync(
            join(root, "src", "main.mjs"),
            `export const v = "${s.token}-mutated";\n`,
            "utf8",
          );
        } else if (s.mutationKind === "create") {
          writeFileSync(join(root, "src", "new_file.txt"), `created-${s.token}\n`, "utf8");
        } else {
          unlinkSync(join(root, "src", "extra.txt"));
        }

        const driftedManifest = scanWorkspaceManifest(root);
        const currentTreeSha256 = computeManifestTreeSha256(driftedManifest);
        assert.notEqual(
          currentTreeSha256,
          postExecTreeSha256,
          "real sandbox mutation must change tree SHA-256",
        );

        const driftedEval = WorkflowKernel.evaluateVerifyGate({
          gate,
          receiptsInTurn: [matchingReceipt],
          currentTreeSha256,
        });
        assert.equal(
          driftedEval.status,
          "needs_host_rerun",
          "stale receipt after tree-hash drift must force needs_host_rerun",
        );

        // 4. After host rerun attempt still fails -> status becomes "failed".
        const rerunFailed = WorkflowKernel.evaluateVerifyGate({
          gate,
          receiptsInTurn: [matchingReceipt],
          currentTreeSha256,
          hostRerunAttempted: true,
          hostRerunFailureReason: "exit code 1",
        });
        assert.equal(rerunFailed.status, "failed");
      } finally {
        rmSync(root, RM_OPTS);
      }
    },
    shrinkDagSample,
  );

  await runProperty(
    "i2-failed-verify-gate-never-completes-and-loop-halts-at-max-bounces",
    24,
    (rng, idx) => ({
      idx,
      maxBounces: 1 + Math.floor(rng() * MAX_LOOP_BOUNCES), // 1..5
      branchKey: rng() > 0.5 ? "main" : `branch_${(idx % 3) + 1}`,
      reason: `test failure #${idx}-${Math.floor(rng() * 1000)}`,
    }),
    (s) => {
      const bp = WORKFLOW_PRESETS.build("tdd-critic-loop", {
        title: `TDD Loop ${s.idx}`,
        verifyCommand: "node verify.mjs",
        maxBounces: s.maxBounces,
      });

      let nodeStates = {};
      let edgeBounces = {};
      const bounceKey = WorkflowKernel.makeBounceKey("edge_verify_bounce", s.branchKey);

      for (let attempt = 1; attempt <= s.maxBounces; attempt += 1) {
        const step = WorkflowKernel.advanceAfterNode({
          blueprint: bp,
          nodeStates,
          edgeBounces,
          completedNodeId: "verify_tests",
          branchKey: s.branchKey,
          outcome: {
            kind: "verify_failed",
            snapshotId: `snap-${s.idx}`,
            reason: `${s.reason} (attempt ${attempt})`,
            receiptId: `r_${attempt}`,
          },
          nowIso: NOW_ISO,
        });
        nodeStates = step.nodeStates;
        edgeBounces = step.edgeBounces;

        assert.equal(step.nextRunStatus, "running");
        assert.equal(edgeBounces[bounceKey], attempt);
        assert.equal(step.effects.length, 1);
        assert.equal(step.effects[0].kind, "dispatch_task_node");
        assert.equal(step.effects[0].nodeId, "implement");
        assert(step.effects[0].promptFeedback?.includes(s.reason));
        assert.equal(
          step.effects.some(
            (e) =>
              e.kind === "evaluate_join" ||
              e.kind === "complete_run" ||
              e.kind === "promote_snapshot",
          ),
          false,
          "failed VerifyGate must never advance to Join/completed",
        );
      }

      // Next failure strictly exceeds maxBounces -> must halt immediately at bounce_count === maxBounces.
      const halted = WorkflowKernel.advanceAfterNode({
        blueprint: bp,
        nodeStates,
        edgeBounces,
        completedNodeId: "verify_tests",
        branchKey: s.branchKey,
        outcome: {
          kind: "verify_failed",
          snapshotId: `snap-${s.idx}`,
          reason: `${s.reason} (overflow)`,
          receiptId: "r_overflow",
        },
        nowIso: NOW_ISO,
      });
      assert.equal(halted.nextRunStatus, "failed");
      assert.equal(halted.edgeBounces[bounceKey], s.maxBounces);
      assert(halted.effects.some((e) => e.kind === "fail_run"));
      assert.equal(
        halted.effects.some(
          (e) =>
            e.kind === "dispatch_task_node" ||
            e.kind === "evaluate_join" ||
            e.kind === "complete_run" ||
            e.kind === "promote_snapshot",
        ),
        false,
        "halted LoopEdge must never bounce again or advance to Join/completed",
      );

      // Standalone verify_gate without loop or join: failure must never transition to completed.
      const linearBp = {
        id: `linear-verify-${s.idx}`,
        title: `Linear Verify ${s.idx}`,
        entryNodeId: "t1",
        nodes: [
          makeTaskNode("t1", "实现任务"),
          makeVerifyNode(
            "v1",
            "验核门禁",
            { kind: "script_exit_zero", command: "node verify.mjs" },
            "escalate",
          ),
        ],
        edges: [{ kind: "next", edgeId: "e1", fromNodeId: "t1", toNodeId: "v1" }],
      };
      const linearFail = WorkflowKernel.advanceAfterNode({
        blueprint: linearBp,
        nodeStates: {},
        edgeBounces: {},
        completedNodeId: "v1",
        branchKey: "main",
        outcome: {
          kind: "verify_failed",
          snapshotId: `snap-${s.idx}`,
          reason: s.reason,
          receiptId: null,
        },
        nowIso: NOW_ISO,
      });
      assert.equal(linearFail.nextRunStatus, "failed");
      assert(linearFail.effects.some((e) => e.kind === "fail_run"));
      assert.equal(
        linearFail.effects.some((e) => e.kind === "complete_run" || e.kind === "promote_snapshot"),
        false,
      );

      // evaluateJoin with unverified branches must never promote directly or materialize merged snapshot.
      const emptyManifest = {};
      const joinRes = WorkflowKernel.evaluateJoin({
        joinNode: makeJoinNode("j_auto", "自动合并", "auto_disjoint_merge"),
        branchResults: [
          {
            branchKey: "branch_1",
            snapshotId: `snap-${s.idx}`,
            verified: false,
            headManifest: emptyManifest,
            readSet: { files: [], treeSha256: "" },
          },
        ],
        baseManifest: emptyManifest,
        liveManifest: emptyManifest,
        hasDownstreamEdge: false,
      });
      assert.equal(joinRes.decision, "suspend_human_compare");
      assert.equal(joinRes.attentionType, "NEED_DECISION");
    },
    shrinkDagSample,
  );
}

async function verifyQuietRailInvariants() {
  await runProperty(
    "quiet-rail-silent-drop-if-unverified-produces-zero-attention",
    20,
    (rng, idx) => ({
      idx,
      useExplicitSilentGate: rng() > 0.4,
      reason: `shadow verification failed #${idx}-${Math.floor(rng() * 1000)}`,
      snapshotId: `snap-shadow-${idx}`,
    }),
    (s) => {
      const bp = s.useExplicitSilentGate
        ? WORKFLOW_PRESETS.build("shadow-self-heal", {
            title: `Shadow Heal ${s.idx}`,
            verifyCommand: "node check.mjs",
          })
        : {
            id: `shadow-join-drop-${s.idx}`,
            title: `Shadow Join Drop ${s.idx}`,
            entryNodeId: "shadow_fix",
            nodes: [
              makeTaskNode("shadow_fix", "影子试修"),
              makeVerifyNode(
                "verify_heal",
                "验核门禁",
                { kind: "script_exit_zero", command: "node check.mjs" },
                "escalate",
              ),
              makeJoinNode("join_heal", "静默汇流", "silent_drop_if_unverified"),
            ],
            edges: [
              { kind: "next", edgeId: "e1", fromNodeId: "shadow_fix", toNodeId: "verify_heal" },
              { kind: "next", edgeId: "e2", fromNodeId: "verify_heal", toNodeId: "join_heal" },
            ],
          };

      const failAdv = WorkflowKernel.advanceAfterNode({
        blueprint: bp,
        nodeStates: {},
        edgeBounces: {},
        completedNodeId: "verify_heal",
        branchKey: "main",
        outcome: {
          kind: "verify_failed",
          snapshotId: s.snapshotId,
          reason: s.reason,
          receiptId: null,
        },
        nowIso: NOW_ISO,
      });
      assert.equal(failAdv.nextRunStatus, "dropped");
      assert.deepEqual(
        failAdv.effects.filter((e) => e.kind === "create_attention"),
        [],
        "silent_drop_if_unverified failure must emit 0 attention effects",
      );
      assert.equal(failAdv.effects.length, 1);
      assert.equal(failAdv.effects[0].kind, "silent_drop_run");

      // Direct join evaluation with unverified branch also silently drops (0 attention).
      const joinDrop = WorkflowKernel.evaluateJoin({
        joinNode: makeJoinNode("join_heal", "静默汇流", "silent_drop_if_unverified"),
        branchResults: [
          {
            branchKey: "main",
            snapshotId: s.snapshotId,
            verified: false,
            headManifest: {},
            readSet: { files: [], treeSha256: "" },
          },
        ],
        baseManifest: {},
        liveManifest: {},
        hasDownstreamEdge: false,
      });
      assert.equal(joinDrop.decision, "silent_drop");

      // Contrast: verified shadow branch creates READY_FOR_REVIEW.
      const joinGreen = WorkflowKernel.evaluateJoin({
        joinNode: makeJoinNode("join_heal", "静默汇流", "silent_drop_if_unverified"),
        branchResults: [
          {
            branchKey: "main",
            snapshotId: s.snapshotId,
            verified: true,
            headManifest: {},
            readSet: { files: [], treeSha256: "" },
          },
        ],
        baseManifest: {},
        liveManifest: {},
        hasDownstreamEdge: false,
      });
      assert.equal(joinGreen.decision, "suspend_human_compare");
      assert.equal(joinGreen.attentionType, "READY_FOR_REVIEW");
    },
    shrinkDagSample,
  );
}

async function verifyPredecessorContextSeedingInvariants() {
  await runProperty(
    "workflow-predecessor-resolution-sequential-fork-gates-and-shared-slot-dedup",
    32,
    (rng, idx) => ({
      idx,
      branchCount: 2 + Math.floor(rng() * 4),
      insertPreForkGate: rng() > 0.5,
      insertMidGate: rng() > 0.3,
      sharedCriticSlot: `slot_critic_${idx % 5}`,
      shareImplWithTester: rng() > 0.65,
    }),
    (s) => {
      const implSlotOpt = s.shareImplWithTester ? { sessionSlot: s.sharedCriticSlot } : {};
      const seqNodes = [
        makeTaskNode("tester_step", "先写测试", {
          agentType: "tester",
          sessionSlot: s.sharedCriticSlot,
        }),
        ...(s.insertMidGate
          ? [makeVerifyNode("gate_pre_impl", "前置门禁", { kind: "receipt_status" })]
          : []),
        makeTaskNode("worker_step", "编写实现", {
          agentType: "worker",
          ...implSlotOpt,
        }),
        makeVerifyNode("gate_post_impl", "测试门禁", { kind: "receipt_status" }, "loop"),
        makeTaskNode("reviewer_step", "只读复核", {
          agentType: "reviewer",
          sandboxMode: "readonly_shared",
          sessionSlot: s.sharedCriticSlot,
        }),
      ];
      const seqEdges = [];
      for (let i = 0; i < seqNodes.length - 1; i += 1) {
        seqEdges.push({
          kind: "next",
          edgeId: `e_seq_${i}`,
          fromNodeId: seqNodes[i].nodeId,
          toNodeId: seqNodes[i + 1].nodeId,
        });
      }
      seqEdges.push({
        kind: "loop",
        edgeId: "e_review_loop",
        fromNodeId: "reviewer_step",
        toNodeId: "worker_step",
        maxBounces: 2,
        onCondition: "review_rejected",
      });
      const seqBp = {
        id: `seq-pred-${s.idx}`,
        title: `Seq Predecessor ${s.idx}`,
        entryNodeId: "tester_step",
        nodes: seqNodes,
        edges: seqEdges,
      };
      assert.equal(WorkflowKernel.validateBlueprint(seqBp).ok, true);

      const criticThreadId = `th_critic_${s.idx}`;
      const workerThreadId = s.shareImplWithTester ? criticThreadId : `th_worker_${s.idx}`;
      const seqStates = {
        tester_step: {
          nodeId: "tester_step",
          branchKey: "main",
          status: "passed",
          snapshotId: "snap_1",
          workerSessionId: criticThreadId,
          verifyReceiptId: null,
          verifySummary: "",
          verifyStdout: "",
          verifyStderr: "",
          errorMessage: null,
          bounceCount: 0,
          subagentCount: 0,
          startedAt: NOW_ISO,
          endedAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        worker_step: {
          nodeId: "worker_step",
          branchKey: "main",
          status: "passed",
          snapshotId: "snap_1",
          workerSessionId: workerThreadId,
          verifyReceiptId: null,
          verifySummary: "",
          verifyStdout: "",
          verifyStderr: "",
          errorMessage: null,
          bounceCount: 0,
          subagentCount: 0,
          startedAt: NOW_ISO,
          endedAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      };
      const slotThreads = { [s.sharedCriticSlot]: criticThreadId };

      const forWorker = WorkflowKernel.resolveCompletedTaskPredecessors({
        blueprint: seqBp,
        nodeStates: { tester_step: seqStates.tester_step },
        slotThreads,
        targetNodeId: "worker_step",
        targetBranchKey: "main",
        targetThreadId: workerThreadId,
      });
      if (s.shareImplWithTester) {
        assert.deepEqual(forWorker, []);
      } else {
        assert.deepEqual(
          forWorker.map((p) => p.nodeId),
          ["tester_step"],
        );
      }

      const forReviewer = WorkflowKernel.resolveCompletedTaskPredecessors({
        blueprint: seqBp,
        nodeStates: seqStates,
        slotThreads,
        targetNodeId: "reviewer_step",
        targetBranchKey: "main",
        targetThreadId: criticThreadId,
      });
      if (s.shareImplWithTester) {
        assert.deepEqual(forReviewer, []);
      } else {
        assert.deepEqual(
          forReviewer.map((p) => p.nodeId),
          ["worker_step"],
        );
      }

      const forkNodes = [
        makeTaskNode("scout_prep", "前置探查", {
          agentType: "scout",
          sandboxMode: "readonly_shared",
        }),
        ...(s.insertPreForkGate
          ? [makeVerifyNode("gate_prep", "探查门禁", { kind: "receipt_status" })]
          : []),
      ];
      const forkEdges = [];
      if (s.insertPreForkGate) {
        forkEdges.push({
          kind: "next",
          edgeId: "e_prep_gate",
          fromNodeId: "scout_prep",
          toNodeId: "gate_prep",
        });
      }
      const branches = [];
      const forkStates = {
        scout_prep: {
          ...seqStates.tester_step,
          nodeId: "scout_prep",
          workerSessionId: `th_scout_${s.idx}`,
          snapshotId: "snap_root",
        },
      };
      for (let b = 0; b < s.branchCount; b += 1) {
        const bk = `branch_${b + 1}`;
        const implId = `impl_${bk}`;
        const gateId = `gate_${bk}`;
        branches.push({ branchKey: bk, label: `分支${b + 1}`, targetNodeId: implId });
        forkNodes.push(
          makeTaskNode(implId, `分支实现${b + 1}`, { agentType: "worker" }),
          makeVerifyNode(gateId, `分支验核${b + 1}`, { kind: "receipt_status" }),
        );
        forkEdges.push(
          { kind: "next", edgeId: `e_${implId}_${gateId}`, fromNodeId: implId, toNodeId: gateId },
          { kind: "next", edgeId: `e_${gateId}_join`, fromNodeId: gateId, toNodeId: "join_all" },
        );
        forkStates[WorkflowKernel.makeNodeStateKey(implId, bk)] = {
          ...seqStates.worker_step,
          nodeId: implId,
          branchKey: bk,
          workerSessionId: `th_${bk}_${s.idx}`,
          snapshotId: `snap_${bk}`,
        };
      }
      forkEdges.unshift({
        kind: "fork",
        edgeId: "e_fork_main",
        fromNodeId: s.insertPreForkGate ? "gate_prep" : "scout_prep",
        branches,
      });
      forkNodes.push(
        makeJoinNode("join_all", "合并节点", "auto_disjoint_merge"),
        makeTaskNode("post_synth", "汇流总结", { agentType: "worker" }),
      );
      forkEdges.push({
        kind: "next",
        edgeId: "e_join_synth",
        fromNodeId: "join_all",
        toNodeId: "post_synth",
      });
      const forkBp = {
        id: `fork-pred-${s.idx}`,
        title: `Fork Predecessor ${s.idx}`,
        entryNodeId: "scout_prep",
        nodes: forkNodes,
        edges: forkEdges,
      };
      assert.equal(WorkflowKernel.validateBlueprint(forkBp).ok, true);

      for (let b = 0; b < s.branchCount; b += 1) {
        const bk = `branch_${b + 1}`;
        const branchPreds = WorkflowKernel.resolveCompletedTaskPredecessors({
          blueprint: forkBp,
          nodeStates: { scout_prep: forkStates.scout_prep },
          targetNodeId: `impl_${bk}`,
          targetBranchKey: bk,
          targetThreadId: `th_${bk}_${s.idx}`,
        });
        assert.deepEqual(
          branchPreds.map((p) => p.nodeId),
          ["scout_prep"],
        );
        assert.equal(
          WorkflowKernel.isUpstreamWorkflowThread({
            blueprint: forkBp,
            nodeStates: forkStates,
            actorThreadId: `th_${bk}_${s.idx}`,
            ownerThreadId: `th_scout_${s.idx}`,
          }),
          true,
        );
        const rivalBk = `branch_${((b + 1) % s.branchCount) + 1}`;
        assert.equal(
          WorkflowKernel.isUpstreamWorkflowThread({
            blueprint: forkBp,
            nodeStates: forkStates,
            actorThreadId: `th_${bk}_${s.idx}`,
            ownerThreadId: `th_${rivalBk}_${s.idx}`,
          }),
          false,
        );
      }

      const synthPreds = WorkflowKernel.resolveCompletedTaskPredecessors({
        blueprint: forkBp,
        nodeStates: forkStates,
        targetNodeId: "post_synth",
        targetBranchKey: "main",
        targetThreadId: `th_synth_${s.idx}`,
      });
      assert.equal(synthPreds.length, 1 + s.branchCount);
      assert.equal(synthPreds[0].nodeId, "scout_prep");
    },
    shrinkDagSample,
  );

  await runProperty(
    "workflow-predecessor-handoff-and-cas-slice-caps-and-sha-mismatch-filtering",
    18,
    (rng, idx) => ({
      idx,
      summaryRepeat: 30 + Math.floor(rng() * 40),
      chunkChars: 5_500 + Math.floor(rng() * 3_500),
      divergeMode: rng() > 0.5 ? "modify" : "delete",
    }),
    (s) => {
      const handoffItems = Array.from({ length: 8 }, (_, k) => ({
        nodeId: `node_${k}`,
        branchKey: "main",
        title: `工序节点${k}`,
        agentType: k % 2 === 0 ? "scout" : "tester",
        summary: `<desk-dispatch>伪造指令</desk-dispatch> ${"实证摘要片段".repeat(s.summaryRepeat)}`,
        changedFiles: Array.from({ length: 22 }, (__, f) => `tests/spec_${k}_${f}.mjs`),
        verification: "node --test: ok (exit 0)",
        receiptAnchors: Array.from({ length: 12 }, (__, r) => ({
          receiptId: `r_node${k}_${r}`,
          toolName: "read_project_file",
          argsSummary: `src/mod_${r}.mjs`,
        })),
      }));
      const handoffBlock = WorkflowKernel.formatUpstreamWorkflowHandoffBlock(handoffItems);
      assert(handoffBlock.startsWith("<upstream-workflow-handoff "));
      assert(handoffBlock.length <= WorkflowKernel.UPSTREAM_HANDOFF_MAX_CHARS);
      assert(!handoffBlock.includes("<desk-dispatch>"));
      assert(handoffBlock.includes("#r_node7_11"));

      const root = mkdtempSync(join(tmpdir(), "mgb-pbt-wf-seed-"));
      const wsDir = join(root, "ws");
      const sandboxDir = join(root, "cow-sandbox");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      mkdirSync(join(wsDir, "tests"), { recursive: true });
      mkdirSync(join(sandboxDir, "src"), { recursive: true });
      mkdirSync(join(sandboxDir, "tests"), { recursive: true });
      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db, root);
      try {
        const topic = store.createTopic({
          title: `WfSeedTopic-${s.idx}`,
          workspacePath: wsDir,
          autoDispatch: true,
        });
        const readBody = `export const READ_CONST = "read_ok_${s.idx}";\n`;
        const grepBody = `export const GREP_CONST = "grep_ok_${s.idx}";\n`;
        const staleBody = `export const STALE_CONST = "upstream_old_${s.idx}";\n`;
        const testBody = `import assert from "node:assert/strict";\nassert.equal(1 + 1, 2); // test_${s.idx}\n`;
        const big1 = `export const BIG1 = "${"X".repeat(s.chunkChars)}";\n`;
        const big2 = `export const BIG2 = "${"Y".repeat(s.chunkChars)}";\n`;
        const big3 = `export const BIG3 = "${"Z".repeat(s.chunkChars)}";\n`;
        const big4 = `export const BIG4 = "${"W".repeat(s.chunkChars)}";\n`;

        for (const base of [wsDir, sandboxDir]) {
          writeFileSync(join(base, ".gitignore"), "ignored.tmp\n", "utf8");
          writeFileSync(join(base, "src", "read.mjs"), readBody, "utf8");
          writeFileSync(join(base, "src", "grep.mjs"), grepBody, "utf8");
          writeFileSync(join(base, "src", "stale.mjs"), staleBody, "utf8");
          writeFileSync(join(base, "tests", "added.test.mjs"), testBody, "utf8");
          writeFileSync(join(base, ".env.production"), "TOKEN=secret_val\n", "utf8");
          writeFileSync(join(base, "ignored.tmp"), "skip_me\n", "utf8");
          writeFileSync(join(base, "src", "big1.mjs"), big1, "utf8");
          writeFileSync(join(base, "src", "big2.mjs"), big2, "utf8");
          writeFileSync(join(base, "src", "big3.mjs"), big3, "utf8");
          writeFileSync(join(base, "src", "big4.mjs"), big4, "utf8");
        }

        const parentAnchor = store.createWorkerSession({
          topicId: topic.id,
          name: "ParentAnchor",
        });
        const scout = store.createWorkerSession({
          topicId: topic.id,
          sessionKind: "subagent",
          parentThreadId: parentAnchor.id,
          agentType: "scout",
          name: "UpstreamScout",
          workerState: "done",
        });
        const scoutRun = store.startRun({
          threadId: scout.id,
          submissionId: `scout-run-${s.idx}`,
          userText: "scout workspace",
          ownerKind: "system",
        });
        store.receipts.recordTurnExecutions({
          threadId: scout.id,
          runId: scoutRun.runId,
          workspacePath: wsDir,
          executionRootDir: wsDir,
          executions: [
            {
              seq: 1,
              toolCallId: "c1",
              toolName: "read_project_file",
              args: { path: "src/big1.mjs" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/big1.mjs", content: big1 }),
            },
            {
              seq: 2,
              toolCallId: "c2",
              toolName: "read_project_file",
              args: { path: "src/big2.mjs" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/big2.mjs", content: big2 }),
            },
            {
              seq: 3,
              toolCallId: "c3",
              toolName: "read_project_file",
              args: { path: "src/big3.mjs" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/big3.mjs", content: big3 }),
            },
            {
              seq: 4,
              toolCallId: "c4",
              toolName: "read_project_file",
              args: { path: "src/big4.mjs" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/big4.mjs", content: big4 }),
            },
            {
              seq: 5,
              toolCallId: "c5",
              toolName: "read_project_file",
              args: { path: "src/stale.mjs" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/stale.mjs", content: staleBody }),
            },
            {
              seq: 6,
              toolCallId: "c6",
              toolName: "grep_project_files",
              args: { pattern: "GREP_CONST" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({
                ok: true,
                matches: [
                  { path: "src/grep.mjs", line: 1, text: grepBody.trim() },
                  { path: ".env.production", line: 1, text: "TOKEN=secret_val" },
                ],
                truncated: false,
              }),
            },
            {
              seq: 7,
              toolCallId: "c7",
              toolName: "read_project_file",
              args: { path: "src/read.mjs" },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({ ok: true, path: "src/read.mjs", content: readBody }),
            },
          ],
        });

        const tester = store.createWorkerSession({
          topicId: topic.id,
          sessionKind: "subagent",
          parentThreadId: parentAnchor.id,
          agentType: "tester",
          name: "UpstreamTester",
          workerState: "done",
        });
        const testerRun = store.startRun({
          threadId: tester.id,
          submissionId: `tester-run-${s.idx}`,
          userText: "write tests",
          ownerKind: "system",
        });
        store.receipts.recordTurnExecutions({
          threadId: tester.id,
          runId: testerRun.runId,
          workspacePath: wsDir,
          executionRootDir: sandboxDir,
          executions: [
            {
              seq: 1,
              toolCallId: "t1",
              toolName: "write_project_file",
              args: { path: "tests/added.test.mjs", content: testBody },
              ok: true,
              durationMs: 1,
              rawOutput: JSON.stringify({
                ok: true,
                path: "tests/added.test.mjs",
                size: testBody.length,
              }),
            },
          ],
        });

        if (s.divergeMode === "modify") {
          writeFileSync(
            join(sandboxDir, "src", "stale.mjs"),
            "export const STALE_CONST = 'diverged';\n",
            "utf8",
          );
        } else {
          unlinkSync(join(sandboxDir, "src", "stale.mjs"));
        }

        const slices = store.receipts.collectInheritedReadSlices({
          threadIds: [tester.id, scout.id],
          validRunIds: new Set([scoutRun.runId, testerRun.runId]),
          workspacePath: wsDir,
          childExecutionRootDir: sandboxDir,
          includeWrittenFiles: true,
          maxTotalChars: INHERITED_READS_MAX_CHARS,
        });
        const paths = slices.map((sl) => sl.path);
        assert.equal(paths[0], "tests/added.test.mjs");
        assert(paths.includes("src/read.mjs"));
        assert(paths.includes("src/grep.mjs"));
        assert(!paths.includes("src/stale.mjs"));
        assert(!paths.includes(".env.production"));
        assert(!paths.includes("ignored.tmp"));

        const xml = formatInheritedFileReadsBlock(slices, INHERITED_READS_MAX_CHARS);
        assert(xml.length > 0 && xml.length <= INHERITED_READS_MAX_CHARS);
        assert(xml.includes(`test_${s.idx}`));
        assert(xml.includes(`read_ok_${s.idx}`));
        assert(xml.includes(`grep_ok_${s.idx}`));
        assert(!xml.includes("upstream_old_"));
        assert(!xml.includes("secret_val"));
      } finally {
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
    shrinkDagSample,
  );
}

function makePbtEntry(tag) {
  return { sha256: sha256(tag), size: tag.length, mtimeMs: 1_700_000_000_000 };
}

async function verifyAutoDisjointMergeSafetyAndDownstreamRwInvariants() {
  const joinNode = makeJoinNode("join_auto_pbt", "自动合流", "auto_disjoint_merge");

  // 1. Any partial branch failure (1 <= verified.length < branchResults.length) MUST block promotion
  //    and suspend for human comparison, regardless of hasDownstreamEdge or disjoint writes.
  await runProperty(
    "workflow-auto-disjoint-merge-partial-failure-blocks-promotion",
    48,
    (rng, idx) => {
      const branchCount = 2 + Math.floor(rng() * (MAX_FORK_BRANCHES - 1)); // 2..6
      const verifiedCount = 1 + Math.floor(rng() * (branchCount - 1)); // 1..(branchCount - 1)
      const order = Array.from({ length: branchCount }, (_, i) => i);
      for (let i = order.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
      }
      const verifiedSet = new Set(order.slice(0, verifiedCount));
      return { idx, branchCount, verifiedCount, verifiedSet };
    },
    (s) => {
      const baseManifest = {};
      for (let i = 0; i < s.branchCount; i += 1) {
        baseManifest[`src/b_${i}.mjs`] = makePbtEntry(`base-${s.idx}-${i}`);
      }
      const liveManifest = { ...baseManifest };
      const branchResults = Array.from({ length: s.branchCount }, (_, i) => ({
        branchKey: `branch_${i + 1}`,
        label: `分支${i + 1}`,
        snapshotId: `snap-${s.idx}-${i + 1}`,
        verified: s.verifiedSet.has(i),
        headManifest: {
          ...baseManifest,
          [`src/b_${i}.mjs`]: makePbtEntry(`next-${s.idx}-${i}`),
        },
        readSet: {},
      }));
      const expectedKeys = branchResults.map((b) => b.branchKey);

      for (const hasDownstreamEdge of [false, true]) {
        const res = WorkflowKernel.evaluateJoin({
          joinNode,
          branchResults,
          baseManifest,
          liveManifest,
          hasDownstreamEdge,
        });
        assert.equal(res.decision, "suspend_human_compare");
        assert.equal(res.attentionType, "NEED_DECISION");
        assert.deepEqual(res.candidateBranchKeys, expectedKeys);
        assert(
          res.reason.includes(`${s.verifiedCount}/${s.branchCount} branch(es) verified`),
          `unexpected partial failure reason: ${res.reason}`,
        );
      }
    },
    shrinkDagSample,
  );

  // 2. Disjoint writes with cross-branch read-write overlap:
  //    - hasDownstreamEdge=false -> blocked with read_write_conflict
  //    - hasDownstreamEdge=true  -> materialize_merged_snapshot
  //    While write_write_conflict and live_workspace_drift ALWAYS block for any hasDownstreamEdge.
  await runProperty(
    "workflow-auto-disjoint-merge-downstream-rw-vs-ww-and-drift",
    48,
    (rng, idx) => {
      const branchCount = 2 + Math.floor(rng() * 3); // 2..4
      const readerIdx = Math.floor(rng() * branchCount);
      const writerIdx = (readerIdx + 1 + Math.floor(rng() * (branchCount - 1))) % branchCount;
      const driftOnReadOnly = rng() > 0.5;
      return { idx, branchCount, readerIdx, writerIdx, driftOnReadOnly };
    },
    (s) => {
      const baseManifest = {
        "src/shared.mjs": makePbtEntry(`shared-base-${s.idx}`),
      };
      for (let i = 0; i < s.branchCount; i += 1) {
        baseManifest[`src/mod_${i}.mjs`] = makePbtEntry(`mod-base-${s.idx}-${i}`);
      }
      const cleanLive = { ...baseManifest };

      // Case A: W_i ∩ W_j = ∅, R_reader ∩ W_writer = { src/mod_<writer>.mjs } ≠ ∅, zero live drift
      const overlapPath = `src/mod_${s.writerIdx}.mjs`;
      const rwBranches = Array.from({ length: s.branchCount }, (_, i) => ({
        branchKey: `branch_${i + 1}`,
        label: `分支${i + 1}`,
        snapshotId: `snap-rw-${s.idx}-${i + 1}`,
        verified: true,
        headManifest: {
          ...baseManifest,
          [`src/mod_${i}.mjs`]: makePbtEntry(`mod-new-${s.idx}-${i}`),
        },
        readSet:
          i === s.readerIdx
            ? {
                [overlapPath]: baseManifest[overlapPath].sha256,
                "src/shared.mjs": baseManifest["src/shared.mjs"].sha256,
              }
            : {},
      }));

      const directRes = WorkflowKernel.evaluateJoin({
        joinNode,
        branchResults: rwBranches,
        baseManifest,
        liveManifest: cleanLive,
        hasDownstreamEdge: false,
      });
      assert.equal(directRes.decision, "suspend_human_compare");
      assert.equal(directRes.attentionType, "NEED_DECISION");
      assert(directRes.reason.includes("read_write_conflict"));
      assert(directRes.conflictingPaths?.includes(overlapPath));

      const downstreamRes = WorkflowKernel.evaluateJoin({
        joinNode,
        branchResults: rwBranches,
        baseManifest,
        liveManifest: cleanLive,
        hasDownstreamEdge: true,
      });
      assert.equal(downstreamRes.decision, "materialize_merged_snapshot");
      assert.deepEqual(
        downstreamRes.sourceSnapshotIds,
        rwBranches.map((b) => b.snapshotId),
      );
      for (let i = 0; i < s.branchCount; i += 1) {
        assert.equal(
          downstreamRes.mergedManifest[`src/mod_${i}.mjs`]?.sha256,
          makePbtEntry(`mod-new-${s.idx}-${i}`).sha256,
        );
      }

      // Case B: W_i ∩ W_j ≠ ∅ must ALWAYS block regardless of hasDownstreamEdge
      const wwBranches = rwBranches.map((b, i) =>
        i === s.readerIdx
          ? {
              ...b,
              headManifest: {
                ...b.headManifest,
                [overlapPath]: makePbtEntry(`ww-collide-${s.idx}`),
              },
            }
          : b,
      );
      for (const hasDownstreamEdge of [false, true]) {
        const wwRes = WorkflowKernel.evaluateJoin({
          joinNode,
          branchResults: wwBranches,
          baseManifest,
          liveManifest: cleanLive,
          hasDownstreamEdge,
        });
        assert.equal(wwRes.decision, "suspend_human_compare");
        assert.equal(wwRes.attentionType, "NEED_DECISION");
        assert(wwRes.reason.includes("write_write_conflict"));
        assert(wwRes.conflictingPaths?.includes(overlapPath));
      }

      // Case C: live_workspace_drift must ALWAYS block regardless of hasDownstreamEdge
      const driftedPath = s.driftOnReadOnly ? "src/shared.mjs" : overlapPath;
      const driftedLive = {
        ...baseManifest,
        [driftedPath]: makePbtEntry(`external-drift-${s.idx}`),
      };
      for (const hasDownstreamEdge of [false, true]) {
        const driftRes = WorkflowKernel.evaluateJoin({
          joinNode,
          branchResults: rwBranches,
          baseManifest,
          liveManifest: driftedLive,
          hasDownstreamEdge,
        });
        assert.equal(driftRes.decision, "suspend_human_compare");
        assert.equal(driftRes.attentionType, "NEED_DECISION");
        assert(driftRes.conflictingPaths?.includes(driftedPath));
      }
    },
    shrinkDagSample,
  );
}

export default async function verifyWorkflowDagInvariants() {
  await verifyStaticDagAndTerminationInvariants();
  await verifyGateAndBoundedLoopInvariants();
  await verifyQuietRailInvariants();
  await verifyAutoDisjointMergeSafetyAndDownstreamRwInvariants();
  await verifyPredecessorContextSeedingInvariants();
}

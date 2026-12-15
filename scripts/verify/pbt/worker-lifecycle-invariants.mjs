import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attentionItemTypeSchema,
  CAPABILITY_PACK_IDS,
  mintEpochFenceToken,
} from "../../../dist/contracts/index.js";
import { resolveAttentionItemOp } from "../../../dist/orchestration/attention-resolution.js";
import {
  discardForkOp,
  forkCheckpointOp,
} from "../../../dist/orchestration/checkpoint-fork-operations.js";
import { dismissCoworkerOp, stopWorkerOp } from "../../../dist/orchestration/desk-actions.js";
import { DeskEventBus } from "../../../dist/orchestration/desk-events.js";
import { LiveHandleRegistry } from "../../../dist/orchestration/live-handles.js";
import { rewindCheckpointOp } from "../../../dist/orchestration/project-operations.js";
import {
  handleReplyWorkerAskOp,
  handleWorkerAskOp,
  sessionReadOp,
} from "../../../dist/orchestration/receipt-and-ask-ops.js";
import { noticeSenderKind } from "../../../dist/orchestration/role-specs.js";
import { deliverSignal } from "../../../dist/orchestration/session-mailbox.js";
import { SkillSessionManager } from "../../../dist/orchestration/skill-sessions.js";
import { forkSnapshotOp } from "../../../dist/orchestration/snapshot-operations.js";
import { reconcileOrphansOnStartupOp } from "../../../dist/orchestration/startup-recovery.js";
import { settleSubagentTurnOp } from "../../../dist/orchestration/subagent-operations.js";
import { TaskWatchdog } from "../../../dist/orchestration/task-watchdog.js";
import {
  applyWorkerLifecycleInTx,
  WORKER_LIFECYCLE_POLICIES,
} from "../../../dist/orchestration/worker-lifecycle.js";
import {
  commitPreparedCheckpoint,
  prepareCheckpointDiffAssets,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import { scanWorkspaceManifest } from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

const REQUIRED_POLICY_KEYS = [
  "failRunningReason",
  "nextWorkerState",
  "resetAutoRetry",
  "clearQueuedHumanTurns",
  "cascadeChildren",
  "dismissAttentionTypes",
  "dropOwnedSnapshots",
  "dismissCoworkerRow",
  "releaseSkillSession",
  "abortReason",
  "childAbortReason",
];

function buildRuntimeCtx({ store, dir, sandboxRoot }) {
  const liveHandles = new LiveHandleRegistry();
  const events = new DeskEventBus();
  const skillSessions = new SkillSessionManager();
  const emittedUpdates = [];
  const ctx = {
    store,
    driver: {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "",
      formatDeskDispatch: () => "",
      executeTurn: async () => {
        throw new Error("zero_llm_pbt_lane");
      },
    },
    events,
    env: { DESK_SANDBOX_ROOT: sandboxRoot },
    globalMemoryDir: null,
    defaultWorkspacesDir: dir,
    liveHandles,
    skillSessions,
    createTopic: (input) => ({ ...store.createTopic(input), workers: [] }),
    isClosed: () => false,
    readWatchdogLimits: () => ({
      idleWindowMs: { idle_model: 45_000, idle_text: 30_000, idle_tool: 25_000 },
      runTimeoutMs: 240_000,
      chainTimeoutMs: 360_000,
      stallThresholdMs: 5_000,
    }),
    touchTopicFocusLease: (_tid, nowMs = Date.now()) => nowMs + 60_000,
    emitUpdate: (reason, refs) => {
      emittedUpdates.push({ reason, refs });
    },
    emitStreamEvent: () => {},
    enqueueParentNotice: (_dedupKey, update) => {
      store.transaction(() => {
        store.mailbox.upsertParentNotice({
          targetThreadId: update.targetSessionId ?? "secretary",
          dedupKey: _dedupKey,
          fingerprint: `${update.kind}:${update.summary}`,
          wake: Boolean(update.wakeSecretary),
          update,
        });
      });
    },
    drainMailbox: () => {},
    runGuarded: (_label, fn) => {
      fn().catch(() => {});
    },
    spawnDelegatedTurn: async () => {},
  };
  return { ctx, liveHandles, skillSessions, emittedUpdates };
}

function seedThreadSkills(skillSessions, threadId, workspaceRoot, idx) {
  skillSessions.assignSkills(threadId, [`skill-${idx}`]);
  skillSessions.resolveDataCatalogs(threadId, workspaceRoot, [`skill-${idx}`], undefined);
  skillSessions.getActivatedGlobalSkillDirs(threadId).add(`/skills/global-${idx}`);
  assert.equal(skillSessions.hasThreadState(threadId), true);
}

function seedBaselineCheckpoint(store, db, topic, workspacePath, workerId, label) {
  const manifest = scanWorkspaceManifest(workspacePath);
  const prepared = prepareCheckpointDiffAssets({
    topicId: topic.id,
    workspacePath,
    baselineManifest: {},
    currentManifest: manifest,
    taskId: workerId,
    kind: "task_complete",
    intentSummary: label,
  });
  return store.transaction(() => commitPreparedCheckpoint(db, prepared));
}

function verifyPolicyCatalogExhaustivenessAndSymmetry() {
  const reasons = Object.keys(WORKER_LIFECYCLE_POLICIES);
  runProperty(
    "worker_lifecycle_policy_catalog_completeness_and_mirror_symmetry",
    16,
    (rng, idx) => ({
      reason: reasons[Math.floor(rng() * reasons.length)] ?? reasons[idx % reasons.length],
      checkIdx: idx,
    }),
    (s) => {
      assert.equal(Object.isFrozen(WORKER_LIFECYCLE_POLICIES), true);
      const policy = WORKER_LIFECYCLE_POLICIES[s.reason];
      assert(policy, `missing policy for ${s.reason}`);
      assert.equal(Object.isFrozen(policy), true);
      for (const key of REQUIRED_POLICY_KEYS) {
        assert.equal(key in policy, true, `policy ${s.reason} missing key ${key}`);
      }

      const dismissPolicy = WORKER_LIFECYCLE_POLICIES.dismiss_coworker;
      const discardPolicy = WORKER_LIFECYCLE_POLICIES.discard_fork;
      for (const sharedKey of [
        "failRunningReason",
        "nextWorkerState",
        "resetAutoRetry",
        "clearQueuedHumanTurns",
        "cascadeChildren",
        "dropOwnedSnapshots",
        "dismissCoworkerRow",
        "releaseSkillSession",
      ]) {
        assert.equal(
          dismissPolicy[sharedKey],
          discardPolicy[sharedKey],
          `mirror teardown mismatch on ${sharedKey}`,
        );
      }
      assert.deepEqual(
        [...dismissPolicy.dismissAttentionTypes].sort(),
        [...attentionItemTypeSchema.options].sort(),
      );
      assert.deepEqual(
        [...discardPolicy.dismissAttentionTypes].sort(),
        [...attentionItemTypeSchema.options].sort(),
      );
    },
  );
}

function verifyAskRelayEscalatedHumanSettlementAndClaimability() {
  const exitKinds = [
    "human_resolve_with_note",
    "human_resolve_default",
    "human_dismiss",
    "human_cancel",
    "stop_worker",
    "dismiss_coworker",
    "discard_fork",
    "rewind_context_cut",
    "human_direct_turn",
    "startup_orphan",
    "watchdog_stall",
    "workflow_cancel",
  ];

  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-ask-settle-"));
  const ws = join(dir, "ws");
  const sandboxRoot = join(dir, "sandboxes");
  mkdirSync(ws, { recursive: true });
  mkdirSync(sandboxRoot, { recursive: true });
  writeFileSync(join(ws, "app.txt"), "v0\n", "utf8");

  const db = openDatabase(join(dir, "ask-settle.sqlite"));
  const store = new DeskStore(db);
  store.ensureSecretarySession();
  const topic = store.createTopic({
    title: "Ask Relay Lifecycle Topic",
    workspacePath: ws,
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    autoDispatch: true,
  });
  const { ctx } = buildRuntimeCtx({ store, dir, sandboxRoot });
  const watchdog = new TaskWatchdog(ctx, { stallThresholdMs: 5_000 });
  const baseCp = seedBaselineCheckpoint(store, db, topic, ws, null, "base-cp");

  try {
    runProperty(
      "ask_relay_escalated_human_settlement_and_claimability_across_all_exits",
      36,
      (rng, idx) => {
        const exitKind = exitKinds[idx % exitKinds.length];
        const humanExit = exitKind.startsWith("human_") && exitKind !== "human_direct_turn";
        const escalateToHuman = humanExit || rng() < 0.7;
        return {
          idx,
          exitKind,
          escalateToHuman,
          optionCount: 2 + Math.floor(rng() * 2),
        };
      },
      (s) => {
        let worker;
        if (s.exitKind === "discard_fork") {
          const forked = forkCheckpointOp(ctx, {
            checkpointId: baseCp.id,
            name: `Fork-${s.idx}`,
          });
          assert.equal(forked.status, 200);
          worker = forked.data.workerSession;
        } else {
          worker = store.createWorkerSession({
            topicId: topic.id,
            name: `AskWorker-${s.idx}`,
            workerState: "running",
          });
          store.tasks.ensure({
            taskId: worker.id,
            stage: null,
            originText: "run ask task",
          });
        }

        if (s.idx === 0) {
          store.mailbox.setAutoRetryCount(worker.id, 7);
          store.mailbox.setAutoRetryCount("secretary", 3);
          const text = '  <desk-updates kind="workflow_completed">';
          const human = deliverSignal(ctx, "secretary", text, "human");
          assert.equal(human.delivered, "started");
          assert.equal(human.response.userMessage.senderKind, "user");
          assert.equal(store.mailbox.getAutoRetryCount("secretary"), 0);
          assert.equal(store.mailbox.getAutoRetryCount(worker.id), 7);
          store.failAllRunningRuns("secretary", "interrupted");
          const notice = { kind: "worker_done", summary: text };
          assert.equal(noticeSenderKind([notice]), "coworker");
          assert.equal(noticeSenderKind([notice, { kind: "workflow_failed" }]), "workflow");
        }
        const workerEpoch = store.mailbox.bumpThreadEpoch(worker.id);
        const workerFence = mintEpochFenceToken(worker.id, workerEpoch);
        const options = Array.from({ length: s.optionCount }, (_, i) => `Option-${i}`);
        const askRes = handleWorkerAskOp(ctx, {
          worker,
          topic,
          parentThreadId: "secretary",
          fence: workerFence,
          input: {
            question: `Which option for trial #${s.idx}?`,
            options,
            recommendedIndex: 0,
            mustAskHuman: false,
          },
        });
        assert.equal(askRes.accepted, true);
        assert.equal(store.isNoticeTargetClaimable(worker.id), false);

        let attentionItemId = null;
        if (s.escalateToHuman) {
          store.updateWorkerState(worker.id, "waiting_user");
          const secEpoch = store.mailbox.getThreadEpoch("secretary");
          const secFence = mintEpochFenceToken("secretary", secEpoch);
          const esc = handleReplyWorkerAskOp(ctx, {
            fence: secFence,
            input: {
              workerSessionId: worker.id,
              askId: askRes.askId,
              action: "escalate_to_human",
            },
          });
          assert.equal(esc.ok, true);
          assert.equal(esc.action, "escalated_to_human");
          attentionItemId = esc.attentionItemId;
          assert.equal(
            store.mailbox.listWorkerAskRelays(worker.id, true)[0]?.status,
            "escalated_human",
          );
          assert.equal(store.isNoticeTargetClaimable(worker.id), false);
          // An otherwise open card cannot approve an earlier generation or a canceled relay.
          for (const invalidate of [
            () => store.mailbox.bumpThreadEpoch(worker.id),
            () => stopWorkerOp(ctx, worker.id),
          ]) {
            assert.throws(
              () =>
                store.transaction(() => {
                  invalidate();
                  store.updateWorkerState(worker.id, "waiting_user");
                  const stale = resolveAttentionItemOp(ctx, attentionItemId, "resolve");
                  assert.equal(stale.status, 409);
                  assert.equal(store.getAttentionItem(attentionItemId)?.status, "open");
                  assert.equal(store.getWorkerSession(worker.id)?.workerState, "waiting_user");
                  throw new Error("rollback stale generation");
                }),
              /rollback stale generation/,
            );
          }
        }

        if (s.exitKind === "startup_orphan" || s.exitKind === "watchdog_stall") {
          store.updateWorkerState(worker.id, "running");
          store.startRun({
            threadId: worker.id,
            submissionId: `sub-run-${s.idx}`,
            userText: "in-flight turn",
            ownerKind: "secretary",
          });
        }

        if (s.exitKind === "human_resolve_with_note") {
          const res = resolveAttentionItemOp(ctx, attentionItemId, "resolve", `选定方案-${s.idx}`);
          assert.equal(res.status, 200);
          store.updateWorkerState(worker.id, "done");
        } else if (s.exitKind === "human_resolve_default") {
          const res = resolveAttentionItemOp(ctx, attentionItemId, "resolve");
          assert.equal(res.status, 200);
          store.updateWorkerState(worker.id, "done");
        } else if (s.exitKind === "human_dismiss" || s.exitKind === "human_cancel") {
          const decision = s.exitKind === "human_dismiss" ? "dismiss" : "cancel";
          const res = resolveAttentionItemOp(ctx, attentionItemId, decision);
          assert.equal(res.status, 200);
          store.updateWorkerState(worker.id, "idle");
        } else if (s.exitKind === "stop_worker") {
          const res = stopWorkerOp(ctx, worker.id);
          assert.equal(res.status, 200);
        } else if (s.exitKind === "dismiss_coworker") {
          const res = dismissCoworkerOp(ctx, worker.id);
          assert.equal(res.status, 200);
        } else if (s.exitKind === "discard_fork") {
          const res = discardForkOp(ctx, { workerId: worker.id });
          assert.equal(res.status, 200);
        } else if (s.exitKind === "rewind_context_cut") {
          store.transaction(() => {
            applyWorkerLifecycleInTx(store, worker.id, "rewind_context_cut");
            store.updateWorkerState(worker.id, "idle");
          });
        } else if (s.exitKind === "human_direct_turn") {
          const res = deliverSignal(ctx, worker.id, "human direct override", "human", {
            submissionId: `direct-${s.idx}`,
          });
          assert.equal(res.ok, true);
          store.failAllRunningRuns(worker.id, "interrupted");
          store.updateWorkerState(worker.id, "done");
        } else if (s.exitKind === "startup_orphan") {
          reconcileOrphansOnStartupOp(ctx);
        } else if (s.exitKind === "watchdog_stall") {
          watchdog.tick(Date.now() + 60_000);
        } else if (s.exitKind === "workflow_cancel") {
          store.transaction(() => {
            applyWorkerLifecycleInTx(store, worker.id, "workflow_cancel");
          });
        }

        // Universal Invariant 1: ZERO open ask relays remain ('pending_secretary' OR 'escalated_human')
        assert.deepEqual(
          store.mailbox.listWorkerAskRelays(worker.id, true),
          [],
          `open ask relays must be empty after ${s.exitKind}`,
        );
        const readRes = sessionReadOp(ctx, { threadId: worker.id });
        assert.equal(readRes.ok, true);
        assert.equal(
          readRes.pendingAsks.length,
          0,
          `session_read pendingAsks must be 0 after ${s.exitKind}`,
        );

        // Universal Invariant 2: Terminal status in worker_ask_relays matches answer vs cancel semantics
        const closedRelay = store.mailbox
          .listWorkerAskRelays(worker.id, false)
          .find((r) => r.askId === askRes.askId);
        assert(closedRelay, "relay record must remain auditable");
        if (s.exitKind === "human_resolve_with_note" || s.exitKind === "human_resolve_default") {
          assert.equal(closedRelay.status, "answered");
          assert(
            typeof closedRelay.answer === "string" && closedRelay.answer.length > 0,
            "answered human relay must persist decoded answer text",
          );
        } else {
          assert.equal(closedRelay.status, "canceled");
        }

        // Universal Invariant 3: Non-paused, non-dismissed workers regain notice claimability
        const latestWorker = store.getWorkerSession(worker.id);
        if (
          latestWorker &&
          latestWorker.dismissedAt === null &&
          latestWorker.workerState !== "paused" &&
          !store.getActiveRunId(worker.id)
        ) {
          assert.equal(
            store.isNoticeTargetClaimable(worker.id),
            true,
            `worker must regain parent_notice claimability after ${s.exitKind}`,
          );
        }

        // Reset worker to terminal state so subsequent startup_orphan/watchdog trials only touch their own worker
        store.transaction(() => {
          store.failAllRunningRuns(worker.id, "interrupted");
          if (store.getWorkerSession(worker.id)?.dismissedAt === null) {
            store.dismissCoworker(worker.id);
          }
        });
      },
    );
  } finally {
    db.close();
    rmSync(dir, RM_OPTS);
  }
}

async function verifySubtreeQuiescenceAndLateSubworkerWriteFence() {
  const pendingLateSettlements = [];

  runProperty(
    "subtree_quiescence_and_late_subworker_write_fence_under_pause_or_teardown",
    24,
    (rng, idx) => {
      const action = ["stop_worker", "dismiss_coworker", "discard_fork"][idx % 3];
      const forkedParent = action === "discard_fork" || rng() < 0.5;
      return {
        idx,
        action,
        forkedParent,
        childCount: 1 + Math.floor(rng() * 3),
        queuedHumanCount: 1 + Math.floor(rng() * 2),
        hasEscalatedRelay: rng() < 0.7,
        hasReviewCard: rng() < 0.6,
      };
    },
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-pbt-subtree-${s.idx}-`));
      const ws = join(dir, "ws");
      const sandboxRoot = join(dir, "sandboxes");
      mkdirSync(join(ws, "src"), { recursive: true });
      mkdirSync(sandboxRoot, { recursive: true });
      const liveFile = join(ws, "src", "main.txt");
      const baselineContent = `LIVE_BASELINE_${s.idx}\n`;
      writeFileSync(liveFile, baselineContent, "utf8");

      const db = openDatabase(join(dir, "subtree.sqlite"));
      const store = new DeskStore(db);
      store.ensureSecretarySession();
      const topic = store.createTopic({
        title: `Subtree-${s.idx}`,
        workspacePath: ws,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      const { ctx, liveHandles, skillSessions, emittedUpdates } = buildRuntimeCtx({
        store,
        dir,
        sandboxRoot,
      });
      const cp = seedBaselineCheckpoint(store, db, topic, ws, null, "baseline");

      let parentWorker;
      let parentSandboxDir = null;
      if (s.forkedParent) {
        const forked = forkCheckpointOp(ctx, {
          checkpointId: cp.id,
          name: `ForkParent-${s.idx}`,
        });
        assert.equal(forked.status, 200);
        parentWorker = forked.data.workerSession;
        parentSandboxDir = store.snapshots.getById(forked.data.snapshotId)?.sandboxRelDir ?? null;
      } else {
        parentWorker = store.createWorkerSession({
          topicId: topic.id,
          name: `MainParent-${s.idx}`,
          workerState: "running",
        });
        store.tasks.ensure({ taskId: parentWorker.id, stage: null, originText: "parent task" });
      }

      store.updateWorkerState(parentWorker.id, "running");
      const pRun = store.startRun({
        threadId: parentWorker.id,
        submissionId: `p-run-${s.idx}`,
        userText: "parentdelegated",
        ownerKind: "secretary",
      });
      const parentController = new AbortController();
      liveHandles.register({
        threadId: parentWorker.id,
        runId: pRun.runId,
        epoch: store.mailbox.getThreadEpoch(parentWorker.id),
        controller: parentController,
      });
      seedThreadSkills(skillSessions, parentWorker.id, ws, s.idx);

      for (let q = 0; q < s.queuedHumanCount; q += 1) {
        store.mailbox.enqueueHumanTurn({
          threadId: parentWorker.id,
          submissionId: `q-parent-${s.idx}-${q}`,
          text: `queued message ${q}`,
          message: { role: "user", content: `queued message ${q}`, timestamp: Date.now() },
        });
      }

      if (s.hasEscalatedRelay) {
        const card = store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: topic.id,
          workerSessionId: parentWorker.id,
          payload: { summary: "escalated decision", needs_user_input: "choose" },
        });
        store.mailbox.upsertWorkerAskRelay({
          targetThreadId: "secretary",
          askId: `ask_p_${s.idx}`,
          workerSessionId: parentWorker.id,
          topicId: topic.id,
          question: "choose?",
          options: ["X", "Y"],
          receiptIds: [],
          workerEpoch: store.mailbox.getThreadEpoch(parentWorker.id),
          status: "escalated_human",
          attentionItemId: card.id,
        });
      }
      if (s.hasReviewCard) {
        store.createAttentionItem({
          type: "READY_FOR_REVIEW",
          topicId: topic.id,
          workerSessionId: parentWorker.id,
          payload: { status: "done", summary: "review me" },
        });
      }

      const childRecords = [];
      for (let c = 0; c < s.childCount; c += 1) {
        const isSubworker = c === 0 || c % 2 === 0;
        const forkedChild = forkSnapshotOp(ctx, {
          topicId: topic.id,
          ...(parentWorker.activeSnapshotId
            ? { parentSnapshotId: parentWorker.activeSnapshotId }
            : {}),
          branchKey: `child-${c}`,
          sandboxMode: isSubworker ? "cow_isolated" : "readonly_shared",
          createWorker: {
            name: `Child-${c}`,
            agentType: isSubworker ? "worker" : "scout",
            parentThreadId: parentWorker.id,
            depth: 2,
          },
        });
        assert.equal(forkedChild.ok, true);
        const cid = forkedChild.workerThreadId;
        store.sessions.setExecutionConfig(cid, {
          subagentMode: isSubworker ? "subworker" : "scout",
          verifyCommand: null,
        });
        store.updateWorkerState(cid, "running");
        const cRun = store.startRun({
          threadId: cid,
          submissionId: `c-run-${s.idx}-${c}`,
          userText: "child work",
          ownerKind: "system",
        });
        const cController = new AbortController();
        liveHandles.register({
          threadId: cid,
          runId: cRun.runId,
          epoch: store.mailbox.getThreadEpoch(cid),
          controller: cController,
        });
        seedThreadSkills(skillSessions, cid, forkedChild.sandboxDir ?? ws, s.idx * 10 + c);
        store.mailbox.enqueueHumanTurn({
          threadId: cid,
          submissionId: `q-child-${s.idx}-${c}`,
          text: "queued child turn",
          message: { role: "user", content: "queued child turn", timestamp: Date.now() },
        });
        if (isSubworker && forkedChild.sandboxDir) {
          writeFileSync(
            join(forkedChild.sandboxDir, "src", "main.txt"),
            `LATE_SUBWORKER_OVERWRITE_${s.idx}_${c}\n`,
            "utf8",
          );
          store.saveWorkerReceipt(cid, { status: "done", summary: "edited file" }, "done");
        }
        childRecords.push({
          id: cid,
          isSubworker,
          snapshotId: forkedChild.snapshot.id,
          sandboxDir: forkedChild.sandboxDir,
          signal: cController.signal,
        });
      }

      const before = emittedUpdates.length;
      const teardown = () => {
        const result =
          s.action === "stop_worker"
            ? stopWorkerOp(ctx, parentWorker.id)
            : s.action === "dismiss_coworker"
              ? dismissCoworkerOp(ctx, parentWorker.id)
              : discardForkOp(ctx, { workerId: parentWorker.id });
        assert.equal(result.status, 200);
      };
      const assertUnpublished = () => {
        assert.equal(emittedUpdates.length, before);
        assert.equal(parentController.signal.aborted, false);
        assert.equal(skillSessions.hasThreadState(parentWorker.id), true);
        for (const child of childRecords) {
          assert.equal(child.signal.aborted, false);
          assert.equal(skillSessions.hasThreadState(child.id), true);
          if (child.sandboxDir) assert.equal(existsSync(child.sandboxDir), true);
        }
      };
      assert.throws(
        () =>
          store.transaction(() => {
            teardown();
            assertUnpublished();
            throw new Error("outer rollback");
          }),
        /outer rollback/,
      );
      assert.equal(store.getActiveRunId(parentWorker.id), pRun.runId);
      const effects = [];
      store.transaction(() => {
        store.afterCommit(() => effects.push("outer"));
        assert.throws(
          () =>
            store.transaction(() => {
              teardown();
              store.afterCommit(() => effects.push("rolled back"));
              throw new Error("savepoint rollback");
            }),
          /savepoint rollback/,
        );
        store.transaction(() => store.afterCommit(() => effects.push("inner")));
        assert.deepEqual(effects, []);
      });
      assert.deepEqual(effects, ["outer", "inner"]);
      assertUnpublished();
      store.transaction(() => {
        teardown();
        assertUnpublished();
      });
      assert.equal(
        emittedUpdates
          .slice(before)
          .filter(
            ({ reason, refs }) => reason === "worker_updated" && refs.threadId === parentWorker.id,
          ).length,
        1,
      );

      // Universal Subtree Quiescence Invariants (hold across ALL 3 actions!)
      assert.equal(parentController.signal.aborted, true, "parent live handle must abort");
      assert.equal(liveHandles.has(parentWorker.id), false);
      for (const child of childRecords) {
        assert.equal(child.signal.aborted, true, `child ${child.id} live handle must abort`);
      }

      const allThreads = [parentWorker.id, ...childRecords.map((c) => c.id)];
      for (const tid of allThreads) {
        assert.equal(store.getActiveRunId(tid), null, `no running run allowed on ${tid}`);
        assert.equal(store.getWorkerSession(tid)?.workerState, "paused");
        assert.deepEqual(store.mailbox.listWorkerAskRelays(tid, true), []);
        assert.equal(store.mailbox.shiftHumanTurn(tid), null, `queued human_turn leaked on ${tid}`);
      }

      if (s.action === "dismiss_coworker" || s.action === "discard_fork") {
        // Terminal Teardown Bijection Invariants (identical for dismiss_coworker and discard_fork!)
        assert.notEqual(store.getWorkerSession(parentWorker.id)?.dismissedAt, null);
        const openCards = store
          .listAttentionItems({ status: "open", topicId: topic.id })
          .filter((it) => it.workerSessionId && allThreads.includes(it.workerSessionId));
        assert.deepEqual(openCards, [], `open attention cards leaked on ${s.action}`);

        for (const tid of allThreads) {
          assert.equal(
            skillSessions.hasThreadState(tid),
            false,
            `SkillSessionManager leaked thread ${tid} on ${s.action}`,
          );
          assert.equal(store.getWorkerSession(tid)?.activeSnapshotId, null);
        }
        if (parentSandboxDir) {
          assert.equal(existsSync(parentSandboxDir), false, "parent fork sandbox dir leaked");
        }
        for (const child of childRecords) {
          assert.equal(store.snapshots.getById(child.snapshotId)?.status, "dropped");
          if (child.sandboxDir) {
            assert.equal(existsSync(child.sandboxDir), false, "child CoW sandbox dir leaked");
          }
        }
      } else {
        // Non-terminal stop_worker keeps parent skill session & fork snapshot intact for resume
        assert.equal(skillSessions.hasThreadState(parentWorker.id), true);
      }

      pendingLateSettlements.push({
        dir,
        db,
        ctx,
        skillSessions,
        liveFile,
        baselineContent,
        lateChild: childRecords[0],
      });
    },
  );

  // Async verification of late-arriving settleSubagentTurnOp write fence across all 24 trials
  for (const item of pendingLateSettlements) {
    try {
      const handled = await settleSubagentTurnOp(item.ctx, item.lateChild.id, "completed");
      assert.equal(handled, true);
      assert.equal(
        readFileSync(item.liveFile, "utf8"),
        item.baselineContent,
        "late subworker settlement after parent pause/dismiss must NEVER write through to live workspace",
      );
      assert.equal(
        item.ctx.store.snapshots.getById(item.lateChild.snapshotId)?.status,
        "dropped",
        "late subworker snapshot must be dropped when parent is paused/dismissed",
      );
      if (item.lateChild.sandboxDir) {
        assert.equal(existsSync(item.lateChild.sandboxDir), false);
      }
      assert.equal(
        item.skillSessions.hasThreadState(item.lateChild.id),
        false,
        "settled ephemeral subagent must release SkillSessionManager state",
      );
    } finally {
      item.db.close();
      rmSync(item.dir, RM_OPTS);
    }
  }
}

function verifyRewindCheckpointFullAttentionMailboxAndSubagentCleanup() {
  const modes = ["files_only", "files_and_context", "full"];
  runProperty(
    "rewind_checkpoint_full_attention_mailbox_and_subagent_cleanup",
    18,
    (rng, idx) => ({
      idx,
      mode: modes[idx % modes.length],
      hasNeedDecision: rng() < 0.8,
      hasStalledCard: rng() < 0.8,
      hasReviewCard: rng() < 0.8,
    }),
    (s) => {
      const dir = mkdtempSync(join(tmpdir(), `mgb-pbt-rw-lc-${s.idx}-`));
      const ws = join(dir, "ws");
      const sandboxRoot = join(dir, "sandboxes");
      mkdirSync(ws, { recursive: true });
      mkdirSync(sandboxRoot, { recursive: true });
      const targetFile = join(ws, "notes.md");
      writeFileSync(targetFile, "v1-checkpoint\n", "utf8");

      const db = openDatabase(join(dir, "rw.sqlite"));
      const store = new DeskStore(db);
      store.ensureSecretarySession();
      try {
        const topic = store.createTopic({
          title: `RewindLC-${s.idx}`,
          workspacePath: ws,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        });
        const { ctx, skillSessions } = buildRuntimeCtx({ store, dir, sandboxRoot });

        const targetWorker = store.createWorkerSession({
          topicId: topic.id,
          name: "TargetWorker",
          workerState: "idle",
        });
        store.tasks.ensure({ taskId: targetWorker.id, stage: null, originText: "v1" });
        const m1 = store.appendUserMessage(targetWorker.id, "write v1");
        const cp1 = seedBaselineCheckpoint(store, db, topic, ws, targetWorker.id, "cp-v1");
        assert(m1 && cp1.id);

        // Unaffected sibling coworker with an open attention card
        const siblingWorker = store.createWorkerSession({
          topicId: topic.id,
          name: "UnaffectedSibling",
          workerState: "waiting_user",
        });
        const siblingCard = store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: topic.id,
          workerSessionId: siblingWorker.id,
          payload: { summary: "sibling question", needs_user_input: "keep open" },
        });

        // Post-checkpoint mutations on targetWorker + child subagent
        writeFileSync(targetFile, "v2-dirty-detour\n", "utf8");
        store.appendUserMessage(targetWorker.id, "detour message after cp1");
        store.mailbox.enqueueHumanTurn({
          threadId: targetWorker.id,
          submissionId: `rw-q-${s.idx}`,
          text: "queued post-cp turn",
          message: { role: "user", content: "queued post-cp turn", timestamp: Date.now() },
        });

        if (s.hasNeedDecision) {
          const card = store.createAttentionItem({
            type: "NEED_DECISION",
            topicId: topic.id,
            workerSessionId: targetWorker.id,
            payload: { summary: "post-cp decision", needs_user_input: "decide" },
          });
          store.mailbox.upsertWorkerAskRelay({
            targetThreadId: "secretary",
            askId: `rw_ask_${s.idx}`,
            workerSessionId: targetWorker.id,
            topicId: topic.id,
            question: "decide?",
            options: ["1", "2"],
            receiptIds: [],
            workerEpoch: store.mailbox.getThreadEpoch(targetWorker.id),
            status: "escalated_human",
            attentionItemId: card.id,
          });
        }
        if (s.hasStalledCard) {
          store.createAttentionItem({
            type: "STALLED_OR_ERROR",
            topicId: topic.id,
            workerSessionId: targetWorker.id,
            payload: { status: "stalled", summary: "post-cp stall", blocker: "err" },
          });
        }
        if (s.hasReviewCard) {
          store.createAttentionItem({
            type: "READY_FOR_REVIEW",
            topicId: topic.id,
            workerSessionId: targetWorker.id,
            payload: { status: "done", summary: "post-cp review" },
          });
        }

        const childFork = forkSnapshotOp(ctx, {
          topicId: topic.id,
          branchKey: "post-cp-subworker",
          sandboxMode: "cow_isolated",
          createWorker: {
            name: "PostCpChild",
            agentType: "worker",
            parentThreadId: targetWorker.id,
            depth: 2,
          },
        });
        assert.equal(childFork.ok, true);
        store.updateWorkerState(childFork.workerThreadId, "waiting_user");
        seedThreadSkills(skillSessions, childFork.workerThreadId, childFork.sandboxDir, s.idx);

        const rwRes = rewindCheckpointOp(ctx, cp1.id, { mode: s.mode, note: "rewind test" });
        assert.equal(rwRes.status, 200);
        assert.equal(readFileSync(targetFile, "utf8"), "v1-checkpoint\n");

        // Open ask relays on rewound worker are ALWAYS canceled across all rewind modes
        assert.deepEqual(store.mailbox.listWorkerAskRelays(targetWorker.id, true), []);

        // Descendant post-cp subagent is ALWAYS paused, sandbox cleaned, skill session released
        assert.equal(store.getWorkerSession(childFork.workerThreadId)?.workerState, "paused");
        assert.equal(existsSync(childFork.sandboxDir), false);
        assert.equal(skillSessions.hasThreadState(childFork.workerThreadId), false);

        // Unaffected sibling coworker's open attention card is NEVER collateral-dismissed
        assert.equal(store.getAttentionItem(siblingCard.id)?.status, "open");

        const targetOpenCards = store
          .listAttentionItems({ status: "open", topicId: topic.id })
          .filter((it) => it.workerSessionId === targetWorker.id);
        if (s.mode === "files_only") {
          const expectedOpenCount =
            (s.hasNeedDecision ? 1 : 0) + (s.hasStalledCard ? 1 : 0) + (s.hasReviewCard ? 1 : 0);
          assert.equal(targetOpenCards.length, expectedOpenCount);
        } else {
          assert.deepEqual(
            targetOpenCards,
            [],
            `mode=${s.mode} must dismiss READY_FOR_REVIEW, NEED_DECISION, and STALLED_OR_ERROR`,
          );
          assert.equal(
            store.mailbox.shiftHumanTurn(targetWorker.id),
            null,
            `mode=${s.mode} must clear queued human_turns on rewound worker`,
          );
        }
      } finally {
        db.close();
        rmSync(dir, RM_OPTS);
      }
    },
  );
}

export default async function verifyWorkerLifecycleInvariants() {
  verifyPolicyCatalogExhaustivenessAndSymmetry();
  verifyAskRelayEscalatedHumanSettlementAndClaimability();
  await verifySubtreeQuiescenceAndLateSubworkerWriteFence();
  verifyRewindCheckpointFullAttentionMailboxAndSubagentCleanup();
}

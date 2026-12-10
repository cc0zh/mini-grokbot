import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { V1_CAPABILITY_PACK_IDS, workerReceiptSchema } from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { DeskCoordinator } from "../../../dist/orchestration/desk-coordinator.js";
import { recordTaskCompletionCheckpoint } from "../../../dist/orchestration/session-checkpoint.js";
import { rollSessionIfNeeded } from "../../../dist/orchestration/session-handoff.js";
import { createSessionKernel } from "../../../dist/orchestration/session-kernel.js";
import { deliverSignal, steerWorkerOp } from "../../../dist/orchestration/session-mailbox.js";
import {
  applySessionCompactionRoll,
  DefaultCompactorSlot,
  DefaultLivenessPolicySlot,
} from "../../../dist/orchestration/session-slots.js";
import { createDeskAgentRunner } from "../../../dist/runtime/command-desk-agent.js";
import { runSessionLoop } from "../../../dist/runtime/session-loop.js";
import {
  computeTopicConsistentCut,
  createCheckpointFromDiff,
  snapshotBaselineBlobs,
} from "../../../dist/state/checkpoints.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { listMemoryItems } from "../../../dist/state/memory.js";
import {
  bumpThreadEpoch,
  getThreadEpoch,
  isThreadEpochCurrent,
  runFencedCommit,
} from "../../../dist/state/runtime-state.js";
import {
  createStandaloneSessionRow,
  getStandaloneSessionRow,
  getThreadHandoffContext,
} from "../../../dist/state/standalone-sessions.js";
import {
  ensureTaskMeta,
  getTaskMeta,
  isMessageExcludedByRewind,
} from "../../../dist/state/task-meta.js";
import { writeWorkspaceFile } from "../../../dist/state/workspace-fs.js";
import { makeRng, runProperty } from "../pbt-harness.mjs";

function makeQuietRunner() {
  return {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "<desk-updates />",
    formatDeskDispatch: (info) => `dispatched:${info.workerSessionId}`,
    runSecretaryTurn: async () => ({ replyText: "ok", blockedToolAttempts: [] }),
    runWorkerTurn: async () => ({
      replyText: "ok",
      receipt: { status: "done", summary: "ok" },
      blockedToolAttempts: [],
    }),
  };
}

function verifyMidRunSteerPreservesRunningState() {
  runProperty(
    "mid-run-steer-never-locks-human-taken-over-or-aborts",
    10,
    (rng, trialIndex) => ({
      source: trialIndex % 2 === 0 ? "human" : "secretary",
      steerCount: 1 + Math.floor(rng() * 3),
      seed: trialIndex,
    }),
    ({ source, steerCount, seed }) => {
      const db = openDatabase(":memory:");
      const coord = new DeskCoordinator(db, makeQuietRunner(), {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
      });
      try {
        const topic = coord.createTopic({
          title: `SteerTopic-${seed}`,
          autoDispatch: true,
        });
        const dispatched = coord.dispatchWorker({
          topicId: topic.id,
          task: `initial-${seed}`,
          prompt: `initial-${seed}`,
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        assert.equal(dispatched.accepted, true);
        const workerId = dispatched.workerSessionId;

        const controller = new AbortController();
        const deliveredSteers = [];
        coord.ctx.activeWorkers.set(workerId, { controller });
        coord.ctx.activeSteerHandlers.set(workerId, (text) => {
          deliveredSteers.push(text);
          return true;
        });

        for (let i = 0; i < steerCount; i += 1) {
          const text = `steer-${seed}-${i}`;
          const res =
            source === "human"
              ? deliverSignal(coord.ctx, workerId, text, "human", { mode: "steer" })
              : steerWorkerOp(coord.ctx, workerId, text);
          assert.equal(res.ok, true);
          assert.equal(res.delivered, "steered");
          assert.equal(controller.signal.aborted, false, "mid-run steer must never abort run");
          const current = coord.store.getWorkerSession(workerId);
          assert.equal(
            current?.workerState,
            "running",
            "mid-run steer must never flip workerState to human_taken_over",
          );
          assert.equal(
            coord.ctx.activeHumanTurns?.has(workerId) ?? false,
            false,
            "mid-run steer must not mark activeHumanTurns takeover",
          );
        }

        assert.equal(deliveredSteers.length, steerCount);
      } finally {
        coord.stop();
        db.close();
      }
    },
  );
}

async function verifyMidRunSteerAsyncSessionKernel() {
  const db = openDatabase(":memory:");
  let enteredResolve = null;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  let releaseResolve = null;
  const release = new Promise((resolve) => {
    releaseResolve = resolve;
  });
  let sawSteerText = false;
  let observedAbort = false;

  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "<desk-updates />",
    formatDeskDispatch: (info) => `dispatched:${info.workerSessionId}`,
    runSecretaryTurn: async () => ({ replyText: "ok", blockedToolAttempts: [] }),
    runWorkerTurn: async (input) => {
      let steeredPrompt = "";
      input.setSteerHandler?.((text) => {
        steeredPrompt = text;
        sawSteerText = true;
        return true;
      });
      input.signal.addEventListener("abort", () => {
        observedAbort = true;
      });
      enteredResolve();
      await release;
      input.setSteerHandler?.(undefined);
      return {
        replyText: `done:${steeredPrompt}`,
        receipt: { status: "done", summary: `done:${steeredPrompt}` },
        blockedToolAttempts: [],
      };
    },
  };

  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const topic = coord.createTopic({ title: "AsyncSteerTopic", autoDispatch: true });
    const dispatched = coord.dispatchWorker({
      topicId: topic.id,
      task: "async-task",
      prompt: "async-task",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    assert.equal(dispatched.accepted, true);
    const workerId = dispatched.workerSessionId;

    const kernel = createSessionKernel(coord.ctx);
    const bgPromise = kernel.runWorkerInBackground(workerId, "async-task");
    await entered;

    const steerRes = kernel.deliverSignal(workerId, "adjust-scope-midrun", "human", {
      mode: "steer",
    });
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.delivered, "steered");
    assert.equal(
      coord.store.getWorkerSession(workerId)?.workerState,
      "running",
      "live background worker must stay running after steer",
    );
    assert.equal(observedAbort, false);

    releaseResolve();
    await bgPromise;

    assert.equal(sawSteerText, true);
    assert.equal(observedAbort, false);
    assert.equal(coord.store.getWorkerSession(workerId)?.workerState, "done");
  } finally {
    coord.stop();
    db.close();
  }
}

async function verifyTruncatedLengthNeverProducesDoneReceipt() {
  const rng = makeRng(0x72756e63);
  const encoder = new TextEncoder();

  // Exercise runSessionLoop directly across 8 varied truncation cases
  for (let i = 0; i < 8; i += 1) {
    const partial = `部分结论_${i}_${"片段".repeat(1 + Math.floor(rng() * 5))}`;
    const fakeModel = {
      id: "length-check-model",
      name: "length-check-model",
      api: "openai-completions",
      provider: "openai",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32000,
      maxTokens: 256,
    };
    const streamFn = () => {
      const msg = {
        role: "assistant",
        content: [{ type: "text", text: partial }],
        api: fakeModel.api,
        provider: fakeModel.provider,
        model: fakeModel.id,
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "length",
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: msg };
          yield { type: "text_start", contentIndex: 0, partial: msg };
          yield { type: "text_delta", contentIndex: 0, delta: partial, partial: msg };
          yield { type: "text_end", contentIndex: 0, content: partial, partial: msg };
          yield { type: "done", reason: "length", message: msg };
        },
        result: async () => msg,
      };
    };

    const loopRes = await runSessionLoop({
      model: fakeModel,
      streamFn,
      systemPrompt: "sys",
      historyMessages: [],
      promptMessage: `prompt-${i}`,
      tools: [],
      gate: {
        evaluate: () => ({ allowed: true }),
      },
      sessionId: `trunc-${i}`,
      signal: new AbortController().signal,
    });

    assert.equal(loopRes.status, "truncated", `trial ${i}: stopReason=length must yield truncated`);
    assert.equal(loopRes.stopReason, "length");
    assert.equal(loopRes.finalTurnText, "", "truncated turn must not promote finalTurnText");
    assert.equal(encoder.encode(loopRes.lastAnyTurnText).length > 0, true);
  }

  // Exercise desk-worker-turn via loopback HTTP SSE server emitting finish_reason="length"
  const server = createServer(async (req, res) => {
    await Array.fromAsync(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-len",
        object: "chat.completion.chunk",
        created: 1,
        model: "trunc-model",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "截断前一半内容" },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-len",
        object: "chat.completion.chunk",
        created: 1,
        model: "trunc-model",
        choices: [{ index: 0, delta: {}, finish_reason: "length" }],
      })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr === "object");

  const db = openDatabase(":memory:");
  try {
    const store = new CommandDeskStore(db);
    const topic = store.createTopic({
      title: "TruncTopic",
      capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
    });
    const worker = store.createWorkerSession({ topicId: topic.id, name: "TruncWorker" });
    const registry = createTopicCapabilityRegistry((id) => store.getTopicCapabilityPackIds(id));
    const agentRunner = createDeskAgentRunner({
      env: {
        AI_MODE: "live",
        OPENAI_MODEL: "trunc-model",
        OPENAI_API_KEY: "trunc-key",
        OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}`,
      },
      capabilityRegistry: registry,
      workspaceHooks: {
        listProjectFiles: () => ({ ok: false, code: "workspace_not_bound" }),
        readProjectFile: () => ({ ok: false, code: "workspace_not_bound" }),
        writeProjectFile: () => ({ ok: false, code: "workspace_not_bound" }),
        editProjectFile: () => ({ ok: false, code: "workspace_not_bound" }),
        grepProjectFiles: () => ({ ok: false, code: "workspace_not_bound" }),
        findProjectFiles: () => ({ ok: false, code: "workspace_not_bound" }),
        runProjectScript: async () => ({
          ok: false,
          code: "script_failed",
          message: "unused",
        }),
      },
    });

    const outcome = await agentRunner.runWorkerTurn({
      runId: "run-trunc-1",
      threadId: worker.id,
      topic,
      worker,
      inputText: "执行长输出任务",
      history: [],
      handoffSummary: null,
      hardRules: { global: [], topic: [] },
      signal: new AbortController().signal,
      isHumanTakeover: false,
    });

    const receipt = workerReceiptSchema.parse(outcome.receipt);
    assert.notEqual(receipt.status, "done", "truncated output must NEVER produce status=done");
    assert.equal(receipt.status, "error");
    assert.equal(receipt.blocker, "model_output_truncated");
    assert(
      receipt.summary.includes("截断"),
      `truncated receipt summary must disclose truncation, got: ${receipt.summary}`,
    );
  } finally {
    db.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

function verifyFencingTokenRejectsStaleEpoch() {
  runProperty(
    "fencing-token-rejects-stale-epoch-commits",
    12,
    (rng, trialIndex) => ({
      initialBumps: 1 + Math.floor(rng() * 5),
      supersedingBumps: 1 + Math.floor(rng() * 3),
      seed: trialIndex,
    }),
    ({ initialBumps, supersedingBumps, seed }) => {
      const ws = mkdtempSync(path.join(tmpdir(), "pbt-fence-"));
      const db = openDatabase(":memory:");
      const coord = new DeskCoordinator(db, makeQuietRunner(), {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
      });
      try {
        const topic = coord.createTopic({
          title: `FenceTopic-${seed}`,
          workspacePath: ws,
          autoDispatch: true,
        });
        const dispatched = coord.dispatchWorker({
          topicId: topic.id,
          task: `fence-${seed}`,
          prompt: `fence-${seed}`,
          requestedBy: "secretary",
          approvalConfirmed: true,
        });
        assert.equal(dispatched.accepted, true);
        const workerId = dispatched.workerSessionId;
        const worker = coord.store.getWorkerSession(workerId);
        assert(worker);

        let epoch1 = getThreadEpoch(db, workerId);
        for (let i = 0; i < initialBumps; i += 1) {
          epoch1 = bumpThreadEpoch(db, workerId);
        }
        assert.equal(isThreadEpochCurrent(db, workerId, epoch1), true);

        let epoch2 = epoch1;
        for (let i = 0; i < supersedingBumps; i += 1) {
          epoch2 = bumpThreadEpoch(db, workerId);
        }
        assert.equal(isThreadEpochCurrent(db, workerId, epoch1), false);
        assert.equal(isThreadEpochCurrent(db, workerId, epoch2), true);

        let staleExecuted = false;
        const staleRes = runFencedCommit(db, workerId, epoch1, () => {
          staleExecuted = true;
          return "should-not-commit";
        });
        assert.equal(staleRes.committed, false);
        assert.equal(staleRes.code, "stale_epoch");
        assert.equal(staleRes.expectedEpoch, epoch1);
        assert.equal(staleRes.actualEpoch, epoch2);
        assert.equal(staleExecuted, false);

        const baseline = snapshotBaselineBlobs(ws);
        writeWorkspaceFile(ws, "fenced.md", `stale-write-${seed}`);
        const cpStale = recordTaskCompletionCheckpoint(coord.ctx, {
          worker,
          topic,
          baselineManifest: baseline,
          receipt: { status: "done", summary: "stale completion" },
          task: "stale",
          replyText: "stale",
          expectedEpoch: epoch1,
          markDone: true,
        });
        assert.equal(cpStale.staleEpoch, true);
        assert.equal(cpStale.checkpoint, null);
        assert.equal(coord.listCheckpoints(topic.id).data?.checkpoints.length ?? 0, 0);

        const freshRes = runFencedCommit(db, workerId, epoch2, () => "committed");
        assert.equal(freshRes.committed, true);
        assert.equal(freshRes.value, "committed");
      } finally {
        coord.stop();
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    },
  );
}

function verifyCompactorNeverPhysicallyDeletesMessages() {
  runProperty(
    "compactor-never-physically-deletes-messages",
    12,
    (rng, trialIndex) => ({
      sessionKind: ["secretary", "standalone", "worker"][trialIndex % 3],
      msgCount: 4 + Math.floor(rng() * 7),
      force: trialIndex % 2 === 0,
      seed: trialIndex,
    }),
    ({ sessionKind, msgCount, force, seed }) => {
      const db = openDatabase(":memory:");
      const coord = new DeskCoordinator(db, makeQuietRunner(), {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        SESSION_ROLL_TOKENS: "20",
      });
      try {
        const topic = coord.createTopic({ title: `CompactTopic-${seed}`, autoDispatch: true });
        let threadId = "secretary";
        if (sessionKind === "secretary") {
          coord.store.ensureSecretarySession();
          threadId = "secretary";
        } else if (sessionKind === "standalone") {
          const s = coord.store.transaction(() =>
            createStandaloneSessionRow(db, { name: `S-${seed}`, topicId: topic.id }),
          );
          threadId = s.id;
        } else {
          const w = coord.store.createWorkerSession({ topicId: topic.id, name: `W-${seed}` });
          threadId = w.id;
        }

        coord.store.transaction(() => {
          coord.ctx.ensureSystemBots();
          for (let i = 0; i < msgCount; i += 1) {
            const userId = coord.store.appendUserMessage(
              threadId,
              `硬性规则：禁止丢失第 ${i} 条上下文记录。${"补充上下文。".repeat(4)}`,
            );
            assert(userId);
          }
        });

        const beforeRows = db
          .prepare(
            "SELECT id, position, text FROM messages WHERE thread_id = ? ORDER BY position ASC",
          )
          .all(threadId);
        assert.equal(beforeRows.length, msgCount);

        const compactor = new DefaultCompactorSlot();
        const decision = compactor.evaluate({
          db,
          store: coord.store,
          threadId,
          thresholdTokens: 20,
          force,
          reason: `pbt-roll-${seed}`,
        });
        assert.equal(decision.shouldRoll, true);

        const rolled = rollSessionIfNeeded(db, coord.store, threadId, {
          thresholdTokens: 20,
          force,
          reason: `pbt-roll-${seed}`,
        });
        assert(rolled && rolled.rolled === true);

        const afterRollRows = db
          .prepare(
            "SELECT id, position, text FROM messages WHERE thread_id = ? ORDER BY position ASC",
          )
          .all(threadId);
        assert.deepEqual(
          afterRollRows,
          beforeRows,
          `${sessionKind}: rollSessionIfNeeded must NEVER physically delete messages`,
        );

        if (sessionKind === "secretary" || sessionKind === "worker") {
          assert.equal(rolled.activeSessionId, threadId);
          const handoffCtx = getThreadHandoffContext(db, threadId);
          assert(handoffCtx.boundaryMsgId, "in-place roll must set handoff_boundary_msg_id");
        } else {
          assert.notEqual(rolled.activeSessionId, threadId);
          const oldRow = getStandaloneSessionRow(db, threadId);
          const newRow = getStandaloneSessionRow(db, rolled.activeSessionId);
          assert(oldRow?.archivedAt, "old standalone session archived after roll");
          assert.equal(newRow?.parentThreadId, threadId);
        }

        // Also verify applySessionCompactionRoll preserves rows
        if (sessionKind !== "standalone") {
          applySessionCompactionRoll(coord.ctx, compactor, threadId, sessionKind);
          const afterApplyRows = db
            .prepare(
              "SELECT id, position, text FROM messages WHERE thread_id = ? ORDER BY position ASC",
            )
            .all(threadId);
          assert.deepEqual(afterApplyRows, beforeRows);
        }
      } finally {
        coord.stop();
        db.close();
      }
    },
  );
}

function verifyTopicConsistentCutRewind() {
  runProperty(
    "topic-consistent-cut-rewind-excludes-multi-worker-preserves-rules-and-secretary",
    8,
    (rng, trialIndex) => ({
      extraWorkerCount: 1 + Math.floor(rng() * 2),
      postMsgsPerWorker: 1 + Math.floor(rng() * 3),
      seed: trialIndex,
    }),
    ({ extraWorkerCount, postMsgsPerWorker, seed }) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "pbt-cut-"));
      const ws = path.join(rootDir, "ws");
      const globalMemDir = path.join(rootDir, "global-mem");
      const db = openDatabase(":memory:");
      const coord = new DeskCoordinator(
        db,
        makeQuietRunner(),
        {
          DESK_DISABLE_SCHEDULE_RUNNER: "1",
          DESK_DISABLE_WATCHDOG: "1",
        },
        globalMemDir,
      );
      try {
        mkdirSync(ws, { recursive: true });
        writeWorkspaceFile(ws, "plan.md", `v1-${seed}`);
        const topic = coord.createTopic({
          title: `CutTopic-${seed}`,
          workspacePath: ws,
          autoDispatch: true,
        });
        const otherTopic = coord.createTopic({
          title: `OtherTopic-${seed}`,
          autoDispatch: true,
        });

        const globalRule = coord.createMemory({
          scope: "global",
          kind: "rule",
          summary: `全局铁律-${seed}`,
          detail: "回退不得清除主人铁律",
        });
        const topicRule = coord.createMemory({
          scope: "topic",
          topicId: topic.id,
          kind: "rule",
          summary: `主题铁律-${seed}`,
          detail: "回退不得清除主题规则",
        });
        assert.equal(globalRule.status, 201);
        assert.equal(topicRule.status, 201);

        coord.store.transaction(() => {
          coord.store.ensureSecretarySession();
          coord.store.appendUserMessage("secretary", `sec-before-${seed}`);
        });

        const workers = [];
        for (let i = 0; i < 1 + extraWorkerCount; i += 1) {
          const w = coord.store.createWorkerSession({
            topicId: topic.id,
            name: `W-${seed}-${i}`,
          });
          coord.store.transaction(() => {
            ensureTaskMeta(db, { taskId: w.id });
            coord.store.appendUserMessage(w.id, `pre-msg-${i}`);
          });
          workers.push(w);
        }
        const otherWorker = coord.store.createWorkerSession({
          topicId: otherTopic.id,
          name: `OtherW-${seed}`,
        });
        coord.store.transaction(() => {
          coord.store.appendUserMessage(otherWorker.id, `other-pre-${seed}`);
        });

        snapshotBaselineBlobs(ws);
        const preTranscript = coord.store.listMessages(workers[0].id).map((m) => ({ id: m.id }));
        const cp1 = coord.store.transaction(() =>
          createCheckpointFromDiff(db, {
            topicId: topic.id,
            workspacePath: ws,
            baselineManifest: {},
            taskId: workers[0].id,
            kind: "task_complete",
            intentSummary: `cp1-${seed}`,
            transcript: { messages: preTranscript },
          }),
        );

        // Advance timestamps strictly after cp1.createdAt so sibling workers see post-checkpoint messages
        const postBaseMs = Date.parse(cp1.createdAt) + 5_000;
        const postIdsByWorker = new Map();
        coord.store.transaction(() => {
          for (let wIdx = 0; wIdx < workers.length; wIdx += 1) {
            const w = workers[wIdx];
            const ids = [];
            for (let mIdx = 0; mIdx < postMsgsPerWorker; mIdx += 1) {
              const msgId = randomUUID();
              const ts = new Date(postBaseMs + wIdx * 100 + mIdx * 10).toISOString();
              const nextPosRow = db
                .prepare(
                  "SELECT COALESCE(MAX(position), 0) + 1 AS p FROM messages WHERE thread_id = ?",
                )
                .get(w.id);
              db.prepare(
                "INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id) VALUES (?, ?, ?, ?, ?, NULL, NULL)",
              ).run(w.id, msgId, Number(nextPosRow.p), JSON.stringify(`post-${wIdx}-${mIdx}`), ts);
              ids.push(msgId);
            }
            postIdsByWorker.set(w.id, ids);
          }

          // Secretary & other-topic post-checkpoint messages must NEVER be touched
          const secNext = db
            .prepare(
              "SELECT COALESCE(MAX(position), 0) + 1 AS p FROM messages WHERE thread_id = 'secretary'",
            )
            .get();
          db.prepare(
            "INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id) VALUES ('secretary', ?, ?, ?, ?, NULL, NULL)",
          ).run(
            randomUUID(),
            Number(secNext.p),
            JSON.stringify(`sec-post-${seed}`),
            new Date(postBaseMs + 900).toISOString(),
          );
          const otherNext = db
            .prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM messages WHERE thread_id = ?")
            .get(otherWorker.id);
          db.prepare(
            "INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id) VALUES (?, ?, ?, ?, ?, NULL, NULL)",
          ).run(
            otherWorker.id,
            randomUUID(),
            Number(otherNext.p),
            JSON.stringify(`other-post-${seed}`),
            new Date(postBaseMs + 950).toISOString(),
          );
        });

        writeWorkspaceFile(ws, "plan.md", `v2-dirty-${seed}`);

        // Compute consistent cut directly
        const cuts = computeTopicConsistentCut(db, ws, cp1);
        assert.equal(
          cuts.length,
          workers.length,
          "consistent cut covers only topic's worker threads",
        );
        assert.equal(
          cuts.some((c) => c.threadId === "secretary" || c.threadId === otherWorker.id),
          false,
        );
        for (const w of workers) {
          const cut = cuts.find((c) => c.threadId === w.id);
          assert(cut, `missing cut for worker ${w.id}`);
          for (const pid of postIdsByWorker.get(w.id)) {
            assert(
              cut.excludedMessageIds.includes(pid),
              `worker ${w.id} post-checkpoint message ${pid} must be excluded`,
            );
          }
        }

        const rewindRes = coord.rewindCheckpoint(cp1.id, { mode: "full" });
        assert.equal(rewindRes.status, 200, `rewind failed: ${JSON.stringify(rewindRes)}`);
        assert.equal(
          rewindRes.data.excludedMessageCount,
          workers.length * postMsgsPerWorker,
          "rewind must exclude post-checkpoint messages across ALL topic workers",
        );
        assert.equal(readFileSync(path.join(ws, "plan.md"), "utf8"), `v1-${seed}`);

        for (const w of workers) {
          const meta = getTaskMeta(db, w.id);
          for (const pid of postIdsByWorker.get(w.id)) {
            assert.equal(
              isMessageExcludedByRewind(pid, meta?.rewoundMessageGroups),
              true,
              `post-checkpoint message ${pid} must be excluded in taskMeta`,
            );
          }
          // Physical rows remain intact
          const dbMsgs = coord.store.listMessages(w.id);
          assert.equal(dbMsgs.length, 1 + postMsgsPerWorker);
        }

        // Secretary & other-topic messages untouched
        assert.equal(coord.store.listMessages("secretary").length, 2);
        assert.equal(getTaskMeta(db, "secretary"), null);
        assert.equal(coord.store.listMessages(otherWorker.id).length, 2);
        assert.equal(getTaskMeta(db, otherWorker.id)?.rewoundMessageGroups?.length ?? 0, 0);

        // Owner rules 100% preserved in DB and RULES.md mirrors
        const activeGlobalRules = listMemoryItems(db, {
          scope: "global",
          kind: "rule",
          status: "active",
        });
        const activeTopicRules = listMemoryItems(db, {
          scope: "topic",
          topicId: topic.id,
          kind: "rule",
          status: "active",
        });
        assert(activeGlobalRules.some((r) => r.summary === `全局铁律-${seed}`));
        assert(activeTopicRules.some((r) => r.summary === `主题铁律-${seed}`));

        const globalRulesMd = path.join(globalMemDir, "RULES.md");
        const topicRulesMd = path.join(ws, ".desk", "memory", "RULES.md");
        assert(
          existsSync(globalRulesMd) &&
            readFileSync(globalRulesMd, "utf8").includes(`全局铁律-${seed}`),
        );
        assert(
          existsSync(topicRulesMd) &&
            readFileSync(topicRulesMd, "utf8").includes(`主题铁律-${seed}`),
        );
      } finally {
        coord.stop();
        db.close();
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );
}

async function verifyLivenessDeltaBudgetAndAbortCleanup() {
  const liveness = new DefaultLivenessPolicySlot();
  runProperty(
    "liveness-deltas-never-trip-llm-turn-budget",
    12,
    (rng, trialIndex) => ({
      deltaBursts: 45 + Math.floor(rng() * 80),
      turnStarts: 1 + Math.floor(rng() * 4),
      toolStarts: 1 + Math.floor(rng() * 6),
      seed: trialIndex,
    }),
    ({ deltaBursts, turnStarts, toolStarts, seed }) => {
      const state = liveness.createState({
        threadId: `delta-budget-${seed}`,
        sessionKind: "worker",
        nowMs: 1000,
        limits: { maxLlmTurns: 32, maxToolCalls: 64 },
      });
      let nowMs = 1000;
      for (let t = 0; t < turnStarts; t += 1) {
        nowMs += 5;
        assert.notEqual(
          liveness.onActivity(state, { type: "turn_start", cause: "model", nowMs }).action,
          "abort",
        );
        for (let d = 0; d < deltaBursts; d += 1) {
          nowMs += 2;
          for (const evt of [
            { type: "thinking_delta", cause: "model", nowMs },
            { type: "toolcall_delta", cause: "model", nowMs },
            { type: "text_delta", cause: "text", nowMs },
          ]) {
            const dec = liveness.onActivity(state, evt);
            assert.equal(dec, "continue");
          }
        }
        nowMs += 5;
        assert.equal(
          liveness.onActivity(state, { type: "turn_end", cause: "model", nowMs }),
          "continue",
        );
      }
      for (let k = 0; k < toolStarts; k += 1) {
        nowMs += 5;
        assert.notEqual(
          liveness.onActivity(state, { type: "tool_execution_start", cause: "tool", nowMs }).action,
          "abort",
        );
        nowMs += 5;
        assert.equal(
          liveness.onActivity(state, { type: "tool_execution_end", cause: "model", nowMs }),
          "continue",
        );
      }
      assert.equal(state.llmTurnCount, turnStarts);
      assert.equal(state.toolCallCount, toolStarts);
    },
  );

  // Worker deltas (>80 toolcall_delta/thinking_delta) succeed; genuine budget abort cleans up DB cleanly
  for (let i = 0; i < 8; i += 1) {
    const db = openDatabase(":memory:");
    let phase = "deltas_succeed";
    const coord = new DeskCoordinator(
      db,
      {
        ...makeQuietRunner(),
        runWorkerTurn: async (input) => {
          input.onActivity?.({ type: "turn_start", cause: "model" });
          if (phase === "deltas_succeed") {
            for (let d = 0; d < 90; d += 1) {
              input.onActivity?.({ type: "toolcall_delta", cause: "model" });
              input.onActivity?.({ type: "thinking_delta", cause: "model" });
              input.onActivity?.({ type: "text_delta", cause: "text" });
            }
            assert.equal(input.signal.aborted, false, "stream deltas must never abort worker");
            return {
              replyText: `ok-deltas-${i}`,
              receipt: { status: "done", summary: `ok-deltas-${i}` },
              blockedToolAttempts: [],
            };
          }
          for (let t = 0; t < 4; t += 1) {
            input.onActivity?.({ type: "turn_start", cause: "model" });
          }
          assert.equal(input.signal.aborted, true, "exceeding maxLlmTurns must abort worker");
          throw input.signal.reason instanceof Error
            ? input.signal.reason
            : new Error("llm_turn_budget_exceeded");
        },
      },
      {
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_MAX_LLM_TURNS: "3",
      },
    );
    try {
      const topic = coord.createTopic({ title: `LivenessPbt-${i}`, autoDispatch: true });
      const d1 = coord.dispatchWorker({
        topicId: topic.id,
        task: `delta-pass-${i}`,
        prompt: `delta-pass-${i}`,
        requestedBy: "secretary",
        approvalConfirmed: true,
      });
      assert.equal(d1.accepted, true);
      await coord.ctx.runWorkerInBackground(d1.workerSessionId, `delta-pass-${i}`);
      const w1 = coord.store.getWorkerSession(d1.workerSessionId);
      assert.equal(w1?.workerState, "done");
      assert.equal(w1?.lastReceipt?.status, "done");
      assert.equal(coord.store.getActiveRunId(d1.workerSessionId), null);

      phase = "budget_abort";
      const d2 = coord.dispatchWorker({
        topicId: topic.id,
        task: `abort-cleanup-${i}`,
        prompt: `abort-cleanup-${i}`,
        requestedBy: "secretary",
        approvalConfirmed: true,
      });
      assert.equal(d2.accepted, true);
      await coord.ctx.runWorkerInBackground(d2.workerSessionId, `abort-cleanup-${i}`);
      const w2 = coord.store.getWorkerSession(d2.workerSessionId);
      assert.equal(w2?.workerState, "stalled");
      assert.equal(w2?.lastReceipt?.status, "error");
      assert.equal(w2?.lastReceipt?.blocker, "llm_turn_budget_exceeded");
      assert.equal(coord.store.getActiveRunId(d2.workerSessionId), null);
      const latestRun = coord.store.getLatestRun(d2.workerSessionId);
      assert.equal(latestRun?.status, "failed");
      assert.equal(latestRun?.reason, "timeout");
      assert.ok(coord.store.findOpenAttentionForWorker(d2.workerSessionId, "STALLED_OR_ERROR"));
    } finally {
      coord.stop();
      db.close();
    }
  }
}

export default async function verifySessionKernelInvariants() {
  verifyMidRunSteerPreservesRunningState();
  await verifyMidRunSteerAsyncSessionKernel();
  await verifyTruncatedLengthNeverProducesDoneReceipt();
  verifyFencingTokenRejectsStaleEpoch();
  verifyCompactorNeverPhysicallyDeletesMessages();
  verifyTopicConsistentCutRewind();
  await verifyLivenessDeltaBudgetAndAbortCleanup();
}

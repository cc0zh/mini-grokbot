import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { createToolGate, wrapToolsWithGate } from "../../../dist/governance/tool-gate.js";
import { DeskCoordinator } from "../../../dist/orchestration/desk-coordinator.js";
import { DeskEventBus } from "../../../dist/orchestration/desk-events.js";
import { executeSecretaryRunOp } from "../../../dist/orchestration/desk-secretary-runner.js";
import {
  buildSecretaryUserPrompt,
  HISTORY_CHUNK_SIZE,
  SECRETARY_SYSTEM_PROMPT,
  trimThreadHistory,
} from "../../../dist/runtime/desk-context.js";
import {
  createCheckpointFromDiff,
  rewindToCheckpoint,
  snapshotBaselineBlobs,
} from "../../../dist/state/checkpoints.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import {
  createOwnerMemoryItem,
  deleteOwnerMemoryItem,
  listMemoryItems,
  searchMemoryItems,
  updateOwnerMemoryItem,
  upsertAgentMemoryItem,
} from "../../../dist/state/memory.js";
import { syncTopicMemoryMirrors } from "../../../dist/state/memory-mirror.js";
import { listPendingUpdates, upsertPendingUpdate } from "../../../dist/state/runtime-state.js";
import { resolveLiveTargetSessionId } from "../../../dist/state/standalone-sessions.js";
import {
  ensureTaskMeta,
  updateTaskMeta,
  validateTaskStage,
} from "../../../dist/state/task-meta.js";
import { scanWorkspaceManifest, writeWorkspaceFile } from "../../../dist/state/workspace-fs.js";

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function runProperty(name, trials, gen, check, shrink) {
  const rng = makeRng(0x5eed1234 + name.length * 7919);
  for (let i = 0; i < trials; i += 1) {
    const sample = gen(rng, i);
    try {
      check(sample);
    } catch (err) {
      let minimal = sample;
      let lastErr = err;
      if (shrink) {
        for (const candidate of shrink(sample)) {
          try {
            check(candidate);
          } catch (subErr) {
            minimal = candidate;
            lastErr = subErr;
          }
        }
      }
      const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
      throw new Error(
        `PBT [${name}] failed at trial ${i} (shrunk=${JSON.stringify(minimal)}): ${msg}`,
      );
    }
  }
}

function verifyTwoPhaseAtomicRewind() {
  runProperty(
    "atomic-two-phase-rewind",
    16,
    (rng, idx) => ({
      fileCount: 2 + Math.floor(rng() * 5),
      fault: ["missing_blob", "corrupted_blob", "missing_manifest", "corrupted_manifest"][idx % 4],
      seed: idx,
    }),
    ({ fileCount, fault, seed }) => {
      const ws = mkdtempSync(path.join(tmpdir(), "pbt-rewind-"));
      const db = openDatabase(":memory:");
      try {
        const store = new CommandDeskStore(db);
        const topic = store.createTopic({ title: `T-${seed}`, workspacePath: ws });
        for (let i = 0; i < fileCount; i += 1) {
          writeWorkspaceFile(ws, `doc-${i}.md`, `v1-${seed}-${i}`);
        }
        snapshotBaselineBlobs(ws);
        const cp1 = createCheckpointFromDiff(db, {
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: {},
          kind: "manual",
          intentSummary: "v1 baseline",
        });
        for (let i = 0; i < fileCount; i += 1) {
          writeWorkspaceFile(ws, `doc-${i}.md`, `v2-dirty-${seed}-${i}`);
        }
        writeWorkspaceFile(ws, "extra-v2.md", "should-stay-on-failure");
        const beforeFault = scanWorkspaceManifest(ws);

        const cpManifestPath = path.join(ws, ".desk", "checkpoints", `${cp1.id}.json`);
        const parsed = JSON.parse(readFileSync(cpManifestPath, "utf8"));
        const firstHash = Object.values(parsed.treeManifest)[0].sha256;
        const firstBlob = path.join(ws, ".desk", "blobs", firstHash);

        if (fault === "missing_blob") rmSync(firstBlob, { force: true });
        else if (fault === "corrupted_blob") writeFileSync(firstBlob, "CORRUPTED_BYTES", "utf8");
        else if (fault === "missing_manifest") rmSync(cpManifestPath, { force: true });
        else writeFileSync(cpManifestPath, "{bad-json", "utf8");

        const res = rewindToCheckpoint(db, ws, cp1.id);
        assert.equal(res.ok, false, `fault=${fault} must fail`);
        assert.equal(res.code, "manifest_missing");
        const afterFault = scanWorkspaceManifest(ws);
        assert.deepEqual(
          Object.fromEntries(Object.entries(afterFault).map(([k, v]) => [k, v.sha256])),
          Object.fromEntries(Object.entries(beforeFault).map(([k, v]) => [k, v.sha256])),
          "0 disk pollution on failed rewind",
        );
      } finally {
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    },
    (s) => (s.fileCount > 2 ? [{ ...s, fileCount: 2 }] : []),
  );
}

async function verifyMultiDispatchNoOverwrite() {
  const db = openDatabase(":memory:");
  const launched = [];
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "<desk-updates />",
    formatDeskDispatch: (info) => `dispatched:${info.workerSessionId}`,
    async runSecretaryTurn(input) {
      const records = [];
      for (const topic of input.topics) {
        const prompt = `work-for-${topic.id}`;
        const res = input.tools.dispatchWorker({
          topicId: topic.id,
          task: prompt,
          prompt,
          brief: `brief-${topic.title}`,
          requiresApproval: false,
        });
        assert.equal(res.accepted, true);
        records.push({ topicId: topic.id, workerSessionId: res.workerSessionId, prompt });
      }
      return {
        replyText: "all dispatched",
        blockedToolAttempts: [],
        dispatchedWorkers: records,
        workerSessionId: records.at(-1)?.workerSessionId,
        dispatchedTopicId: records.at(-1)?.topicId,
        dispatchedPrompt: records.at(-1)?.prompt,
      };
    },
    async runWorkerTurn() {
      throw new Error("not used");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const t1 = coord.createTopic({ title: "Alpha", autoDispatch: true });
    const t2 = coord.createTopic({ title: "Beta", autoDispatch: true });
    const t3 = coord.createTopic({ title: "Gamma", autoDispatch: true });
    const ctx = coord.ctx;
    ctx.runWorkerInBackground = async (workerSessionId, task) => {
      launched.push({ workerSessionId, task });
    };
    coord.store.ensureSecretarySession();
    ctx.ensureSystemBots();
    const started = coord.store.startDeskRun({
      threadId: "secretary",
      botId: "desk-secretary",
      submissionId: "multi-dispatch-sub",
      userText: "dispatch all 3",
    });
    await executeSecretaryRunOp(ctx, {
      threadId: "secretary",
      sessionKind: "secretary",
      runId: started.runId,
      inputMessage: started.inputMessage,
      inputText: "dispatch all 3",
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(launched.length, 3, "all 3 dispatched workers must launch concurrently");
    assert.equal(new Set(launched.map((x) => x.workerSessionId)).size, 3);
    for (const id of [t1.id, t2.id, t3.id]) {
      assert(
        launched.some((x) => x.task === `work-for-${id}`),
        `missing launch for ${id}`,
      );
    }
  } finally {
    coord.stop();
    db.close();
  }
}

function verifyStopWorkerKillsZombieAndAbortsSignal() {
  const db = openDatabase(":memory:");
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "",
    formatDeskDispatch: () => "",
    runSecretaryTurn: async () => {
      throw new Error("unused");
    },
    runWorkerTurn: async () => {
      throw new Error("unused");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const topic = coord.createTopic({ title: "ZombieCheck", autoDispatch: true });
    const d = coord.dispatchWorker({
      topicId: topic.id,
      task: "long task",
      prompt: "long task",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    assert.equal(d.accepted, true);
    const controller = new AbortController();
    coord.ctx.activeWorkers.set(d.workerSessionId, { controller });
    const res = coord.stopWorker(d.workerSessionId);
    assert.equal(res.status, 200);
    assert.equal(res.workerSession.workerState, "paused");
    assert.equal(controller.signal.aborted, true, "AbortSignal must be aborted synchronously");
    assert.equal(
      coord.ctx.activeWorkers.has(d.workerSessionId),
      false,
      "removed from activeWorkers",
    );
  } finally {
    coord.stop();
    db.close();
  }
}

async function verifySchedulePreservesTaskPromptAndLaunchesWorker() {
  const db = openDatabase(":memory:");
  const launched = [];
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "",
    formatDeskDispatch: () => "",
    runSecretaryTurn: async () => {
      throw new Error("unused");
    },
    runWorkerTurn: async () => {
      throw new Error("unused");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    coord.ctx.runWorkerInBackground = async (workerSessionId, task) => {
      launched.push({ workerSessionId, task });
    };
    // Case 1: approval flow preserves taskPrompt
    const tManual = coord.createTopic({ title: "ManualSched", autoDispatch: false });
    const s1 = coord.createSchedule({
      topicId: tManual.id,
      kind: "recurring",
      cronExpr: "every:10m",
      taskPrompt: "EXACT_MANUAL_SCHEDULE_PROMPT_42",
    });
    assert.equal(s1.status, 201);
    const r1 = coord.runScheduleNow(s1.data.id, { digestInput: "digest-1" });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.attentionCreated, true);
    const resolved = coord.resolveAttentionItem(r1.data.attentionItemId, "approve");
    assert.equal(resolved.status, 200);
    await new Promise((r) => setImmediate(r));
    assert(
      launched.some((x) => x.task === "EXACT_MANUAL_SCHEDULE_PROMPT_42"),
      "approved schedule must preserve taskPrompt and launch worker",
    );

    // Case 2: autoDispatch schedule directly launches worker
    const tAuto = coord.createTopic({ title: "AutoSched", autoDispatch: true });
    const s2 = coord.createSchedule({
      topicId: tAuto.id,
      kind: "recurring",
      cronExpr: "every:10m",
      taskPrompt: "EXACT_AUTO_SCHEDULE_PROMPT_99",
    });
    assert.equal(s2.status, 201);
    const r2 = coord.runScheduleNow(s2.data.id, { digestInput: "digest-2" });
    assert.equal(r2.status, 200);
    await new Promise((r) => setImmediate(r));
    assert(
      launched.some((x) => x.task === "EXACT_AUTO_SCHEDULE_PROMPT_99"),
      "autoDispatch schedule must directly launch worker with exact taskPrompt",
    );
  } finally {
    coord.stop();
    db.close();
  }
}

async function verifyToolGateReadableReason() {
  const capReg = createTopicCapabilityRegistry((id) => (id === "t1" ? ["topic_memory"] : []));
  const cases = [
    {
      sessionKind: "secretary",
      toolName: "write_project_file",
      risk: "write",
      args: { path: "a.md" },
      expected: "secretary_tool_forbidden",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "dispatch_worker",
      risk: "control",
      args: {},
      expected: "worker_control_tool_forbidden",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "web_search",
      risk: "read",
      args: { query: "hi" },
      expected: "capability_not_mounted",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "memory_search",
      risk: "read",
      args: { topicId: "t2", query: "x" },
      expected: "cross_topic_denied",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "memory_upsert",
      risk: "write",
      args: { scope: "global", summary: "a", detail: "b" },
      expected: "scope_forbidden",
    },
  ];
  for (const tc of cases) {
    const gate = createToolGate({
      runId: "r1",
      threadId: "th1",
      botId: "b1",
      hop: 0,
      sessionKind: tc.sessionKind,
      topicId: tc.topicId,
      capabilityRegistry: capReg,
    });
    const decision = gate.evaluate(tc.toolName, tc.risk, tc.args);
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, tc.expected);
    assert(
      typeof decision.reason === "string" && decision.reason.length >= 12,
      "reason must be readable",
    );
    const wrapped = wrapToolsWithGate(
      [
        {
          name: tc.toolName,
          label: tc.toolName,
          description: "",
          parameters: {},
          execute: async () => ({ content: [], details: {} }),
        },
      ],
      gate,
      () => tc.risk,
    );
    const out = await wrapped[0].execute("call-1", tc.args, new AbortController().signal);
    assert.equal(out.isError, true);
    const parsed = JSON.parse(out.content[0].text);
    assert.equal(parsed.code, tc.expected);
    assert.equal(parsed.reason, decision.reason, "wrapToolsWithGate must not swallow reason");
  }
}

function verifyMultiProjectInvariantAndKvCache() {
  runProperty(
    "multi-project-no-blind-dispatch",
    10,
    (rng) => 17 + Math.floor(rng() * 40),
    (topicCount) => {
      const topics = Array.from({ length: topicCount }, (_, i) => ({
        topicId: `topic-${i + 1}`,
        title: `Project ${i + 1}`,
        openAttentionCount: i === 0 ? 1 : 0,
        workers: [
          {
            workerSessionId: `w-${i + 1}`,
            name: `W${i + 1}`,
            state: i === 0 ? "running" : "done",
            latestReceiptOneLiner: null,
          },
        ],
      }));
      const out = buildSecretaryUserPrompt({
        history: [],
        situation: { openAttentionCount: 1, topics },
        currentText: `check Project ${topicCount}`,
        systemPrompt: SECRETARY_SYSTEM_PROMPT,
        tools: [],
        contextWindow: 32_000,
      });
      for (const t of topics) {
        assert(out.userPrompt.includes(t.topicId), `topic ${t.topicId} must never be hidden`);
      }
    },
  );

  // Regression property: chunk-aligned eviction must never round past totalMessages and wipe a fitting recent turn.
  runProperty(
    "chunk-eviction-preserves-fitting-tail",
    16,
    (rng) => ({
      count: 2 + Math.floor(rng() * 20),
      repeatOld: 20 + Math.floor(rng() * 40),
    }),
    ({ count, repeatOld }) => {
      const messages = Array.from({ length: count }, (_, i) => ({
        id: `m-${i}`,
        author: i % 2 === 0 ? "user" : "bot",
        text: i === count - 1 ? "最新一条简短消息" : "历史超长上下文填充内容 ".repeat(repeatOld),
        createdAt: "2026-12-09T00:00:00.000Z",
      }));
      const res = trimThreadHistory({
        messages,
        roleLabels: { user: "user", bot: "assistant" },
        budgetTokens: 200,
        chunkSize: HISTORY_CHUNK_SIZE,
      });
      assert(res.historyIncluded >= 1, "fitting newest turn must never be wiped by chunk rounding");
      assert(res.historyBlock.includes("最新一条简短消息"), "newest turn text must be retained");
    },
    (s) => (s.count > 2 ? [{ ...s, count: 2 }] : []),
  );

  // Native multi-turn messages[] KV cache prefix stability across 1..50 turns with dynamic situation each turn.
  const history = [];
  let prevSerialized = null;
  let totalPrefixChars = 0;
  let totalAllChars = 0;
  let turn50ReuseRatio = 0;
  for (let turn = 1; turn <= 50; turn += 1) {
    const out = buildSecretaryUserPrompt({
      history,
      situation: {
        openAttentionCount: turn % 3,
        topics: [
          {
            topicId: "topic-kv",
            title: `KV Bench Turn ${turn}`,
            openAttentionCount: turn % 3,
            workers: [
              {
                workerSessionId: "w-kv",
                name: "W1",
                state: turn % 2 === 0 ? "running" : "done",
                latestReceiptOneLiner: `status-${turn}`,
              },
            ],
          },
        ],
      },
      currentText: `第 ${turn} 轮请求`,
      systemPrompt: SECRETARY_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });
    // Strict alternation and zero dynamic situation inside cached historyMessages
    for (let i = 0; i < out.historyMessages.length; i += 1) {
      const m = out.historyMessages[i];
      assert.equal(
        m.role,
        i % 2 === 0 ? "user" : "assistant",
        "historyMessages must strictly alternate",
      );
      assert(
        !JSON.stringify(m).includes("<desk-situation"),
        "dynamic situation must stay out of historyMessages",
      );
    }
    assert(
      out.promptMessage.includes("<desk-situation"),
      "dynamic situation must sit in final promptMessage",
    );

    const wireMessages = [
      { role: "system", content: SECRETARY_SYSTEM_PROMPT },
      ...out.historyMessages,
      { role: "user", content: out.promptMessage },
    ];
    const serialized = wireMessages.map((m) => JSON.stringify(m));
    if (prevSerialized) {
      let matchedChars = 0;
      for (let i = 0; i < Math.min(prevSerialized.length, serialized.length); i += 1) {
        if (prevSerialized[i] !== serialized[i]) break;
        matchedChars += serialized[i].length;
      }
      const turnChars = serialized.reduce((acc, s) => acc + s.length, 0);
      totalPrefixChars += matchedChars;
      totalAllChars += turnChars;
      if (turn === 50) turn50ReuseRatio = matchedChars / turnChars;
    }
    prevSerialized = serialized;
    history.push(
      {
        id: `u-${turn}`,
        author: "user",
        text: `第 ${turn} 轮用户需求：请推进任务并核对产物细节 ${"内容".repeat(25)}`,
        createdAt: new Date(turn * 1000).toISOString(),
      },
      {
        id: `b-${turn}`,
        author: "bot",
        text: `已收到第 ${turn} 轮需求，已派发对应 Worker 执行并同步状态 ${"回复".repeat(25)}`,
        createdAt: new Date(turn * 1000 + 500).toISOString(),
      },
    );
  }
  const avgReuseRatio = totalPrefixChars / totalAllChars;
  assert(
    turn50ReuseRatio >= 0.95,
    `Turn-50 native messages[] KV prefix reuse must be >= 95%, got ${(turn50ReuseRatio * 100).toFixed(1)}%`,
  );
  assert(
    avgReuseRatio >= 0.9,
    `1..50 cumulative native messages[] KV prefix reuse must be >= 90%, got ${(avgReuseRatio * 100).toFixed(1)}%`,
  );
}

function verifyMemoryThreeWayConsistency() {
  const ws = mkdtempSync(path.join(tmpdir(), "pbt-mem-"));
  const globalDir = mkdtempSync(path.join(tmpdir(), "pbt-gmem-"));
  const db = openDatabase(":memory:");
  try {
    const store = new CommandDeskStore(db);
    const topic = store.createTopic({ title: "MemConsistency", workspacePath: ws });
    const r1 = createOwnerMemoryItem(db, {
      scope: "topic",
      topicId: topic.id,
      kind: "rule",
      summary: "RuleAlpha",
      detail: "DetailAlpha",
    });
    assert.equal(r1.ok, true);
    const e1 = upsertAgentMemoryItem(db, {
      actorRole: "worker",
      actorTopicId: topic.id,
      summary: "ExpOne",
      detail: "UniqueTokenOne",
    });
    assert.equal(e1.ok, true);
    const e2 = upsertAgentMemoryItem(db, {
      actorRole: "worker",
      actorTopicId: topic.id,
      summary: "ExpTwo",
      detail: "UniqueTokenTwo",
      supersedesId: e1.item.id,
    });
    assert.equal(e2.ok, true);
    updateOwnerMemoryItem(db, r1.item.id, {
      summary: "RuleAlphaUpdated",
      detail: "DetailAlphaUpdated",
    });
    syncTopicMemoryMirrors(db, topic.id, topic.title, ws);

    const ftsHit = searchMemoryItems(db, {
      query: "DetailAlphaUpdated",
      actorRole: "secretary",
      topicId: topic.id,
    });
    assert.equal(ftsHit.ok, true);
    assert(
      ftsHit.items.some((x) => x.id === r1.item.id),
      "FTS5 must match updated main table",
    );
    const rulesMd = readFileSync(path.join(ws, ".desk", "memory", "RULES.md"), "utf8");
    assert(rulesMd.includes("RuleAlphaUpdated"), "RULES.md mirror must match main table");

    deleteOwnerMemoryItem(db, e2.item.id);
    syncTopicMemoryMirrors(db, topic.id, topic.title, ws);
    const ftsGone = searchMemoryItems(db, {
      query: "UniqueTokenTwo",
      actorRole: "secretary",
      topicId: topic.id,
    });
    assert.equal(ftsGone.items.length, 0, "deleted item must be removed from FTS5");
    const active = listMemoryItems(db, { topicId: topic.id, status: "active" });
    assert(
      active.some((x) => x.id === e1.item.id),
      "superseded item restored on delete",
    );
  } finally {
    db.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  }
}

function verifyHandoffStageDedupeAndSseInvariants() {
  const db = openDatabase(":memory:");
  try {
    const store = new CommandDeskStore(db);
    const topic = store.createTopic({ title: "StageTest", stages: ["Draft", "Review", "Ship"] });
    const worker = store.createWorkerSession({
      topicId: topic.id,
      name: "W1",
      workerState: "running",
    });
    ensureTaskMeta(db, { taskId: worker.id, stage: "Draft" });
    assert.equal(validateTaskStage(topic.stages, "IllegalStage").ok, false);
    const m1 = updateTaskMeta(db, topic.stages, worker.id, { stage: "Review" });
    assert.equal(m1.bounceCount, 0);
    const m2 = updateTaskMeta(db, topic.stages, worker.id, { stage: "Draft" });
    assert.equal(m2.bounceCount, 1, "backward transition must increment bounceCount");

    // Callback dedupe idempotency
    const upd = {
      kind: "worker_done",
      wakeSecretary: true,
      topicId: topic.id,
      topicTitle: topic.title,
      workerSessionId: worker.id,
      workerName: "W1",
      summary: "ok",
      blocker: null,
      timestamp: new Date().toISOString(),
    };
    upsertPendingUpdate(db, `worker:${worker.id}`, upd);
    upsertPendingUpdate(db, `worker:${worker.id}`, { ...upd, summary: "ok2" });
    assert.equal(listPendingUpdates(db).length, 1, "callback dedupe must collapse by key");

    // Handoff hop guard
    assert.equal(resolveLiveTargetSessionId(db, "nonexistent-session"), "secretary");

    // SSE monotonic cursor & epoch guard
    const bus = new DeskEventBus(50);
    const f1 = bus.publish("desk.updated", {
      reason: "topic_created",
      topicId: topic.id,
      threadId: null,
      workerSessionId: null,
      attentionItemId: null,
    });
    const f2 = bus.publish("desk.updated", {
      reason: "topic_updated",
      topicId: topic.id,
      threadId: null,
      workerSessionId: null,
      attentionItemId: null,
    });
    assert(f2.id > f1.id, "SSE event IDs must be strictly monotonic");
    assert.equal(bus.accepts("wrong-epoch", f1.id), false, "stale epoch must trigger 409 reset");
    assert.equal(bus.accepts(bus.eventEpoch, f1.id), true);
  } finally {
    db.close();
  }
}

function verifyRewindConcurrencyRaceGuard() {
  const ws = mkdtempSync(path.join(tmpdir(), "pbt-race-"));
  const db = openDatabase(":memory:");
  const runner = {
    getPaidLlmCallCount: () => 0,
    auditDispatchWorker: () => {},
    formatDeskUpdates: () => "",
    formatDeskDispatch: () => "",
    runSecretaryTurn: async () => {
      throw new Error("unused");
    },
    runWorkerTurn: async () => {
      throw new Error("unused");
    },
  };
  const coord = new DeskCoordinator(db, runner, {
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
  });
  try {
    const topic = coord.createTopic({ title: "RaceTopic", workspacePath: ws, autoDispatch: true });
    writeWorkspaceFile(ws, "a.md", "v1");
    snapshotBaselineBlobs(ws);
    const cp = createCheckpointFromDiff(db, {
      topicId: topic.id,
      workspacePath: ws,
      baselineManifest: {},
      kind: "manual",
      intentSummary: "v1",
    });
    writeWorkspaceFile(ws, "a.md", "v2");
    const d = coord.dispatchWorker({
      topicId: topic.id,
      task: "running",
      prompt: "running",
      requestedBy: "secretary",
      approvalConfirmed: true,
    });
    assert.equal(d.accepted, true);
    const blocked = coord.rewindCheckpoint(cp.id);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.code, "worker_running");
    assert.equal(
      readFileSync(path.join(ws, "a.md"), "utf8"),
      "v2",
      "0 mutation while worker running",
    );

    coord.stopWorker(d.workerSessionId);
    const ok = coord.rewindCheckpoint(cp.id);
    assert.equal(ok.status, 200);
    assert.equal(readFileSync(path.join(ws, "a.md"), "utf8"), "v1");
  } finally {
    coord.stop();
    db.close();
    rmSync(ws, { recursive: true, force: true });
  }
}

export default async function verifyPbtInvariants() {
  verifyTwoPhaseAtomicRewind();
  await verifyMultiDispatchNoOverwrite();
  verifyStopWorkerKillsZombieAndAbortsSignal();
  await verifySchedulePreservesTaskPromptAndLaunchesWorker();
  await verifyToolGateReadableReason();
  verifyMultiProjectInvariantAndKvCache();
  verifyMemoryThreeWayConsistency();
  verifyHandoffStageDedupeAndSseInvariants();
  verifyRewindConcurrencyRaceGuard();
  console.log("pbt-invariants: all 9 property & invariant suites passed (0 counterexamples)");
}

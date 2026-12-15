import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS, SECRETARY_TOOL_IDS } from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { CompactionPolicy } from "../../../dist/governance/content-policies.js";
import { DeskEventBus, EventCursorResetError } from "../../../dist/orchestration/desk-events.js";
import { evaluateSessionCompaction } from "../../../dist/orchestration/session-handoff.js";
import { buildContextWindowTelemetry } from "../../../dist/runtime/context-telemetry.js";
import {
  assemblePromptEnvelope,
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  extractBrief,
  formatDeskDispatchEnvelope,
  formatDeskUpdatesEnvelope,
  SECRETARY_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
} from "../../../dist/runtime/desk-context.js";
import { buildSituationXml } from "../../../dist/runtime/desk-prompt-parts.js";
import { createTurnThinkSplitter } from "../../../dist/runtime/session-loop.js";
import { getToolSchemaMeta } from "../../../dist/runtime/tools.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  parseDeskDispatchMessage as parseDeskDispatch,
  parseDeskUpdatesMessage as parseDeskUpdates,
} from "../../../dist/web/state/parsers.js";
import { runProperty } from "../pbt-harness.mjs";

async function verifyEventStreamBusCursorInvariants() {
  const bus = new DeskEventBus();
  for (let i = 1; i <= 4_200; i += 1) {
    bus.publish("desk.text_delta", {
      threadId: "t-sse",
      runId: "r-sse",
      role: "coworker",
      delta: `c-${i}`,
    });
  }
  const floor = bus.floorCursor();
  const head = bus.cursor();
  assert(floor > 0, "buffer eviction must advance floorCursor");

  runProperty(
    "sse-bus-accepts-undefined-epoch-and-rejects-evicted-cursor",
    24,
    (rng, idx) => ({
      staleCursor: Math.floor(rng() * floor),
      validCursor: floor + Math.floor(rng() * (head - floor + 1)),
      badEpoch: `bad-epoch-${idx}`,
    }),
    (s) => {
      assert.equal(bus.accepts(undefined, s.staleCursor), true);
      assert.equal(bus.accepts(bus.eventEpoch, s.staleCursor), false);
      assert.equal(bus.accepts(bus.eventEpoch, s.validCursor), true);
      assert.equal(bus.accepts(s.badEpoch, s.validCursor), false);
    },
  );

  const ac = new AbortController();
  let resetCaught = false;
  try {
    for await (const _frame of bus.follow(0, ac.signal, { strictCursor: true })) {
      break;
    }
  } catch (err) {
    resetCaught = err instanceof EventCursorResetError;
  }
  assert.equal(resetCaught, true, "strictCursor below floor must throw EventCursorResetError");
}

function verifyPrefixCacheAndProtocolFrameInvariants() {
  const secHash = createHash("sha256").update(SECRETARY_SYSTEM_PROMPT).digest("hex");
  const workerHash = createHash("sha256").update(WORKER_SYSTEM_PROMPT).digest("hex");

  runProperty(
    "dispatch-and-updates-protocol-frames-roundtrip",
    24,
    (rng, idx) => ({
      topicId: `topic-${idx}`,
      topicTitle: `项目-${idx}-${Math.floor(rng() * 999)}`,
      workerId: `worker-${idx}`,
      prompt: `执行任务 ${idx} 并验证输出 #${Math.floor(rng() * 9999)}`,
      summary: `完成第 ${idx} 步检查`,
    }),
    (s) => {
      const frame = formatDeskDispatchEnvelope({
        topicId: s.topicId,
        topicTitle: s.topicTitle,
        workerSessionId: s.workerId,
        brief: extractBrief(s.prompt),
        prompt: s.prompt,
      });
      const parsed = parseDeskDispatch(frame);
      assert(parsed !== null);
      assert.equal(parsed.topicId, s.topicId);
      assert.equal(parsed.workerSessionId, s.workerId);
      assert.equal(parsed.prompt, s.prompt);

      const updatesText = formatDeskUpdatesEnvelope([
        {
          kind: "worker_done",
          wakeSecretary: true,
          topicId: s.topicId,
          topicTitle: s.topicTitle,
          workerSessionId: s.workerId,
          workerName: "Worker",
          checkpointId: null,
          summary: s.summary,
          blocker: null,
          needsUserInput: null,
          timestamp: "2026-12-10T00:00:00.000Z",
        },
      ]);
      const parsedUpdates = parseDeskUpdates(updatesText);
      assert(parsedUpdates !== null);
      assert.equal(parsedUpdates.items.length, 1);
      assert.equal(parsedUpdates.items[0].topicId, s.topicId);
      assert.equal(updatesText.includes("recommendedIndex="), false);

      const askUpdateWithRec = formatDeskUpdatesEnvelope([
        {
          kind: "worker_ask",
          wakeSecretary: true,
          topicId: s.topicId,
          topicTitle: s.topicTitle,
          workerSessionId: s.workerId,
          workerName: "Worker",
          summary: "Q",
          blocker: null,
          needsUserInput: "Q",
          decisionOptions: ["方案 A", "方案 B"],
          recommendedIndex: 1,
          askId: "ask_rec",
          timestamp: "2026-12-10T00:00:00.000Z",
        },
      ]);
      assert(askUpdateWithRec.includes('recommendedIndex="1"'));
      assert(askUpdateWithRec.includes("[1] 方案 B（推荐）"));
    },
  );

  runProperty(
    "byte-immutable-prefix-cache-across-dynamic-topic-stages-and-turn-modes",
    24,
    (rng, idx) => ({
      contextWindow: 32_000 + Math.floor(rng() * 96_000),
      ratio: (idx % 10) / 10,
      task1: `整理第 ${idx} 期文档`,
      task2: `追加第 ${idx + 1} 期压测指标`,
      title1: `项目名称A-${idx}`,
      title2: `项目重命名B-${idx}`,
      stages1: ["调研", "成稿"],
      stages2: ["调研", "成稿", "验收"],
      handoff: idx % 2 === 0 ? `已完成前 ${idx} 轮分析` : undefined,
    }),
    (s) => {
      assert.equal(createHash("sha256").update(SECRETARY_SYSTEM_PROMPT).digest("hex"), secHash);
      assert.equal(createHash("sha256").update(WORKER_SYSTEM_PROMPT).digest("hex"), workerHash);

      const used = Math.floor(s.contextWindow * s.ratio);
      const threshold = Math.floor(s.contextWindow * 0.8);
      const shouldRoll = CompactionPolicy.shouldRollHandoff({
        estimatedTokens: used,
        thresholdTokens: threshold,
      });
      if (s.ratio >= 0.9) assert.equal(shouldRoll, true);
      if (s.ratio <= 0.4) assert.equal(shouldRoll, false);
      assert.equal(
        CompactionPolicy.shouldRollHandoff({
          estimatedTokens: 0,
          thresholdTokens: threshold,
          contextOverflow: true,
        }),
        true,
      );

      const sharedRule = {
        id: "rule-1",
        scope: "topic",
        topicId: "topic-fixed",
        kind: "rule",
        source: "owner",
        summary: "所有结论附出处",
        detail: "严禁无依据推断",
        checkpointId: null,
        originMessageId: null,
        status: "active",
        supersededBy: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      const sharedHistory = [
        {
          id: "m-1",
          author: "user",
          text: "第一轮需求",
          createdAt: "2026-01-01T00:00:01.000Z",
        },
        {
          id: "m-2",
          author: "assistant",
          senderKind: "coworker",
          runId: "r-1",
          text: "第一轮交付",
          thinkingText: "这是仅用于前端回看的深度推理过程，绝不可拼入下一轮历史上下文消耗 Token",
          createdAt: "2026-01-01T00:00:02.000Z",
        },
      ];

      // Position-1 systemPrompt AND Position-2 native historyMessages must remain byte-identical
      // even when topicTitle, isHumanTurn, and currentTask change, AND thinkingText must be 100% excluded!
      const wDelegated = buildWorkerUserPrompt({
        history: sharedHistory,
        ...(s.handoff ? { handoffSummary: s.handoff } : {}),
        hardRules: { global: [], topic: [sharedRule] },
        currentTask: s.task1,
        topicMeta: {
          topicId: "topic-fixed",
          topicTitle: s.title1,
          workerName: "W1",
          isHumanTurn: false,
        },
        systemPrompt: WORKER_SYSTEM_PROMPT,
        tools: [],
        contextWindow: s.contextWindow,
      });
      const wHuman = buildWorkerUserPrompt({
        history: sharedHistory,
        ...(s.handoff ? { handoffSummary: s.handoff } : {}),
        hardRules: { global: [], topic: [sharedRule] },
        currentTask: s.task2,
        topicMeta: {
          topicId: "topic-fixed",
          topicTitle: s.title2,
          workerName: "W1-Renamed",
          isHumanTurn: true,
        },
        systemPrompt: WORKER_SYSTEM_PROMPT,
        tools: [],
        contextWindow: s.contextWindow,
      });
      assert.equal(wDelegated.userPrompt.includes("深度推理过程"), false);
      assert.equal(JSON.stringify(wDelegated.historyMessages).includes("深度推理过程"), false);
      assert.equal(
        JSON.stringify(wDelegated.historyMessages),
        JSON.stringify(wHuman.historyMessages),
        "Worker Position-2 native prefix+history messages must stay byte-identical across topic rename, stage edit, and human/delegated switch",
      );
      if (s.handoff) {
        const wNoHandoff = buildWorkerUserPrompt({
          history: sharedHistory,
          hardRules: { global: [], topic: [sharedRule] },
          currentTask: s.task1,
          topicMeta: {
            topicId: "topic-fixed",
            topicTitle: s.title1,
            workerName: "W1",
            isHumanTurn: false,
          },
          systemPrompt: WORKER_SYSTEM_PROMPT,
          tools: [],
          contextWindow: s.contextWindow,
        });
        assert.equal(
          JSON.stringify(wDelegated.historyMessages[0]),
          JSON.stringify(wNoHandoff.historyMessages[0]),
          "Position-2 stablePrefix message must stay byte-identical when Position-3 handoffSummary changes",
        );
        assert(
          JSON.stringify(wDelegated.historyMessages.slice(2)).includes("<handoff-summary>"),
          "handoffSummary must reside in Position-3 anchor rather than Position-2 stablePrefix",
        );
      }
      assert(wHuman.promptMessage.includes('mode="human_direct"'));
      assert(wDelegated.promptMessage.includes('mode="delegated_task"'));

      const secNormal = buildSecretaryUserPrompt({
        history: sharedHistory,
        situation: { openAttentionCount: 0, topics: [] },
        hardRules: { global: [], topic: [sharedRule] },
        currentText: s.task1,
        isUpdatesTurn: false,
        systemPrompt: SECRETARY_SYSTEM_PROMPT,
        tools: [],
        contextWindow: s.contextWindow,
      });
      const secUpdates = buildSecretaryUserPrompt({
        history: sharedHistory,
        situation: { openAttentionCount: 3, topics: [] },
        hardRules: { global: [], topic: [sharedRule] },
        currentText: '<desk-updates count="1" summary="done"></desk-updates>',
        isUpdatesTurn: true,
        systemPrompt: SECRETARY_SYSTEM_PROMPT,
        tools: [],
        contextWindow: s.contextWindow,
      });
      assert.equal(
        JSON.stringify(secNormal.historyMessages),
        JSON.stringify(secUpdates.historyMessages),
        "Control-plane Position-2 native prefix+history messages must stay byte-identical across normal and <desk-updates> turns",
      );
    },
  );
}

function verifyUnifiedPromptEnvelopeAndTelemetryParity() {
  const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);
  runProperty(
    "unified-prompt-envelope-matches-telemetry-chunk-eviction-under-tight-budgets",
    16,
    (rng, idx) => {
      const msgCount = 10 + (idx % 14);
      const history = Array.from({ length: msgCount }, (_, mIdx) => ({
        id: `msg-${idx}-${mIdx}`,
        author: mIdx % 2 === 0 ? "user" : "assistant",
        ...(mIdx % 2 === 1 ? { runId: `run-${idx}-${mIdx}` } : {}),
        text: `第${mIdx}轮上下文压力测试消息内容：${"数据验证与归档摘要".repeat(8 + Math.floor(rng() * 12))}`,
        createdAt: new Date(1_760_000_000_000 + mIdx * 1000).toISOString(),
      }));
      return {
        contextWindow: 5_200 + Math.floor(rng() * 6_000),
        history,
        handoffSummary: idx % 2 === 0 ? `前序滚动交接摘要 #${idx}` : null,
      };
    },
    (s) => {
      const situation = { openAttentionCount: 0, topics: [] };
      const telemetry = buildContextWindowTelemetry({
        collected: {
          current: {
            kind: "dispatcher",
            threadId: "secretary",
            name: "常驻秘书",
            sessionKind: "secretary",
            topicId: null,
            topicTitle: null,
            history: s.history,
            handoffSummary: s.handoffSummary,
            hardRules: { global: [], topic: [] },
            situation,
            hasActiveRun: false,
            rollThresholdTokens: 32_000,
          },
          peers: [],
        },
        env: { OPENAI_CONTEXT_WINDOW: String(s.contextWindow) },
        capabilityRegistry: registry,
      });
      assert.equal(telemetry.historyIncluded + telemetry.historyOmitted, s.history.length);
      assert.equal(
        telemetry.historyOmitted % 8 === 0 || telemetry.historyOmitted + 8 >= s.history.length,
        true,
      );

      const directEnvelope = assemblePromptEnvelope({
        systemPrompt: SECRETARY_SYSTEM_PROMPT,
        tools: SECRETARY_TOOL_IDS.map(getToolSchemaMeta),
        hardRules: { global: [], topic: [] },
        includeRuleDetails: false,
        ...(s.handoffSummary ? { handoffSummary: s.handoffSummary } : {}),
        history: s.history,
        roleLabels: { user: "user", assistant: "secretary" },
        tailBlocks: [buildSituationXml(situation).xml],
        contextWindow: s.contextWindow,
      });
      assert.equal(
        directEnvelope.trimmed.historyIncluded + directEnvelope.trimmed.historyOmitted,
        s.history.length,
      );
      assert.equal(telemetry.historyIncluded, directEnvelope.trimmed.historyIncluded);
      assert.equal(telemetry.historyOmitted, directEnvelope.trimmed.historyOmitted);
    },
  );
}

function verifyThinkSplitterAndZeroTokenExclusion() {
  runProperty(
    "think-splitter-separates-reasoning-and-inline-think-across-arbitrary-chunk-cuts",
    24,
    (rng, idx) => {
      const thinkBody = `推理链#${idx}: 先检查边界 A->B，再验证不变量 ${Math.floor(rng() * 10_000)}`;
      const nativeThink = idx % 2 === 0 ? `原生推理#${idx}: step-1` : "";
      const answerBody = `最终答复#${idx}: 验证通过 🚀`;
      const rawStream = `<think>\n${thinkBody}\n</think>\n${answerBody}`;
      const cuts = [];
      let pos = 0;
      while (pos < rawStream.length) {
        const step = 1 + Math.floor(rng() * 5);
        cuts.push(rawStream.slice(pos, pos + step));
        pos += step;
      }
      return { thinkBody, nativeThink, answerBody, cuts, idx };
    },
    (s) => {
      let streamedText = "";
      let streamedThink = "";
      const splitter = createTurnThinkSplitter({
        onTextDelta: (d) => {
          streamedText += d;
        },
        onThinkingDelta: (d) => {
          streamedThink += d;
        },
      });
      splitter.resetTurn();
      if (s.nativeThink) splitter.pushNativeThinking(s.nativeThink);
      for (const chunk of s.cuts) {
        splitter.pushTextDelta(chunk);
      }
      const turnOut = splitter.flushTurn(null);
      const finalOut = splitter.finalize();
      assert.equal(streamedText, s.answerBody);
      assert.equal(turnOut.turnBody, s.answerBody);
      assert.equal(streamedText.includes("<think>"), false);
      assert.equal(streamedText.includes("</think>"), false);
      assert(streamedThink.includes(s.thinkBody));
      assert(finalOut.thinkingText?.includes(s.thinkBody));
      if (s.nativeThink) assert(finalOut.thinkingText?.includes(s.nativeThink));

      // Context Assembly Iron Law: thinkingText & leading <think> NEVER enter next-turn history
      const canary = `SECRET_THINK_CANARY_${s.idx}_9981`;
      const history = [
        {
          id: `u-${s.idx}`,
          author: "user",
          senderKind: "user",
          text: "请分析模块边界",
          createdAt: "2026-12-11T00:00:01.000Z",
        },
        {
          id: `a-${s.idx}`,
          author: "assistant",
          runId: `r-${s.idx}`,
          senderKind: "coworker",
          thinkingText: `${canary} 详细思维链内容`,
          text: `<think>${canary}</think>\n${s.answerBody}`,
          createdAt: "2026-12-11T00:00:02.000Z",
        },
      ];
      const secToolsMeta = SECRETARY_TOOL_IDS.map(getToolSchemaMeta);
      const secBuilt = buildSecretaryUserPrompt({
        history,
        situation: { openAttentionCount: 0, topics: [] },
        hardRules: { global: [], topic: [] },
        currentText: "继续下一轮",
        isUpdatesTurn: false,
        systemPrompt: SECRETARY_SYSTEM_PROMPT,
        tools: secToolsMeta,
        contextWindow: 32_000,
      });
      const workerBuilt = buildWorkerUserPrompt({
        history,
        hardRules: { global: [], topic: [] },
        currentTask: "继续下一轮实现",
        topicMeta: {
          topicId: "topic-think",
          topicTitle: "思考零泄漏测试",
          workerName: "同事#1",
          isHumanTurn: true,
        },
        systemPrompt: WORKER_SYSTEM_PROMPT,
        tools: secToolsMeta,
        contextWindow: 32_000,
      });
      const serialized = JSON.stringify([secBuilt, workerBuilt]);
      assert.equal(
        serialized.includes(canary),
        false,
        "thinkingText must consume 0 tokens in history",
      );
      assert.equal(serialized.includes("<think>"), false);
    },
  );
}

function verifySituationXmlAndWorkflowPromptInvariants() {
  const escapedRunTitle = '赛马 & "对比" <v1>';
  const situationWithWorkflow = {
    openAttentionCount: 1,
    topics: [
      {
        topicId: "topic-wf-1",
        title: "工作流主题",
        openAttentionCount: 1,
        activeCoworkerCount: 2,
        maxActiveCoworkers: 5,
        workers: [
          {
            workerSessionId: "w-1",
            name: "研发专员",
            agentType: "worker",
            state: "idle",
            latestReceiptOneLiner: null,
          },
        ],
        workflows: [
          {
            workflowRunId: "wf-run-1",
            title: escapedRunTitle,
            presetId: "arena-compare",
            status: "waiting_human",
            stoppedByUser: false,
          },
          {
            workflowRunId: "wf-run-2",
            title: "用户终止流水线",
            presetId: null,
            status: "cancelled",
            stoppedByUser: true,
          },
        ],
      },
    ],
  };
  const built = buildSituationXml(situationWithWorkflow);
  assert(built.xml.includes('coworkers="2/5"'), "topic XML must expose coworkers quota");
  assert(built.xml.includes('agentType="worker"'), "worker XML must expose agentType");
  assert(
    built.xml.includes(
      '<workflow id="wf-run-1" title="赛马 &amp; &quot;对比&quot; &lt;v1&gt;" preset="arena-compare" status="waiting_human" stoppedByUser="false" />',
    ),
    `workflow XML must escape attributes and include metadata: ${built.xml}`,
  );
  assert(
    built.xml.includes(
      '<workflow id="wf-run-2" title="用户终止流水线" preset="" status="cancelled" stoppedByUser="true" />',
    ),
    "cancelled workflow must serialize stoppedByUser=true",
  );

  // When > 16 topics exist, topics with active (running / waiting_human) workflows remain detailed
  const manyTopics = Array.from({ length: 18 }, (_, i) => ({
    topicId: `t-${i}`,
    title: `主题-${i}`,
    openAttentionCount: 0,
    activeCoworkerCount: 0,
    maxActiveCoworkers: 5,
    workers: [],
    workflows:
      i === 17
        ? [
            {
              workflowRunId: "wf-active-17",
              title: "活跃工作流",
              presetId: "tdd-critic-loop",
              status: "running",
              stoppedByUser: false,
            },
          ]
        : [],
  }));
  const crowded = buildSituationXml({ openAttentionCount: 0, topics: manyTopics });
  assert(
    crowded.xml.includes('<topic id="t-17"') && crowded.xml.includes('id="wf-active-17"'),
    "topic with running workflow must remain in detailed <topic> block when > 16 topics",
  );

  for (const token of [
    "dispatch_workflow",
    "cancel_workflow",
    "resume_workflow",
    'stoppedByUser="true"',
    "dismiss_coworker",
  ]) {
    assert(
      SECRETARY_SYSTEM_PROMPT.includes(token),
      `SECRETARY_SYSTEM_PROMPT must include guidance for ${token}`,
    );
  }
}

function assertValidAgentMessageAlternation(messages) {
  let prevRole = null;
  let pendingToolCallId = null;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (pendingToolCallId !== null) {
      assert.equal(m.role, "toolResult", `toolCall at ${i - 1} must be followed by toolResult`);
      assert.equal(m.toolCallId, pendingToolCallId, "toolResult must match preceding toolCallId");
      pendingToolCallId = null;
      prevRole = "toolResult";
      continue;
    }
    if (m.role === "user") {
      assert(
        prevRole === null || prevRole === "assistant",
        `user at ${i} cannot follow ${prevRole}`,
      );
      prevRole = "user";
    } else if (m.role === "assistant") {
      const hasToolCall = Array.isArray(m.content) && m.content.some((c) => c.type === "toolCall");
      assert(
        prevRole === "user" || prevRole === "toolResult",
        `assistant at ${i} must follow user or toolResult, got ${prevRole}`,
      );
      if (hasToolCall) {
        const tc = m.content.find((c) => c.type === "toolCall");
        assert(tc?.id, "toolCall block must carry non-empty id");
        pendingToolCallId = tc.id;
      }
      prevRole = "assistant";
    } else {
      assert.fail(`unexpected standalone role ${m.role} at ${i}`);
    }
  }
  assert.equal(pendingToolCallId, null, "historyMessages cannot end with an unpaired toolCall");
  if (messages.length > 0) {
    assert.equal(
      messages.at(-1)?.role,
      "assistant",
      "non-empty historyMessages must end on assistant",
    );
  }
}

function verifyOrphanFailedRunReceiptsCompactionAndRewindInvariants() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-w4-orphan-pbt-"));
  const expectedWorkerPromptHash = createHash("sha256").update(WORKER_SYSTEM_PROMPT).digest("hex");
  const failReasons = [
    "model_error",
    "timeout",
    "interrupted",
    "context_overflow",
    "model_output_truncated",
  ];

  try {
    runProperty(
      "orphan-failed-run-receipts-replay-compaction-and-rewind-invariants",
      24,
      (rng, idx) => ({
        idx,
        sameTextRetry: idx % 2 === 0,
        failCodeA: failReasons[idx % failReasons.length],
        failCodeB: failReasons[(idx + 1) % failReasons.length],
        extraToolsA: 1 + (idx % 2),
        tokenNoise: Math.floor(rng() * 9000) + 1000,
      }),
      (s) => {
        const wsDir = join(dir, `ws-${s.idx}`);
        mkdirSync(wsDir, { recursive: true });
        const db = openDatabase(join(dir, `db-${s.idx}.sqlite`));
        const store = new DeskStore(db, dir);
        try {
          store.ensureSecretarySession();
          const topic = store.createTopic({
            title: `W4-Topic-${s.idx}`,
            workspacePath: wsDir,
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
            autoDispatch: true,
          });
          const worker = store.createWorkerSession({
            topicId: topic.id,
            name: `Worker-${s.idx}`,
            workerState: "running",
          });
          store.tasks.ensure({
            taskId: worker.id,
            originSessionId: "secretary",
            originText: "Initial W4 Task",
          });

          // Run 1: executes read + write + long script (>800B -> CAS #r_ stub), then FAILS (no assistant row)
          const fileA = `mod_a_${s.idx}.mjs`;
          writeFileSync(join(wsDir, fileA), `export const v = ${s.tokenNoise};\n`, "utf8");
          const prompt1 = `执行阶段一任务 #${s.idx}`;
          const preMsgId1 = store.appendUserMessage(worker.id, prompt1, "secretary");
          const run1 = store.startRun({
            threadId: worker.id,
            submissionId: `sub-1-${s.idx}`,
            userText: prompt1,
            ownerKind: "secretary",
            reuseLatestUserMessage: true,
          });
          assert.equal(run1.inputMessage.id, preMsgId1);

          const longLogA = Array.from(
            { length: 30 },
            (_, line) => `LOG_A_${s.idx}_L${line + 1}_TOKEN_${s.tokenNoise}_PADDING_XXXX`,
          ).join("\n");
          const execs1 = [
            {
              seq: 1,
              toolCallId: `call_a1_${s.idx}`,
              toolName: "write_project_file",
              args: { path: fileA, content: "ok" },
              rawOutput: JSON.stringify({ ok: true, path: fileA }),
              ok: true,
              durationMs: 8,
            },
            {
              seq: 2,
              toolCallId: `call_a2_${s.idx}`,
              toolName: "run_project_script",
              args: { command: "node", args: ["check-a.mjs"] },
              rawOutput: JSON.stringify({ ok: true, exitCode: 0, stdout: longLogA }),
              ok: true,
              durationMs: 19,
            },
            ...(s.extraToolsA > 1
              ? [
                  {
                    seq: 3,
                    toolCallId: `call_a3_${s.idx}`,
                    toolName: "read_project_file",
                    args: { path: fileA },
                    rawOutput: JSON.stringify({ ok: true, content: "export const v = 1;" }),
                    ok: true,
                    durationMs: 4,
                  },
                ]
              : []),
          ];
          // Simulate real-time onToolExecutionHook followed by onBeforeSettleInTx batch write (idempotent!)
          for (const cap of execs1) {
            store.receipts.recordTurnExecutions({
              threadId: worker.id,
              runId: run1.runId,
              workspacePath: wsDir,
              executions: [cap],
            });
          }
          store.receipts.recordTurnExecutions({
            threadId: worker.id,
            runId: run1.runId,
            workspacePath: wsDir,
            executions: execs1,
          });
          store.failRun(worker.id, run1.runId, s.failCodeA);

          assert.equal(
            store.listMessages(worker.id).length,
            1,
            "failed Run must not pollute SQLite messages table with fake assistant rows",
          );
          const receiptsAfter1 = store.receipts.listReplayReceipts(worker.id);
          assert.equal(
            receiptsAfter1.length,
            execs1.length,
            "hook + settle writes must be idempotent",
          );
          assert(receiptsAfter1.every((r) => r.inputMessageId === run1.inputMessage.id));
          const longReceipt1 = receiptsAfter1[1];
          assert.equal(
            longReceipt1.replayText,
            execs1[1].rawOutput,
            "Turn N+1 receipt replayText must stay verbatim (no 800-char post-hoc folding)",
          );
          assert(longReceipt1.replayText.includes(`LOG_A_${s.idx}_L15_TOKEN_${s.tokenNoise}`));

          // Run 2: continuation (either same-text retry without pre-append or new prompt)
          const prompt2 = s.sameTextRetry ? prompt1 : `继续完成阶段二 #${s.idx}`;
          if (!s.sameTextRetry) {
            store.appendUserMessage(worker.id, prompt2, "secretary");
          }
          const run2 = store.startRun({
            threadId: worker.id,
            submissionId: `sub-2-${s.idx}`,
            userText: prompt2,
            ownerKind: "secretary",
            reuseLatestUserMessage: true,
          });
          assert.notEqual(
            run2.inputMessage.id,
            run1.inputMessage.id,
            "continuation Run must never steal failed Run input_message_id even on same-text retry",
          );
          assert.equal(store.listMessages(worker.id).length, 2);

          // Verify role-specs slicing keeps Run 1 input_message_id and drops only Run 2 input_message_id
          const rawActiveForRun2 = store.sessions
            .listMessagesSinceHandoffBoundary(worker.id)
            .filter((m) => m.id !== run2.inputMessage.id);
          assert.deepEqual(
            rawActiveForRun2.map((m) => m.id),
            [run1.inputMessage.id],
          );

          const builtRun2 = buildWorkerUserPrompt({
            history: rawActiveForRun2,
            replayReceipts: receiptsAfter1,
            hardRules: { global: [], topic: [] },
            currentTask: prompt2,
            systemPrompt: WORKER_SYSTEM_PROMPT,
            tools: [],
            contextWindow: 64_000,
          });
          assert.equal(
            createHash("sha256").update(WORKER_SYSTEM_PROMPT).digest("hex"),
            expectedWorkerPromptHash,
          );
          assertValidAgentMessageAlternation(builtRun2.historyMessages);
          const serializedRun2 = JSON.stringify(builtRun2.historyMessages);
          for (const rec of receiptsAfter1) {
            assert(
              serializedRun2.includes(rec.toolCallId),
              `continuation historyMessages must replay toolCallId ${rec.toolCallId}`,
            );
          }
          assert(serializedRun2.includes(`LOG_A_${s.idx}_L15_TOKEN_${s.tokenNoise}`));
          assert.equal(serializedRun2.includes(`[receipt #${longReceipt1.receiptId}`), false);
          assert(serializedRun2.includes("[本轮执行中断，以上为已落盘工具回执。]"));

          // Complete Run 2 normally, then execute Run 3 which modifies rewound file & FAILS
          store.completeRun({
            threadId: worker.id,
            runId: run2.runId,
            replyText: "阶段二收尾完成。",
          });

          const rewoundFile = `rewound_bad_${s.idx}.mjs`;
          writeFileSync(join(wsDir, rewoundFile), "export const bad = true;\n", "utf8");
          const run3 = store.startRun({
            threadId: worker.id,
            submissionId: `sub-3-${s.idx}`,
            userText: `误入歧途分支 #${s.idx}`,
            ownerKind: "secretary",
          });
          const [rewoundReceipt] = store.receipts.recordTurnExecutions({
            threadId: worker.id,
            runId: run3.runId,
            workspacePath: wsDir,
            executions: [
              {
                seq: 1,
                toolCallId: `call_bad_${s.idx}`,
                toolName: "write_project_file",
                args: { path: rewoundFile, content: "bad" },
                rawOutput: JSON.stringify({ ok: true, path: rewoundFile }),
                ok: true,
                durationMs: 5,
              },
            ],
          });
          store.failRun(worker.id, run3.runId, s.failCodeB);

          // Scenario 3: Checkpoint Rewind excludes Run 3's input_message_id
          store.tasks.update([], worker.id, {
            addRewoundGroup: {
              checkpointId: `cp-${s.idx}`,
              anchorMessageId: run2.inputMessage.id,
              excludedMessageIds: [run3.inputMessage.id],
            },
          });

          const taskMetaAfterRewind = store.tasks.get(worker.id);
          const activeAfterRewind = store.sessions
            .listMessagesSinceHandoffBoundary(worker.id)
            .filter(
              (m) =>
                !taskMetaAfterRewind?.rewoundMessageGroups.some((g) =>
                  g.excludedMessageIds.includes(m.id),
                ),
            );
          const allReceipts = store.receipts.listReplayReceipts(worker.id);
          const builtAfterRewind = buildWorkerUserPrompt({
            history: activeAfterRewind,
            replayReceipts: allReceipts,
            hardRules: { global: [], topic: [] },
            currentTask: "回滚后新分支继续",
            systemPrompt: WORKER_SYSTEM_PROMPT,
            tools: [],
            contextWindow: 64_000,
          });
          assertValidAgentMessageAlternation(builtAfterRewind.historyMessages);
          const serializedAfterRewind = JSON.stringify(builtAfterRewind.historyMessages);
          assert(
            serializedAfterRewind.includes(longReceipt1.toolCallId) &&
              serializedAfterRewind.includes(`LOG_A_${s.idx}_L15_TOKEN_${s.tokenNoise}`),
            "pre-checkpoint failed Run receipts must remain replayed after rewind",
          );
          assert.equal(
            serializedAfterRewind.includes(rewoundFile),
            false,
            "rewound failed Run file must be excluded from historyMessages",
          );
          assert.equal(
            serializedAfterRewind.includes(`call_bad_${s.idx}`),
            false,
            "rewound failed Run toolCallId must be excluded from historyMessages",
          );

          // Scenario 2: Session Compaction preserves Run 1 failed anchors, excludes rewound Run 3,
          // keeps CAS inspect_receipt intact, and stops replaying pre-boundary receipts after roll!
          const compacted = evaluateSessionCompaction(store, worker.id, {
            thresholdTokens: 100,
            force: true,
            reason: "W4 滚动压缩验证",
          });
          assert(compacted?.shouldRoll);
          assert(
            compacted.summary.includes(fileA),
            `compaction summary must retain failed Run modified file ${fileA}: ${compacted.summary}`,
          );
          assert(
            compacted.summary.includes(`#${longReceipt1.receiptId}`),
            `compaction summary must retain failed Run receipt anchor #${longReceipt1.receiptId}: ${compacted.summary}`,
          );
          assert.equal(
            compacted.summary.includes(rewoundFile),
            false,
            "compaction summary must exclude rewound failed Run modified file",
          );
          assert.equal(
            compacted.summary.includes(`#${rewoundReceipt.receiptId}`),
            false,
            "compaction summary must exclude rewound failed Run receipt anchor",
          );

          store.sessions.setHandoffBoundary(
            worker.id,
            compacted.summary,
            compacted.keepFromMessageId,
          );

          // CAS Blob remains 100% inspectable after rolling compaction
          const inspected = store.receipts.inspect(
            { receiptId: longReceipt1.receiptId, grep: `TOKEN_${s.tokenNoise}` },
            wsDir,
          );
          assert.equal(inspected.ok, true);
          assert(inspected.content.includes(`LOG_A_${s.idx}_L15_TOKEN_${s.tokenNoise}`));

          // Post-boundary turn must NOT replay pre-boundary tool receipts in historyMessages
          const postBoundaryHistory = store.sessions
            .listMessagesSinceHandoffBoundary(worker.id)
            .filter(
              (m) =>
                !taskMetaAfterRewind?.rewoundMessageGroups.some((g) =>
                  g.excludedMessageIds.includes(m.id),
                ),
            );
          assert.equal(postBoundaryHistory.length, 0);
          const builtPostBoundary = buildWorkerUserPrompt({
            history: postBoundaryHistory,
            replayReceipts: store.receipts.listReplayReceipts(worker.id),
            handoffSummary: compacted.summary,
            hardRules: { global: [], topic: [] },
            currentTask: "压缩边界后继续执行",
            systemPrompt: WORKER_SYSTEM_PROMPT,
            tools: [],
            contextWindow: 64_000,
          });
          assertValidAgentMessageAlternation(builtPostBoundary.historyMessages);
          const hasAnyReplayedToolResult = builtPostBoundary.historyMessages.some(
            (m) => m.role === "toolResult",
          );
          assert.equal(
            hasAnyReplayedToolResult,
            false,
            "post-boundary historyMessages must not replay pre-boundary tool receipts",
          );
          assert(
            JSON.stringify(builtPostBoundary.historyMessages).includes(longReceipt1.receiptId),
            "post-boundary Position-3 <handoff-summary> anchor must still expose #r_ anchor",
          );
        } finally {
          db.close();
        }
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export default async function verifySseAndContextInvariants() {
  await verifyEventStreamBusCursorInvariants();
  verifyPrefixCacheAndProtocolFrameInvariants();
  verifyUnifiedPromptEnvelopeAndTelemetryParity();
  verifyThinkSplitterAndZeroTokenExclusion();
  verifySituationXmlAndWorkflowPromptInvariants();
  verifyOrphanFailedRunReceiptsCompactionAndRewindInvariants();
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CAPABILITY_PACK_IDS, SECRETARY_TOOL_IDS } from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { CompactionPolicy } from "../../../dist/governance/content-policies.js";
import { DeskEventBus, EventCursorResetError } from "../../../dist/orchestration/desk-events.js";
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
import { getToolSchemaMeta } from "../../../dist/runtime/tools.js";
import { parseDeskDispatch, parseDeskUpdates } from "../../../dist/web/desk/parsers.js";
import { runProperty } from "../pbt-harness.mjs";

async function verifyEventStreamBusCursorInvariants() {
  const bus = new DeskEventBus();
  for (let i = 1; i <= 4_200; i += 1) {
    bus.publish("desk.text_delta", {
      threadId: "t-sse",
      runId: "r-sse",
      role: "worker",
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
          runId: "r-1",
          text: "第一轮交付",
          createdAt: "2026-01-01T00:00:02.000Z",
        },
      ];

      // Position-1 systemPrompt AND Position-2 native historyMessages must remain byte-identical
      // even when topicTitle, stages, isHumanTurn, and currentTask change!
      const wDelegated = buildWorkerUserPrompt({
        history: sharedHistory,
        ...(s.handoff ? { handoffSummary: s.handoff } : {}),
        hardRules: { global: [], topic: [sharedRule] },
        currentTask: s.task1,
        topicMeta: {
          topicId: "topic-fixed",
          topicTitle: s.title1,
          workerName: "W1",
          stages: s.stages1,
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
          stages: s.stages2,
          isHumanTurn: true,
        },
        systemPrompt: WORKER_SYSTEM_PROMPT,
        tools: [],
        contextWindow: s.contextWindow,
      });
      assert.equal(
        JSON.stringify(wDelegated.historyMessages),
        JSON.stringify(wHuman.historyMessages),
        "Worker Position-2 native prefix+history messages must stay byte-identical across topic rename, stage edit, and human/delegated switch",
      );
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

export default async function verifySseAndContextInvariants() {
  await verifyEventStreamBusCursorInvariants();
  verifyPrefixCacheAndProtocolFrameInvariants();
  verifyUnifiedPromptEnvelopeAndTelemetryParity();
}

import assert from "node:assert/strict";
import {
  buildSecretaryUserPrompt,
  HISTORY_CHUNK_SIZE,
  SECRETARY_SYSTEM_PROMPT,
  trimThreadHistory,
} from "../../../dist/runtime/desk-context.js";
import { runProperty } from "../pbt-harness.mjs";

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

export default async function verifyContextKvCachePbt() {
  verifyMultiProjectInvariantAndKvCache();
}

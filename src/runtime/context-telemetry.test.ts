import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../contracts/agent-primitives.js";
import { deskContextTelemetrySchema } from "../contracts/workspace-schemas.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { collectSessionContextData } from "../orchestration/context-snapshot.js";
import { SessionStore } from "../state/session-store.js";
import { openDatabase } from "../state/sqlite-executor.js";
import { buildContextWindowTelemetry } from "./context-telemetry.js";
import { TEST_TOOL_POLICY_VIEW } from "./tool-test-fixture.js";

describe("context-telemetry additive budget & role breakdown invariants", () => {
  it("enforces 128k token conservation, peers=0 toggle, secretary 15+2 toolset, scoped topic rules, worker cachedPrefixTokens, subagents XML breakdown, and peerSessions", () => {
    const db = openDatabase(":memory:");
    try {
      const store = new SessionStore(db);
      store.ensureSecretarySession();
      const env: NodeJS.ProcessEnv = {
        OPENAI_MODEL: "telemetry-fixture-model",
        OPENAI_CONTEXT_WINDOW: "128000",
      };
      const capabilityRegistry = createTopicCapabilityRegistry(
        (tid) => store.getTopicCapabilityPackIds(tid),
        TEST_TOOL_POLICY_VIEW,
      );

      // 1. Turn-0 secretary telemetry invariants & tool counts
      const collected0 = collectSessionContextData(store, env, "secretary");
      expect(collected0).not.toBeNull();
      if (!collected0) return;
      const tel0 = deskContextTelemetrySchema.parse(
        buildContextWindowTelemetry({ collected: collected0, env, capabilityRegistry }),
      );
      expect(tel0.contextWindow).toBe(128_000);
      expect(tel0.modelId).toBe("telemetry-fixture-model");
      expect(tel0.segments.reduce((acc, s) => acc + s.tokens, 0)).toBe(tel0.usedTokens);
      expect(tel0.usedTokens + tel0.remainingTokens).toBe(tel0.contextWindow);
      expect(tel0.cachedPrefixTokens + tel0.newInputTokens).toBe(tel0.usedTokens);
      expect(tel0.cachedPrefixTokens).toBe(0);
      expect(tel0.newInputTokens).toBe(tel0.usedTokens);

      const collectedPeersOff = collectSessionContextData(store, env, "secretary", undefined, {
        includePeers: false,
      });
      expect(collectedPeersOff).not.toBeNull();
      if (!collectedPeersOff) return;
      const telPeersOff = deskContextTelemetrySchema.parse(
        buildContextWindowTelemetry({ collected: collectedPeersOff, env, capabilityRegistry }),
      );
      expect(telPeersOff.peerSessions).toHaveLength(0);
      expect(telPeersOff.usedTokens).toBe(tel0.usedTokens);

      const sysTools0 = tel0.segments.find((s) => s.id === "system_tools");
      const capTools0 = tel0.segments.find((s) => s.id === "capability_tools");
      expect(sysTools0?.details).toHaveLength(15);
      expect(capTools0?.details).toHaveLength(2);
      expect(capTools0?.details.some((d) => d.label.includes("memory_read"))).toBe(false);
      expect(capTools0?.details.some((d) => d.label.includes("memory_upsert"))).toBe(false);

      // 2. Scoped topic rule populates rules segment when preferredTopicId is passed
      const topic = store.createTopic({
        title: "上下文遥测项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: null,
      });
      const ruleSummary = "所有接口必须严格保留 UTF-8 文本";
      const nowIso = new Date().toISOString();
      const ruleItem = {
        id: "rule-utf8-1",
        scope: "topic" as const,
        topicId: topic.id,
        kind: "rule" as const,
        summary: ruleSummary,
        detail: `${ruleSummary}并验证往返一致`,
        source: "owner" as const,
        originMessageId: null,
        status: "active" as const,
        supersededBy: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const baseWithTopic = collectSessionContextData(store, env, "secretary", topic.id);
      expect(baseWithTopic).not.toBeNull();
      if (!baseWithTopic) return;
      const collectedWithTopic = {
        ...baseWithTopic,
        current: {
          ...baseWithTopic.current,
          hardRules: { global: [], topic: [ruleItem] },
        },
      };
      const telWithTopic = deskContextTelemetrySchema.parse(
        buildContextWindowTelemetry({ collected: collectedWithTopic, env, capabilityRegistry }),
      );
      const rulesSeg = telWithTopic.segments.find((s) => s.id === "rules");
      expect(rulesSeg?.tokens).toBeGreaterThan(0);
      expect(rulesSeg?.details.some((d) => d.label.includes("UTF-8"))).toBe(true);

      // 3. Completed worker session reports "执行 · ", cachedPrefixTokens > 0, capability tools >= 6, peerSessions, and populates secretary subagents breakdown
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "验证上下文遥测",
      });
      const started = store.startRun({
        threadId: worker.id,
        submissionId: "sub-tel-worker-1",
        userText: "请输出一段简短结论验证上下文遥测。",
        ownerKind: "secretary",
      });
      store.completeRun({
        threadId: worker.id,
        runId: started.runId,
        replyText: "Worker 已完成上下文遥测验证。",
      });
      store.saveWorkerReceipt(
        worker.id,
        {
          status: "done",
          summary: "Worker 已完成上下文遥测验证。",
        },
        "done",
      );

      const workerCollected = collectSessionContextData(store, env, worker.id);
      expect(workerCollected).not.toBeNull();
      if (!workerCollected) return;
      const workerTel = deskContextTelemetrySchema.parse(
        buildContextWindowTelemetry({ collected: workerCollected, env, capabilityRegistry }),
      );
      expect(workerTel.roleLabel.startsWith("执行 · ")).toBe(true);
      expect(workerTel.segments.reduce((acc, s) => acc + s.tokens, 0)).toBe(workerTel.usedTokens);
      expect(workerTel.usedTokens + workerTel.remainingTokens).toBe(workerTel.contextWindow);
      expect(workerTel.cachedPrefixTokens + workerTel.newInputTokens).toBe(workerTel.usedTokens);
      expect(workerTel.cachedPrefixTokens).toBeGreaterThan(0);

      const workerCapTools = workerTel.segments.find((s) => s.id === "capability_tools");
      expect(workerCapTools?.details.length).toBeGreaterThanOrEqual(6);

      const secPeer = workerTel.peerSessions.find((p) => p.threadId === "secretary");
      const workerPeer = workerTel.peerSessions.find((p) => p.threadId === worker.id);
      expect(secPeer?.roleTag).toBe("调度");
      expect(secPeer?.isCurrent).toBe(false);
      expect(workerPeer?.roleTag).toBe("执行");
      expect(workerPeer?.isCurrent).toBe(true);

      const secAfterCollected = collectSessionContextData(store, env, "secretary", topic.id);
      expect(secAfterCollected).not.toBeNull();
      if (!secAfterCollected) return;
      const secAfterTel = deskContextTelemetrySchema.parse(
        buildContextWindowTelemetry({ collected: secAfterCollected, env, capabilityRegistry }),
      );
      const subagentsSeg = secAfterTel.segments.find((s) => s.id === "subagents");
      const subDetailSum = subagentsSeg?.details.reduce((acc, d) => acc + d.tokens, 0) ?? 0;
      expect(subDetailSum).toBeGreaterThan(0);
      expect(subDetailSum).toBeLessThanOrEqual(subagentsSeg?.tokens ?? 0);
    } finally {
      db.close();
    }
  });
});

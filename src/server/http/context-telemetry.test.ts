import { describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { deskContextTelemetrySchema } from "../../shared/http.js";
import { createService } from "./service.js";

describe("context-telemetry additive budget & role breakdown invariants", () => {
  it("enforces 128k token conservation, peers=0 toggle, secretary 15+2 toolset, scoped topic rules, worker cachedPrefixTokens, subagents XML breakdown, and peerSessions", async () => {
    const svc = createService({
      dbPath: ":memory:",
      accessToken: "telemetry",
      env: {
        OPENAI_MODEL: "telemetry-fixture-model",
        OPENAI_CONTEXT_WINDOW: "128000",
      },
    });
    try {
      const { store } = svc.desk;
      const telemetry = async (session: string) => {
        const res = await svc.app.request(`/api/v1/desk/sessions/${session}`, {
          headers: { Authorization: "Bearer telemetry" },
        });
        expect(res.status).toBe(200);
        return deskContextTelemetrySchema.parse((await res.json()).contextTelemetry);
      };
      const tel0 = await telemetry("secretary");
      expect(tel0.contextWindow).toBe(128_000);
      expect(tel0.modelId).toBe("telemetry-fixture-model");
      expect(tel0.segments.reduce((acc, s) => acc + s.tokens, 0)).toBe(tel0.usedTokens);
      expect(tel0.usedTokens + tel0.remainingTokens).toBe(tel0.contextWindow);
      expect(tel0.cachedPrefixTokens + tel0.newInputTokens).toBe(tel0.usedTokens);
      expect(tel0.cachedPrefixTokens).toBe(0);
      expect(tel0.newInputTokens).toBe(tel0.usedTokens);

      const telPeersOff = await telemetry("secretary?peers=0");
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
      const ruleRes = await svc.app.request("/api/v1/desk/memory", {
        method: "POST",
        headers: {
          Authorization: "Bearer telemetry",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "create",
          scope: "topic",
          topicId: topic.id,
          kind: "rule",
          summary: ruleSummary,
          detail: `${ruleSummary}并验证往返一致`,
        }),
      });
      expect(ruleRes.status).toBe(201);
      const telWithTopic = await telemetry(`secretary?topicId=${topic.id}`);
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

      const workerTel = await telemetry(worker.id);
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

      const secAfterTel = await telemetry(`secretary?topicId=${topic.id}`);
      const subagentsSeg = secAfterTel.segments.find((s) => s.id === "subagents");
      const subDetailSum = subagentsSeg?.details.reduce((acc, d) => acc + d.tokens, 0) ?? 0;
      expect(subDetailSum).toBeGreaterThan(0);
      expect(subDetailSum).toBeLessThanOrEqual(subagentsSeg?.tokens ?? 0);
    } finally {
      svc.close();
    }
  });
});

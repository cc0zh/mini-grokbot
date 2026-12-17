import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deskSessionSnapshotSchema } from "../../../dist/contracts/desk-views.js";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { deskContextTelemetrySchema } from "../../../dist/contracts/workspace-schemas.js";
import { createService } from "../../../dist/transport/service.js";
import {
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const TOKEN = `ctx-telemetry-${randomUUID().slice(0, 8)}`;

async function api(app, method, path, body) {
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? JSON.parse(text) : null,
  };
}

export default async function verifyContextTelemetry() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-ctx-telemetry-"));
  const dbPath = join(dir, "ctx-telemetry.sqlite");

  let topicId = "";
  const fixture = await startOpenAiFixture(async ({ res, body }) => {
    const lastMsg = Array.isArray(body?.messages) ? body.messages.at(-1) : null;
    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已派发后台任务整理上下文结构。");
        return;
      }
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
      const userText =
        typeof lastUser?.content === "string"
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.map((p) => p.text ?? "").join("")
            : "";
      if (userText.includes("<desk-updates")) {
        await sseText(res, "后台任务已完成并返回摘要。");
        return;
      }
      await sseToolCalls(res, [
        {
          name: "dispatch_worker",
          arguments: {
            topicId,
            brief: "验证上下文遥测",
            prompt: "请输出一段简短结论验证上下文遥测。",
            requiresApproval: false,
          },
        },
      ]);
      return;
    }
    await sseText(res, "Worker 已完成上下文遥测验证。");
  });

  const service = createService({
    dbPath,
    accessToken: TOKEN,
    env: {
      ...fixture.env,
      OPENAI_CONTEXT_WINDOW: "128000",
    },
  });

  try {
    // 1. Initial secretary telemetry invariants & tool counts
    const secRes0 = await api(service.app, "GET", "/api/v1/desk/sessions/secretary");
    assert.equal(secRes0.status, 200);
    const secSnap0 = deskSessionSnapshotSchema.parse(secRes0.json);
    const tel0 = deskContextTelemetrySchema.parse(secSnap0.contextTelemetry);
    assert.equal(tel0.contextWindow, 128_000);
    assert.equal(tel0.modelId, fixture.model);

    const segSum0 = tel0.segments.reduce((acc, s) => acc + s.tokens, 0);
    assert.equal(segSum0, tel0.usedTokens);
    assert.equal(tel0.usedTokens + tel0.remainingTokens, tel0.contextWindow);
    assert.equal(tel0.cachedPrefixTokens + tel0.newInputTokens, tel0.usedTokens);
    assert.equal(
      tel0.cachedPrefixTokens,
      0,
      "Empty Turn-0 thread must report 0 cached prefix tokens",
    );
    assert.equal(tel0.newInputTokens, tel0.usedTokens);

    const secPeersOff = await api(service.app, "GET", "/api/v1/desk/sessions/secretary?peers=0");
    assert.equal(secPeersOff.status, 200);
    const telPeersOff = deskContextTelemetrySchema.parse(secPeersOff.json.contextTelemetry);
    assert.equal(
      telPeersOff.peerSessions.length,
      0,
      "?peers=0 must omit peer context calculations",
    );
    assert.equal(telPeersOff.usedTokens, tel0.usedTokens);

    const sysTools0 = tel0.segments.find((s) => s.id === "system_tools");
    const capTools0 = tel0.segments.find((s) => s.id === "capability_tools");
    assert.equal(sysTools0?.details.length, 15, "Secretary has 15 control tools");
    assert.equal(capTools0?.details.length, 2, "Secretary has 2 memory/receipt tools");
    assert(
      !capTools0?.details.some((d) => d.label.includes("memory_read")),
      "Secretary shared capability tools must not include memory_read",
    );
    assert(
      !capTools0?.details.some((d) => d.label.includes("memory_upsert")),
      "Secretary shared capability tools must not include retired memory_upsert",
    );

    // 2. Topic + scoped rule populates rules segment when ?topicId= is passed
    const createdTopic = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "上下文遥测项目",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });
    assert.equal(createdTopic.status, 201);
    topicId = createdTopic.json.id;

    const ruleSummary = "所有接口必须严格保留 UTF-8 文本";
    const createdRule = await api(service.app, "POST", "/api/v1/desk/memory", {
      action: "create",
      scope: "topic",
      topicId,
      kind: "rule",
      summary: ruleSummary,
      detail: `${ruleSummary}并验证往返一致`,
    });
    assert.equal(createdRule.status, 201);

    const secResWithTopic = await api(
      service.app,
      "GET",
      `/api/v1/desk/sessions/secretary?topicId=${encodeURIComponent(topicId)}`,
    );
    assert.equal(secResWithTopic.status, 200);
    const telWithTopic = deskContextTelemetrySchema.parse(secResWithTopic.json.contextTelemetry);
    const rulesSeg = telWithTopic.segments.find((s) => s.id === "rules");
    assert(rulesSeg && rulesSeg.tokens > 0, "Scoped topic rule must add tokens to rules segment");
    assert(
      rulesSeg.details.some((d) => d.label.includes("UTF-8")),
      "Rule details should list the active rule",
    );

    // 3. Dispatch a worker and inspect its isolated contextTelemetry & peerSessions
    const sendRes = await api(service.app, "POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "帮我验证一下上下文遥测项目",
      topicId,
    });
    assert.equal(sendRes.status, 200);

    let workerId = "";
    for (let i = 0; i < 80; i += 1) {
      const deskRes = await api(service.app, "GET", "/api/v1/desk");
      const topicView = deskRes.json?.topics?.find((t) => t.id === topicId);
      const worker = topicView?.workers?.[0];
      if (worker && worker.workerState !== "running") {
        workerId = worker.id;
        break;
      }
      await delay(50);
    }
    assert(workerId, "Secretary should dispatch a worker session and finish within timeout");

    const workerRes = await api(
      service.app,
      "GET",
      `/api/v1/desk/sessions/${encodeURIComponent(workerId)}`,
    );
    assert.equal(workerRes.status, 200);
    const workerSnap = deskSessionSnapshotSchema.parse(workerRes.json);

    const workerTel = deskContextTelemetrySchema.parse(workerSnap.contextTelemetry);
    assert(
      workerTel.roleLabel.startsWith("执行 · "),
      `Unexpected roleLabel: ${workerTel.roleLabel}`,
    );
    assert.equal(
      workerTel.segments.reduce((acc, s) => acc + s.tokens, 0),
      workerTel.usedTokens,
    );
    assert.equal(workerTel.usedTokens + workerTel.remainingTokens, workerTel.contextWindow);
    assert.equal(workerTel.cachedPrefixTokens + workerTel.newInputTokens, workerTel.usedTokens);
    assert(
      workerTel.cachedPrefixTokens > 0,
      "Completed worker thread with assistant reply must report positive cachedPrefixTokens",
    );

    const secAfterRes = await api(
      service.app,
      "GET",
      `/api/v1/desk/sessions/secretary?topicId=${encodeURIComponent(topicId)}`,
    );
    assert.equal(secAfterRes.status, 200);
    const secAfterTel = deskContextTelemetrySchema.parse(secAfterRes.json.contextTelemetry);
    const subagentsSeg = secAfterTel.segments.find((s) => s.id === "subagents");
    const subDetailSum = subagentsSeg?.details.reduce((acc, d) => acc + d.tokens, 0) ?? 0;
    assert(
      subagentsSeg && subDetailSum > 0 && subDetailSum <= subagentsSeg.tokens,
      `subagents detail tokens (${subDetailSum}) must reflect real rendered XML <= ${subagentsSeg?.tokens}`,
    );

    const workerCapTools = workerTel.segments.find((s) => s.id === "capability_tools");
    assert(
      workerCapTools && workerCapTools.details.length >= 6,
      "Worker should include mounted capability pack tools",
    );

    const secPeer = workerTel.peerSessions.find((p) => p.threadId === "secretary");
    const workerPeer = workerTel.peerSessions.find((p) => p.threadId === workerId);
    assert(secPeer && secPeer.roleTag === "调度" && !secPeer.isCurrent);
    assert(workerPeer && workerPeer.roleTag === "执行" && workerPeer.isCurrent);
  } finally {
    try {
      service.close();
    } finally {
      try {
        await fixture.close();
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  }
}

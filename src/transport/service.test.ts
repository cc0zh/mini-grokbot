import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DeskCoordinator } from "../orchestration/desk-coordinator.js";
import { createService } from "./service.js";

async function closeServer(srv: Server): Promise<void> {
  srv.closeAllConnections?.();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

async function waitForCondition(desk: DeskCoordinator, predicate: () => boolean): Promise<void> {
  if (predicate()) return;
  const ac = new AbortController();
  const cursor = desk.events.cursor();
  try {
    for await (const _evt of desk.events.follow(cursor, ac.signal)) {
      if (predicate()) {
        ac.abort();
        return;
      }
    }
  } finally {
    ac.abort();
  }
}

function writeOpenAiToolCallSse(
  res: import("node:http").ServerResponse,
  callId: string,
  name: string,
  argsObj: Record<string, unknown>,
): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${callId}`,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name, arguments: JSON.stringify(argsObj) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 15 },
    })}\n\ndata: [DONE]\n\n`,
  );
  res.end();
}

function writeOpenAiTextSse(res: import("node:http").ServerResponse, text: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-text",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 12 },
    })}\n\ndata: [DONE]\n\n`,
  );
  res.end();
}

describe("transport createService end-to-end orchestration invariants", () => {
  const tempDirs: string[] = [];
  const services: Array<{ close(): void }> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (services.length > 0) services.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replays orphan tool receipts from a progress-bearing failed run, allows 1 retryBudget auto-resume, and preserves rules on handoffSession", async () => {
    const ws = makeTempDir("mgb-svc-ws-");
    writeFileSync(path.join(ws, "note.txt"), "initial\n", "utf8");

    let targetTopicId = "";
    let secCallNum = 0;
    let workerCallNum = 0;
    let secCallbackWithBudgetSeen = false;
    let replayedReceiptSeenInRetry = false;

    const llmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        const sessionHdr = String(req.headers["x-magpie-session"] ?? "");

        if (sessionHdr === "desk:secretary") {
          secCallNum += 1;
          if (secCallNum === 1) {
            writeOpenAiToolCallSse(res, "call_sec_init", "dispatch_worker", {
              topicId: targetTopicId,
              brief: "Update note.txt",
              prompt: "Write updated-by-run-1 to note.txt",
              agentType: "general",
            });
            return;
          }
          if (secCallNum === 2) {
            writeOpenAiTextSse(res, "已安排驻场同事处理 note.txt。");
            return;
          }
          if (bodyRaw.includes("<desk-updates>") && !secCallbackWithBudgetSeen) {
            const wsMatch = /workerSessionId=\\?"([^"\\]+)\\?"/.exec(bodyRaw);
            if (
              wsMatch?.[1] &&
              (bodyRaw.includes('retryBudget=\\"1\\"') || bodyRaw.includes('retryBudget="1"'))
            ) {
              secCallbackWithBudgetSeen = true;
              writeOpenAiToolCallSse(res, "call_sec_retry", "dispatch_worker", {
                topicId: targetTopicId,
                workerSessionId: wsMatch[1],
                brief: "Resume after mid-run error",
                prompt: "Verify note.txt and finish.",
              });
              return;
            }
          }
          writeOpenAiTextSse(res, "已完成收尾汇总。");
          return;
        }

        // Data-plane coworker session
        workerCallNum += 1;
        if (workerCallNum === 1) {
          writeOpenAiToolCallSse(res, "call_w_write", "write_project_file", {
            path: "note.txt",
            content: "updated-by-run-1\n",
          });
          return;
        }
        if (workerCallNum === 2) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "400 synthetic mid-run model failure" } }));
          return;
        }
        if (bodyRaw.includes("write_project_file") && bodyRaw.includes("note.txt")) {
          replayedReceiptSeenInRetry = true;
        }
        writeOpenAiTextSse(res, "已在续跑轮确认 note.txt 写入完成。");
      });
    });

    await once(llmServer.listen(0, "127.0.0.1"), "listening");
    const port = (llmServer.address() as AddressInfo).port;

    try {
      const syntheticKey = ["unit", "svc", "key"].join("-");
      const svc = createService({
        dbPath: ":memory:",
        accessToken: "unit-access-token",
        builtinSkillsDir: null,
        globalSkillsDir: null,
        env: {
          OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OPENAI_API_KEY: syntheticKey,
          OPENAI_MODEL: "unit-model",
          DESK_LLM_RETRY_BASE_MS: "0",
          DESK_LLM_STREAM_MAX_RETRIES: "0",
          DESK_DISABLE_SCHEDULE_RUNNER: "1",
          DESK_DISABLE_WATCHDOG: "1",
          DESK_DISABLE_MEMORY_COMPACTION: "1",
        },
      });
      services.push(svc);

      const topic = svc.desk.createTopic({
        title: "Resilience Service Topic",
        workspacePath: ws,
        autoDispatch: true,
        capabilityPackIds: ["project_fs", "topic_memory"],
      });
      targetTopicId = topic.id;

      svc.desk.createMemory({
        scope: "topic",
        topicId: topic.id,
        kind: "rule",
        summary: "Preserve audit trail in handoff",
        detail: "Never lose active rules across handoff compaction.",
      });

      const sendRes = await svc.desk.sendMessage("secretary", {
        submissionId: "sub_sec_start",
        text: "Please update note.txt in Resilience Service Topic",
      });
      expect(sendRes.status).toBe(200);

      await waitForCondition(svc.desk, () => {
        const workers = svc.desk.store.transaction(() =>
          svc.desk.store.listWorkerSessions(topic.id),
        );
        const w = workers[0];
        const secIdle = svc.desk.store.transaction(
          () => svc.desk.store.getActiveRunId("secretary") === null,
        );
        return Boolean(w && w.workerState === "done" && workerCallNum >= 3 && secIdle);
      });

      expect(readFileSync(path.join(ws, "note.txt"), "utf8")).toBe("updated-by-run-1\n");
      expect(secCallbackWithBudgetSeen).toBe(true);
      expect(replayedReceiptSeenInRetry).toBe(true);

      const workers = svc.desk.store.transaction(() => svc.desk.store.listWorkerSessions(topic.id));
      const workerId = workers[0]?.id ?? "";
      expect(workerId.length).toBeGreaterThan(0);

      // Force session handoff compaction and verify active rule + modified file anchor survive in summary
      const handoff = svc.desk.handoffSession(workerId, "unit_compaction_check");
      expect(handoff.status).toBe(200);
      if (handoff.status === 200) {
        expect(handoff.data.handoffSummary).toContain("Preserve audit trail in handoff");
        expect(handoff.data.handoffSummary).toContain("note.txt");
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      await closeServer(llmServer);
    }
  });
});

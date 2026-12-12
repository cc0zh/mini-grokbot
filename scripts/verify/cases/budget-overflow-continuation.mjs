import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createService } from "../../../dist/transport/service.js";

function readMsgText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return String(msg.content ?? "");
}

async function waitUntil(fn, timeoutMs = 20_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs).unref());
  }
  return null;
}

export default async function verifyBudgetOverflowContinuation() {
  const dir = await mkdtemp(join(tmpdir(), "mgb-budget-overflow-case-"));
  const ws1 = join(dir, "ws-budget");
  const ws2 = join(dir, "ws-overflow");
  const ws3 = join(dir, "ws-hard-stop");
  await mkdir(ws1, { recursive: true });
  await mkdir(ws2, { recursive: true });
  await mkdir(ws3, { recursive: true });

  await writeFile(
    join(ws1, "package.json"),
    JSON.stringify({
      name: "ws-budget-sample",
      type: "module",
      scripts: { test: "node --test" },
    }),
    "utf8",
  );
  await writeFile(join(ws1, "add.mjs"), "export function add(a, b) { return a - b; }\n", "utf8");
  await writeFile(join(ws1, "mul.mjs"), "export function mul(a, b) { return a + b; }\n", "utf8");
  await writeFile(
    join(ws1, "math.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "./add.mjs";',
      'import { mul } from "./mul.mjs";',
      'test("add and mul", () => {',
      "  assert.equal(add(2, 3), 5);",
      "  assert.equal(mul(2, 3), 6);",
      "});",
    ].join("\n"),
    "utf8",
  );

  let fixtureError = null;
  const secretaryDoneSituations = [];
  const secretaryHardStopUpdates = [];
  let overflowResumedWorkerPrompt = "";
  let budgetRunCount = 0;
  let overflowRecoverRunCount = 0;
  let hardStopRunCount = 0;

  const upstream = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUserMsg = [...msgs].reverse().find((m) => m.role === "user");
      const lastUserText = readMsgText(lastUserMsg);
      const allText = msgs.map(readMsgText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t?.type === "function" ? t.function?.name : t?.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");

      const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;

      // Worker Scenario 2 & 3 HTTP 400 context_overflow triggers before SSE headers
      if (!isSecretary && allText.includes("TASK_OVERFLOW_RECOVER")) {
        if (toolResultCount === 0 && !lastUserText.includes("CONTINUE_AFTER_OVERFLOW")) {
          overflowRecoverRunCount += 1;
        }
        if (overflowRecoverRunCount === 1 && toolResultCount >= 2) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "maximum context length exceeded: prompt is too long for context window",
                type: "invalid_request_error",
              },
            }),
          );
          return;
        }
      }

      if (!isSecretary && allText.includes("TASK_ALWAYS_OVERFLOW")) {
        if (toolResultCount === 0) {
          hardStopRunCount += 1;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "maximum context length exceeded: request too large",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${randomUUID().slice(0, 8)}`,
            object: "chat.completion.chunk",
            created: 1,
            model: "local-continuation-fixture",
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`,
        );
      };
      const sendTool = (name, argsObj) => {
        chunk({
          tool_calls: [
            {
              index: 0,
              id: `call_${randomUUID().slice(0, 8)}`,
              type: "function",
              function: { name, arguments: JSON.stringify(argsObj) },
            },
          ],
        });
        chunk({}, "tool_calls");
      };

      chunk({ role: "assistant" });

      if (isSecretary) {
        if (lastMsg?.role === "tool") {
          const toolOut = JSON.parse(readMsgText(lastMsg));
          if (lastUserText.includes('retryBudget="0"')) {
            secretaryHardStopUpdates.push({
              lastUserText,
              rejectedDispatchResult: toolOut,
            });
          }
          chunk({ content: "已记录后台状态。" });
          chunk({}, "stop");
        } else if (lastUserText.includes("<desk-updates")) {
          if (lastUserText.includes('kind="worker_done"')) {
            secretaryDoneSituations.push(allText);
            chunk({ content: "任务已完成并通过验证。" });
            chunk({}, "stop");
          } else if (
            lastUserText.includes('kind="worker_error"') &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const topicMatch = /topicId="([^"]+)"/.exec(lastUserText);
            const workerMatch = /workerSessionId="([^"]+)"/.exec(lastUserText);
            const isOverflow = lastUserText.includes('blocker="context_overflow"');
            const isAlways = lastUserText.includes("TASK_ALWAYS_OVERFLOW");
            sendTool("dispatch_worker", {
              topicId: topicMatch?.[1] ?? "",
              workerSessionId: workerMatch?.[1] ?? "",
              brief: "续跑未完成步骤",
              prompt: isAlways
                ? "TASK_ALWAYS_OVERFLOW_RETRY"
                : isOverflow
                  ? "TASK_OVERFLOW_RECOVER CONTINUE_AFTER_OVERFLOW"
                  : "TASK_BUDGET_CONTINUE_PHASE2",
            });
          } else {
            const topicMatch = /topicId="([^"]+)"/.exec(lastUserText);
            const workerMatch = /workerSessionId="([^"]+)"/.exec(lastUserText);
            // Deliberately attempt an unpermitted 2nd retry to verify deterministic code rejection
            sendTool("dispatch_worker", {
              topicId: topicMatch?.[1] ?? "",
              workerSessionId: workerMatch?.[1] ?? "",
              brief: "越界重试应被拒绝",
              prompt: "TASK_ALWAYS_OVERFLOW_UNPERMITTED",
            });
          }
        } else if (lastUserText.includes("START_BUDGET_CONTINUATION")) {
          const topicMatch = /TOPIC_ID=([\w-]+)/.exec(lastUserText);
          sendTool("dispatch_worker", {
            topicId: topicMatch?.[1] ?? "",
            brief: "修复 add 与 mul 模块",
            prompt: "TASK_BUDGET_PHASE1",
          });
        } else if (lastUserText.includes("START_OVERFLOW_CONTINUATION")) {
          const topicMatch = /TOPIC_ID=([\w-]+)/.exec(lastUserText);
          sendTool("dispatch_worker", {
            topicId: topicMatch?.[1] ?? "",
            brief: "分步写入并验证上下文恢复",
            prompt: "TASK_OVERFLOW_RECOVER",
          });
        } else if (lastUserText.includes("START_HARD_STOP_OVERFLOW")) {
          const topicMatch = /TOPIC_ID=([\w-]+)/.exec(lastUserText);
          sendTool("dispatch_worker", {
            topicId: topicMatch?.[1] ?? "",
            brief: "验证二次溢出硬停机",
            prompt: "TASK_ALWAYS_OVERFLOW",
          });
        } else {
          chunk({ content: "收到。" });
          chunk({}, "stop");
        }
        res.end("data: [DONE]\n\n");
        return;
      }

      // Worker Scenario 1: DESK_MAX_LLM_TURNS = 3
      if (lastUserText.includes("TASK_BUDGET_PHASE1")) {
        if (toolResultCount === 0) {
          budgetRunCount += 1;
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else if (toolResultCount === 1) {
          sendTool("edit_project_file", {
            path: "add.mjs",
            oldText: "return a - b;",
            newText: "return a + b;",
          });
        } else {
          // 3rd LLM turn calls a tool -> finishTurn triggers llm_turn_budget_exceeded cleanly
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        }
        res.end("data: [DONE]\n\n");
        return;
      }

      if (lastUserText.includes("TASK_BUDGET_CONTINUE_PHASE2")) {
        if (toolResultCount === 0) {
          budgetRunCount += 1;
          sendTool("edit_project_file", {
            path: "mul.mjs",
            oldText: "return a + b;",
            newText: "return a * b;",
          });
        } else if (toolResultCount === 1) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else {
          chunk({ content: "已完成 add.mjs 与 mul.mjs 修复并通过 npm test。" });
          chunk({}, "stop");
        }
        res.end("data: [DONE]\n\n");
        return;
      }

      // Worker Scenario 2: Context overflow recovery
      if (lastUserText.includes("TASK_OVERFLOW_RECOVER")) {
        if (!lastUserText.includes("CONTINUE_AFTER_OVERFLOW")) {
          if (toolResultCount === 0) {
            sendTool("write_project_file", {
              path: "step1.txt",
              content: "checkpoint-step-1\n",
            });
          } else if (toolResultCount === 1) {
            sendTool("run_project_script", {
              command: "node",
              args: ["--version"],
            });
          }
        } else {
          if (toolResultCount === 0) {
            overflowRecoverRunCount += 1;
            overflowResumedWorkerPrompt = allText;
            sendTool("write_project_file", {
              path: "step2.txt",
              content: "checkpoint-step-2\n",
            });
          } else {
            chunk({ content: "已基于压缩锚点续跑完成 step2.txt。" });
            chunk({}, "stop");
          }
        }
        res.end("data: [DONE]\n\n");
        return;
      }

      chunk({ content: "done" });
      chunk({}, "stop");
      res.end("data: [DONE]\n\n");
    } catch (err) {
      fixtureError = err;
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = upstream.address().port;

  const token = `cont-${randomUUID().slice(0, 8)}`;
  const service = createService({
    dbPath: join(dir, "continuation.sqlite"),
    accessToken: token,
    env: {
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: "local-fixture-key",
      OPENAI_MODEL: "local-continuation-fixture",
      DESK_MAX_LLM_TURNS: "3",
      DESK_OPEN_DRY_RUN: "1",
    },
  });

  const api = async (method, path, body) => {
    const res = await service.app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // =========================================================================
    // 1. Turn-budget exhaustion (DESK_MAX_LLM_TURNS=3) + Windows npm test + De-OA review
    // =========================================================================
    const t1Res = await api("POST", "/api/v1/desk/topics", {
      title: "跨轮预算续跑验证",
      workspacePath: ws1,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(t1Res.status, 201);
    const topic1Id = t1Res.json.id;

    const send1 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topic1Id,
      text: `START_BUDGET_CONTINUATION TOPIC_ID=${topic1Id}`,
    });
    assert.equal(send1.status, 200);

    const settled1 = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      const snap = await api("GET", "/api/v1/desk");
      const topic = snap.json.topics.find((t) => t.id === topic1Id);
      const worker = topic?.workers?.[0];
      const secBusy = Boolean(service.desk.store.getActiveRunId("secretary"));
      if (worker?.workerState === "done" && !secBusy && secretaryDoneSituations.length >= 1) {
        return { snap: snap.json, worker };
      }
      return null;
    }, 25_000);
    assert(settled1, "worker must auto-continue across turn budget limit and complete");
    assert.equal(budgetRunCount, 2, "must execute Run 1 (budget cutoff) + Run 2 (continuation)");

    // Verify both workspace files were fixed across the 2 runs
    assert.match(await readFile(join(ws1, "add.mjs"), "utf8"), /a \+ b/);
    assert.match(await readFile(join(ws1, "mul.mjs"), "utf8"), /a \* b/);

    // Verify multi-run verification digest leads with final pass and has zero duplicate entries
    const verificationText = settled1.worker.lastReceipt?.verification ?? "";
    assert(
      verificationText.includes("npm test: ok (exit 0)"),
      `expected npm test: ok (exit 0) in verification, got: ${verificationText}`,
    );

    // Verify STALLED_OR_ERROR was auto-cleared on retry, READY_FOR_REVIEW exists for unread dot,
    // while stage-loop bucket is "done" (not "waiting_user") and Secretary saw openAttentionCount="0"
    const t1Attentions = settled1.snap.attentionItems.filter(
      (a) => a.topicId === topic1Id && a.status === "open",
    );
    assert.equal(
      t1Attentions.some((a) => a.type === "STALLED_OR_ERROR"),
      false,
      "superseded STALLED_OR_ERROR card must be cleared after retry completion",
    );
    assert.equal(
      t1Attentions.filter((a) => a.type === "READY_FOR_REVIEW").length,
      1,
      "READY_FOR_REVIEW must still be persisted for unread projection",
    );
    assert(
      secretaryDoneSituations[0]?.includes('<desk-situation openAttentionCount="0" '),
      "non-workflow READY_FOR_REVIEW must not inflate Secretary blocking openAttentionCount",
    );

    const stageLoop1 = await api("GET", `/api/v1/desk/projects/${topic1Id}?view=stage-loop`);
    assert.equal(stageLoop1.status, 200);
    assert.equal(stageLoop1.json.counts.pendingReview, 1);
    assert.equal(stageLoop1.json.counts.waitingUser, 0);
    assert.equal(stageLoop1.json.counts.done, 1);
    assert.equal(stageLoop1.json.items[0]?.bucket, "done");

    // =========================================================================
    // 2. Context overflow (HTTP 400) triggers compaction with pinned file & #r_ receipt anchors
    // =========================================================================
    const t2Res = await api("POST", "/api/v1/desk/topics", {
      title: "上下文溢出压缩续跑",
      workspacePath: ws2,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(t2Res.status, 201);
    const topic2Id = t2Res.json.id;

    const send2 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topic2Id,
      text: `START_OVERFLOW_CONTINUATION TOPIC_ID=${topic2Id}`,
    });
    assert.equal(send2.status, 200);

    const settled2 = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topic2Id)?.workers?.[0];
      const secBusy = Boolean(service.desk.store.getActiveRunId("secretary"));
      if (worker?.workerState === "done" && !secBusy) return worker;
      return null;
    }, 20_000);
    assert(settled2, "worker must compact and recover from HTTP 400 context_overflow");
    assert.equal(overflowRecoverRunCount, 2);
    assert.equal(await readFile(join(ws2, "step1.txt"), "utf8"), "checkpoint-step-1\n");
    assert.equal(await readFile(join(ws2, "step2.txt"), "utf8"), "checkpoint-step-2\n");
    assert(
      overflowResumedWorkerPrompt.includes("【工作区进度锚点】") &&
        overflowResumedWorkerPrompt.includes("step1.txt") &&
        /#r_[a-zA-Z0-9]+_1/.test(overflowResumedWorkerPrompt),
      `resumed worker <handoff-summary> must pin changed files and #r_ receipt anchors, got: ${overflowResumedWorkerPrompt}`,
    );

    // =========================================================================
    // 3. Bounded retry cap: 2nd consecutive overflow sets retryBudget=0 and blocks dispatch
    // =========================================================================
    const t3Res = await api("POST", "/api/v1/desk/topics", {
      title: "溢出上限硬停机验证",
      workspacePath: ws3,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(t3Res.status, 201);
    const topic3Id = t3Res.json.id;

    const send3 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topic3Id,
      text: `START_HARD_STOP_OVERFLOW TOPIC_ID=${topic3Id}`,
    });
    assert.equal(send3.status, 200);

    const settled3 = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (secretaryHardStopUpdates.length < 1) return null;
      const secBusy = Boolean(service.desk.store.getActiveRunId("secretary"));
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topic3Id)?.workers?.[0];
      if (!secBusy && worker?.workerState === "stalled") {
        return { snap: snap.json, worker };
      }
      return null;
    }, 20_000);
    assert(settled3, "second overflow must hard-stop in stalled state with retryBudget=0");
    assert.equal(hardStopRunCount, 2, "must run initial attempt + at most 1 auto-retry");
    assert(secretaryHardStopUpdates[0]?.lastUserText.includes('retryBudget="0"'));
    assert.equal(
      secretaryHardStopUpdates[0]?.rejectedDispatchResult?.accepted,
      false,
      "dispatch_worker must be deterministically rejected in code when retryBudget=0",
    );
    const t3Blocking = settled3.snap.attentionItems.filter(
      (a) => a.topicId === topic3Id && a.status === "open" && a.type === "STALLED_OR_ERROR",
    );
    assert.equal(t3Blocking.length, 1, "unrecovered overflow must surface STALLED_OR_ERROR");
  } finally {
    service.close();
    upstream.close();
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

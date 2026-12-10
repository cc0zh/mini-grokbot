import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-receipt-relay-model";
const KEY = "fixture-receipt-relay-key";

async function closeHttpServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

function readMessageContent(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((part) => part?.text ?? "").join("");
  }
  return "";
}

function makeSseResponder(res) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta, finish_reason = null) => {
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${randomUUID().slice(0, 8)}`,
        object: "chat.completion.chunk",
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`,
    );
  };
  const sendToolCall = (name, argsObj) => {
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
  const sendText = (text) => {
    chunk({ content: text });
    chunk({}, "stop");
  };
  return { chunk, sendToolCall, sendText };
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

export default async function verifyReceiptAndAskRelay() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-receipt-relay-"));
  const dbPath = join(dir, "desk.sqlite");
  const workspaceDir = join(dir, "workspace");
  const token = `rcpt-${randomUUID()}`;

  const state = {
    observedReceiptReplay: false,
    observedStaleNotice: false,
    observedSecretaryInspect: false,
    lateReplyResult: null,
    secretaryStep: 0,
    askWorkerId: "",
    stoppedWorkerId: "",
    stoppedAskId: "",
    fixtureError: null,
  };

  function handleWorkerTurn(msgs, lastMsg, lastUserText, { sendToolCall, sendText }) {
    if (lastUserText.includes("采集长日志")) {
      if (lastMsg?.role === "tool") {
        sendText("已完成长日志采集。");
        return;
      }
      sendToolCall("run_project_script", { command: "node", args: ["emit-log.mjs"] });
      return;
    }

    if (lastUserText.includes("第 95 行错误码")) {
      const allToolTexts = msgs.filter((m) => m.role === "tool").map(readMessageContent);
      const dehydrated = allToolTexts.find((t) => t.includes("[receipt #r_"));
      if (dehydrated) state.observedReceiptReplay = true;
      if (lastMsg?.role === "tool" && readMessageContent(lastMsg).includes("ERR_QUORUM_7742")) {
        sendText("第 95 行错误码是 ERR_QUORUM_7742。");
        return;
      }
      const match = dehydrated?.match(/\[receipt #(r_[a-zA-Z0-9_]+)/);
      assert(match?.[1], "expected dehydrated receipt id in replayed history");
      sendToolCall("inspect_receipt", { receipt_id: match[1], offset_line: 90, limit_lines: 10 });
      return;
    }

    if (lastUserText.includes("读取配置文件")) {
      if (lastMsg?.role === "tool") {
        sendText("已读取 app.txt。");
        return;
      }
      sendToolCall("read_project_file", { path: "app.txt" });
      return;
    }

    if (lastUserText.includes("确认文件变化")) {
      if (lastUserText.includes("<stale-reads>") && lastUserText.includes("app.txt")) {
        state.observedStaleNotice = true;
      }
      sendText("已感知文件变更。");
      return;
    }

    if (lastUserText.includes("改用端口 9090")) {
      sendText("已按秘书方案切换至端口 9090 并完成修复。");
      return;
    }

    if (lastUserText.includes("执行失败构建并求助")) {
      if (lastMsg?.role === "tool") {
        const out = readMessageContent(lastMsg);
        if (out.includes('"accepted":true')) {
          sendText("已发起求助，等待排障回复。");
          return;
        }
        sendToolCall("ask", { question: "构建报端口冲突，请协助排障" });
        return;
      }
      sendToolCall("run_project_script", { command: "node", args: ["fail-build.mjs"] });
      return;
    }

    if (lastUserText.includes("等待停止测试")) {
      if (lastMsg?.role === "tool") {
        sendText("已提交提问，等待确认。");
        return;
      }
      sendToolCall("ask", { question: "需要确认部署目标环境" });
      return;
    }

    sendText("默认完成。");
  }

  function handleSecretaryTurn(lastMsg, lastUserText, { sendToolCall, sendText }) {
    if (lastUserText.includes("执行迟到回复测试")) {
      if (lastMsg?.role === "tool") {
        state.lateReplyResult = JSON.parse(readMessageContent(lastMsg));
        sendText("已尝试回复已停止专员。");
        return;
      }
      sendToolCall("reply_worker_ask", {
        workerSessionId: state.stoppedWorkerId,
        ...(state.stoppedAskId ? { askId: state.stoppedAskId } : {}),
        action: "answer",
        answer: "迟到的回复不应复活专员",
      });
      return;
    }

    if (lastUserText.includes("<desk-updates") && lastUserText.includes("worker_ask")) {
      if (state.secretaryStep === 0) {
        state.secretaryStep = 1;
        sendToolCall("session_stats", { threadId: state.askWorkerId });
        return;
      }
      if (state.secretaryStep === 1) {
        state.secretaryStep = 2;
        sendToolCall("session_activity", { threadId: state.askWorkerId, limit: 10 });
        return;
      }
      if (state.secretaryStep === 2) {
        state.secretaryStep = 3;
        const activity = JSON.parse(readMessageContent(lastMsg));
        const failed = (activity.items ?? []).find((item) => item.ok === false);
        assert(failed?.receipt_id, "secretary session_activity must expose failed receipt_id");
        sendToolCall("inspect_receipt", { receipt_id: failed.receipt_id, tail_lines: 20 });
        return;
      }
      if (state.secretaryStep === 3) {
        state.secretaryStep = 4;
        const inspected = JSON.parse(readMessageContent(lastMsg));
        if (String(inspected.content ?? "").includes("ERR_PORT_CONFLICT_8080")) {
          state.observedSecretaryInspect = true;
        }
        sendToolCall("reply_worker_ask", {
          workerSessionId: state.askWorkerId,
          action: "answer",
          answer: "改用端口 9090 并重试",
        });
        return;
      }
      sendText("已巡检报错存根并回复解封执行助手。");
      return;
    }

    sendText("收到更新。");
  }

  const upstream = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const toolNames = new Set(
        (body.tools ?? []).map((t) => (t.type === "function" ? t.function?.name : "")),
      );
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUserText = readMessageContent([...msgs].reverse().find((m) => m.role === "user"));
      const responder = makeSseResponder(res);
      responder.chunk({ role: "assistant" });

      if (toolNames.has("reply_worker_ask")) {
        handleSecretaryTurn(lastMsg, lastUserText, responder);
      } else {
        handleWorkerTurn(msgs, lastMsg, lastUserText, responder);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    } catch (err) {
      state.fixtureError = err;
      res.writeHead(500);
      res.end(String(err));
    }
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamPort = upstream.address().port;

  let service = null;
  try {
    await mkdir(workspaceDir, { recursive: true });
    service = createService({
      dbPath,
      accessToken: token,
      env: {
        ...process.env,
        AI_MODE: "live",
        OPENAI_API_KEY: KEY,
        OPENAI_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
        OPENAI_MODEL: MODEL,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_WORKSPACES_DIR: join(dir, "managed"),
        DESK_GLOBAL_MEMORY_DIR: join(dir, "global-memory"),
      },
    });
    const { app, desk } = service;

    const authed = (path, init = {}) =>
      app.request(`http://desk.local${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
      });

    const topicRes = await authed("/api/v1/desk/topics", {
      method: "POST",
      body: JSON.stringify({
        title: "存根与求助回归",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        workspacePath: workspaceDir,
      }),
    });
    assert.equal(topicRes.status, 201);
    const topic = await topicRes.json();

    await writeFile(
      join(workspaceDir, "emit-log.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(".runs.log", "run\\n");',
        "for (let i = 1; i <= 120; i += 1) {",
        '  if (i === 95) console.log("LINE 95 FATAL ERR_QUORUM_7742 quorum lost");',
        '  else console.log("LINE " + i + " info heartbeat payload=" + "x".repeat(24));',
        "}",
      ].join("\n"),
    );
    await writeFile(join(workspaceDir, "app.txt"), "version=1\nport=8080\n");
    await writeFile(
      join(workspaceDir, "fail-build.mjs"),
      'console.error("FATAL: ERR_PORT_CONFLICT_8080 address already in use"); process.exit(1);\n',
    );

    const sendWorkerAndWait = async (workerId, text, expectedAssistantCount) => {
      const res = await authed(`/api/v1/desk/sessions/${workerId}/messages`, {
        method: "POST",
        body: JSON.stringify({ submissionId: randomUUID(), text }),
      });
      assert.equal(res.status, 200);
      return await waitFor(() => {
        const w = desk.store.getWorkerSession(workerId);
        const assistants = desk.store
          .listMessages(workerId)
          .filter((m) => m.author === "assistant");
        if (w?.workerState !== "running" && assistants.length >= expectedAssistantCount) {
          return assistants.at(-1);
        }
        return null;
      });
    };

    // 1. Receipt dehydration + inspect_receipt without script re-run
    const w1 = desk.store.createWorkerSession({ topicId: topic.id, name: "日志专员" });
    const a1 = await sendWorkerAndWait(w1.id, "请采集长日志", 1);
    assert.equal(a1.text, "已完成长日志采集。");

    const a2 = await sendWorkerAndWait(w1.id, "第 95 行错误码是什么？", 2);
    assert.equal(state.fixtureError, null);
    assert.equal(
      state.observedReceiptReplay,
      true,
      `turn 2 must see dehydrated receipt (receipts=${JSON.stringify(desk.store.receipts.listReplayReceipts(w1.id))})`,
    );
    assert(a2.text.includes("ERR_QUORUM_7742"));
    const runsLog = (await readFile(join(workspaceDir, ".runs.log"), "utf8")).trim().split("\n");
    assert.equal(runsLog.length, 1, "emit-log.mjs must not be re-run");

    // 2. <stale-reads> tail notice on external file modification
    await sendWorkerAndWait(w1.id, "读取配置文件 app.txt", 3);
    await writeFile(join(workspaceDir, "app.txt"), "version=2\nport=9090\n");
    await sendWorkerAndWait(w1.id, "确认文件变化", 4);
    assert.equal(state.observedStaleNotice, true, "turn 4 must inject <stale-reads> for app.txt");

    // 3. Worker ask -> Secretary stats/activity/inspect_receipt -> reply_worker_ask -> unblocked
    const w2 = desk.store.createWorkerSession({ topicId: topic.id, name: "构建专员" });
    state.askWorkerId = w2.id;
    const tAsk = await authed(`/api/v1/desk/sessions/${w2.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "执行失败构建并求助" }),
    });
    assert.equal(tAsk.status, 200);

    await waitFor(() => {
      const worker = desk.store.getWorkerSession(w2.id);
      const msgs = desk.store.listMessages(w2.id);
      return (
        worker?.workerState === "done" &&
        msgs.some((m) => m.author === "assistant" && m.text.includes("端口 9090"))
      );
    });
    assert.equal(state.observedSecretaryInspect, true, "secretary must inspect failed receipt");

    // 4. Anti-resurrection: stop_worker cancels pending relay & rejects late reply_worker_ask
    const w3 = desk.store.createWorkerSession({ topicId: topic.id, name: "部署专员" });
    state.stoppedWorkerId = w3.id;
    const tStop = await authed(`/api/v1/desk/sessions/${w3.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "等待停止测试" }),
    });
    assert.equal(tStop.status, 200);

    const pendingRelay = await waitFor(() => {
      const worker = desk.store.getWorkerSession(w3.id);
      if (worker?.workerState === "running") return null;
      const relays = desk.store.mailbox.listWorkerAskRelays(w3.id);
      return relays.find((r) => r.status === "pending_secretary") ?? null;
    });
    state.stoppedAskId = pendingRelay.askId;

    const stopRes = await authed("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({ action: "stop_worker", workerId: w3.id }),
    });
    assert.equal(stopRes.status, 200);
    const latestRunAfterStop = desk.store.getLatestRun(w3.id)?.id ?? null;
    const msgCountAfterStop = desk.store.listMessages(w3.id).length;

    const lateRes = await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "执行迟到回复测试" }),
    });
    assert.equal(lateRes.status, 200);
    const lateReply = await waitFor(() => state.lateReplyResult);
    assert.equal(lateReply.ok, false, "late reply_worker_ask must be rejected");
    assert.equal(desk.store.getWorkerSession(w3.id)?.workerState, "paused");
    assert.equal(
      desk.store.getLatestRun(w3.id)?.id ?? null,
      latestRunAfterStop,
      "stopped worker must not start a new run on late reply_worker_ask",
    );
    assert.equal(
      desk.store.listMessages(w3.id).length,
      msgCountAfterStop,
      "stopped worker must not receive messages on late reply_worker_ask",
    );
    assert.equal(state.fixtureError, null);
  } finally {
    service?.close();
    await closeHttpServer(upstream);
    await rm(dir, { recursive: true, force: true });
  }
}

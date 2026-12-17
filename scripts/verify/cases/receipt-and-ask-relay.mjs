import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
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
    a1WorkerId: "",
    a1ReplyResult: null,
    a4WorkerId: "",
    a4AskToolReturnedAt: 0,
    a4StopSentAt: 0,
    rec7InheritWorkerId: "",
    rec7OverrideWorkerId: "",
    rec7ClearWorkerId: "",
    rec7WorkerUpdateSeen: false,
    rec7SessionReadBeforeEscalate: null,
    rec7InheritEscalateResult: null,
    rec7WorkerStep: 0,
    rec7InvalidWorkerResults: [],
    rec7InvalidEscalateResult: null,
    rec7OverrideEscalateResult: null,
    rec7ClearEscalateResult: null,
    fixtureError: null,
  };

  async function handleWorkerTurn(msgs, lastMsg, lastUserText, { chunk, sendToolCall, sendText }) {
    if (lastUserText.includes("提问后模型中断")) {
      if (lastMsg?.role === "tool") chunk({}, "content_filter");
      else sendToolCall("ask", { question: "未结算的问题" });
      return;
    }
    if (lastUserText.includes("采集长日志")) {
      if (lastMsg?.role === "tool") {
        sendText("已完成长日志采集。");
        return;
      }
      sendToolCall("run_project_script", { command: "node", args: ["emit-log.mjs"] });
      return;
    }

    if (lastUserText.includes("第 1050 行错误码")) {
      const allToolTexts = msgs.filter((m) => m.role === "tool").map(readMessageContent);
      const bounded = allToolTexts.find((t) => t.includes(".mgb-tmp/tool-outputs/"));
      if (bounded && !bounded.includes("[receipt #r_")) {
        state.observedReceiptReplay = true;
      }
      if (lastMsg?.role === "tool" && readMessageContent(lastMsg).includes("ERR_QUORUM_7742")) {
        sendText("第 1050 行错误码是 ERR_QUORUM_7742。");
        return;
      }
      const match = bounded?.match(/(\.mgb-tmp\/tool-outputs\/[^\s"\\]+)/);
      assert(
        match?.[1],
        "expected write-time spilled tool output path in verbatim replayed history",
      );
      sendToolCall("read_project_file", { path: match[1], offset: 1045, limit: 15 });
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
      if (lastMsg?.role === "tool") {
        sendText("已按秘书方案切换至端口 9090 并完成修复。");
        return;
      }
      sendToolCall("run_project_script", {
        command: "node",
        args: ["ok-build.mjs", "--port=9090"],
      });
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

    if (lastUserText.includes("A1 生成初稿")) {
      sendText("A1 初稿已完成交付。");
      return;
    }

    if (lastUserText.includes("A1 触发技术提问")) {
      if (lastMsg?.role === "tool") {
        sendText("已发起 A1 技术求助。");
        return;
      }
      sendToolCall("ask", { question: "A1 技术参数选哪个端口？", must_ask_human: false });
      return;
    }

    if (lastUserText.includes("A1 使用端口 7070")) {
      sendText("A1 已按端口 7070 完成第二轮交付。");
      return;
    }

    if (lastUserText.includes("A4 需要人工拍板")) {
      if (lastMsg?.role === "tool") {
        state.a4AskToolReturnedAt = Date.now();
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          chunk({ content: i === 0 ? "正在汇总请示问题" : "." });
        }
        state.a4StopSentAt = Date.now();
        chunk({}, "stop");
        return;
      }
      sendToolCall("ask", {
        question: "A4 商务方案请拍板",
        options: ["方案 A", "方案 B"],
        must_ask_human: true,
      });
      return;
    }

    if (lastUserText.includes("REC7_DIRECT_HUMAN")) {
      if (lastMsg?.role === "tool") {
        sendText("已完成直连人类推荐请示。");
        return;
      }
      sendToolCall("ask", {
        question: "选哪种迁移策略？",
        options: ["激进切换", "灰度双写"],
        recommended_index: 1,
        must_ask_human: true,
      });
      return;
    }

    if (lastUserText.includes("REC7_WORKER_INHERIT")) {
      if (lastMsg?.role === "tool") {
        sendText("已通过秘书中继提交继承推荐提问。");
        return;
      }
      sendToolCall("ask", {
        question: "依赖升级方案选哪个？",
        options: ["保守方案", "激进方案"],
        recommended_index: 0,
        must_ask_human: false,
      });
      return;
    }

    if (lastUserText.includes("REC7_WORKER_OVERRIDE")) {
      if (lastMsg?.role === "tool") {
        const parsed = JSON.parse(readMessageContent(lastMsg));
        if (state.rec7WorkerStep === 1) {
          state.rec7InvalidWorkerResults.push(parsed);
          state.rec7WorkerStep = 2;
          sendToolCall("ask", {
            question: "两选项越界测试",
            options: ["选项 0", "选项 1"],
            recommended_index: 2,
            must_ask_human: false,
          });
          return;
        }
        if (state.rec7WorkerStep === 2) {
          state.rec7InvalidWorkerResults.push(parsed);
          state.rec7WorkerStep = 3;
          sendToolCall("ask", {
            question: "正式二选一请审批",
            options: ["选项 0", "选项 1"],
            recommended_index: 0,
            must_ask_human: false,
          });
          return;
        }
        sendText("已发送有效覆写测试提问。");
        return;
      }
      state.rec7WorkerStep = 1;
      sendToolCall("ask", {
        question: "无选项越界测试",
        recommended_index: 0,
        must_ask_human: false,
      });
      return;
    }

    if (lastUserText.includes("REC7_WORKER_CLEAR")) {
      if (lastMsg?.role === "tool") {
        sendText("已发起主观取舍请示。");
        return;
      }
      sendToolCall("ask", {
        question: "主观风格怎么选？",
        options: ["旧方案", "新方案"],
        recommended_index: 0,
        must_ask_human: false,
      });
      return;
    }

    if (lastUserText.includes("采纳方案 A")) {
      sendText("A4 已按方案 A 落盘。");
      return;
    }

    sendText("默认完成。");
  }

  function handleSecretaryTurn(lastMsg, lastUserText, { sendToolCall, sendText }) {
    const updatesStart = lastUserText.indexOf("<desk-updates");
    const updatesBlock = updatesStart >= 0 ? lastUserText.slice(updatesStart) : "";
    if (lastUserText.includes("A1 启动任务")) {
      if (lastMsg?.role === "tool") {
        const out = JSON.parse(readMessageContent(lastMsg));
        state.a1WorkerId = out.workerSessionId;
        sendText("已派发 A1 首次交付。");
        return;
      }
      sendToolCall("dispatch_worker", {
        topicId: state.a1TopicId,
        brief: "A1 首次交付",
        prompt: "A1 生成初稿",
      });
      return;
    }

    if (lastUserText.includes("A1 第二轮求助")) {
      if (lastMsg?.role === "tool") {
        sendText("已派发 A1 第二轮。");
        return;
      }
      sendToolCall("dispatch_worker", {
        topicId: state.a1TopicId,
        workerSessionId: state.a1WorkerId,
        brief: "A1 二轮确认",
        prompt: "A1 触发技术提问",
      });
      return;
    }

    if (lastUserText.includes("REC7_DISPATCH_INHERIT")) {
      if (lastMsg?.role === "tool") {
        state.rec7InheritWorkerId = JSON.parse(readMessageContent(lastMsg)).workerSessionId;
        sendText("已派发 REC7_INHERIT。");
        return;
      }
      sendToolCall("dispatch_worker", {
        topicId: state.topicId,
        brief: "推荐继承测试",
        prompt: "REC7_WORKER_INHERIT",
      });
      return;
    }

    if (lastUserText.includes("REC7_DISPATCH_OVERRIDE")) {
      if (lastMsg?.role === "tool") {
        state.rec7OverrideWorkerId = JSON.parse(readMessageContent(lastMsg)).workerSessionId;
        sendText("已派发 REC7_OVERRIDE。");
        return;
      }
      sendToolCall("dispatch_worker", {
        topicId: state.topicId,
        brief: "推荐覆写测试",
        prompt: "REC7_WORKER_OVERRIDE",
      });
      return;
    }

    if (lastUserText.includes("REC7_DISPATCH_CLEAR")) {
      if (lastMsg?.role === "tool") {
        state.rec7ClearWorkerId = JSON.parse(readMessageContent(lastMsg)).workerSessionId;
        sendText("已派发 REC7_CLEAR。");
        return;
      }
      sendToolCall("dispatch_worker", {
        topicId: state.topicId,
        brief: "推荐清空测试",
        prompt: "REC7_WORKER_CLEAR",
      });
      return;
    }

    if (
      updatesBlock.includes("worker_ask") &&
      state.rec7InheritWorkerId &&
      updatesBlock.includes(state.rec7InheritWorkerId)
    ) {
      if (
        updatesBlock.includes('recommendedIndex="0"') &&
        updatesBlock.includes("[0] 保守方案（推荐）")
      ) {
        state.rec7WorkerUpdateSeen = true;
      }
      if (lastMsg?.role === "tool") {
        const parsed = JSON.parse(readMessageContent(lastMsg));
        if (!state.rec7SessionReadBeforeEscalate) {
          state.rec7SessionReadBeforeEscalate = parsed;
          sendToolCall("reply_worker_ask", {
            workerSessionId: state.rec7InheritWorkerId,
            action: "escalate_to_human",
          });
          return;
        }
        state.rec7InheritEscalateResult = parsed;
        sendText("已继承同事推荐并升级人类审批。");
        return;
      }
      sendToolCall("session_read", { threadId: state.rec7InheritWorkerId });
      return;
    }

    if (
      updatesBlock.includes("worker_ask") &&
      state.rec7OverrideWorkerId &&
      updatesBlock.includes(state.rec7OverrideWorkerId)
    ) {
      if (lastMsg?.role === "tool") {
        const parsed = JSON.parse(readMessageContent(lastMsg));
        if (!state.rec7InvalidEscalateResult) {
          state.rec7InvalidEscalateResult = parsed;
          sendToolCall("reply_worker_ask", {
            workerSessionId: state.rec7OverrideWorkerId,
            action: "escalate_to_human",
            recommended_index: 1,
          });
          return;
        }
        state.rec7OverrideEscalateResult = parsed;
        sendText("已拒绝越界下标并覆写推荐项。");
        return;
      }
      sendToolCall("reply_worker_ask", {
        workerSessionId: state.rec7OverrideWorkerId,
        action: "escalate_to_human",
        recommended_index: 2,
      });
      return;
    }

    if (
      updatesBlock.includes("worker_ask") &&
      state.rec7ClearWorkerId &&
      updatesBlock.includes(state.rec7ClearWorkerId)
    ) {
      if (lastMsg?.role === "tool") {
        state.rec7ClearEscalateResult = JSON.parse(readMessageContent(lastMsg));
        sendText("已清空主观取舍推荐项并升级。");
        return;
      }
      sendToolCall("reply_worker_ask", {
        workerSessionId: state.rec7ClearWorkerId,
        action: "escalate_to_human",
        recommended_index: -1,
      });
      return;
    }

    if (lastUserText.includes("A4 触发人工拍板")) {
      if (lastMsg?.role === "tool") {
        const out = JSON.parse(readMessageContent(lastMsg));
        state.a4WorkerId = out.workerSessionId;
        sendText("已派发 A4 商务拍板。");
        return;
      }
      sendToolCall("dispatch_worker", {
        topicId: state.a4TopicId,
        brief: "A4 商务拍板",
        prompt: "A4 需要人工拍板",
      });
      return;
    }

    if (
      lastUserText.includes("<desk-updates") &&
      lastUserText.includes("worker_ask") &&
      state.a1WorkerId &&
      lastUserText.includes(state.a1WorkerId)
    ) {
      if (lastMsg?.role === "tool") {
        state.a1ReplyResult = JSON.parse(readMessageContent(lastMsg));
        sendText("已直接代答 A1 技术提问。");
        return;
      }
      sendToolCall("reply_worker_ask", {
        workerSessionId: state.a1WorkerId,
        action: "answer",
        answer: "A1 使用端口 7070",
      });
      return;
    }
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
      const rawUser = readMessageContent([...msgs].reverse().find((m) => m.role === "user"));
      const histEnd = rawUser.lastIndexOf("</history>");
      const lastUserText =
        histEnd >= 0 ? rawUser.slice(histEnd + "</history>".length).trim() : rawUser;
      const responder = makeSseResponder(res);
      responder.chunk({ role: "assistant" });

      if (toolNames.has("reply_worker_ask")) {
        handleSecretaryTurn(lastMsg, lastUserText, responder);
      } else {
        await handleWorkerTurn(msgs, lastMsg, lastUserText, responder);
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
        DESK_DISABLE_MEMORY_COMPACTION: "1",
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
    state.topicId = topic.id;
    const topicA1 = await (
      await authed("/api/v1/desk/topics", {
        method: "POST",
        body: JSON.stringify({
          title: "A1 死锁回归",
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          workspacePath: workspaceDir,
        }),
      })
    ).json();
    state.a1TopicId = topicA1.id;
    const topicA4 = await (
      await authed("/api/v1/desk/topics", {
        method: "POST",
        body: JSON.stringify({
          title: "A4 竞态回归",
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
          workspacePath: workspaceDir,
        }),
      })
    ).json();
    state.a4TopicId = topicA4.id;

    await writeFile(
      join(workspaceDir, "emit-log.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(".runs.log", "run\\n");',
        "for (let i = 1; i <= 2100; i += 1) {",
        '  if (i === 1050) console.log("LINE 1050 FATAL ERR_QUORUM_7742 quorum lost");',
        '  else console.log("LINE " + i + " info heartbeat payload=" + "x".repeat(24));',
        "}",
      ].join("\n"),
    );
    await writeFile(join(workspaceDir, "app.txt"), "version=1\nport=8080\n");
    await writeFile(
      join(workspaceDir, "fail-build.mjs"),
      'console.error("FATAL: ERR_PORT_CONFLICT_8080 address already in use"); process.exit(1);\n',
    );
    await writeFile(
      join(workspaceDir, "ok-build.mjs"),
      'console.log("BUILD_OK listening on port 9090");\n',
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

    // 1. Write-time bounded spill + verbatim Turn N+1 replay + read offset + CAS inspect without script re-run
    const w1 = desk.store.createWorkerSession({ topicId: topic.id, name: "日志专员" });
    const a1 = await sendWorkerAndWait(w1.id, "请采集长日志", 1);
    assert.equal(a1.text, "已完成长日志采集。");

    const a2 = await sendWorkerAndWait(w1.id, "第 1050 行错误码是什么？", 2);
    assert.equal(state.fixtureError, null);
    assert.equal(
      state.observedReceiptReplay,
      true,
      `turn 2 must see verbatim write-time bounded spill path (receipts=${JSON.stringify(desk.store.receipts.listReplayReceipts(w1.id))})`,
    );
    assert(a2.text.includes("ERR_QUORUM_7742"));
    const runsLog = (await readFile(join(workspaceDir, ".runs.log"), "utf8")).trim().split("\n");
    assert.equal(runsLog.length, 1, "emit-log.mjs must not be re-run");
    const w1Receipts = desk.store.receipts.listReplayReceipts(w1.id);
    const inspectedScript = desk.store.receipts.inspect(
      { receiptId: w1Receipts[0].receiptId, grep: "mgb-tmp/tool-outputs" },
      workspaceDir,
    );
    assert.equal(inspectedScript.ok, true);
    assert(inspectedScript.content.includes(".mgb-tmp/tool-outputs/"));
    const inspectedRead = desk.store.receipts.inspect(
      { receiptId: w1Receipts[1].receiptId, grep: "ERR_QUORUM_7742" },
      workspaceDir,
    );
    assert.equal(inspectedRead.ok, true);
    assert(inspectedRead.content.includes("ERR_QUORUM_7742"));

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

    // 5. Regression A1: residual non-blocking READY_FOR_REVIEW must not deadlock reply_worker_ask
    const a1StartRes = await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "A1 启动任务" }),
    });
    assert.equal(a1StartRes.status, 200);
    await waitFor(async () => {
      if (!state.a1WorkerId) return false;
      const snap = await (await authed("/api/v1/desk")).json();
      const hasReview = snap.attentionItems.some(
        (it) =>
          it.status === "open" &&
          it.type === "READY_FOR_REVIEW" &&
          it.workerSessionId === state.a1WorkerId,
      );
      const w = snap.topics.flatMap((t) => t.workers).find((wk) => wk.id === state.a1WorkerId);
      const sec = await (await authed("/api/v1/desk/sessions/secretary")).json();
      return hasReview && w?.workerState === "done" && sec.latestRun?.status !== "running";
    });

    const a1Turn2Res = await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "A1 第二轮求助" }),
    });
    assert.equal(a1Turn2Res.status, 200);
    await waitFor(async () => {
      const snap = await (await authed("/api/v1/desk")).json();
      const w = snap.topics.flatMap((t) => t.workers).find((wk) => wk.id === state.a1WorkerId);
      const msgs = (await (await authed(`/api/v1/desk/sessions/${state.a1WorkerId}`)).json())
        .messages;
      return (
        state.a1ReplyResult !== null &&
        w?.workerState === "done" &&
        msgs.some((m) => m.author === "assistant" && m.text.includes("7070"))
      );
    });
    assert.equal(state.a1ReplyResult.ok, true, "A1 reply_worker_ask must succeed first try");
    assert.equal(state.a1ReplyResult.accepted, true);
    const snapAfterA1 = await (await authed("/api/v1/desk")).json();
    assert.equal(
      snapAfterA1.attentionItems.some(
        (it) => it.type === "NEED_DECISION" && it.workerSessionId === state.a1WorkerId,
      ),
      false,
      "A1 answered relay must not create NEED_DECISION",
    );

    // 6. Regression A4: NEED_DECISION must not emit before run settles; zero-delay resolve returns 200
    const sseAbort = new AbortController();
    const sseEvents = [];
    let sseResolvePromise = null;
    const sseRes = await app.request("http://desk.local/api/v1/desk/events", {
      headers: { Authorization: `Bearer ${token}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body.getReader();
    const ssePump = (async () => {
      const decoder = new TextDecoder();
      let buf = "";
      let curEvent = "";
      let curData = "";
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (line === "") {
              if (curEvent && curData) {
                const parsed = JSON.parse(curData);
                const rec = { event: curEvent, data: parsed, at: Date.now() };
                sseEvents.push(rec);
                if (
                  curEvent === "desk.updated" &&
                  parsed.reason === "attention_updated" &&
                  state.a4WorkerId &&
                  parsed.workerSessionId === state.a4WorkerId &&
                  parsed.attentionItemId &&
                  !sseResolvePromise
                ) {
                  sseResolvePromise = (async () => {
                    const resolveRes = await authed("/api/v1/desk/actions", {
                      method: "POST",
                      body: JSON.stringify({
                        action: "resolve_attention",
                        attentionId: parsed.attentionItemId,
                        decision: "resolve",
                        note: "采纳方案 A",
                      }),
                    });
                    const resolveBody = await resolveRes.json();
                    return { status: resolveRes.status, body: resolveBody, sseAt: rec.at };
                  })();
                }
              }
              curEvent = "";
              curData = "";
            } else if (line.startsWith("event:")) {
              curEvent = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              curData += line.slice(5).trim();
            }
          }
        }
      } catch (err) {
        if (err?.name !== "AbortError") throw err;
      }
    })();

    try {
      const a4Res = await authed("/api/v1/desk/sessions/secretary/messages", {
        method: "POST",
        body: JSON.stringify({ submissionId: randomUUID(), text: "A4 触发人工拍板" }),
      });
      assert.equal(a4Res.status, 200);

      await waitFor(() => state.a4AskToolReturnedAt > 0);
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(state.a4StopSentAt, 0, "A4 fixture must still be streaming before stop");
      const midSnap = await (await authed("/api/v1/desk")).json();
      assert.equal(
        midSnap.attentionItems.some(
          (it) =>
            it.status === "open" &&
            it.type === "NEED_DECISION" &&
            it.workerSessionId === state.a4WorkerId,
        ),
        false,
        "NEED_DECISION must not exist before worker run finishes",
      );
      assert.equal(
        sseEvents.some(
          (ev) =>
            ev.event === "desk.updated" &&
            ev.data?.reason === "attention_updated" &&
            ev.data?.workerSessionId === state.a4WorkerId,
        ),
        false,
        "attention_updated SSE must not emit before worker run finishes",
      );

      const resolvedOutcome = await waitFor(() => sseResolvePromise);
      const resolution = await resolvedOutcome;
      assert(
        state.a4StopSentAt > 0 && resolution.sseAt >= state.a4StopSentAt,
        "attention_updated must emit only after worker run finishes",
      );
      assert.equal(
        resolution.status,
        200,
        `zero-delay resolve_attention must return 200 (got ${resolution.status}: ${JSON.stringify(resolution.body)})`,
      );
      assert.equal(resolution.body.attentionItem.status, "resolved");
      const direct = desk.store.mailbox
        .listWorkerAskRelays(state.a4WorkerId, false)
        .find((r) => r.attentionItemId === resolution.body.attentionItem.id);
      assert.equal(direct?.status, "answered");
      assert.equal(direct.answer, "采纳方案 A");
      assert.equal(
        "suggestedAction" in (resolution.body.attentionItem.payload ?? {}),
        false,
        "A4 ask without recommended_index must omit suggestedAction",
      );

      await waitFor(async () => {
        const snap = await (await authed("/api/v1/desk")).json();
        const w = snap.topics.flatMap((t) => t.workers).find((wk) => wk.id === state.a4WorkerId);
        const msgs = (await (await authed(`/api/v1/desk/sessions/${state.a4WorkerId}`)).json())
          .messages;
        return (
          w?.workerState === "done" &&
          msgs.some((m) => m.author === "assistant" && m.text.includes("方案 A"))
        );
      });
    } finally {
      sseAbort.abort();
      await sseReader.cancel().catch(() => {});
      await ssePump.catch(() => {});
    }

    // 7. recommended_index plumbing: direct human, inherit, bounds rejection, override, and -1 clear
    const w7Direct = desk.store.createWorkerSession({ topicId: topic.id, name: "直连推荐专员" });
    await sendWorkerAndWait(w7Direct.id, "REC7_DIRECT_HUMAN", 1);
    const directCard = await waitFor(async () => {
      const snap = await (await authed("/api/v1/desk")).json();
      return snap.attentionItems.find(
        (it) =>
          it.status === "open" && it.type === "NEED_DECISION" && it.workerSessionId === w7Direct.id,
      );
    });
    assert.equal(directCard.payload.suggestedAction, "灰度双写");
    assert.deepEqual(directCard.payload.options, ["激进切换", "灰度双写"]);

    assert.equal(
      (
        await authed("/api/v1/desk/sessions/secretary/messages", {
          method: "POST",
          body: JSON.stringify({ submissionId: randomUUID(), text: "REC7_DISPATCH_INHERIT" }),
        })
      ).status,
      200,
    );
    const inheritCard = await waitFor(async () => {
      if (!state.rec7InheritWorkerId || !state.rec7InheritEscalateResult) return null;
      const sec = await (await authed("/api/v1/desk/sessions/secretary")).json();
      if (sec.latestRun?.status === "running") return null;
      const snap = await (await authed("/api/v1/desk")).json();
      return snap.attentionItems.find(
        (it) =>
          it.status === "open" &&
          it.type === "NEED_DECISION" &&
          it.workerSessionId === state.rec7InheritWorkerId,
      );
    });
    assert.equal(state.rec7WorkerUpdateSeen, true, "<desk-updates> must carry recommendedIndex");
    assert.equal(
      state.rec7SessionReadBeforeEscalate?.pendingAsks?.[0]?.recommendedIndex,
      0,
      "session_read pendingAsks must expose recommendedIndex",
    );
    assert.equal(state.rec7InheritEscalateResult?.accepted, true);
    assert.equal(inheritCard.payload.suggestedAction, "保守方案");

    assert.equal(
      (
        await authed("/api/v1/desk/sessions/secretary/messages", {
          method: "POST",
          body: JSON.stringify({ submissionId: randomUUID(), text: "REC7_DISPATCH_OVERRIDE" }),
        })
      ).status,
      200,
    );
    const overrideCard = await waitFor(async () => {
      if (!state.rec7OverrideWorkerId || !state.rec7OverrideEscalateResult) return null;
      const sec = await (await authed("/api/v1/desk/sessions/secretary")).json();
      if (sec.latestRun?.status === "running") return null;
      const snap = await (await authed("/api/v1/desk")).json();
      return snap.attentionItems.find(
        (it) =>
          it.status === "open" &&
          it.type === "NEED_DECISION" &&
          it.workerSessionId === state.rec7OverrideWorkerId,
      );
    });
    assert.equal(state.rec7InvalidWorkerResults.length, 2);
    for (const bad of state.rec7InvalidWorkerResults) {
      assert.equal(bad.accepted, false);
      assert.equal(bad.code, "invalid_recommended_index");
    }
    assert.equal(state.rec7InvalidEscalateResult?.accepted, false);
    assert.equal(state.rec7InvalidEscalateResult?.code, "invalid_recommended_index");
    assert.equal(state.rec7OverrideEscalateResult?.accepted, true);
    assert.equal(overrideCard.payload.suggestedAction, "选项 1");

    assert.equal(
      (
        await authed("/api/v1/desk/sessions/secretary/messages", {
          method: "POST",
          body: JSON.stringify({ submissionId: randomUUID(), text: "REC7_DISPATCH_CLEAR" }),
        })
      ).status,
      200,
    );
    const clearCard = await waitFor(async () => {
      if (!state.rec7ClearWorkerId || !state.rec7ClearEscalateResult) return null;
      const snap = await (await authed("/api/v1/desk")).json();
      return snap.attentionItems.find(
        (it) =>
          it.status === "open" &&
          it.type === "NEED_DECISION" &&
          it.workerSessionId === state.rec7ClearWorkerId,
      );
    });
    assert.equal(state.rec7ClearEscalateResult?.accepted, true);
    assert.deepEqual(clearCard.payload.options, ["旧方案", "新方案"]);
    assert.equal(
      "suggestedAction" in (clearCard.payload ?? {}),
      false,
      "escalate_to_human with recommended_index: -1 must clear suggestedAction",
    );

    // Reuse the stopped worker after the dispatch cases to stay within the topic cap.
    const previous = desk.store.mailbox.listWorkerAskRelays(w3.id, false).length;
    const failedAsk = await authed(`/api/v1/desk/sessions/${w3.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "提问后模型中断" }),
    });
    assert.equal(failedAsk.status, 200);
    await waitFor(() => desk.store.getLatestRun(w3.id)?.status === "failed");
    assert.deepEqual(
      desk.store.mailbox
        .listWorkerAskRelays(w3.id, false)
        .slice(previous)
        .map((r) => r.status),
      ["canceled"],
    );
    assert.equal(desk.store.isNoticeTargetClaimable(w3.id), true);

    assert.equal(state.fixtureError, null);
  } finally {
    service?.close();
    await closeHttpServer(upstream);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

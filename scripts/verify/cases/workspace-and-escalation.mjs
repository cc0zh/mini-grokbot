import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { workerReceiptSchema } from "../../../dist/contracts/domain.js";
import { CAPABILITY_PACK_IDS, SECRETARY_TOOL_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-hardening-model";
const KEY = "hardening-test-key";

async function closeHttpServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

export default async function verifyWorkspaceAndEscalation() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-workspace-esc-"));
  const dbPath = join(dir, "hardening.sqlite");
  const workspacesDir = join(dir, "managed-workspaces");
  const token = `hard-${randomUUID()}`;

  let createdTopicId = "";
  let createdWorkerId = "";
  let scenario = "bootstrap_create_topic";
  let fixtureError = null;
  let onWorkerToolsStarted = null;

  const upstream = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/chat/completions");
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const toolNames = new Set(
        (body.tools ?? []).map((t) => (t.type === "function" ? t.function?.name : "")),
      );
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const partText = (p) => p?.text ?? "";
      const readContent = (msg) =>
        typeof msg?.content === "string"
          ? msg.content
          : Array.isArray(msg?.content)
            ? msg.content.map((p) => partText(p)).join("")
            : "";
      const rawUser = readContent([...msgs].reverse().find((m) => m.role === "user"));
      const histEnd = rawUser.lastIndexOf("</history>");
      const lastUserText =
        histEnd >= 0 ? rawUser.slice(histEnd + "</history>".length).trim() : rawUser;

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

      chunk({ role: "assistant" });

      if (toolNames.has("list_topics")) {
        assert(toolNames.has("create_topic"), "secretary must have create_topic tool");
        assert.equal(toolNames.has("read_project_file"), false);
        assert.equal(toolNames.has("memory_read"), false);
        if (lastUserText.includes("<desk-updates")) {
          chunk({ content: "已完成主题任务并汇总回执。" });
          chunk({}, "stop");
        } else if (lastMsg?.role === "tool") {
          const toolOut = JSON.parse(readContent(lastMsg));
          if (toolOut?.topic?.id) {
            createdTopicId = toolOut.topic.id;
            sendToolCall("dispatch_worker", {
              topicId: createdTopicId,
              brief: "初始化爆款笔记分析",
              prompt: "在已分配目录写入分析结论，并更新阶段。",
              requiresApproval: false,
            });
          } else {
            if (toolOut?.workerSessionId) {
              createdWorkerId = toolOut.workerSessionId;
            }
            chunk({ content: "已新建项目并派发任务。" });
            chunk({}, "stop");
          }
        } else if (scenario === "bootstrap_create_topic") {
          sendToolCall("create_topic", {
            title: "小红书调研",
            autoDispatch: true,
          });
        } else {
          sendToolCall("dispatch_worker", {
            topicId: createdTopicId,
            brief: "执行当前测试场景",
            prompt: lastUserText,
            requiresApproval: false,
          });
        }
      } else if (scenario === "bootstrap_create_topic") {
        assert.equal(toolNames.has("create_topic"), false);
        assert.equal(toolNames.has("update_task_progress"), false);
        const toolCount = msgs.filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          sendToolCall("update_task_progress", { stage: "成稿" });
        } else if (toolCount === 1) {
          const errText = readContent(lastMsg);
          assert(errText.includes("update_task_progress"), "retired tool call must be rejected");
          assert(
            errText.includes("not found") || errText.includes("blocked"),
            "retired tool rejection must state not found / blocked",
          );
          assert.equal(errText.includes('"ok":true'), false);
          sendToolCall("write_project_file", {
            path: "notes/xhs.md",
            content: "# 小红书分析\n首行钩子对比。\n",
          });
        } else {
          const writeRes = JSON.parse(readContent(lastMsg));
          assert.equal(writeRes.ok, true);
          await onWorkerToolsStarted?.();
          chunk({
            content: [
              "| 维度 | 结论 |",
              "|---|---|",
              "| 选题 | 痛点前置 |",
              "",
              "**核心结论**：已完成小红书选题分析并写入 notes/xhs.md。",
            ].join("\n"),
          });
          chunk({}, "stop");
        }
      } else if (scenario === "missing_workspace_escalate") {
        const toolCount = msgs.filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          sendToolCall("list_project_files", {});
        } else if (toolCount === 1) {
          const listRes = JSON.parse(readContent(lastMsg));
          assert.equal(listRes.ok, false);
          assert.equal(listRes.code, "workspace_not_bound");
          sendToolCall("read_project_file", { path: "any.md" });
        } else if (toolCount === 2) {
          const readRes = JSON.parse(readContent(lastMsg));
          assert.equal(readRes.ok, false);
          assert.equal(readRes.code, "workspace_not_bound");
          sendToolCall("ask", {
            question: "工作目录不存在导致无法读写文件，请重新绑定有效目录",
            must_ask_human: true,
          });
        } else {
          const escRes = JSON.parse(readContent(lastMsg));
          assert.equal(escRes.accepted, true);
          chunk({ content: "目录缺失已上浮，等待重新绑定。" });
          chunk({}, "stop");
        }
      } else if (scenario === "readonly_no_files") {
        chunk({ content: "本次仅完成口头方案对比，无需改动文件。" });
        chunk({}, "stop");
      }

      res.end("data: [DONE]\n\n");
    } catch (error) {
      fixtureError ??= error;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });

  await once(upstream.listen(0, "127.0.0.1"), "listening");
  const addr = upstream.address();
  assert(addr && typeof addr === "object");

  const env = {
    ...process.env,
    AI_MODE: "live",
    OPENAI_API_KEY: KEY,
    OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}`,
    OPENAI_MODEL: MODEL,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_WORKSPACES_DIR: workspacesDir,
    DESK_GLOBAL_MEMORY_DIR: join(dir, "global-memory"),
  };

  const service = createService({ dbPath, accessToken: token, env });
  const api = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    const res = await service.app.request(`http://desk.local${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    assert.deepEqual(
      [...SECRETARY_TOOL_IDS],
      [
        "create_topic",
        "dispatch_worker",
        "dispatch_workflow",
        "cancel_workflow",
        "resume_workflow",
        "steer_worker",
        "stop_worker",
        "dismiss_coworker",
        "get_worker_receipt",
        "session_stats",
        "session_activity",
        "session_read",
        "inspect_receipt",
        "reply_worker_ask",
        "manage_schedule",
        "list_topics",
        "memory_search",
      ],
    );
    assert.equal(SECRETARY_TOOL_IDS.includes("memory_upsert"), false);
    assert.throws(
      () =>
        workerReceiptSchema.parse({
          status: "done",
          summary: "ok",
          raw_tool_output: "secret",
        }),
      "workerReceiptSchema must reject unknown raw_tool_output property",
    );
    assert.throws(
      () =>
        workerReceiptSchema.parse({
          status: "done",
          summary: "<b>injected</b>",
        }),
      "workerReceiptSchema must reject HTML tags in summary",
    );
    assert.throws(
      () =>
        workerReceiptSchema.parse({
          status: "done",
          summary: "字".repeat(1201),
        }),
      "workerReceiptSchema must reject summary longer than 1200 chars",
    );
    assert.equal(
      workerReceiptSchema.parse({
        status: "done",
        summary: "已完成主题调研并汇报结构化结论。",
      }).status,
      "done",
    );

    onWorkerToolsStarted = async () => {
      service.desk.runWatchdogTick(Date.now());
    };

    const msg1 = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: { submissionId: randomUUID(), text: "新建小红书调研并写分析笔记" },
    });
    assert.equal(msg1.status, 200);

    const waitSecretaryDone = async (expectedUpdatesMin) => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (fixtureError) throw fixtureError;
        service.desk.runWatchdogTick(Date.now());
        const sec = await api("/api/v1/desk/sessions/secretary");
        const updates = sec.body.messages.filter((m) => m.text.includes("<desk-updates"));
        const last = sec.body.messages.at(-1);
        if (
          updates.length >= expectedUpdatesMin &&
          last?.author === "assistant" &&
          sec.body.latestRun?.status !== "running"
        ) {
          return sec.body.messages;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error("timed out waiting for secretary callback completion");
    };

    const msgsAfterRun1 = await waitSecretaryDone(1);
    assert(createdTopicId, "secretary create_topic must yield a valid topicId");
    const createdTopic = service.desk.getTopicById(createdTopicId);
    assert(createdTopic?.workspacePath, "auto-provisioned workspacePath must be set");
    assert(
      existsSync(createdTopic.workspacePath) && statSync(createdTopic.workspacePath).isDirectory(),
      "auto-provisioned workspace directory must exist on disk",
    );

    const doneMessages = msgsAfterRun1.filter(
      (m) => m.text.includes('kind="worker_done"') && m.text.includes(createdWorkerId),
    );
    assert.equal(doneMessages.length, 1, "worker_done callback must be delivered exactly once");

    const cps1 = (await api(`/api/v1/desk/projects/${createdTopicId}?view=checkpoints`)).body
      .checkpoints;
    assert.equal(cps1.length, 1);
    assert(cps1[0].files.length >= 1, "checkpoint must contain changed files");
    assert.equal(cps1[0].intentSummary.includes("|---|"), false);
    assert(cps1[0].intentSummary.includes("核心结论"));

    const badPatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "update_task_meta",
        taskId: createdWorkerId,
        stage: "不存在的超长句子阶段名称：超出十六字限制",
      },
    });
    assert.equal(badPatch.status, 400);

    scenario = "readonly_no_files";
    const msg2 = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: { submissionId: randomUUID(), text: "请仅口头对比一下两套策略" },
    });
    assert.equal(msg2.status, 200);
    await waitSecretaryDone(2);
    const cps2 = (await api(`/api/v1/desk/projects/${createdTopicId}?view=checkpoints`)).body
      .checkpoints;
    assert.equal(
      cps2.length,
      1,
      "read-only turn without diffs/memories must not create empty checkpoint",
    );

    scenario = "missing_workspace_escalate";
    const brokenDir = join(dir, "deleted-workspace");
    const brokenTopic = (
      await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title: "目录失效项目",
          workspacePath: brokenDir,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      })
    ).body;
    assert.equal(brokenTopic.autoDispatch, true);
    assert.equal("stages" in brokenTopic, false);
    createdTopicId = brokenTopic.id;
    const msg3 = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: { submissionId: randomUUID(), text: "检查失效目录并上浮" },
    });
    assert.equal(msg3.status, 200);
    await waitSecretaryDone(3);

    const brokenWorkerSnap = service.desk.store.listWorkerSessions(brokenTopic.id)[0];
    assert.equal(
      brokenWorkerSnap?.workerState,
      "waiting_user",
      "escalated blocked worker must be waiting_user, not done",
    );
    const openItems = service.desk.store.listAttentionItems({
      status: "open",
      topicId: brokenTopic.id,
    });
    assert.equal(brokenWorkerSnap?.lastReceipt?.status, "waiting_user");
    assert.equal(
      openItems.some((item) => item.type === "READY_FOR_REVIEW"),
      false,
      "escalated blocked task must never emit READY_FOR_REVIEW",
    );
    const needDecisionItems = openItems.filter((item) => item.type === "NEED_DECISION");
    assert.equal(needDecisionItems.length, 1);
    assert.equal(needDecisionItems[0].topicId, brokenTopic.id);
    assert.equal(needDecisionItems[0].workerSessionId, brokenWorkerSnap?.id);
    assert.equal(needDecisionItems[0].status, "open");

    const cpsBroken = (await api(`/api/v1/desk/projects/${brokenTopic.id}?view=checkpoints`)).body
      .checkpoints;
    assert.equal(cpsBroken.length, 0, "escalated blocked task must create 0 empty checkpoints");

    service.close();
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const stillPending = checkDb
        .prepare("SELECT count(*) AS cnt FROM threads WHERE undelivered_completion = 1")
        .get().cnt;
      assert.equal(Number(stillPending), 0);
    } finally {
      checkDb.close();
    }

    assert.equal(fixtureError, null);
    console.log(
      "workspace-and-escalation: create_topic + managed dir + unified workspace_not_bound + deduped worker_done + stage guard + non-done escalate PASS",
    );
  } finally {
    service.close();
    await closeHttpServer(upstream);
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 100,
    });
  }
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  SECRETARY_TOOL_IDS,
  V1_CAPABILITY_PACK_IDS,
  workerReceiptSchema,
} from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { createToolGate } from "../../../dist/governance/tool-gate.js";
import { bindSecretaryTools, bindToolsForRole, toolRisk } from "../../../dist/runtime/tools.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-hardening-model";
const KEY = "hardening-test-key";

async function closeHttpServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

export default async function verifyV2ProductionHardening() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-hardening-"));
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
      const readContent = (msg) =>
        typeof msg?.content === "string"
          ? msg.content
          : Array.isArray(msg?.content)
            ? msg.content.map((p) => p?.text ?? "").join("")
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
            stages: ["选题", "成稿", "发布"],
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
        // Tests Bug 1 + Bug 2 (auto workspace) + Bug 4 (stage validation) + Bug 5 (table summary sanitization)
        const toolCount = msgs.filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          sendToolCall("update_task_progress", {
            stage: "自检完成-阻塞（用户已拍板续推，重试仍 workspace_not_bound，已上浮待重新绑定）",
          });
        } else if (toolCount === 1) {
          const errOut = JSON.parse(readContent(lastMsg));
          assert.equal(errOut.ok, false);
          assert.equal(errOut.code, "invalid_stage");
          assert.deepEqual(errOut.allowedStages, ["选题", "成稿", "发布"]);
          sendToolCall("update_task_progress", { stage: "成稿" });
        } else if (toolCount === 2) {
          const okOut = JSON.parse(readContent(lastMsg));
          assert.equal(okOut.ok, true);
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
        // Tests Bug 2 (unified workspace_not_bound across list & read) + Bug 5 (escalate -> waiting_user, 0 checkpoints)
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
          sendToolCall("escalate_to_secretary", {
            reason: "工作目录不存在导致无法读写文件",
            suggestedAction: "请重新绑定有效目录",
          });
        } else {
          const escRes = JSON.parse(readContent(lastMsg));
          assert.equal(escRes.accepted, true);
          chunk({ content: "目录缺失已上浮，等待重新绑定。" });
          chunk({}, "stop");
        }
      } else if (scenario === "readonly_no_files") {
        // Tests Bug 5: read-only turn without file diffs or memory upserts creates NO empty checkpoint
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
    // Secretary tool whitelist + strict WorkerReceipt contract guards
    assert.deepEqual(
      [...SECRETARY_TOOL_IDS],
      [
        "create_topic",
        "dispatch_worker",
        "steer_worker",
        "stop_worker",
        "get_worker_receipt",
        "manage_schedule",
        "list_topics",
        "memory_search",
        "memory_upsert",
      ],
    );
    const boundSecretary = bindSecretaryTools({
      createTopic: () => ({ ok: true }),
      dispatchWorker: () => ({ accepted: true }),
      steerWorker: () => ({ ok: true, accepted: true, delivered: "steered" }),
      stopWorker: () => ({ accepted: true }),
      getWorkerReceipt: () => ({ receipt: null }),
      manageSchedule: () => ({ ok: true }),
      listTopics: () => [],
      memorySearch: () => ({ ok: true, items: [] }),
      memoryUpsert: () => ({ ok: true }),
    });
    assert.deepEqual(
      boundSecretary.map((t) => t.name),
      [...SECRETARY_TOOL_IDS],
    );
    for (const forbidden of [
      "memory_read",
      "web_search",
      "web_fetch",
      "read_project_file",
      "write_project_file",
      "run_project_script",
    ]) {
      assert.throws(
        () => bindToolsForRole("secretary", [forbidden], {}),
        /Secretary cannot bind forbidden tool/,
      );
    }
    const secGate = createToolGate({
      runId: "sec-gate",
      threadId: "secretary",
      botId: "desk-secretary",
      hop: 0,
      tainted: false,
      sessionKind: "secretary",
    });
    for (const toolName of SECRETARY_TOOL_IDS) {
      assert.equal(
        secGate.evaluate(toolName, toolRisk(toolName), {}).allowed,
        true,
        `whitelisted secretary tool ${toolName} must be allowed`,
      );
    }
    for (const [name, risk, args] of [
      ["memory_read", "read", { id: "mem-1" }],
      ["web_search", "read", { query: "test" }],
      ["web_fetch", "read", { url: "https://example.com" }],
      ["read_project_file", "read", { path: "notes/a.md" }],
      ["write_project_file", "write", { path: "notes/a.md", content: "x" }],
      ["run_project_script", "write", { command: "echo hi" }],
      ["read_raw_tool_output", "read", { toolCallId: "raw-1" }],
    ]) {
      const decision = secGate.evaluate(name, risk, args);
      assert.equal(decision.allowed, false, `secretary must be denied ${name}`);
      assert.equal(decision.code, "secretary_tool_forbidden");
    }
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

    // Worker cannot bind or pass ToolGate for create_topic
    assert.throws(
      () => bindToolsForRole("worker", ["create_topic"], {}),
      /Worker cannot bind secretary control tool/,
    );
    const registry = createTopicCapabilityRegistry((id) =>
      service.desk.store.getTopicCapabilityPackIds(id),
    );
    const wGate = createToolGate({
      runId: "r-gate",
      threadId: "w-gate",
      botId: "desk-worker",
      hop: 0,
      tainted: false,
      sessionKind: "worker",
      topicId: "any-topic",
      capabilityRegistry: registry,
    });
    assert.equal(
      wGate.evaluate("create_topic", "control", { title: "x" }).code,
      "worker_control_tool_forbidden",
    );

    // Watchdog runs right before worker completion drains -> must not duplicate worker_done (Bug 3)
    onWorkerToolsStarted = async () => {
      service.desk.runWatchdogTick(Date.now());
    };

    // Bug 1 + 2 + 3 + 4 + 5c: empty workspace -> secretary creates topic (auto-dir) -> worker updates stage & writes file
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
          last?.author === "bot" &&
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

    // Watchdog must never duplicate worker_done callback for same worker
    const doneMessages = msgsAfterRun1.filter(
      (m) => m.text.includes('kind="worker_done"') && m.text.includes(createdWorkerId),
    );
    assert.equal(doneMessages.length, 1, "worker_done callback must be delivered exactly once");

    // Checkpoints created cleanly without |---| table artifacts
    const cps1 = (await api(`/api/v1/desk/projects/${createdTopicId}?view=checkpoints`)).body
      .checkpoints;
    assert.equal(cps1.length, 1);
    assert(cps1[0].files.length >= 1, "checkpoint must contain changed files");
    assert.equal(cps1[0].intentSummary.includes("|---|"), false);
    assert(cps1[0].intentSummary.includes("核心结论"));

    // Task meta HTTP PATCH rejects invalid stage & preserves valid "成稿"
    const badPatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "update_task_meta",
        taskId: createdWorkerId,
        stage: "不存在的长句子阶段名称",
      },
    });
    assert.equal(badPatch.status, 400);

    // Bug 5b: Read-only turn with zero file diffs or memory writes must skip creating empty checkpoint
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

    // Bug 2 + Bug 5a: Missing workspace -> list & read both return workspace_not_bound; escalate_to_secretary -> waiting_user, 0 READY_FOR_REVIEW, 0 new checkpoints
    scenario = "missing_workspace_escalate";
    const brokenDir = join(dir, "deleted-workspace");
    const brokenTopic = (
      await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title: "目录失效项目",
          workspacePath: brokenDir,
          stages: ["调研", "产出"],
          capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      })
    ).body;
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
    assert.equal(
      openItems.some((item) => item.type === "READY_FOR_REVIEW"),
      false,
      "escalated blocked task must never emit READY_FOR_REVIEW",
    );
    assert.equal(openItems.filter((item) => item.type === "NEED_DECISION").length, 1);

    const cpsBroken = (await api(`/api/v1/desk/projects/${brokenTopic.id}?view=checkpoints`)).body
      .checkpoints;
    assert.equal(cpsBroken.length, 0, "escalated blocked task must create 0 empty checkpoints");

    // Verify undelivered_completion is cleanly 0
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
      "v2-production-hardening: create_topic + managed dir + unified workspace_not_bound + deduped worker_done + stage guard + non-done escalate/non-empty checkpoints PASS",
    );
  } finally {
    service.close();
    await closeHttpServer(upstream);
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

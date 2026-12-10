import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-desk-model";
const KEY = "desk-test-key";

export default async function verifyWorkspaceCoreWorkflow() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-workspace-workflow-"));
  const interviewDir = join(dir, "interview");
  const dbPath = join(dir, "desk.sqlite");
  const token = `desk-${randomUUID()}`;

  await mkdir(join(interviewDir, "jd"), { recursive: true });
  await mkdir(join(interviewDir, "resume"), { recursive: true });
  await mkdir(join(interviewDir, "projects"), { recursive: true });
  await mkdir(join(interviewDir, "mock"), { recursive: true });
  await writeFile(
    join(interviewDir, "jd", "senior.md"),
    "# 高级后端工程师 JD\n要求高并发与 AI Agent 经验。",
    "utf8",
  );
  await writeFile(join(interviewDir, "resume", "main.md"), "# 初始简历 v0\n待精修", "utf8");
  await writeFile(
    join(interviewDir, "tracker.csv"),
    "公司,阶段,状态\nAcmeAI,简历,进行中\n",
    "utf8",
  );
  await writeFile(
    join(interviewDir, "score-chart.html"),
    "<html><body><h1>Interview Progress</h1></body></html>",
    "utf8",
  );
  await writeFile(
    join(interviewDir, "normalize.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
const cur = readFileSync("tracker.csv", "utf8");
writeFileSync("tracker.csv", cur + "BetaAI,一面,待复盘\\n", "utf8");
console.log("normalized");
`,
    "utf8",
  );

  let dispatcherCalls = 0;
  let workerTurn = 0;
  let sawBlockedDeskExec = false;
  let fixtureError;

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
      const msgText = (m) =>
        typeof m?.content === "string"
          ? m.content
          : Array.isArray(m?.content)
            ? m.content.map((p) => p?.text ?? "").join("")
            : "";
      const lastUserText = msgText([...msgs].reverse().find((m) => m.role === "user"));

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
        const callId = `call_${randomUUID().slice(0, 8)}`;
        chunk({
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name, arguments: JSON.stringify(argsObj) },
            },
          ],
        });
        chunk({}, "tool_calls");
      };

      chunk({ role: "assistant" });

      if (toolNames.has("dispatch_worker")) {
        dispatcherCalls += 1;
        if (lastMsg?.role === "tool") {
          chunk({ content: "已派发长线简历精修任务。" });
          chunk({}, "stop");
        } else if (typeof lastUserText === "string" && lastUserText.includes("<desk-updates")) {
          chunk({ content: "任务已交回本会话，可直接查看产物。" });
          chunk({}, "stop");
        } else if (typeof lastUserText === "string" && lastUserText.includes("触发交接")) {
          chunk({ content: "已记录本轮上下文，准备交接。" });
          chunk({}, "stop");
        } else {
          sendToolCall("dispatch_worker", {
            topicId: "proj-interview",
            brief: "精修简历并清洗跟踪表",
            prompt: "更新 resume/main.md 并运行 normalize.mjs",
            lifecycleMode: "long_running",
            stage: "简历",
            requiresApproval: false,
          });
        }
      } else if (toolNames.has("write_project_file")) {
        const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
        const toolResultsCount = (lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs).filter(
          (m) => m.role === "tool",
        ).length;
        const isSecondRun = msgText([...msgs].reverse().find((m) => m.role === "user")).includes(
          "补齐项目量化指标",
        );

        if (!isSecondRun) {
          if (toolResultsCount === 0) {
            workerTurn = 1;
            sendToolCall("write_project_file", {
              path: "resume/main.md",
              content: "# 精修简历 v1\n突出高并发限流与 Agent 调度骨架",
            });
          } else if (toolResultsCount === 1) {
            sendToolCall("run_project_script", { command: "node .desk/blobs/abc" });
          } else if (toolResultsCount === 2) {
            const blockedRes = JSON.parse(msgText(lastMsg));
            assert.equal(blockedRes.ok, false);
            assert.equal(blockedRes.code, "desk_meta_forbidden");
            sawBlockedDeskExec = true;
            sendToolCall("run_project_script", { command: "normalize.mjs" });
          } else if (toolResultsCount === 3) {
            sendToolCall("update_task_progress", {
              stage: "一面",
              todos: [{ id: "td-1", text: "完成简历 v1 与脚本统计", status: "done" }],
            });
          } else {
            chunk({ content: "已完成 v1 简历精修并更新跟踪表。" });
            chunk({}, "stop");
          }
        } else {
          if (toolResultsCount === 0) {
            workerTurn = 2;
            sendToolCall("write_project_file", {
              path: "resume/main.md",
              content: "# 精修简历 v2\n新增 QPS 压测 3.2x 量化指标（复盘被打回修改）",
            });
          } else if (toolResultsCount === 1) {
            sendToolCall("update_task_progress", {
              stage: "简历",
              bounce: true,
              todos: [{ id: "td-2", text: "被打回回到简历补齐压测数据", status: "done" }],
            });
          } else {
            chunk({ content: "已按一面复盘意见补齐 v2 量化指标。" });
            chunk({}, "stop");
          }
        }
      } else {
        chunk({ content: "OK" });
        chunk({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      fixtureError ??= error;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });

  let service;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const env = {
      AI_MODE: "live",
      OPENAI_MODEL: MODEL,
      OPENAI_API_KEY: KEY,
      OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_OPEN_DRY_RUN: "1",
      SESSION_ROLL_TOKENS: "260",
    };

    service = createService({ dbPath, accessToken: token, env });

    const api = async (method, path, body) => {
      const res = await service.app.request(path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return {
        status: res.status,
        text,
        headers: res.headers,
        json: (res.headers.get("content-type") ?? "").includes("application/json")
          ? JSON.parse(text)
          : null,
      };
    };

    // 1. Seed interview project with local workspacePath & custom stages
    service.desk.store.transaction(() => {
      service.desk.store.ensureSecretarySession();
      service.desk.store.createTopic({
        id: "proj-interview",
        title: "后端与 Agent 面试准备",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "聚焦限流、状态机与非代码工作台。",
        workspacePath: interviewDir,
        stages: ["JD", "简历", "一面", "复盘", "终面", "Offer"],
      });
    });

    // 2. Verify workspace tree & preview & traversal blocking
    const tree = await api("GET", "/api/v1/desk/projects/proj-interview?view=tree");
    assert.equal(tree.status, 200);
    const paths = tree.json.entries.map((e) => e.path);
    assert(paths.includes("resume/main.md"));
    assert(paths.includes("tracker.csv"));
    assert(paths.includes("score-chart.html"));
    assert(!paths.some((p) => p.startsWith(".desk")), ".desk metadata must stay hidden");

    const csvPreview = await api(
      "GET",
      "/api/v1/desk/projects/proj-interview/file?path=tracker.csv",
    );
    assert.equal(csvPreview.status, 200);
    assert.equal(csvPreview.json.preview.previewKind, "csv");
    assert.equal(csvPreview.json.preview.rows.length, 2);

    const htmlRaw = await api(
      "GET",
      "/api/v1/desk/projects/proj-interview/file?path=score-chart.html&raw=1",
    );
    assert.equal(htmlRaw.status, 200);
    assert(htmlRaw.text.includes("<h1>Interview Progress</h1>"));

    const traversal = await api(
      "GET",
      "/api/v1/desk/projects/proj-interview/file?path=../secret.txt",
    );
    assert.equal(traversal.status, 400);

    const deskBlocked = await api(
      "GET",
      "/api/v1/desk/projects/proj-interview/file?path=.desk/checkpoints/x.json",
    );
    assert.equal(deskBlocked.status, 403);

    const opened = await api("POST", "/api/v1/desk/actions", {
      action: "open_workspace",
      topicId: "proj-interview",
      path: "resume/main.md",
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.opened, true);

    // 3. Create unbound standalone session -> dispatch long_running task -> wait for Checkpoint #1 & callback
    const createdSession = await api("POST", "/api/v1/desk/sessions", {
      name: "面试主线会话",
    });
    assert.equal(createdSession.status, 201);
    const standaloneId = createdSession.json.id;

    const send1 = await api("POST", `/api/v1/desk/sessions/${standaloneId}/messages`, {
      submissionId: randomUUID(),
      topicId: "proj-interview",
      text: "请先精修简历并清洗 tracker.csv",
    });
    assert.equal(send1.status, 200);

    const deadline1 = Date.now() + 15_000;
    let taskId = "";
    while (Date.now() < deadline1) {
      if (fixtureError) throw fixtureError;
      const deskSnap = await api("GET", "/api/v1/desk");
      const proj = deskSnap.json.topics.find((t) => t.id === "proj-interview");
      const worker = proj?.workers?.[0];
      const sessSnap = await api("GET", `/api/v1/desk/sessions/${standaloneId}`);
      if (
        worker &&
        worker.workerState === "done" &&
        sessSnap.json.messages.some((m) => m.text.includes("<desk-updates")) &&
        sessSnap.json.messages.at(-1)?.author === "assistant"
      ) {
        taskId = worker.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(
      taskId,
      "long-running task must finish and callback into originating standalone session",
    );
    assert.equal(workerTurn, 1);
    assert.equal(sawBlockedDeskExec, true, "worker run_project_script must reject .desk access");
    assert(
      (await readFile(join(interviewDir, "tracker.csv"), "utf8")).includes("BetaAI"),
      "project_exec script output persisted in workspace",
    );

    // 5. Direct follow-up to long_running task bypasses Secretary dispatcher
    const callsBeforeFollowUp = dispatcherCalls;
    const sendFollowUp = await api("POST", `/api/v1/desk/sessions/${taskId}/messages`, {
      submissionId: randomUUID(),
      text: "补齐项目量化指标并记录被打回原因",
    });
    assert.equal(sendFollowUp.status, 200);

    const deadline2 = Date.now() + 15_000;
    while (Date.now() < deadline2) {
      if (fixtureError) throw fixtureError;
      const taskSnap = await api("GET", `/api/v1/desk/sessions/${taskId}`);
      if (
        workerTurn === 2 &&
        taskSnap.json.session.workerState === "done" &&
        taskSnap.json.messages.some((m) => m.text.includes("补齐 v2 量化指标"))
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(workerTurn, 2);
    assert.equal(
      dispatcherCalls,
      callsBeforeFollowUp,
      "direct follow-up on long_running task must bypass Secretary",
    );

    // 6. Check Explain decision chain & Stage Loop View & Rewind
    const explain = await api(
      "GET",
      "/api/v1/desk/projects/proj-interview?view=explain&path=resume/main.md",
    );
    assert.equal(explain.status, 200);
    assert.equal(explain.json.history.length, 2, "Explain shows both v2 and v1 checkpoints");
    assert(
      explain.json.history.some((h) => h.originText.includes("精修简历")),
      "Explain retains origin user message text",
    );

    const cp1Id = explain.json.history.at(-1).checkpointId;
    const rewindRes = await api("POST", "/api/v1/desk/actions", {
      action: "rewind_checkpoint",
      checkpointId: cp1Id,
      note: "回退对比 v1",
    });
    assert.equal(rewindRes.status, 200);
    assert(rewindRes.json.restoredFiles.includes("resume/main.md"));
    const restoredResume = await readFile(join(interviewDir, "resume", "main.md"), "utf8");
    assert(restoredResume.includes("# 精修简历 v1"), "Rewind restored resume/main.md back to v1");

    const loopView = await api("GET", "/api/v1/desk/projects/proj-interview?view=stage-loop");
    assert.equal(loopView.status, 200);
    assert.deepEqual(loopView.json.stages, ["JD", "简历", "一面", "复盘", "终面", "Offer"]);
    assert.equal(loopView.json.counts.total, 1);
    assert(loopView.json.items[0].bounceCount >= 1, "Stage bounce tracked in Stage Loop View");
    assert(loopView.json.items[0].linkedFiles.includes("resume/main.md"));

    // 7. Token-threshold rolling handoff on standalone session
    const longPrompt = `触发交接 ${"请总结所有历史要点并准备下一轮模拟面试。".repeat(16)}`;
    const sendRoll = await api("POST", `/api/v1/desk/sessions/${standaloneId}/messages`, {
      submissionId: randomUUID(),
      text: longPrompt,
    });
    assert.equal(sendRoll.status, 200);

    const deadline3 = Date.now() + 10_000;
    let rolledChildId = "";
    while (Date.now() < deadline3) {
      const snap = await api("GET", "/api/v1/desk");
      const child = snap.json.standaloneSessions.find((s) => s.parentThreadId === standaloneId);
      if (child) {
        rolledChildId = child.id;
        assert(child.handoffSummary && child.handoffSummary.length > 0);
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(rolledChildId, "rolling session handoff must create child standalone session");

    // 8. Watchdog catches stale running task without live active worker
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE threads SET worker_state = 'running' WHERE id = ?").run(taskId);
      db.prepare(
        "UPDATE threads SET last_heartbeat_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
      ).run(taskId);
    } finally {
      db.close();
    }
    const wd = service.desk.runWatchdogTick(Date.now());
    assert.equal(wd.recoveredStalled, 1, "Watchdog must mark stale silent running task as stalled");

    console.log(
      "workspace-core-workflow: interview workspace FS/exec, long-running direct follow-up, Checkpoint Explain/Rewind, Stage Loop View, rolling handoff, and Watchdog PASS",
    );
  } finally {
    try {
      service?.close();
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
      await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";

function readMsgText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return String(msg.content ?? "");
}

async function waitUntil(fn, timeoutMs = 12_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs).unref());
  }
  return null;
}

export default async function verifyKernelSteerAndHandoff() {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-kernel-case-"));
  const ws = join(dir, "ws");
  const dbPath = join(dir, "kernel-case.sqlite");
  const token = `kernel-case-${randomUUID().slice(0, 8)}`;
  await mkdir(ws, { recursive: true });

  let topicId = "";
  let targetWorkerId = "";
  let fixtureError = null;

  let workerEnteredResolve = null;
  const workerEntered = new Promise((resolve) => {
    workerEnteredResolve = resolve;
  });
  let workerReleaseResolve = null;
  const workerRelease = new Promise((resolve) => {
    workerReleaseResolve = resolve;
  });

  let humanEnteredResolve = null;
  const humanEntered = new Promise((resolve) => {
    humanEnteredResolve = resolve;
  });
  let humanReleaseResolve = null;
  const humanRelease = new Promise((resolve) => {
    humanReleaseResolve = resolve;
  });

  let steerSeenInWorkerRun = false;
  const steerToolResults = [];
  const dispatchToolResults = [];
  const observedWorkerToolNames = [];

  const upstream = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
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

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta, finish_reason = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${randomUUID().slice(0, 8)}`,
            object: "chat.completion.chunk",
            created: 1,
            model: "kernel-case-model",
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
          const parsed = JSON.parse(readMsgText(lastMsg));
          if ("delivered" in parsed || parsed.code?.startsWith("worker_")) {
            steerToolResults.push(parsed);
          } else if ("accepted" in parsed) {
            dispatchToolResults.push(parsed);
          }
          chunk({ content: `工具执行结果：${JSON.stringify(parsed)}` });
          chunk({}, "stop");
        } else if (lastUserText.includes("<desk-updates")) {
          chunk({ content: "已收到后台完成回执。" });
          chunk({}, "stop");
        } else if (lastUserText.includes("CASE_DISPATCH_STEER_TARGET")) {
          sendTool("dispatch_worker", {
            topicId,
            brief: "可纠偏后台任务",
            prompt: "WORKER_PHASE_STEER_TARGET",
            requiresApproval: false,
          });
        } else if (lastUserText.includes("CASE_STEER_RUNNING")) {
          sendTool("steer_worker", {
            workerSessionId: targetWorkerId,
            instruction: "STEER_NOTE: 请补充 SLA 指标",
          });
        } else if (lastUserText.includes("CASE_STEER_IDLE")) {
          sendTool("steer_worker", {
            workerSessionId: targetWorkerId,
            instruction: "should reject idle worker",
          });
        } else if (lastUserText.includes("CASE_STEER_HUMAN_ACTIVE")) {
          sendTool("steer_worker", {
            workerSessionId: targetWorkerId,
            instruction: "should reject human-driven worker",
          });
        } else if (lastUserText.includes("CASE_DISPATCH_OMIT_APPROVAL")) {
          sendTool("dispatch_worker", {
            topicId,
            workerSessionId: targetWorkerId,
            brief: "验证动态开关派发",
            prompt: "WORKER_PHASE_CAP_CHECK",
          });
        } else if (lastUserText.includes("CASE_DISPATCH_WEB_CHECK")) {
          sendTool("dispatch_worker", {
            topicId,
            workerSessionId: targetWorkerId,
            brief: "验证网络能力包热生效",
            prompt: "WORKER_PHASE_WEB_CHECK",
          });
        } else if (lastUserText.includes("CASE_DISPATCH_ZOMBIE_FENCE")) {
          sendTool("dispatch_worker", {
            topicId,
            workerSessionId: targetWorkerId,
            brief: "验证中场叫停围栏拒杀",
            prompt: "WORKER_PHASE_ZOMBIE_FENCE",
          });
        } else {
          chunk({ content: "收到。" });
          chunk({}, "stop");
        }
        res.end("data: [DONE]\n\n");
        return;
      }

      // Worker turns
      const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;
      if (lastUserText.includes("WORKER_PHASE_ZOMBIE_FENCE")) {
        if (toolResultCount === 0) {
          chunk({
            tool_calls: [
              {
                index: 0,
                id: `call_${randomUUID().slice(0, 8)}`,
                type: "function",
                function: {
                  name: "run_project_script",
                  arguments: JSON.stringify({
                    command: "node",
                    args: [
                      "-e",
                      "require('node:fs').writeFileSync('notes/fence-started.txt','1');setTimeout(()=>{},4000);",
                    ],
                  }),
                },
              },
              {
                index: 1,
                id: `call_${randomUUID().slice(0, 8)}`,
                type: "function",
                function: {
                  name: "write_project_file",
                  arguments: JSON.stringify({
                    path: "notes/zombie-after-stop.md",
                    content: "ZOMBIE_WRITE_MUST_BE_BLOCKED",
                  }),
                },
              },
            ],
          });
          chunk({}, "tool_calls");
        } else {
          chunk({ content: "不应到达第二轮" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("WORKER_PHASE_WEB_CHECK")) {
        observedWorkerToolNames.push({ phase: "web_check", tools: toolNames });
        chunk({ content: "已核对网络能力包工具列表。" });
        chunk({}, "stop");
      } else if (lastUserText.includes("WORKER_PHASE_CAP_CHECK")) {
        observedWorkerToolNames.push({ phase: "cap_check", tools: toolNames });
        chunk({ content: "已核对精简能力包工具列表。" });
        chunk({}, "stop");
      } else if (lastUserText.includes("HUMAN_FG_TASK")) {
        if (toolResultCount === 0) {
          humanEnteredResolve();
          await humanRelease;
          sendTool("write_project_file", {
            path: "notes/human-fg.md",
            content: "# Human Foreground Edit\ncreated via unified pipeline\n",
          });
        } else {
          chunk({ content: "已完成前台消息任务并写入 notes/human-fg.md。" });
          chunk({}, "stop");
        }
      } else if (allText.includes("WORKER_PHASE_STEER_TARGET")) {
        if (toolResultCount === 0) {
          workerEnteredResolve();
          await workerRelease;
          sendTool("write_project_file", {
            path: "notes/steered.md",
            content: "# Steered Output\nSLA target included\n",
          });
        } else {
          if (allText.includes("STEER_NOTE: 请补充 SLA 指标")) {
            steerSeenInWorkerRun = true;
          }
          chunk({ content: "已吸收中场纠偏指令并完成输出。" });
          chunk({}, "stop");
        }
      } else {
        chunk({ content: "Worker OK" });
        chunk({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      fixtureError ??= error;
      if (!res.headersSent) res.writeHead(500);
      if (!res.writableEnded) res.end();
    }
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const addr = upstream.address();
  assert(addr && typeof addr === "object");

  const service = createService({
    dbPath,
    accessToken: token,
    env: {
      ...process.env,
      AI_MODE: "live",
      OPENAI_API_KEY: "kernel-case-key",
      OPENAI_MODEL: "kernel-case-model",
      OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}`,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      SESSION_ROLL_TOKENS: "12000",
    },
  });

  const api = async (method, path, body) => {
    const res = await service.app.request(`http://desk.local${path}`, {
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
      json: text ? JSON.parse(text) : null,
    };
  };

  try {
    // Setup topic with default autoDispatch=true & full capability packs
    const createdTopic = await api("POST", "/api/v1/desk/topics", {
      title: "Kernel Steer & Handoff",
      workspacePath: ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(createdTopic.status, 201);
    assert.equal(
      createdTopic.json.autoDispatch,
      true,
      "createTopic must default autoDispatch=true",
    );
    topicId = createdTopic.json.id;

    // a1) Secretary steer_worker redirects running Worker mid-flight without aborting
    const d1 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_STEER_TARGET",
    });
    assert.equal(d1.status, 200);
    await workerEntered;

    const deskMid = await api("GET", "/api/v1/desk");
    targetWorkerId =
      deskMid.json.topics
        .find((t) => t.id === topicId)
        ?.workers.find((w) => w.workerState === "running")?.id ?? "";
    assert(targetWorkerId, "running worker must exist before steer_worker");

    const s1 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_STEER_RUNNING",
    });
    assert.equal(s1.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return steerToolResults.length >= 1;
      }),
      "secretary steer_worker tool must execute",
    );
    assert.equal(steerToolResults[0].ok, true);
    assert.equal(steerToolResults[0].accepted, true);
    assert.equal(steerToolResults[0].delivered, "steered");
    assert.equal(steerToolResults[0].workerState, "running");

    workerReleaseResolve();
    assert(
      await waitUntil(async () => {
        if (fixtureError) throw fixtureError;
        const snap = await api("GET", `/api/v1/desk/sessions/${targetWorkerId}`);
        return snap.json.session.workerState === "done";
      }),
      "steered worker must settle cleanly to done",
    );
    assert.equal(steerSeenInWorkerRun, true, "worker run must receive injected <steer> text");

    // a2) Secretary steer_worker rejects idle/done Worker with worker_not_running
    const s2 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_STEER_IDLE",
    });
    assert.equal(s2.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return steerToolResults.length >= 2;
      }),
      "secretary steer_worker on idle worker must execute",
    );
    assert.equal(steerToolResults[1].ok, false);
    assert.equal(steerToolResults[1].code, "worker_not_running");

    // b) Human foreground message to idle Worker:
    //    - rejects secretary steer_worker mid-flight with worker_human_taken_over
    //    - creates Checkpoint automatically on file change
    //    - settles cleanly to done (no sticky human_taken_over lock)
    const cpsBeforeHuman = (await api("GET", `/api/v1/desk/projects/${topicId}?view=checkpoints`))
      .json.checkpoints.length;

    const fgSend = await api("POST", `/api/v1/desk/sessions/${targetWorkerId}/messages`, {
      submissionId: randomUUID(),
      text: "HUMAN_FG_TASK",
    });
    assert.equal(fgSend.status, 200);
    await humanEntered;

    const s3 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_STEER_HUMAN_ACTIVE",
    });
    assert.equal(s3.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return steerToolResults.length >= 3;
      }),
      "secretary steer_worker during active human turn must execute",
    );
    assert.equal(steerToolResults[2].ok, false);
    assert.equal(steerToolResults[2].code, "worker_human_busy");

    humanReleaseResolve();
    assert(
      await waitUntil(async () => {
        if (fixtureError) throw fixtureError;
        const snap = await api("GET", `/api/v1/desk/sessions/${targetWorkerId}`);
        return snap.json.session.workerState === "done";
      }),
      "human foreground worker turn must settle cleanly to done (non-sticky)",
    );

    const cpsAfterHuman = (await api("GET", `/api/v1/desk/projects/${topicId}?view=checkpoints`))
      .json.checkpoints;
    assert.equal(
      cpsAfterHuman.length,
      cpsBeforeHuman + 1,
      "human foreground file edit must automatically create a Checkpoint",
    );
    assert(
      cpsAfterHuman[0].files.some((f) => f.path === "notes/human-fg.md"),
      "checkpoint must record notes/human-fg.md",
    );

    // c) Worker Continue-As-New: handoff_session rolls in-place preserving workerSessionId
    const handoffRes = await api("POST", "/api/v1/desk/actions", {
      action: "handoff_session",
      threadId: targetWorkerId,
      reason: "kernel continue-as-new verification",
    });
    assert.equal(handoffRes.status, 200);
    assert.equal(handoffRes.json.rolled, true);
    assert.equal(handoffRes.json.previousSessionId, targetWorkerId);
    assert.equal(handoffRes.json.activeSessionId, targetWorkerId);
    assert(
      typeof handoffRes.json.handoffSummary === "string" &&
        handoffRes.json.handoffSummary.length > 0,
    );

    // d) PATCH /api/v1/desk/topics/:topicId dynamically toggles autoDispatch & capabilityPackIds
    const patchManual = await api("PATCH", `/api/v1/desk/topics/${topicId}`, {
      autoDispatch: false,
      capabilityPackIds: ["project_fs"],
    });
    assert.equal(patchManual.status, 200);
    assert.equal(patchManual.json.autoDispatch, false);
    assert.deepEqual(patchManual.json.capabilityPackIds, ["project_fs"]);

    const dManual = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_OMIT_APPROVAL",
    });
    assert.equal(dManual.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return dispatchToolResults.length >= 2;
      }),
    );
    const manualOut = dispatchToolResults.at(-1);
    assert.equal(manualOut.accepted, false);
    assert.equal(manualOut.code, "approval_required");

    // Cancel pending approval so rail stays clean
    const cancelRes = await api("POST", "/api/v1/desk/actions", {
      action: "resolve_attention",
      attentionId: manualOut.attentionItemId,
      decision: "cancel",
    });
    assert.equal(cancelRes.status, 200);

    // Toggle autoDispatch=true (keep capabilityPackIds=["project_fs"]) -> dispatches immediately & web_search absent
    const patchAuto = await api("PATCH", `/api/v1/desk/topics/${topicId}`, {
      autoDispatch: true,
    });
    assert.equal(patchAuto.status, 200);
    assert.equal(patchAuto.json.autoDispatch, true);

    const dAuto = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_OMIT_APPROVAL",
    });
    assert.equal(dAuto.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return observedWorkerToolNames.some((e) => e.phase === "cap_check");
      }),
      "autoDispatch=true must launch worker immediately without approval",
    );
    const capCheckTools = observedWorkerToolNames.find((e) => e.phase === "cap_check").tools;
    assert.equal(
      capCheckTools.includes("web_search"),
      false,
      "web_search must not be bound when web_research pack is unmounted",
    );
    assert.equal(
      capCheckTools.includes("memory_search"),
      false,
      "memory_search must not be bound when topic_memory pack is unmounted",
    );

    assert(
      await waitUntil(async () => {
        const snap = await api("GET", `/api/v1/desk/sessions/${targetWorkerId}`);
        return snap.json.session.workerState === "done";
      }),
    );

    // Hot-enable web_search_fetch + project_exec -> immediately reflected in next worker turn
    const patchWeb = await api("PATCH", `/api/v1/desk/topics/${topicId}`, {
      capabilityPackIds: ["project_fs", "project_exec", "web_search_fetch"],
    });
    assert.equal(patchWeb.status, 200);
    assert.deepEqual(patchWeb.json.capabilityPackIds, [
      "project_fs",
      "project_exec",
      "web_search_fetch",
    ]);

    const dWeb = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_WEB_CHECK",
    });
    assert.equal(dWeb.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return observedWorkerToolNames.some((e) => e.phase === "web_check");
      }),
      `web_check worker did not run; last dispatchToolResult=${JSON.stringify(dispatchToolResults.at(-1))}; observed=${JSON.stringify(observedWorkerToolNames.map((x) => x.phase))}; activeRun=${service.desk.store.getActiveRunId(targetWorkerId)}`,
    );
    const webCheckTools = observedWorkerToolNames.find((e) => e.phase === "web_check").tools;
    assert.equal(
      webCheckTools.includes("web_search"),
      true,
      "web_search must be mounted immediately after PATCH capabilityPackIds",
    );
    assert(
      await waitUntil(async () => {
        const snap = await api("GET", `/api/v1/desk/sessions/${targetWorkerId}`);
        return snap.json.session.workerState === "done";
      }),
    );

    // d2) Mid-turn stop_worker bumps epoch and prevents queued in-flight write_project_file from touching disk
    const dZombie = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "CASE_DISPATCH_ZOMBIE_FENCE",
    });
    assert.equal(dZombie.status, 200);
    assert(
      await waitUntil(async () => {
        if (fixtureError) throw fixtureError;
        const probe = await api(
          "GET",
          `/api/v1/desk/projects/${topicId}/file?path=notes/fence-started.txt`,
        );
        return probe.status === 200;
      }),
      "in-flight script must start before mid-turn stop_worker",
    );
    const stopMid = await api("POST", "/api/v1/desk/actions", {
      action: "stop_worker",
      workerId: targetWorkerId,
    });
    assert.equal(stopMid.status, 200);
    assert.equal(stopMid.json.workerSession.workerState, "paused");
    assert(
      await waitUntil(async () => {
        const deskAfterStop = await api("GET", "/api/v1/desk");
        const w = deskAfterStop.json.topics
          .find((t) => t.id === topicId)
          ?.workers.find((item) => item.id === targetWorkerId);
        return w && w.activeRunId === null;
      }),
      "stopped worker turn must release activeRunId cleanly",
    );
    const zombieProbe = await api(
      "GET",
      `/api/v1/desk/projects/${topicId}/file?path=notes/zombie-after-stop.md`,
    );
    assert.equal(zombieProbe.status, 404);
    assert.equal(zombieProbe.json.error.code, "file_not_found");

    // e) Inline SVG favicon in src/web/index.html & dist/web-ui/index.html
    for (const rel of ["src/web/index.html", "dist/web-ui/index.html"]) {
      const html = await readFile(join(rootDir, rel), "utf8");
      assert.match(
        html,
        /<link\b[^>]*rel=["']icon["'][^>]*data:image\/svg\+xml/i,
        `${rel} must contain inline SVG favicon`,
      );
    }

    if (fixtureError) throw fixtureError;
    console.log(
      "kernel-steer-and-handoff: steer_worker (running/idle/human_taken_over), non-sticky human turn checkpoint, worker handoff 200, PATCH topic hot-toggle, and SVG favicon PASS",
    );
  } finally {
    service.close();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

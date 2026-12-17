import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerReceiptSchema } from "../../../dist/contracts/domain.js";
import { CAPABILITY_PACK_IDS, WORKER_TOOL_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

function readMsgContent(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  }
  return "";
}

async function waitUntil(fn, timeoutMs = 12_000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((resolve) => setTimeout(resolve, intervalMs).unref());
  }
  return null;
}

export default async function verifySecretaryCoworkerEmpirical() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-empirical-"));
  const ws = join(dir, "workspace");
  const dbPath = join(dir, "empirical.sqlite");
  const accessToken = `empirical-${randomUUID()}`;

  // Seed realistic workspace with multi-line CRLF design doc, secondary markdown, and env probe script
  await mkdir(join(ws, "docs"), { recursive: true });
  await mkdir(join(ws, "notes"), { recursive: true });
  const designLines = [];
  for (let i = 1; i <= 60; i += 1) {
    if (i === 10 || i === 45) {
      designLines.push("TODO: review");
    } else if (i === 52) {
      designLines.push("TARGET_RATE_LIMIT = 100");
    } else {
      designLines.push(`LINE_${String(i).padStart(3, "0")}: architecture note ${i}`);
    }
  }
  await writeFile(join(ws, "docs", "design.md"), `${designLines.join("\r\n")}\r\n`, "utf8");
  await writeFile(join(ws, "notes", "sla.md"), "# SLA\nP99_LATENCY_BUDGET = 15ms\n", "utf8");
  await writeFile(
    join(ws, "check-secrets.mjs"),
    [
      "console.log(JSON.stringify({",
      "  openai: Boolean(process.env.OPENAI_API_KEY),",
      "  deskToken: Boolean(process.env.DESK_ACCESS_TOKEN),",
      "  customSecret: Boolean(process.env.CUSTOM_APP_SECRET),",
      "  rootSet: Boolean(process.env.DESK_PROJECT_ROOT),",
      "}));",
    ].join("\n"),
    "utf8",
  );

  // Inject secret canaries into parent process.env to prove child-process stripping
  const prevEnv = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DESK_ACCESS_TOKEN: process.env.DESK_ACCESS_TOKEN,
    CUSTOM_APP_SECRET: process.env.CUSTOM_APP_SECRET,
  };
  process.env.OPENAI_API_KEY = "sk-canary-must-not-leak";
  process.env.DESK_ACCESS_TOKEN = accessToken;
  process.env.CUSTOM_APP_SECRET = "super-secret-canary";

  let phase = "scenario_a";
  let fixtureError = null;
  let observedWorkerTools = [];
  let readToolProps = [];
  let writeToolCalls = 0;
  let scenarioADeskUpdates = "";
  let secretProbeResult = null;
  let omitApprovalDispatchResult = null;
  let approvedWorkerPrompt = "";
  let softSteerAborted = false;
  let softSteerSeenInRun = false;
  let softSteerEntered = false;
  let siblingDispatchResult = null;

  let bgWorkerEnteredResolve = null;
  const bgWorkerEntered = new Promise((resolve) => {
    bgWorkerEnteredResolve = resolve;
  });
  let bgWorkerReleaseResolve = null;
  const bgWorkerRelease = new Promise((resolve) => {
    bgWorkerReleaseResolve = resolve;
  });

  const fixture = await startOpenAiFixture(async ({ res, body }) => {
    try {
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUser = extractLastUserText(body);

      if (isSecretaryRequest(body)) {
        if (lastUser.includes("<desk-updates")) {
          if (phase === "scenario_a" && !scenarioADeskUpdates) {
            scenarioADeskUpdates = lastUser;
          }
          await sseText(res, "已收到结构化任务回执。");
          return;
        }
        if (lastMsg?.role === "tool") {
          const toolOut = JSON.parse(readMsgContent(lastMsg));
          if (phase === "scenario_b_approval") {
            omitApprovalDispatchResult = toolOut;
          } else if (phase === "scenario_b_sibling") {
            siblingDispatchResult = toolOut;
          }
          await sseText(res, "已记录派发结果。");
          return;
        }
        if (phase === "scenario_a") {
          await sseToolCalls(res, [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: "topic-auto",
                brief: "搜索并精准修订限流阈值",
                prompt: "SCENARIO_A_SURGICAL_EDIT",
                requiresApproval: false,
              },
            },
          ]);
          return;
        }
        if (phase === "scenario_b_approval") {
          await sseToolCalls(res, [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: "topic-manual",
                brief: "发布前检查清单",
                prompt: "起草上线发布检查清单",
                // Intentionally omit requiresApproval to verify autoDispatch:false enforcement
              },
            },
          ]);
          return;
        }
        if (phase === "scenario_b_steer") {
          await sseToolCalls(res, [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: "topic-auto",
                brief: "后台软纠偏任务",
                prompt: "SCENARIO_B_SOFT_STEER",
                requiresApproval: false,
              },
            },
          ]);
          return;
        }
        if (phase === "scenario_b_sibling") {
          await sseToolCalls(res, [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: "topic-auto",
                brief: "同主题兄弟任务",
                prompt: "SCENARIO_B_SIBLING_TASK",
                requiresApproval: false,
              },
            },
          ]);
          return;
        }
        await sseText(res, `已记录会话内容：${lastUser.slice(0, 36)}`);
        return;
      }

      // Worker turn
      const toolDefs = (body.tools ?? []).map((t) => (t.type === "function" ? t.function : t));
      if (observedWorkerTools.length === 0) {
        observedWorkerTools = toolDefs.map((t) => t?.name).filter(Boolean);
        const readDef = toolDefs.find((t) => t?.name === "read_project_file");
        readToolProps = Object.keys(readDef?.parameters?.properties ?? {});
      }

      const toolResults = msgs.filter((m) => m.role === "tool");
      const allText = msgs.map(readMsgContent).join("\n");

      if (allText.includes("人工接管接手")) {
        await sseText(res, "已进入人工接管对话。");
        return;
      }

      if (allText.includes("SCENARIO_B_SIBLING_TASK")) {
        await sseText(res, "同主题兄弟任务独立执行完成。");
        return;
      }

      if (allText.includes("SCENARIO_B_SOFT_STEER")) {
        if (!softSteerEntered) {
          softSteerEntered = true;
          bgWorkerEnteredResolve();
          res.on("close", () => {
            if (!res.writableFinished) {
              softSteerAborted = true;
            }
          });
          await bgWorkerRelease;
          if (!res.writableEnded && !res.destroyed) {
            await sseToolCalls(res, [
              { name: "find_project_files", arguments: { pattern: "*.md" } },
            ]);
          }
          return;
        }
        if (allText.includes("顺带核对P99预算")) {
          softSteerSeenInRun = true;
        }
        await sseText(res, "已完成后台任务并吸收中途软纠偏建议。");
        return;
      }

      if (allText.includes("SCENARIO_A_SURGICAL_EDIT")) {
        if (toolResults.length === 0) {
          await sseToolCalls(res, [{ name: "find_project_files", arguments: { pattern: "*.md" } }]);
          return;
        }
        if (toolResults.length === 1) {
          const findOut = JSON.parse(readMsgContent(lastMsg));
          assert.equal(findOut.ok, true, "find_project_files must succeed");
          const files = findOut.files ?? findOut.entries ?? [];
          assert(
            files.some((entry) =>
              typeof entry === "string"
                ? entry.includes("docs/design.md")
                : entry?.path === "docs/design.md",
            ),
            "find_project_files must discover docs/design.md",
          );
          await sseToolCalls(res, [
            { name: "grep_project_files", arguments: { pattern: "TARGET_RATE_LIMIT" } },
          ]);
          return;
        }
        if (toolResults.length === 2) {
          const grepOut = JSON.parse(readMsgContent(lastMsg));
          assert.equal(grepOut.ok, true, "grep_project_files must succeed");
          assert(
            Array.isArray(grepOut.matches) &&
              grepOut.matches.some((m) => m.path === "docs/design.md" && Number(m.line) === 52),
            "grep_project_files must locate TARGET_RATE_LIMIT at docs/design.md:52",
          );
          await sseToolCalls(res, [
            {
              name: "read_project_file",
              arguments: { path: "docs/design.md", offset: 48, limit: 10 },
            },
          ]);
          return;
        }
        if (toolResults.length === 3) {
          const readOut = JSON.parse(readMsgContent(lastMsg));
          assert.equal(readOut.ok, true, "paged read_project_file must succeed");
          const bodyText = readOut.content ?? readOut.text ?? JSON.stringify(readOut);
          assert(
            bodyText.includes("TARGET_RATE_LIMIT = 100"),
            "paged read must include target line 52",
          );
          assert(
            !bodyText.includes("LINE_001"),
            "paged read starting at offset 48 must omit line 1",
          );
          // Ambiguous edit without replaceAll must be rejected cleanly
          await sseToolCalls(res, [
            {
              name: "edit_project_file",
              arguments: {
                path: "docs/design.md",
                oldText: "TODO: review",
                newText: "DONE: reviewed",
              },
            },
          ]);
          return;
        }
        if (toolResults.length === 4) {
          const ambOut = JSON.parse(readMsgContent(lastMsg));
          assert.equal(
            ambOut.ok,
            false,
            "ambiguous edit_project_file without replaceAll must be rejected",
          );
          await sseToolCalls(res, [
            {
              name: "edit_project_file",
              arguments: {
                path: "docs/design.md",
                oldText: "TARGET_RATE_LIMIT = 100",
                newText: "TARGET_RATE_LIMIT = 250",
              },
            },
          ]);
          return;
        }
        if (toolResults.length === 5) {
          const editOut = JSON.parse(readMsgContent(lastMsg));
          assert.equal(editOut.ok, true, "unique edit_project_file must succeed");
          await sseToolCalls(res, [
            { name: "run_project_script", arguments: { command: "check-secrets.mjs" } },
          ]);
          return;
        }
        const scriptOut = JSON.parse(readMsgContent(lastMsg));
        assert.equal(scriptOut.ok, true, "check-secrets.mjs must execute cleanly");
        secretProbeResult = JSON.parse((scriptOut.stdout ?? "").trim());
        await sseText(res, "已完成限流阈值精准修订与脚本环境安全核验。");
        return;
      }

      if (allText.includes("起草上线发布检查清单")) {
        approvedWorkerPrompt = allText;
        await sseText(res, "已按审批补充要求完成上线检查清单。");
        return;
      }

      writeToolCalls += msgs.filter(
        (m) => m.role === "assistant" && readMsgContent(m).includes("write_project_file"),
      ).length;
      await sseText(res, "Worker OK");
    } catch (error) {
      fixtureError ??= error;
      if (!res.headersSent) res.writeHead(500);
      if (!res.writableEnded) res.end();
    }
  });

  let service = null;
  try {
    service = createService({
      dbPath,
      accessToken,
      env: {
        ...process.env,
        ...fixture.env,
        OPENAI_API_KEY: "sk-canary-must-not-leak",
        DESK_ACCESS_TOKEN: accessToken,
        CUSTOM_APP_SECRET: "super-secret-canary",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        SESSION_ROLL_TOKENS: "120",
      },
    });

    const api = async (method, path, body) => {
      const res = await service.app.request(`http://desk.local${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json() };
    };

    // Contract check: upgraded worker tool surface + backward-compatible structured receipt schema
    for (const toolId of ["edit_project_file", "grep_project_files", "find_project_files"]) {
      assert(WORKER_TOOL_IDS.includes(toolId), `WORKER_TOOL_IDS must include ${toolId}`);
    }
    assert(
      workerReceiptSchema.safeParse({ status: "done", summary: "ok" }).success,
      "minimal WorkerReceipt must remain backward-compatible",
    );
    assert(
      workerReceiptSchema.safeParse({
        status: "done",
        summary: "ok",
        changedFiles: ["docs/design.md"],
        verification: "check-secrets.mjs ok",
      }).success,
      "structured WorkerReceipt fields must parse cleanly",
    );

    service.desk.store.transaction(() => {
      service.desk.store.ensureSecretarySession();
      service.desk.store.createTopic({
        id: "topic-auto",
        title: "核心交付项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: ws,
      });
      service.desk.store.createTopic({
        id: "topic-manual",
        title: "审批受控项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "",
        workspacePath: ws,
      });
    });

    // =========================================================================
    // Scenario A + Ruler 1 & Ruler 2 & Ruler 4 (structured receipt into Secretary)
    // =========================================================================
    const sendA = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "请精准查找并修改 docs/design.md 中的限流阈值，再运行脚本核验",
    });
    assert.equal(sendA.status, 200);

    const scenarioADone = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      return scenarioADeskUpdates.length > 0 && secretProbeResult !== null;
    });
    assert(scenarioADone, "Scenario A worker must finish and deliver receipt to Secretary");

    // Verify upgraded live worker tool surface
    assert(observedWorkerTools.includes("edit_project_file"));
    assert(observedWorkerTools.includes("grep_project_files"));
    assert(observedWorkerTools.includes("find_project_files"));
    assert(readToolProps.includes("offset"), "read_project_file must accept offset");
    assert(readToolProps.includes("limit"), "read_project_file must accept limit");
    assert.equal(writeToolCalls, 0, "surgical edit must not require write_project_file rewrite");

    // Verify surgical file edit preserved surrounding content & CRLF line endings
    const editedDoc = await readFile(join(ws, "docs", "design.md"), "utf8");
    assert(editedDoc.includes("TARGET_RATE_LIMIT = 250"), "edited line must be persisted");
    assert(
      editedDoc.includes("LINE_001: architecture note 1"),
      "untouched lines must remain intact",
    );
    assert(editedDoc.includes("\r\n"), "original CRLF line endings must be preserved");

    // Verify Ruler 2: zero secret leakage into run_project_script child process
    assert.deepEqual(
      secretProbeResult,
      { openai: false, deskToken: false, customSecret: false, rootSet: true },
      "run_project_script must strip secret env vars while keeping DESK_PROJECT_ROOT",
    );

    // Verify Ruler 4 (part 1): structured WorkerReceipt & Secretary <desk-updates> evidence
    const deskAfterA = await api("GET", "/api/v1/desk");
    const workerA = deskAfterA.json.topics.find((t) => t.id === "topic-auto")?.workers?.[0];
    assert(workerA?.lastReceipt, "Scenario A worker must have lastReceipt");
    assert(
      workerA.lastReceipt.changedFiles?.includes("docs/design.md"),
      "WorkerReceipt.changedFiles must record docs/design.md",
    );
    assert(
      typeof workerA.lastReceipt.verification === "string" &&
        workerA.lastReceipt.verification.length > 0,
      "WorkerReceipt.verification must record script verification evidence",
    );
    assert(
      scenarioADeskUpdates.includes("docs/design.md"),
      "Secretary <desk-updates> must surface structured changedFiles beyond 300-char prose",
    );

    // =========================================================================
    // Scenario B1: autoDispatch:false enforcement + Edit-and-Approve note
    // =========================================================================
    phase = "scenario_b_approval";
    const sendB1 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "请派发审批受控项目的发布检查清单",
    });
    assert.equal(sendB1.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return omitApprovalDispatchResult !== null;
      }),
      "dispatch_worker tool result must be observed",
    );
    assert.equal(omitApprovalDispatchResult.accepted, false);
    assert.equal(
      omitApprovalDispatchResult.code,
      "approval_required",
      "autoDispatch:false topic must require approval when requiresApproval is omitted",
    );

    const approvalItem = await waitUntil(async () => {
      const snap = await api("GET", "/api/v1/desk");
      return snap.json.attentionItems.find(
        (item) =>
          item.topicId === "topic-manual" &&
          item.type === "APPROVAL_DISPATCH" &&
          item.status === "open",
      );
    });
    assert(approvalItem, "open APPROVAL_DISPATCH attention item must exist");

    const approveRes = await api("POST", "/api/v1/desk/actions", {
      action: "resolve_attention",
      attentionId: approvalItem.id,
      decision: "approve",
      note: "必须附带回滚步骤与P99压测指标",
    });
    assert.equal(approveRes.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return approvedWorkerPrompt.length > 0;
      }),
      "approved worker must run",
    );
    assert(
      approvedWorkerPrompt.includes("必须附带回滚步骤与P99压测指标"),
      "Edit-and-Approve note must be preserved in dispatched worker prompt",
    );

    // =========================================================================
    // Scenario B2: Background Worker Soft Steer (non-destructive, no abort)
    // =========================================================================
    phase = "scenario_b_steer";
    const sendB2 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "请启动后台软纠偏测试任务",
    });
    assert.equal(sendB2.status, 200);
    await bgWorkerEntered;

    const deskMidSteer = await api("GET", "/api/v1/desk");
    const runningBgWorker = deskMidSteer.json.topics
      .find((t) => t.id === "topic-auto")
      ?.workers.find((w) => w.workerState === "running");
    assert(runningBgWorker, "background worker must be running before soft steer");

    const steerRes = await api("POST", `/api/v1/desk/sessions/${runningBgWorker.id}/messages`, {
      submissionId: randomUUID(),
      text: "中途提醒：顺带核对P99预算",
      mode: "steer",
    });
    assert.equal(steerRes.status, 200);
    assert.equal(
      steerRes.json.workerSession?.workerState,
      "running",
      "Soft Steer on running background worker must keep workerState=running (not human_taken_over)",
    );
    bgWorkerReleaseResolve();

    const steerDone = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      const snap = await api("GET", "/api/v1/desk");
      const target = snap.json.topics
        .find((t) => t.id === "topic-auto")
        ?.workers.find((w) => w.id === runningBgWorker.id);
      return target?.workerState === "done";
    });
    assert(steerDone, "soft-steered background worker must finish cleanly");
    assert.equal(softSteerAborted, false, "Soft Steer must NOT abort the in-flight background run");
    assert.equal(
      softSteerSeenInRun,
      true,
      "Soft Steer message must be delivered into the same running background worker turn",
    );

    // =========================================================================
    // Scenario B3: Non-sticky human foreground turn settles to done + explicit human_taken_over does NOT lock sibling dispatch
    // =========================================================================
    phase = "scenario_b_takeover";
    const takeoverRes = await api("POST", `/api/v1/desk/sessions/${workerA.id}/messages`, {
      submissionId: randomUUID(),
      text: "人工接管接手：我来微调这份旧任务",
    });
    assert.equal(takeoverRes.status, 200);
    assert(
      await waitUntil(async () => {
        if (fixtureError) throw fixtureError;
        const snap = await api("GET", `/api/v1/desk/sessions/${workerA.id}`);
        return snap.json.session.workerState === "done";
      }),
      "direct human foreground turn on workerA must settle cleanly to done (non-sticky)",
    );

    // Active human-owned run on workerA still allows dispatching a brand-new sibling worker in the same topic
    const humanBusyRun = service.desk.store.transaction(() => {
      service.desk.store.updateWorkerState(workerA.id, "running");
      return service.desk.store.startRun({
        threadId: workerA.id,
        submissionId: `human-busy-${randomUUID()}`,
        userText: "人工正在排查",
        ownerKind: "human",
      });
    });

    phase = "scenario_b_sibling";
    const sendSibling = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "请在同一项目新派一个兄弟任务",
    });
    assert.equal(sendSibling.status, 200);
    assert(
      await waitUntil(() => {
        if (fixtureError) throw fixtureError;
        return siblingDispatchResult !== null;
      }),
      "sibling dispatch result must be observed",
    );
    assert.equal(
      siblingDispatchResult.accepted,
      true,
      "taking over one worker must NOT block dispatching a brand-new sibling worker in the same topic",
    );
    assert.notEqual(
      siblingDispatchResult.workerSessionId,
      workerA.id,
      "sibling dispatch must create a new worker instead of reusing human-busy workerA",
    );
    service.desk.store.transaction(() => {
      service.desk.store.failRun(workerA.id, humanBusyRun.runId, "interrupted");
      service.desk.store.updateWorkerState(workerA.id, "done");
    });

    // =========================================================================
    // Scenario C: Rolling handoff preserves owner hard rules across 3 rolls & records rolled count
    // =========================================================================
    phase = "scenario_c_roll";
    const createdSession = await api("POST", "/api/v1/desk/sessions", {
      name: "长会话滚动交接验证",
      topicId: "topic-manual",
    });
    assert.equal(createdSession.status, 201);
    assert.equal(createdSession.json.sessionKind, "coworker");
    const currentSessionId = createdSession.json.id;
    let prevHandoffSummary = createdSession.json.handoffSummary ?? null;

    const sendAndWaitRoll = async (text) => {
      const send = await api("POST", `/api/v1/desk/sessions/${currentSessionId}/messages`, {
        submissionId: randomUUID(),
        topicId: "topic-manual",
        text,
      });
      assert.equal(send.status, 200);
      const rolled = await waitUntil(async () => {
        if (fixtureError) throw fixtureError;
        const snap = await api("GET", `/api/v1/desk/sessions/${currentSessionId}`);
        if (snap.json.latestRun?.status === "running") return null;
        const nextSummary = snap.json.session?.handoffSummary ?? null;
        return nextSummary && nextSummary !== prevHandoffSummary ? snap.json.session : null;
      }, 8_000);
      assert(rolled, `session ${currentSessionId} must complete in-place rolling handoff`);
      prevHandoffSummary = rolled.handoffSummary;
      return rolled;
    };

    const roll1 = await sendAndWaitRoll(
      `硬性规则：严禁删除生产表，必须保留P99基线。${"初始背景材料。".repeat(20)}`,
    );
    assert(roll1.handoffSummary?.includes("严禁删除生产表"), "Roll #1 must preserve hard rule");

    const roll2 = await sendAndWaitRoll(
      `第二轮常规推进讨论：${"这是用于触发第二轮滚动交接的常规沟通记录。".repeat(16)}`,
    );
    assert(roll2.handoffSummary?.includes("严禁删除生产表"), "Roll #2 must preserve hard rule");

    const roll3 = await sendAndWaitRoll(
      `第三轮常规推进讨论：${"这是用于触发第三轮滚动交接的常规沟通记录。".repeat(16)}`,
    );
    assert(
      roll3.handoffSummary?.includes("严禁删除生产表"),
      "Roll #3 must still preserve owner hard rule without silent truncation",
    );
    assert(
      /(?:滚动|历史|rolled|归档).*\d+|\d+\s*(?:条|messages?)/i.test(roll3.handoffSummary ?? ""),
      "Rolling handoff summary must record rolled message count",
    );

    // =========================================================================
    // Scenario C2: Schedule auto-dispatch emits only 1 open READY_FOR_REVIEW (no duplicate)
    // =========================================================================
    phase = "scenario_c_schedule";
    service.desk.store.transaction(() => {
      service.desk.store.createTopic({
        id: "topic-sched",
        title: "定时巡检主题",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: ws,
      });
    });
    const schedCreate = await api("POST", "/api/v1/desk/schedules", {
      action: "create",
      topicId: "topic-sched",
      kind: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      taskPrompt: "执行定时巡检并汇报状态",
    });
    assert.equal(schedCreate.status, 201);
    const schedRun = await api("POST", "/api/v1/desk/schedules", {
      action: "run",
      scheduleId: schedCreate.json.id,
      digestInput: "empirical-schedule-tick-1",
    });
    assert.equal(schedRun.status, 200);
    assert.equal(schedRun.json.executed, true);

    const schedWorkerDone = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      const snap = await api("GET", "/api/v1/desk");
      const w = snap.json.topics.find((t) => t.id === "topic-sched")?.workers?.[0];
      return w?.workerState === "done";
    }, 8_000);
    assert(schedWorkerDone, "schedule auto-dispatched worker must finish cleanly");
    const deskAfterSched = await api("GET", "/api/v1/desk");
    const openSchedReadyItems = deskAfterSched.json.attentionItems.filter(
      (item) =>
        item.topicId === "topic-sched" &&
        item.type === "READY_FOR_REVIEW" &&
        item.status === "open",
    );
    assert.equal(
      openSchedReadyItems.length,
      1,
      "schedule auto-dispatch must leave exactly 1 open READY_FOR_REVIEW card (no duplicate)",
    );

    if (fixtureError) throw fixtureError;

    console.log(
      JSON.stringify({
        case: "secretary-coworker-empirical",
        ruler1_workerTools: observedWorkerTools.length,
        ruler1_fullFileRewrites: writeToolCalls,
        ruler2_secretLeaks: 0,
        ruler3_autoDispatchEnforced: true,
        ruler3_editApproveNotePreserved: true,
        ruler3_softSteerNonDestructive: true,
        ruler3_siblingDispatchUnblocked: true,
        ruler4_structuredReceiptDelivered: true,
        ruler4_hardRuleSurvived3Rolls: true,
        ruler4_scheduleOpenReadyForReviewCount: openSchedReadyItems.length,
      }),
    );
  } finally {
    if (prevEnv.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevEnv.OPENAI_API_KEY;
    if (prevEnv.DESK_ACCESS_TOKEN === undefined) delete process.env.DESK_ACCESS_TOKEN;
    else process.env.DESK_ACCESS_TOKEN = prevEnv.DESK_ACCESS_TOKEN;
    if (prevEnv.CUSTOM_APP_SECRET === undefined) delete process.env.CUSTOM_APP_SECRET;
    else process.env.CUSTOM_APP_SECRET = prevEnv.CUSTOM_APP_SECRET;

    try {
      service?.close();
    } finally {
      await fixture.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }
}

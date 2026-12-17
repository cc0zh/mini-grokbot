import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  handleDirectiveChatCompletion,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 80 };

function getToolNames(body) {
  return new Set(
    (Array.isArray(body?.tools) ? body.tools : [])
      .map((t) => (t?.type === "function" ? t.function?.name : t?.name))
      .filter(Boolean),
  );
}

function getCurrentTurnToolMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const tail = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  return tail.filter(
    (msg) =>
      msg?.role === "tool" ||
      (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result")),
  );
}

function readMsgText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return String(msg.content ?? "");
}

async function pollUntil(label, fn, timeoutMs = 20_000, intervalMs = 35) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${label} (last=${JSON.stringify(lastVal)})`);
}

export default async function verifyStage6TwoStageHandoff() {
  const root = await mkdtemp(join(tmpdir(), "mgb-s6-e2e-"));
  const ws = join(root, "workspace");
  const sandboxRoot = join(root, "sandboxes");
  const globalMemoryDir = join(root, "global-memory");
  const dbPath = join(root, "desk.sqlite");
  const token = `s6-${randomUUID()}`;

  await mkdir(join(ws, "src"), { recursive: true });
  await mkdir(join(ws, "node_modules", ".bin"), { recursive: true });
  await mkdir(join(ws, "node_modules", "verify-pkg"), { recursive: true });
  await mkdir(globalMemoryDir, { recursive: true });

  await writeFile(join(ws, "src", "target.ts"), 'export const targetMode = "legacy";\n', "utf8");
  await writeFile(join(ws, "src", "drifted.ts"), 'export const driftState = "clean";\n', "utf8");
  await writeFile(
    join(ws, "package.json"),
    JSON.stringify({
      name: "s6-handoff-pkg",
      type: "module",
      scripts: {
        check: "node node_modules/verify-pkg/check.mjs",
        test: "node node_modules/verify-pkg/check.mjs",
      },
    }),
    "utf8",
  );
  await writeFile(join(ws, "src", "feature.ts"), 'export const featureValue = "v1";\n', "utf8");
  await writeFile(
    join(ws, "node_modules", "verify-pkg", "check.mjs"),
    [
      'import { readFileSync } from "node:fs";',
      'const txt = readFileSync("src/feature.ts", "utf8");',
      'if (!txt.includes("v2_from_scout_handoff")) process.exit(2);',
      'console.log("COW_JUNCTION_VERIFY_OK");',
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(ws, "node_modules", ".bin", "verify-feature.cmd"),
    ["@ECHO off", 'SET "dp0=%~dp0"', 'node "%dp0%\\..\\verify-pkg\\check.mjs" %*'].join("\r\n"),
    "utf8",
  );

  const SUB_SCOUT_TAIL = "SUB_SCOUT_TAIL_MARKER_4600_VERIFIED";
  const TOPIC_SCOUT_TAIL = "TOPIC_SCOUT_TAIL_MARKER_5200_VERIFIED";

  let slowScoutStartedResolve = () => {};
  const slowScoutStarted = new Promise((resolve) => {
    slowScoutStartedResolve = resolve;
  });

  const captured = {
    topicId: "",
    parentSandboxDir: "",
    awaitedSpawnToolOutput: null,
    parentEditTargetOutput: null,
    parentStaleDriftOutput: null,
    unexpectedParentWakeNotices: 0,
    secretaryScoutCallbackTools: null,
    secretaryScoutCallbackUpdateText: "",
    secretaryLoopScoutAttempt: null,
    secretaryValidGeneralDispatch: null,
    secretarySecondDispatchAttempt: null,
    generalWorkerInputText: "",
    generalWorkerExecOutput: null,
    secretaryAfterGeneralCallbackTools: null,
    secretaryAfterGeneralBlockedDispatch: null,
  };

  const fixture = await startOpenAiFixture(async ({ res, body, model }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const toolMsgs = getCurrentTurnToolMessages(messages);

    if (isSecretaryRequest(body)) {
      if (lastUser.includes("TAG_S6_SECRETARY_START")) {
        if (toolMsgs.length === 0) {
          await sseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId: captured.topicId,
                  agentType: "scout",
                  brief: "前置代码侦察",
                  prompt: "TAG_S6_TOPIC_SCOUT_RUN",
                  task: "调研 src/feature.ts 并输出完整行号报告",
                  requiresApproval: false,
                },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "已派发前置只读侦察。", { model });
        return;
      }

      if (lastUser.includes("<desk-updates")) {
        const updatesXml = lastUser.match(/<desk-updates[\s\S]*?<\/desk-updates>/)?.[0] ?? "";
        if (updatesXml.includes(TOPIC_SCOUT_TAIL)) {
          if (!captured.secretaryScoutCallbackTools) {
            captured.secretaryScoutCallbackTools = getToolNames(body);
            captured.secretaryScoutCallbackUpdateText = lastUser;
          }
          if (toolMsgs.length === 0) {
            await sseToolCalls(
              res,
              [
                {
                  name: "dispatch_worker",
                  arguments: {
                    topicId: captured.topicId,
                    agentType: "scout",
                    brief: "违规二次侦察",
                    prompt: "SHOULD_NOT_RUN",
                    task: "违规二次侦察",
                    requiresApproval: false,
                  },
                },
              ],
              { model },
            );
            return;
          }
          if (toolMsgs.length === 1) {
            captured.secretaryLoopScoutAttempt = JSON.parse(readMsgText(toolMsgs[0]));
            await sseToolCalls(
              res,
              [
                {
                  name: "dispatch_worker",
                  arguments: {
                    topicId: captured.topicId,
                    agentType: "general",
                    brief: "执行代码落地",
                    prompt: "TAG_S6_TOPIC_GENERAL_RUN",
                    task: "根据前序侦察修改 src/feature.ts 并运行校验",
                    requiresApproval: false,
                  },
                },
              ],
              { model },
            );
            return;
          }
          if (toolMsgs.length === 2) {
            captured.secretaryValidGeneralDispatch = JSON.parse(readMsgText(toolMsgs[1]));
            await sseToolCalls(
              res,
              [
                {
                  name: "dispatch_worker",
                  arguments: {
                    topicId: captured.topicId,
                    agentType: "general",
                    brief: "违规超额派发",
                    prompt: "SHOULD_NOT_RUN_2",
                    task: "违规超额派发",
                    requiresApproval: false,
                  },
                },
              ],
              { model },
            );
            return;
          }
          captured.secretarySecondDispatchAttempt = JSON.parse(readMsgText(toolMsgs[2]));
          await sseText(res, "已完成侦察交接并启动实现同事。", { model });
          return;
        }

        if (updatesXml.includes("已按侦察报告完成实现")) {
          if (!captured.secretaryAfterGeneralCallbackTools) {
            captured.secretaryAfterGeneralCallbackTools = getToolNames(body);
          }
          if (toolMsgs.length === 0) {
            await sseToolCalls(
              res,
              [
                {
                  name: "dispatch_worker",
                  arguments: {
                    topicId: captured.topicId,
                    agentType: "general",
                    brief: "实现后禁二次派发",
                    prompt: "SHOULD_BE_BLOCKED_AFTER_GENERAL",
                    task: "实现后禁二次派发",
                    requiresApproval: false,
                  },
                },
              ],
              { model },
            );
            return;
          }
          captured.secretaryAfterGeneralBlockedDispatch = JSON.parse(readMsgText(toolMsgs[0]));
          await sseText(res, "实现与校验均已完成。", { model });
          return;
        }
      }

      await handleDirectiveChatCompletion({ res, body, model });
      return;
    }

    if (lastUser.includes("<desk-updates") && lastUser.includes("内嵌只读探子")) {
      captured.unexpectedParentWakeNotices += 1;
      await sseText(res, "不应触发异步唤醒", { model });
      return;
    }

    if (lastUser.includes("TAG_S6_PARENT_AWAITED_SCOUT")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "spawn_subagent",
              arguments: {
                agentType: "scout",
                brief: "内嵌只读探子",
                prompt: "TAG_S6_CHILD_SCOUT_EXEC",
                packs: ["project_fs"],
              },
            },
          ],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 1) {
        captured.awaitedSpawnToolOutput = JSON.parse(readMsgText(toolMsgs[0]));
        writeFileSync(
          join(captured.parentSandboxDir, "src", "drifted.ts"),
          'export const driftState = "externally_mutated";\n',
          "utf8",
        );
        await sseToolCalls(
          res,
          [
            {
              name: "edit_project_file",
              arguments: {
                path: "src/target.ts",
                oldText: '"legacy"',
                newText: '"awaited_scout_verified"',
              },
            },
            {
              name: "edit_project_file",
              arguments: {
                path: "src/drifted.ts",
                oldText: '"clean"',
                newText: '"should_block"',
              },
            },
          ],
          { model },
        );
        return;
      }
      captured.parentEditTargetOutput = JSON.parse(readMsgText(toolMsgs[1]));
      captured.parentStaleDriftOutput = JSON.parse(readMsgText(toolMsgs[2]));
      await sseText(res, "内嵌侦察同步返回并完成编辑校验。", { model });
      return;
    }

    if (lastUser.includes("TAG_S6_CHILD_SCOUT_EXEC")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            { name: "read_project_file", arguments: { path: "src/target.ts" } },
            { name: "read_project_file", arguments: { path: "src/drifted.ts" } },
          ],
          { model },
        );
        return;
      }
      const reportBody = `${"R".repeat(4_520)}\n${SUB_SCOUT_TAIL}`;
      await sseText(res, reportBody, { model });
      return;
    }

    if (lastUser.includes("TAG_S6_PARENT_CANCEL_SCOUT")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "spawn_subagent",
              arguments: {
                agentType: "scout",
                wait: true,
                brief: "待取消慢速探子",
                prompt: "TAG_S6_SLOW_CHILD_SCOUT",
                packs: ["project_fs"],
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已结束等待。", { model });
      return;
    }

    if (lastUser.includes("TAG_S6_SLOW_CHILD_SCOUT")) {
      slowScoutStartedResolve();
      await delay(8_000);
      await sseText(res, "慢速探子完成", { model });
      return;
    }

    if (lastUser.includes("TAG_S6_TOPIC_SCOUT_RUN")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [{ name: "read_project_file", arguments: { path: "src/feature.ts" } }],
          { model },
        );
        return;
      }
      const longScoutReport = `### Topic Scout Full Report\n${"S".repeat(5_100)}\n${TOPIC_SCOUT_TAIL}`;
      await sseText(res, longScoutReport, { model });
      return;
    }

    if (lastUser.includes("TAG_S6_TOPIC_GENERAL_RUN")) {
      if (!captured.generalWorkerInputText) {
        captured.generalWorkerInputText = lastUser;
      }
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "edit_project_file",
              arguments: {
                path: "src/feature.ts",
                oldText: '"v1"',
                newText: '"v2_from_scout_handoff"',
              },
            },
          ],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 1) {
        const checkCmd =
          process.platform === "win32" ? "verify-feature" : "node_modules/verify-pkg/check.mjs";
        await sseToolCalls(
          res,
          [
            { name: "run_project_script", arguments: { command: checkCmd } },
            { name: "run_project_script", arguments: { command: "npm", args: ["run", "check"] } },
            { name: "run_project_script", arguments: { command: "npm", args: ["test"] } },
          ],
          { model },
        );
        return;
      }
      captured.generalWorkerExecOutput = JSON.parse(readMsgText(toolMsgs[1]));
      await sseText(res, "已按侦察报告完成实现并通过 CoW Junction 脚本验证。", { model });
      return;
    }

    await handleDirectiveChatCompletion({ res, body, model });
  });

  let service = null;
  let db = null;
  try {
    service = createService({
      dbPath,
      accessToken: token,
      env: {
        ...process.env,
        ...fixture.env,
        DESK_SANDBOX_ROOT: sandboxRoot,
        DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_OPEN_DRY_RUN: "1",
      },
    });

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

    const sendAndWait = async (threadId, text) => {
      const prevRunId = service.desk.getSessionSnapshot(threadId)?.latestRun?.id ?? null;
      const res = await service.desk.sendMessage(threadId, { text });
      assert.equal(res.status, 200);
      return pollUntil(`turn settle for ${threadId}`, () => {
        const snap = service.desk.getSessionSnapshot(threadId);
        const run = snap?.latestRun;
        return run && run.id !== prevRunId && run.status !== "running" ? snap : null;
      });
    };

    const topicRes = await api("/api/v1/desk/topics", {
      method: "POST",
      body: {
        title: "Stage6 Two-Stage Execution Project",
        workspacePath: ws,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      },
    });
    assert.equal(topicRes.status, 201);
    const topic = topicRes.body;
    captured.topicId = topic.id;
    db = new DatabaseSync(dbPath);

    const parentFork = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "s6-parent-worker",
      sandboxMode: "cow_isolated",
      createWorker: { name: "主编码同事", depth: 1 },
    });
    assert.equal(parentFork.ok, true);
    const parentThreadId = parentFork.workerThreadId;
    captured.parentSandboxDir = parentFork.sandboxDir;

    await sendAndWait(parentThreadId, "TAG_S6_PARENT_AWAITED_SCOUT");

    assert(captured.awaitedSpawnToolOutput, "awaited spawn_subagent output must be returned");
    assert.equal(captured.awaitedSpawnToolOutput.accepted, true);
    assert.equal(captured.awaitedSpawnToolOutput.waited, true);
    assert.equal(captured.awaitedSpawnToolOutput.status, "completed");
    assert(
      captured.awaitedSpawnToolOutput.report.length >= 4_500 &&
        captured.awaitedSpawnToolOutput.report.includes(SUB_SCOUT_TAIL),
      "awaited scout report must not be truncated at 1,000 chars",
    );
    assert.deepEqual(captured.awaitedSpawnToolOutput.verifiedFiles, [
      "src/drifted.ts",
      "src/target.ts",
    ]);

    assert.equal(captured.parentEditTargetOutput?.ok, true);
    assert.equal(captured.parentStaleDriftOutput?.ok, false);
    assert.equal(captured.parentStaleDriftOutput?.code, "stale_file_write_blocked");

    await delay(120);
    assert.equal(captured.unexpectedParentWakeNotices, 0);

    const cancelSendRes = await service.desk.sendMessage(parentThreadId, {
      text: "TAG_S6_PARENT_CANCEL_SCOUT",
    });
    assert.equal(cancelSendRes.status, 200);
    await slowScoutStarted;

    const stopRes = await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "stop_worker", workerId: parentThreadId },
    });
    assert.equal(stopRes.status, 200);

    await pollUntil("parent & child subagent runs cleanly stopped without orphans", () => {
      const activeRuns = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE thread_id IN (SELECT id FROM threads WHERE topic_id = ?) AND status = 'running'",
        )
        .get(topic.id);
      const activeSubagents = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM threads WHERE parent_thread_id = ? AND worker_state = 'running'",
        )
        .get(parentThreadId);
      return Number(activeRuns?.cnt ?? 0) === 0 && Number(activeSubagents?.cnt ?? 0) === 0
        ? true
        : null;
    });
    service.desk.dropSnapshot(parentFork.snapshot.id);
    await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "dismiss_coworker", workerId: parentThreadId },
    });

    await sendAndWait("secretary", "TAG_S6_SECRETARY_START");

    await pollUntil("full Secretary -> scout -> general -> Secretary pipeline settled", () =>
      captured.secretaryAfterGeneralBlockedDispatch !== null ? true : null,
    );
    await pollUntil("zero running runs in topic after pipeline completion", () => {
      const running = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE thread_id IN (SELECT id FROM threads WHERE topic_id = ?) AND status = 'running'",
        )
        .get(topic.id);
      return Number(running?.cnt ?? 0) === 0 ? true : null;
    });

    assert(captured.secretaryScoutCallbackTools?.has("dispatch_worker"));
    assert(
      captured.secretaryScoutCallbackUpdateText.includes(TOPIC_SCOUT_TAIL),
      "Secretary <desk-updates> for scout must preserve untruncated tail (>5,000 chars)",
    );

    assert.equal(captured.secretaryLoopScoutAttempt?.accepted, false);
    assert.equal(captured.secretaryLoopScoutAttempt?.code, "callback_target_locked");
    assert.equal(captured.secretaryValidGeneralDispatch?.accepted, true);
    assert.equal(captured.secretarySecondDispatchAttempt?.accepted, false);
    assert.equal(captured.secretarySecondDispatchAttempt?.code, "callback_target_locked");

    assert(captured.generalWorkerInputText.includes("<prior-scout-report "));
    assert(captured.generalWorkerInputText.includes(TOPIC_SCOUT_TAIL));
    assert(captured.generalWorkerInputText.includes("<inherited-file-reads "));
    assert(captured.generalWorkerInputText.includes('path="src/feature.ts"'));

    assert.equal(
      captured.generalWorkerExecOutput?.ok,
      true,
      `expected CoW junction script ok, got: ${JSON.stringify(captured.generalWorkerExecOutput)}`,
    );
    assert(
      String(captured.generalWorkerExecOutput?.stdout ?? "").includes("COW_JUNCTION_VERIFY_OK"),
    );
    assert.equal(
      await readFile(join(ws, "src", "feature.ts"), "utf8"),
      'export const featureValue = "v2_from_scout_handoff";\n',
    );

    assert.equal(captured.secretaryAfterGeneralCallbackTools?.has("dispatch_worker"), true);
    assert.equal(captured.secretaryAfterGeneralBlockedDispatch?.accepted, false);
    assert.equal(captured.secretaryAfterGeneralBlockedDispatch?.code, "worker_running");

    const lingeringScoutCards = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM attention_items a
         JOIN threads t ON t.id = a.worker_session_id
         WHERE a.topic_id = ? AND t.agent_type = 'scout' AND a.status = 'open' AND a.type = 'READY_FOR_REVIEW'`,
      )
      .get(topic.id);
    assert.equal(Number(lingeringScoutCards?.cnt ?? 0), 0);
  } finally {
    db?.close();
    await service?.close();
    await fixture.close();
    await rm(root, RM_OPTS);
  }
}

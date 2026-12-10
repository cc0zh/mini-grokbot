import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../dist/contracts/index.js";
import { createService } from "../dist/transport/service.js";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";

const POLICIES = ["drop", "fold", "receipt"];

function msgText(m) {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => p?.text ?? "").join("");
  return String(m.content ?? "");
}

function parseDispatchCommand(text) {
  const m = /DISPATCH::([^:\s]+)::([^\n]+)/.exec(text);
  return m ? { topicId: m[1], prompt: m[2].trim() } : null;
}

function currentTurnToolResults(messages) {
  const idx = messages.findLastIndex((m) => m.role === "user");
  const tail = idx >= 0 ? messages.slice(idx + 1) : messages;
  return tail.filter((m) => m.role === "tool");
}

function findReceiptIdInHistory(messages, toolNameHint) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== "tool") continue;
    const text = msgText(m);
    const match = /\[receipt #(r_[a-zA-Z0-9_]+)\s*\|\s*([^\s|]+)/.exec(text);
    if (match && (!toolNameHint || match[2] === toolNameHint)) {
      return match[1];
    }
  }
  return null;
}

async function fetchFixtureRequests(origin) {
  const res = await fetch(`${origin}/__requests`);
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.requests;
}

async function waitUntil(fn, timeoutMs = 15_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs).unref());
  }
  return null;
}

async function createBenchHarness({ policy, onChatCompletion, setupWorkspace }) {
  const dir = await mkdtemp(join(tmpdir(), `mini-grokbot-bench-${policy}-`));
  const ws = join(dir, "ws");
  const dbPath = join(dir, "bench.sqlite");
  const token = `bench-${randomUUID().slice(0, 8)}`;
  await mkdir(ws, { recursive: true });
  await setupWorkspace(ws);

  const fixture = await startOpenAiFixture(onChatCompletion);
  const service = createService({
    dbPath,
    accessToken: token,
    env: {
      ...process.env,
      ...fixture.env,
      DESK_CONTEXT_POLICY: policy,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      SESSION_ROLL_TOKENS: "400000",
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
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };

  const cleanup = async () => {
    await service.close();
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
  };

  return { ws, fixture, service, api, cleanup };
}

async function dispatchWorkerForTopic(api, topicId, prompt) {
  const sent = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
    submissionId: randomUUID(),
    text: `DISPATCH::${topicId}::${prompt}`,
  });
  assert.equal(sent.status, 200);
  const workerId = await waitUntil(async () => {
    const desk = await api("GET", "/api/v1/desk");
    const topic = desk.json.topics.find((t) => t.id === topicId);
    return topic?.workers?.[0]?.id ?? topic?.workerSessions?.[0]?.id ?? null;
  });
  if (!workerId) {
    const secSnap = await api("GET", "/api/v1/desk/sessions/secretary");
    throw new Error(
      `worker session not created; sec=${JSON.stringify(secSnap.json?.activeRun ?? secSnap.json?.messages?.at(-1))}`,
    );
  }
  return workerId;
}

async function waitWorkerSettled(api, workerId, expectedStates = ["done", "waiting_user"]) {
  const snap = await waitUntil(async () => {
    const res = await api("GET", `/api/v1/desk/sessions/${workerId}`);
    if (res.status !== 200) return null;
    const st = res.json.session.workerState;
    const active = res.json.activeRun;
    return !active && expectedStates.includes(st) ? res.json : null;
  });
  assert(snap, `worker ${workerId} did not settle in ${expectedStates.join("|")}`);
  return snap;
}

// ============================================================================
// Scenario 1: 3000-line log follow-up (line 1420 alert value)
// ============================================================================
async function runScenario1(policy) {
  let scriptExecCount = 0;
  let inspectCalls = 0;
  let turn2RecoverySteps = 0;

  const harness = await createBenchHarness({
    policy,
    setupWorkspace: async (ws) => {
      const script = [
        "const out = [];",
        "for (let i = 1; i <= 3000; i += 1) {",
        '  out.push(i === 1420 ? "ALERT_CODE=ERR_QUORUM_7742" : String(i));',
        "}",
        'process.stdout.write(out.join("\\n") + "\\n");',
      ].join("\n");
      await writeFile(join(ws, "emit-log.mjs"), script, "utf8");
    },
    onChatCompletion: async ({ res, body, model }) => {
      const msgs = body.messages ?? [];
      const lastUser = extractLastUserText(body);
      const curTools = currentTurnToolResults(msgs);

      if (isSecretaryRequest(body)) {
        const cmd = parseDispatchCommand(lastUser);
        if (curTools.length > 0) {
          await sseText(res, "已派发日志分析任务。", { model });
        } else if (cmd) {
          await sseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId: cmd.topicId,
                  brief: "执行 3000 行日志脚本",
                  prompt: cmd.prompt,
                  lifecycleMode: "long_running",
                  requiresApproval: false,
                },
              },
            ],
            { model },
          );
        } else {
          await sseText(res, "已收到回执。", { model });
        }
        return;
      }

      if (lastUser.includes("RUN_LONG_LOG")) {
        if (curTools.length === 0) {
          scriptExecCount += 1;
          await sseToolCalls(
            res,
            [{ name: "run_project_script", arguments: { command: "emit-log.mjs" } }],
            {
              model,
            },
          );
        } else {
          await sseText(res, "已执行 emit-log.mjs 并收集 3000 行日志。", { model });
        }
        return;
      }

      if (lastUser.includes("ASK_LINE_1420")) {
        if (curTools.length === 0) {
          const fullHistory = msgs.map(msgText).join("\n");
          if (fullHistory.includes("ERR_QUORUM_7742")) {
            await sseText(res, "第 1420 行告警值为 ERR_QUORUM_7742。", { model });
            return;
          }
          const receiptId = findReceiptIdInHistory(msgs, "run_project_script");
          if (receiptId) {
            inspectCalls += 1;
            turn2RecoverySteps += 1;
            await sseToolCalls(
              res,
              [
                {
                  name: "inspect_receipt",
                  arguments: { receipt_id: receiptId, offset_line: 1418, limit_lines: 6 },
                },
              ],
              { model },
            );
            return;
          }
          scriptExecCount += 1;
          turn2RecoverySteps += 1;
          await sseToolCalls(
            res,
            [{ name: "run_project_script", arguments: { command: "emit-log.mjs" } }],
            {
              model,
            },
          );
          return;
        }
        const toolOut = msgText(curTools.at(-1));
        assert(
          toolOut.includes("ERR_QUORUM_7742"),
          `tool output must contain alert code (${policy})`,
        );
        await sseText(res, "第 1420 行告警值为 ERR_QUORUM_7742。", { model });
        return;
      }

      await sseText(res, "OK", { model });
    },
  });

  try {
    const topicRes = await harness.api("POST", "/api/v1/desk/topics", {
      title: `S1-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicRes.status, 201);
    const workerId = await dispatchWorkerForTopic(harness.api, topicRes.json.id, "RUN_LONG_LOG");
    await waitWorkerSettled(harness.api, workerId, ["done"]);

    const reqsBeforeT2 = (await fetchFixtureRequests(harness.fixture.origin)).length;
    const t2 = await harness.api("POST", `/api/v1/desk/sessions/${workerId}/messages`, {
      submissionId: randomUUID(),
      text: "ASK_LINE_1420: 请给出第 1420 行的具体告警值",
      contextPolicy: policy,
    });
    assert.equal(t2.status, 200);
    const snap2 = await waitWorkerSettled(harness.api, workerId, ["done"]);
    const lastReply = snap2.messages.filter((m) => m.author === "assistant").at(-1)?.text ?? "";
    assert(lastReply.includes("ERR_QUORUM_7742"), `${policy}: must answer ERR_QUORUM_7742`);

    const allReqs = await fetchFixtureRequests(harness.fixture.origin);
    const t2WorkerReqs = allReqs.slice(reqsBeforeT2).filter((r) => !isSecretaryRequest(r.body));
    assert(t2WorkerReqs.length >= 1);
    const t2PromptBytes = Buffer.byteLength(JSON.stringify(t2WorkerReqs[0].body.messages), "utf8");

    if (policy === "drop") {
      assert.equal(scriptExecCount, 2, "drop policy must be forced to re-run emit-log.mjs");
      assert.equal(inspectCalls, 0);
    } else if (policy === "receipt") {
      assert.equal(scriptExecCount, 1, "receipt policy must NOT re-run emit-log.mjs");
      assert.equal(inspectCalls, 1, "receipt policy must hit line 1420 via 1 inspect_receipt call");
    }

    return {
      recoverySteps: turn2RecoverySteps,
      scriptExecCount,
      inspectCalls,
      t2PromptBytes,
    };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Scenario 2: 400-line file + 45-line header insert -> bottom edit (<stale-reads>)
// ============================================================================
async function runScenario2(policy) {
  const harness = await createBenchHarness({
    policy,
    setupWorkspace: async (ws) => {
      const lines = [];
      for (let i = 1; i <= 395; i += 1) {
        lines.push(`// line ${i}: core service logic block ${i}`);
      }
      lines.push("export function computeTotal(items) {");
      lines.push("  return items.reduce((acc, x) => acc + x, 0);");
      lines.push("}");
      await writeFile(join(ws, "service.js"), `${lines.join("\n")}\n`, "utf8");

      const prependScript = [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'const orig = readFileSync("service.js", "utf8");',
        'const header = Array.from({ length: 45 }, (_, i) => "// banner line " + (i + 1)).join("\\n") + "\\n";',
        'writeFileSync("service.js", header + orig, "utf8");',
        'console.log("PREPENDED_45_LINES");',
      ].join("\n");
      await writeFile(join(ws, "prepend.mjs"), prependScript, "utf8");
    },
    onChatCompletion: async ({ res, body, model }) => {
      const msgs = body.messages ?? [];
      const lastUser = extractLastUserText(body);
      const curTools = currentTurnToolResults(msgs);

      if (isSecretaryRequest(body)) {
        const cmd = parseDispatchCommand(lastUser);
        if (curTools.length > 0) {
          await sseText(res, "已派发文件编辑任务。", { model });
        } else if (cmd) {
          await sseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId: cmd.topicId,
                  brief: "多轮编辑 service.js",
                  prompt: cmd.prompt,
                  lifecycleMode: "long_running",
                  requiresApproval: false,
                },
              },
            ],
            { model },
          );
        } else {
          await sseText(res, "已收到回执。", { model });
        }
        return;
      }

      if (lastUser.includes("TURN1_READ")) {
        if (curTools.length === 0) {
          await sseToolCalls(
            res,
            [{ name: "read_project_file", arguments: { path: "service.js" } }],
            {
              model,
            },
          );
        } else {
          await sseText(res, "已读取 400 行 service.js。", { model });
        }
        return;
      }

      if (lastUser.includes("TURN2_PREPEND")) {
        if (curTools.length === 0) {
          await sseToolCalls(
            res,
            [{ name: "run_project_script", arguments: { command: "prepend.mjs" } }],
            {
              model,
            },
          );
        } else {
          await sseText(res, "已在 service.js 顶部插入 45 行。", { model });
        }
        return;
      }

      if (lastUser.includes("TURN3_EDIT_BOTTOM")) {
        if (curTools.length === 0) {
          await sseToolCalls(
            res,
            [
              {
                name: "edit_project_file",
                arguments: {
                  path: "service.js",
                  oldText: "return items.reduce((acc, x) => acc + x, 0);",
                  newText: "return items.reduce((acc, x) => acc + Number(x), 0);",
                },
              },
            ],
            { model },
          );
        } else {
          await sseText(res, "已更新底部函数 computeTotal。", { model });
        }
        return;
      }

      await sseText(res, "OK", { model });
    },
  });

  try {
    const topicRes = await harness.api("POST", "/api/v1/desk/topics", {
      title: `S2-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicRes.status, 201);
    const workerId = await dispatchWorkerForTopic(harness.api, topicRes.json.id, "TURN1_READ");
    await waitWorkerSettled(harness.api, workerId, ["done"]);

    const reqCountAfterT1 = (await fetchFixtureRequests(harness.fixture.origin)).length;
    await harness.api("POST", `/api/v1/desk/sessions/${workerId}/messages`, {
      submissionId: randomUUID(),
      text: "TURN2_PREPEND: 在 service.js 头部插入 45 行",
      contextPolicy: policy,
    });
    await waitWorkerSettled(harness.api, workerId, ["done"]);

    const reqCountAfterT2 = (await fetchFixtureRequests(harness.fixture.origin)).length;
    await harness.api("POST", `/api/v1/desk/sessions/${workerId}/messages`, {
      submissionId: randomUUID(),
      text: "TURN3_EDIT_BOTTOM: 修改底部 computeTotal 函数",
      contextPolicy: policy,
    });
    await waitWorkerSettled(harness.api, workerId, ["done"]);

    const allReqs = await fetchFixtureRequests(harness.fixture.origin);
    const t2First = allReqs
      .slice(reqCountAfterT1, reqCountAfterT2)
      .find((r) => !isSecretaryRequest(r.body));
    const t3First = allReqs.slice(reqCountAfterT2).find((r) => !isSecretaryRequest(r.body));
    assert(t2First && t3First);

    const t3LastUser = extractLastUserText(t3First.body);
    const hasStaleReadsTag =
      t3LastUser.includes("<stale-reads>") && t3LastUser.includes('path="service.js"');

    // Verify Turn 1 history messages in Turn 3 are 100% byte-identical to Turn 2
    const t2HistoryLen = t2First.messageSha256.length - 1;
    let prefixMatched = 0;
    for (let i = 0; i < t2HistoryLen; i += 1) {
      if (t2First.messageSha256[i] === t3First.messageSha256[i]) {
        prefixMatched += 1;
      }
    }
    const turn1PrefixImmutable = prefixMatched === t2HistoryLen;

    if (policy === "receipt") {
      assert.equal(
        hasStaleReadsTag,
        true,
        "receipt policy must inject <stale-reads> for modified service.js in Turn 3 dynamic tail",
      );
      assert.equal(
        turn1PrefixImmutable,
        true,
        "receipt policy must keep Turn 1 history prefix 100% byte-identical in Turn 3",
      );
    }

    return { hasStaleReadsTag, turn1PrefixImmutable };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Scenario 3: 4-turn cross-file exploration (Prefix Immutability & Byte Curve)
// ============================================================================
async function runScenario3(policy, { enableFoldTools = true } = {}) {
  const files = ["mod_a.txt", "mod_b.txt", "mod_c.txt", "mod_d.txt"];

  const harness = await createBenchHarness({
    policy,
    setupWorkspace: async (ws) => {
      for (const f of files) {
        const lines = Array.from(
          { length: 220 },
          (_, i) =>
            `${f} L${String(i + 1).padStart(3, "0")} export const v_${i} = "${"z".repeat(45)}";`,
        );
        await writeFile(join(ws, f), `${lines.join("\n")}\n`, "utf8");
      }
    },
    onChatCompletion: async ({ res, body, model }) => {
      const msgs = body.messages ?? [];
      const lastUser = extractLastUserText(body);
      const curTools = currentTurnToolResults(msgs);

      if (isSecretaryRequest(body)) {
        const cmd = parseDispatchCommand(lastUser);
        if (curTools.length > 0) {
          await sseText(res, "已派发探索任务。", { model });
        } else if (cmd) {
          await sseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId: cmd.topicId,
                  brief: "4 轮跨文件探索",
                  prompt: cmd.prompt,
                  lifecycleMode: "long_running",
                  requiresApproval: false,
                },
              },
            ],
            { model },
          );
        } else {
          await sseText(res, "已收到回执。", { model });
        }
        return;
      }

      const turnMatch = /EXPLORE_TURN_(\d)/.exec(lastUser);
      const turnIdx = turnMatch ? Number(turnMatch[1]) : 1;
      const targetFile = files[turnIdx - 1] ?? files[0];

      if (policy === "fold" && enableFoldTools && turnIdx === 1) {
        if (curTools.length === 0) {
          await sseToolCalls(
            res,
            [{ name: "explore_mark", arguments: { goal: "Explore mod_a and mod_b" } }],
            {
              model,
            },
          );
        } else if (curTools.length === 1) {
          await sseToolCalls(
            res,
            [{ name: "read_project_file", arguments: { path: targetFile } }],
            {
              model,
            },
          );
        } else {
          await sseText(res, `已完成第 ${turnIdx} 轮探索（${targetFile}）。`, { model });
        }
        return;
      }

      if (policy === "fold" && enableFoldTools && turnIdx === 2) {
        if (curTools.length === 0) {
          await sseToolCalls(
            res,
            [{ name: "read_project_file", arguments: { path: targetFile } }],
            {
              model,
            },
          );
        } else if (curTools.length === 1) {
          await sseToolCalls(
            res,
            [{ name: "explore_fold", arguments: { report: "Summary: mod_a and mod_b verified." } }],
            { model },
          );
        } else {
          await sseText(res, `已完成第 ${turnIdx} 轮探索并折叠历史。`, { model });
        }
        return;
      }

      if (curTools.length === 0) {
        await sseToolCalls(res, [{ name: "read_project_file", arguments: { path: targetFile } }], {
          model,
        });
      } else {
        await sseText(res, `已完成第 ${turnIdx} 轮探索（${targetFile}）。`, { model });
      }
    },
  });

  try {
    const topicRes = await harness.api("POST", "/api/v1/desk/topics", {
      title: `S3-${policy}-${enableFoldTools ? "std" : "raw"}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicRes.status, 201);

    const turnFirstReqs = [];
    const workerId = await dispatchWorkerForTopic(
      harness.api,
      topicRes.json.id,
      "EXPLORE_TURN_1: 读取 mod_a.txt",
    );
    await waitWorkerSettled(harness.api, workerId, ["done"]);
    let prevCount = 0;
    {
      const reqs = await fetchFixtureRequests(harness.fixture.origin);
      const first = reqs.find((r) => !isSecretaryRequest(r.body));
      assert(first);
      turnFirstReqs.push(first);
      prevCount = reqs.length;
    }

    for (let t = 2; t <= 4; t += 1) {
      await harness.api("POST", `/api/v1/desk/sessions/${workerId}/messages`, {
        submissionId: randomUUID(),
        text: `EXPLORE_TURN_${t}: 读取 ${files[t - 1]}`,
        contextPolicy: policy,
      });
      await waitWorkerSettled(harness.api, workerId, ["done"]);
      const reqs = await fetchFixtureRequests(harness.fixture.origin);
      const first = reqs.slice(prevCount).find((r) => !isSecretaryRequest(r.body));
      assert(first);
      turnFirstReqs.push(first);
      prevCount = reqs.length;
    }

    const promptBytesCurve = turnFirstReqs.map((r) =>
      Buffer.byteLength(JSON.stringify(r.body.messages), "utf8"),
    );

    // Prefix Immutability % across turns 2..4:
    // Compare all history messages present before the previous turn's new user message
    // (indices 0 .. prev.length - 2) against the same indices in the next turn.
    let totalChecked = 0;
    let totalMatched = 0;
    for (let t = 1; t < turnFirstReqs.length; t += 1) {
      const prevHashes = turnFirstReqs[t - 1].messageSha256;
      const curHashes = turnFirstReqs[t].messageSha256;
      // Exclude the final user message of prev turn (since it becomes historical and may get
      // normalized/appended with dynamic suffix removed; wait: in our worker prompt, prev user
      // message IS stored as-is, except dynamic <recent-checkpoints>/<stale-reads> are stripped).
      // Checking indices 0 .. prevHashes.length - 2 verifies all prior turns' prefix messages.
      const prefixLen = Math.max(0, prevHashes.length - 1);
      for (let i = 0; i < prefixLen; i += 1) {
        totalChecked += 1;
        if (i < curHashes.length && prevHashes[i] === curHashes[i]) {
          totalMatched += 1;
        }
      }
    }
    const prefixImmutabilityPct =
      totalChecked > 0 ? Number(((totalMatched / totalChecked) * 100).toFixed(1)) : 100;

    return { promptBytesCurve, prefixImmutabilityPct };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Scenario 4: Worker 3x long-output failures -> ask -> Secretary stats/activity/inspect/reply
// ============================================================================
async function runScenario4(policy) {
  let statsResult = null;
  let activityResult = null;
  let activityBytes = 0;
  let inspectResult = null;
  let workerIdRef = "";
  let failedReceiptId = "";

  const harness = await createBenchHarness({
    policy,
    setupWorkspace: async (ws) => {
      const script = [
        "for (let i = 1; i <= 55; i += 1) {",
        '  console.error("BUILD_STEP_" + String(i).padStart(2, "0") + ": compiling unit_" + i + ".o flags=-O2 -Wall " + "a".repeat(35));',
        "}",
        'console.error("FATAL_LINKER_ERR: missing libfoo.so in /usr/local/lib");',
        "process.exit(1);",
      ].join("\n");
      await writeFile(join(ws, "fail-build.mjs"), script, "utf8");
    },
    onChatCompletion: async ({ res, body, model }) => {
      const msgs = body.messages ?? [];
      const lastUser = extractLastUserText(body);
      const curTools = currentTurnToolResults(msgs);

      if (isSecretaryRequest(body)) {
        const cmd = parseDispatchCommand(lastUser);
        if (cmd) {
          if (curTools.length === 0) {
            await sseToolCalls(
              res,
              [
                {
                  name: "dispatch_worker",
                  arguments: {
                    topicId: cmd.topicId,
                    brief: "构建项目并排障",
                    prompt: cmd.prompt,
                    lifecycleMode: "long_running",
                    requiresApproval: false,
                  },
                },
              ],
              { model },
            );
          } else {
            await sseText(res, "已派发构建任务。", { model });
          }
          return;
        }

        // Secretary woken up by worker_ask relay!
        if (lastUser.includes('kind="worker_ask"') || lastUser.includes("<desk-updates")) {
          if (lastUser.includes('kind="worker_done"')) {
            await sseText(res, "Worker 已根据指导完成构建修复。", { model });
            return;
          }
          if (curTools.length === 0) {
            await sseToolCalls(
              res,
              [{ name: "session_stats", arguments: { threadId: workerIdRef } }],
              {
                model,
              },
            );
            return;
          }
          if (curTools.length === 1) {
            statsResult = JSON.parse(msgText(curTools[0]));
            await sseToolCalls(
              res,
              [{ name: "session_activity", arguments: { threadId: workerIdRef, limit: 20 } }],
              { model },
            );
            return;
          }
          if (curTools.length === 2) {
            const rawActivity = msgText(curTools[1]);
            activityBytes = Buffer.byteLength(rawActivity, "utf8");
            activityResult = JSON.parse(rawActivity);
            const failed = activityResult.items.find((it) => it.ok === false);
            failedReceiptId = failed?.receipt_id ?? failed?.receiptId ?? "";
            await sseToolCalls(
              res,
              [
                {
                  name: "inspect_receipt",
                  arguments: { receipt_id: failedReceiptId, tail_lines: 20 },
                },
              ],
              { model },
            );
            return;
          }
          if (curTools.length === 3) {
            inspectResult = JSON.parse(msgText(curTools[2]));
            await sseToolCalls(
              res,
              [
                {
                  name: "reply_worker_ask",
                  arguments: {
                    workerSessionId: workerIdRef,
                    action: "answer",
                    answer: "改用动态链接库并启用 USE_SHARED_FOO=1",
                  },
                },
              ],
              { model },
            );
            return;
          }
          await sseText(
            res,
            "已通过 session_stats/activity/inspect_receipt 定位 libfoo.so 缺失并回复解封 Worker。",
            {
              model,
            },
          );
          return;
        }

        await sseText(res, "收到。", { model });
        return;
      }

      // Worker turn
      if (lastUser.includes("USE_SHARED_FOO=1")) {
        await sseText(res, "已按秘书回复启用 USE_SHARED_FOO=1 并完成构建。", { model });
        return;
      }

      if (curTools.length < 3) {
        await sseToolCalls(
          res,
          [{ name: "run_project_script", arguments: { command: "fail-build.mjs" } }],
          {
            model,
          },
        );
        return;
      }
      if (curTools.length === 3) {
        await sseToolCalls(
          res,
          [
            {
              name: "ask",
              arguments: {
                question: "fail-build.mjs 连续 3 次构建失败，是否改用动态链接？",
                options: ["启用动态链接", "回退旧版"],
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已向秘书发起提问，等待回复。", { model });
    },
  });

  try {
    const topicRes = await harness.api("POST", "/api/v1/desk/topics", {
      title: `S4-${policy}`,
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicRes.status, 201);
    workerIdRef = await dispatchWorkerForTopic(harness.api, topicRes.json.id, "BUILD_AND_ASK");

    // Wait until Worker finishes AFTER Secretary unblocks it!
    const finalSnap = await waitUntil(async () => {
      const res = await harness.api("GET", `/api/v1/desk/sessions/${workerIdRef}`);
      if (res.status !== 200) return null;
      const doneMsg = res.json.messages.some(
        (m) => m.author === "assistant" && m.text.includes("USE_SHARED_FOO=1"),
      );
      return doneMsg && res.json.session.workerState === "done" && !res.json.activeRun
        ? res.json
        : null;
    }, 20_000);
    assert(finalSnap, `${policy}: Worker must be unblocked by Secretary and finish`);

    assert(statsResult, "Secretary must have called session_stats");
    const hasFailureStreak = statsResult.anomalies?.includes("repeated_failure_streak") === true;
    assert.equal(hasFailureStreak, true, "session_stats must detect repeated_failure_streak");

    assert(activityResult, "Secretary must have called session_activity");
    assert(
      activityBytes < 2500,
      `session_activity payload must be < 2500 bytes, got ${activityBytes}`,
    );
    assert(
      !JSON.stringify(activityResult).includes("BUILD_STEP_01"),
      "session_activity must NEVER leak raw toolResult output",
    );

    assert(inspectResult?.ok === true, "Secretary inspect_receipt must succeed");
    assert(
      inspectResult.content.includes("FATAL_LINKER_ERR: missing libfoo.so"),
      "Secretary inspect_receipt must retrieve error stack in 1 step",
    );

    return {
      activityBytes,
      hasFailureStreak,
      unblocked: true,
    };
  } finally {
    await harness.cleanup();
  }
}

// ============================================================================
// Main Runner
// ============================================================================
const rawFullBaseline = await runScenario3("fold", { enableFoldTools: false });
const unfoldedT4Bytes = rawFullBaseline.promptBytesCurve[3];

const rows = [];
for (const policy of POLICIES) {
  const s1 = await runScenario1(policy);
  const s2 = await runScenario2(policy);
  const s3 = await runScenario3(policy, { enableFoldTools: true });
  const s4 = await runScenario4(policy);

  const reductionPct = Number(
    (((unfoldedT4Bytes - s3.promptBytesCurve[3]) / unfoldedT4Bytes) * 100).toFixed(1),
  );

  if (policy === "receipt") {
    assert.equal(
      s3.prefixImmutabilityPct,
      100,
      `receipt policy must achieve 100% Prefix Immutability, got ${s3.prefixImmutabilityPct}%`,
    );
    assert(
      reductionPct > 60,
      `receipt policy Turn 4 bytes must drop > 60% vs unfolded full baseline (${unfoldedT4Bytes}B -> ${s3.promptBytesCurve[3]}B = ${reductionPct}%)`,
    );
  }
  if (policy === "fold") {
    assert(
      s3.prefixImmutabilityPct < 100,
      `fold policy must break prior prefix immutability after explore_fold, got ${s3.prefixImmutabilityPct}%`,
    );
  }

  rows.push({
    policy,
    s1ScriptReruns: Math.max(0, s1.scriptExecCount - 1),
    s1ReceiptReads: s1.inspectCalls,
    s1T2Bytes: s1.t2PromptBytes,
    s2StaleRead: s2.hasStaleReadsTag ? "YES (tail)" : "NO",
    s3Curve: s3.promptBytesCurve.join(" -> "),
    s3PrefixPct: `${s3.prefixImmutabilityPct.toFixed(1)}%`,
    s3Reduction: `-${reductionPct.toFixed(1)}%`,
    s4ActivityBytes: `${s4.activityBytes}B`,
    s4Status: s4.hasFailureStreak && s4.unblocked ? "streak+unblocked" : "FAIL",
  });
}

// ============================================================================
// Regression: stop_worker followed by late reply_worker_ask must NOT resurrect
// ============================================================================
async function verifyStopWorkerBlocksLateReplyAsk() {
  let workerIdRef = "";
  let stopToolResult = null;
  let lateReplyToolResult = null;
  let workerTurnsAfterAsk = 0;

  const harness = await createBenchHarness({
    policy: "receipt",
    setupWorkspace: async () => {},
    onChatCompletion: async ({ res, body, model }) => {
      const msgs = body.messages ?? [];
      const lastUser = extractLastUserText(body);
      const curTools = currentTurnToolResults(msgs);

      if (isSecretaryRequest(body)) {
        const cmd = parseDispatchCommand(lastUser);
        if (cmd) {
          if (curTools.length === 0) {
            await sseToolCalls(
              res,
              [
                {
                  name: "dispatch_worker",
                  arguments: {
                    topicId: cmd.topicId,
                    brief: "竞态测试专员",
                    prompt: cmd.prompt,
                    lifecycleMode: "long_running",
                    requiresApproval: false,
                  },
                },
              ],
              { model },
            );
          } else {
            await sseText(res, "已派发竞态测试专员。", { model });
          }
          return;
        }

        if (lastUser.includes("STOP_THEN_LATE_REPLY")) {
          if (curTools.length === 0) {
            await sseToolCalls(
              res,
              [{ name: "stop_worker", arguments: { workerSessionId: workerIdRef } }],
              { model },
            );
            return;
          }
          if (curTools.length === 1) {
            stopToolResult = JSON.parse(msgText(curTools[0]));
            await sseToolCalls(
              res,
              [
                {
                  name: "reply_worker_ask",
                  arguments: {
                    workerSessionId: workerIdRef,
                    action: "answer",
                    answer: "迟到的解封指令（不应复活已停止专员）",
                  },
                },
              ],
              { model },
            );
            return;
          }
          lateReplyToolResult = JSON.parse(msgText(curTools[1]));
          await sseText(res, "已执行 stop_worker 并验证迟到 reply_worker_ask 被拒。", { model });
          return;
        }

        await sseText(res, "已收到更新。", { model });
        return;
      }

      // Worker asks Secretary once, then should NEVER be resurrected after stop_worker
      if (lastUser.includes("ASK_THEN_STOP")) {
        if (curTools.length === 0) {
          await sseToolCalls(
            res,
            [{ name: "ask", arguments: { question: "请确认是否继续部署？" } }],
            { model },
          );
          return;
        }
        await sseText(res, "已向秘书发起确认，等待回复。", { model });
        return;
      }

      workerTurnsAfterAsk += 1;
      await sseText(res, "UNEXPECTED_RESURRECTION", { model });
    },
  });

  try {
    const topicRes = await harness.api("POST", "/api/v1/desk/topics", {
      title: "Regression-StopWorker-AskRelay",
      workspacePath: harness.ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicRes.status, 201);
    workerIdRef = await dispatchWorkerForTopic(harness.api, topicRes.json.id, "ASK_THEN_STOP");
    await waitWorkerSettled(harness.api, workerIdRef, ["waiting_user"]);

    // Wait for secretary to finish processing the worker_ask wakeup turn
    await waitUntil(async () => {
      const sec = await harness.api("GET", "/api/v1/desk/sessions/secretary");
      return sec.status === 200 && !sec.json.activeRun ? true : null;
    });

    // Trigger Secretary turn: call stop_worker, then immediately issue a late reply_worker_ask
    const secRes = await harness.api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      text: "STOP_THEN_LATE_REPLY",
    });
    assert.equal(secRes.status, 200);
    await waitUntil(async () => {
      const sec = await harness.api("GET", "/api/v1/desk/sessions/secretary");
      return sec.status === 200 && !sec.json.activeRun && lateReplyToolResult !== null
        ? true
        : null;
    });

    // Give runtime a brief window to prove no background resurrection happens
    await new Promise((r) => setTimeout(r, 250));
    const snap = await harness.api("GET", `/api/v1/desk/sessions/${workerIdRef}`);
    assert.equal(snap.status, 200);
    assert(
      stopToolResult?.ok === true || stopToolResult?.stopped === true || !stopToolResult?.error,
      `stop_worker failed: ${JSON.stringify(stopToolResult)}`,
    );
    assert.equal(
      lateReplyToolResult?.ok,
      false,
      `late reply_worker_ask must be rejected, got: ${JSON.stringify(lateReplyToolResult)}`,
    );
    assert.equal(
      snap.json.session.workerState,
      "paused",
      `stopped worker must stay paused, got: ${snap.json.session.workerState}`,
    );
    assert.equal(workerTurnsAfterAsk, 0, "stopped worker must NOT be resurrected by late reply");
  } finally {
    await harness.cleanup();
  }
}

await verifyStopWorkerBlocksLateReplyAsk();

console.log(
  "\n### Stage 1 Deterministic Context Policy Benchmark (`drop` vs `fold` vs `receipt`)\n",
);
console.log(`Unfolded full-output Turn 4 baseline: ${unfoldedT4Bytes} bytes\n`);
console.log(
  "| Policy | S1 Script Re-runs | S1 Receipt Reads | S1 T2 Prompt Bytes | S2 Stale-Read | S3 T1->T4 Prompt Bytes | S3 Prefix Immutability % | S3 T4 vs Unfolded | S4 Activity Bytes | S4 Relay |",
);
console.log("| --- | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | --- |");
for (const r of rows) {
  console.log(
    `| ${r.policy} | ${r.s1ScriptReruns} | ${r.s1ReceiptReads} | ${r.s1T2Bytes} | ${r.s2StaleRead} | ${r.s3Curve} | ${r.s3PrefixPct} | ${r.s3Reduction} | ${r.s4ActivityBytes} | ${r.s4Status} |`,
  );
}
console.log(
  "\nPASS bench:context:fixture (all 4 scenarios x 3 policies + stop_worker/late-reply regression verified)",
);

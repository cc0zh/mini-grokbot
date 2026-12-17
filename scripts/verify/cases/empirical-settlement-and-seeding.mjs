import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function waitUntil(fn, timeoutMs = 25_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs).unref());
  }
  return null;
}

export default async function verifyEmpiricalSettlementAndSeeding() {
  const dir = await mkdtemp(join(tmpdir(), "mgb-empirical-seeding-case-"));
  const wsAuto = join(dir, "ws-auto-verify");
  const wsCallback = join(dir, "ws-callback-lock");
  const wsSeed = join(dir, "ws-subagent-seed");
  const wsLinearWf = join(dir, "ws-linear-wf");
  await mkdir(wsAuto, { recursive: true });
  await mkdir(wsCallback, { recursive: true });
  await mkdir(wsSeed, { recursive: true });
  await mkdir(join(wsLinearWf, "src"), { recursive: true });
  await mkdir(join(wsLinearWf, "test"), { recursive: true });
  await writeFile(
    join(wsLinearWf, "package.json"),
    JSON.stringify({ name: "linear-wf-pkg", type: "module", scripts: { test: "node --test" } }),
    "utf8",
  );

  // Seed wsAuto & wsCallback with runnable static check + npm test suites
  for (const ws of [wsAuto, wsCallback]) {
    await writeFile(
      join(ws, "package.json"),
      JSON.stringify({
        name: "emp-pkg",
        type: "module",
        scripts: { check: "node --check calc.mjs", test: "node --test" },
      }),
      "utf8",
    );
    await writeFile(join(ws, "calc.mjs"), "export const double = (n) => n + 1;\n", "utf8");
    await writeFile(
      join(ws, "calc.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { double } from "./calc.mjs";',
        'test("double", () => { assert.equal(double(4), 8); });',
      ].join("\n"),
      "utf8",
    );
  }

  // Seed wsSeed for mid-turn CAS Read-Set Seeding
  await writeFile(
    join(wsSeed, "fresh.mjs"),
    'export const FRESH_MARKER = "fresh_cas_slice_v1";\n',
    "utf8",
  );
  await writeFile(
    join(wsSeed, "stale.mjs"),
    'export const STALE_MARKER = "before_parent_edit";\n',
    "utf8",
  );
  await writeFile(join(wsSeed, ".env.secret"), "API_SECRET=never_seed_me\n", "utf8");

  let fixtureError = null;
  let autoVerifyWorkerTurns = 0;
  let proseOnlyWorkerTurns = 0;
  let postEditStaleTurns = 0;
  let secretaryUpdatesForAuto = 0;
  let secretaryPostEditUpdateXml = "";
  let secretaryVerifiedFailureUpdateXml = "";
  let secretaryDirtyFailureUpdateXml = "";
  const callbackRejectedResults = [];
  let subagentReceivedTaskPrompt = "";

  const upstream = createServer(async (req, res) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
      const msgs = body.messages ?? [];
      const lastUserIdx = msgs.findLastIndex(
        (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
      );
      const lastUserMsg = lastUserIdx >= 0 ? msgs[lastUserIdx] : undefined;
      const lastUserText = readMsgText(lastUserMsg);
      const allText = msgs.map(readMsgText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t?.type === "function" ? t.function?.name : t?.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const isSubagent = !isSecretary && !toolNames.includes("spawn_subagent");

      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResults = currentTurnMsgs.filter((m) => m.role === "tool");
      const toolResultCount = toolResults.length;

      if (
        !isSecretary &&
        !allText.includes("<memory-compaction-input") &&
        ((lastUserText.includes("TASK_MULTIHUNK_PASS_THEN_FAIL") && toolResultCount === 3) ||
          (lastUserText.includes("TASK_PASS_THEN_DIRTY_THEN_FAIL") && toolResultCount === 2))
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "simulated_upstream_circuit_breaker_mid_turn",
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
            model: "local-empirical-fixture",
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

      if (allText.includes("<memory-compaction-input")) {
        chunk({ content: '{"noop":true,"candidates":[]}' });
        chunk({}, "stop");
        res.end("data: [DONE]\n\n");
        return;
      }

      if (isSecretary) {
        assert(!toolNames.includes("memory_read"), "secretary must never receive memory_read");
        if (lastUserText.includes("SCENARIO_AUTO_VERIFY")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "修复 calc 模块",
              prompt: "TASK_EDIT_WITHOUT_SCRIPT",
            });
          } else {
            chunk({ content: "已派发修复任务。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("SCENARIO_PROSE_ONLY")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "补充文档说明",
              prompt: "TASK_WRITE_PROSE_MD",
            });
          } else {
            chunk({ content: "已派发文档更新。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("SCENARIO_EDIT_AFTER_VERIFY")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "先跑测试再改代码试图假完成",
              prompt: "TASK_PASS_THEN_EDIT_STALE",
            });
          } else {
            chunk({ content: "已派发写后复验检查任务。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("SCENARIO_CALLBACK_LOCK")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "修改但不跑验证触发残余追发",
              prompt: "TASK_SKIP_VERIFY_TWICE",
            });
          } else {
            chunk({ content: "已派发任务。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("SCENARIO_SUBAGENT_SEED")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "读取文件后派生子代理",
              prompt: "TASK_PARENT_READ_AND_SPAWN",
            });
          } else {
            chunk({ content: "已派发驻场同事。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("SCENARIO_MULTIHUNK_VERIFIED_FAILURE")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "多块原子编辑跑通门禁后遭遇上游熔断",
              prompt: "TASK_MULTIHUNK_PASS_THEN_FAIL",
            });
          } else {
            chunk({ content: "已派发多块编辑验证任务。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("SCENARIO_DIRTY_TREE_FAILURE")) {
          const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
          if (toolResultCount === 0) {
            sendTool("dispatch_worker", {
              topicId,
              brief: "测试通过后再改脏工作树遭遇熔断",
              prompt: "TASK_PASS_THEN_DIRTY_THEN_FAIL",
            });
          } else {
            chunk({ content: "已派发脏树熔断任务。" });
            chunk({}, "stop");
          }
        } else if (lastUserText.includes("<desk-updates")) {
          const updatesSlice = lastUserText.slice(lastUserText.indexOf("<desk-updates"));
          if (updatesSlice.includes("多块编辑验证后中断主题")) {
            secretaryVerifiedFailureUpdateXml = updatesSlice;
            chunk({ content: "已确认中断前工作树已通过门禁，免重派。" });
            chunk({}, "stop");
          } else if (updatesSlice.includes("脏工作树中断主题")) {
            secretaryDirtyFailureUpdateXml = updatesSlice;
            chunk({ content: "已确认中断时工作树处于未验证脏态。" });
            chunk({}, "stop");
          } else if (updatesSlice.includes("已对末次编辑后的最终工作树补跑测试")) {
            secretaryPostEditUpdateXml = updatesSlice;
            chunk({ content: "末次写后树哈希绑定验证已通过。" });
            chunk({}, "stop");
          } else if (updatesSlice.includes("calc.mjs") && updatesSlice.includes("验证结果：")) {
            secretaryUpdatesForAuto += 1;
            chunk({ content: "修复已通过脚本验证。" });
            chunk({}, "stop");
          } else if (
            updatesSlice.includes("回调轮同会话硬锁主题") &&
            lastUserText.includes("未验证项：") &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const topicId = /topicId="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
            const workerId = /workerSessionId="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
            if (toolResultCount === 0) {
              // 1st attempt on callback turn: illegally omit workerSessionId to spawn a new Coworker
              sendTool("dispatch_worker", {
                topicId,
                brief: "违规新建同事",
                prompt: "ILLEGAL_NEW_WORKER",
              });
            } else if (toolResultCount === 1) {
              callbackRejectedResults.push(JSON.parse(readMsgText(toolResults.at(-1))));
              // 2nd attempt on callback turn: target non-matching workerSessionId
              sendTool("dispatch_worker", {
                topicId,
                workerSessionId: "worker-other-bogus",
                brief: "违规改派其他同事",
                prompt: "ILLEGAL_OTHER_WORKER",
              });
            } else if (toolResultCount === 2) {
              callbackRejectedResults.push(JSON.parse(readMsgText(toolResults.at(-1))));
              // 3rd attempt on callback turn: try bypassing lock via dispatch_workflow -> rejected!
              sendTool("dispatch_workflow", {
                topicId,
                presetId: "tdd-critic-loop",
                prompt: "ILLEGAL_CALLBACK_WORKFLOW",
                verifyCommand: "npm test",
              });
            } else if (toolResultCount === 3) {
              callbackRejectedResults.push(JSON.parse(readMsgText(toolResults.at(-1))));
              // 4th attempt: target the exact original workerSessionId -> allowed!
              sendTool("dispatch_worker", {
                topicId,
                workerSessionId: workerId,
                brief: "向原同事追发验证",
                prompt: "TASK_CALLBACK_RUN_VERIFY_NOW",
              });
            } else {
              chunk({ content: "已向原会话追发验证指令。" });
              chunk({}, "stop");
            }
          } else {
            chunk({ content: "后台回执已汇总。" });
            chunk({}, "stop");
          }
        } else {
          chunk({ content: "收到。" });
          chunk({}, "stop");
        }
        res.end("data: [DONE]\n\n");
        return;
      }

      if (isSubagent && lastUserText.includes("SUBAGENT_CHECK_INHERITED_READS")) {
        subagentReceivedTaskPrompt = lastUserText;
        chunk({ content: "子代理已直接利用继承读集完成核对，零重复读盘。" });
        chunk({}, "stop");
        res.end("data: [DONE]\n\n");
        return;
      }

      // Coworker scenarios
      if (lastUserText.includes("TASK_EDIT_WITHOUT_SCRIPT")) {
        if (toolResultCount === 0) {
          autoVerifyWorkerTurns += 1;
          sendTool("edit_project_file", {
            path: "calc.mjs",
            oldText: "n + 1",
            newText: "n * 2",
          });
        } else {
          // Deliberately finish Turn 1 WITHOUT calling run_project_script!
          chunk({ content: "已修改 calc.mjs 乘法逻辑。" });
          chunk({}, "stop");
        }
      } else if (
        lastUserText.includes("[系统实证收口提示]") &&
        allText.includes("TASK_EDIT_WITHOUT_SCRIPT")
      ) {
        if (toolResultCount === 0) {
          autoVerifyWorkerTurns += 1;
          sendTool("run_project_script", { command: "npm", args: ["run", "check"] });
        } else if (toolResultCount === 1) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else {
          chunk({ content: "已补跑 npm run check 与 npm test 验证通过。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("TASK_WRITE_PROSE_MD")) {
        if (toolResultCount === 0) {
          proseOnlyWorkerTurns += 1;
          sendTool("write_project_file", {
            path: "NOTES.md",
            content: "# 设计纪要\n纯文本改动无需强制跑脚本。\n",
          });
        } else {
          chunk({ content: "已写入 NOTES.md。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("TASK_PASS_THEN_EDIT_STALE")) {
        if (toolResultCount === 0) {
          postEditStaleTurns += 1;
          // Step 1: Run passing npm test BEFORE editing code
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else if (toolResultCount === 1) {
          // Step 2: Mutate math-tree.mjs AFTER npm test passed -> invalidates postExecTreeSha256!
          sendTool("edit_project_file", {
            path: "math-tree.mjs",
            oldText: "n * 2",
            newText: "(n * 2) + 0",
          });
        } else {
          // Step 3: Prematurely claim done without re-verifying final tree
          chunk({ content: "测试已通过且顺手微调了表达式，全部完成！" });
          chunk({}, "stop");
        }
      } else if (
        lastUserText.includes("[系统实证收口提示]") &&
        allText.includes("TASK_PASS_THEN_EDIT_STALE")
      ) {
        if (toolResultCount === 0) {
          postEditStaleTurns += 1;
          sendTool("run_project_script", { command: "npm", args: ["run", "check"] });
        } else if (toolResultCount === 1) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else {
          chunk({ content: "已对末次编辑后的最终工作树补跑测试通过。" });
          chunk({}, "stop");
        }
      } else if (
        lastUserText.includes("TASK_SKIP_VERIFY_TWICE") ||
        (lastUserText.includes("[系统实证收口提示]") && allText.includes("TASK_SKIP_VERIFY_TWICE"))
      ) {
        if (lastUserText.includes("TASK_SKIP_VERIFY_TWICE") && toolResultCount === 0) {
          sendTool("edit_project_file", {
            path: "calc.mjs",
            oldText: "n + 1",
            newText: "n * 2",
          });
        } else {
          // Still skips run_project_script even on the 1 auto follow-up turn!
          chunk({ content: "仅完成代码编辑，仍未执行脚本。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("TASK_CALLBACK_RUN_VERIFY_NOW")) {
        if (toolResultCount === 0) {
          sendTool("run_project_script", { command: "npm", args: ["run", "check"] });
        } else if (toolResultCount === 1) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else {
          chunk({ content: "已在原会话完成最终脚本验证。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("TASK_PARENT_READ_AND_SPAWN")) {
        if (toolResultCount === 0) {
          sendTool("read_project_file", { path: "fresh.mjs" });
        } else if (toolResultCount === 1) {
          sendTool("read_project_file", { path: "stale.mjs" });
        } else if (toolResultCount === 2) {
          sendTool("read_project_file", { path: ".env.secret" });
        } else if (toolResultCount === 3) {
          // Mutate stale.mjs AFTER reading it -> SHA-256 changes before spawn_subagent!
          sendTool("edit_project_file", {
            path: "stale.mjs",
            oldText: "before_parent_edit",
            newText: "after_parent_edit",
          });
        } else if (toolResultCount === 4) {
          sendTool("spawn_subagent", {
            agentType: "scout",
            brief: "只读核对模块导出",
            prompt: "SUBAGENT_CHECK_INHERITED_READS",
          });
        } else {
          chunk({ content: "已派生 scout 子代理，等待汇流。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("WF_LINEAR_VERIFY_NO_AUTOPROMOTE")) {
        if (toolResultCount === 0) {
          sendTool("write_project_file", {
            path: "src/feature.mjs",
            content: "export const migrated = () => 42;\n",
          });
        } else if (toolResultCount === 1) {
          sendTool("write_project_file", {
            path: "test/feature.test.mjs",
            content: [
              'import test from "node:test";',
              'import assert from "node:assert/strict";',
              'import { migrated } from "../src/feature.mjs";',
              'test("migrated", () => { assert.equal(migrated(), 42); });',
            ].join("\n"),
          });
        } else if (toolResultCount === 2) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else {
          chunk({ content: "单路迁移并测试通过。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("WF_LINEAR_TASK_ONLY_RETAIN")) {
        if (toolResultCount === 0) {
          sendTool("write_project_file", {
            path: "src/unverified-draft.mjs",
            content: "export const draft = true;\n",
          });
        } else {
          chunk({ content: "已完成隔离草稿修改。" });
          chunk({}, "stop");
        }
      } else if (lastUserText.includes("TASK_MULTIHUNK_PASS_THEN_FAIL")) {
        if (toolResultCount === 0) {
          sendTool("edit_project_file", {
            path: "math-fail.mjs",
            edits: [
              {
                oldText: "export const add = (a, b) => a - b;",
                newText: "export const add = (a, b) => a + b;",
              },
              {
                oldText: "export const mul = (a, b) => a + b;",
                newText: "export const mul = (a, b) => a * b;",
              },
            ],
          });
        } else if (toolResultCount === 1) {
          sendTool("run_project_script", { command: "npm", args: ["run", "check"] });
        } else if (toolResultCount === 2) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        }
      } else if (lastUserText.includes("TASK_PASS_THEN_DIRTY_THEN_FAIL")) {
        if (toolResultCount === 0) {
          sendTool("run_project_script", { command: "npm", args: ["test"] });
        } else if (toolResultCount === 1) {
          sendTool("edit_project_file", {
            path: "math-dirty.mjs",
            oldText: "export const val = () => 7;",
            newText: "export const val = () => 8;",
          });
        }
      } else {
        chunk({ content: "已完成子代理回执汇总。" });
        chunk({}, "stop");
      }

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
  const token = `emp-${randomUUID().slice(0, 8)}`;
  const service = createService({
    dbPath: join(dir, "empirical.sqlite"),
    accessToken: token,
    env: {
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: "local-fixture-key",
      OPENAI_MODEL: "local-empirical-fixture",
      DESK_OPEN_DRY_RUN: "1",
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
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
    // 1. Empirical Settlement Gate: code edit without script auto-runs 1 turn, prose does not
    // =========================================================================
    const topicAutoRes = await api("POST", "/api/v1/desk/topics", {
      title: "实证收口验证主题",
      workspacePath: wsAuto,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicAutoRes.status, 201);
    const topicAutoId = topicAutoRes.json.id;
    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicAutoId,
      text: `SCENARIO_AUTO_VERIFY TOPIC_ID=${topicAutoId}`,
    });
    const settledAuto = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topicAutoId)?.workers?.[0];
      return worker?.workerState === "done" && secretaryUpdatesForAuto >= 1 ? worker : null;
    });
    assert(settledAuto, "coworker must complete after automatic empirical verification turn");
    assert.equal(autoVerifyWorkerTurns, 2, "must execute Turn 1 (edit) + Turn 2 (auto-verify)");
    assert.equal(
      secretaryUpdatesForAuto,
      1,
      "secretary must only be woken once after verification",
    );
    assert(settledAuto.lastReceipt?.changedFiles?.includes("calc.mjs"));
    assert(settledAuto.lastReceipt?.verification?.includes("npm test: ok (exit 0)"));
    assert.equal(settledAuto.lastReceipt?.unverified, undefined);
    assert.match(await readFile(join(wsAuto, "calc.mjs"), "utf8"), /n \* 2/);

    // Prose-only (.md) edit on the same topic must settle in 1 turn with 0 auto-verify turns
    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicAutoId,
      text: `SCENARIO_PROSE_ONLY TOPIC_ID=${topicAutoId}`,
    });
    const settledProse = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topicAutoId)?.workers?.[0];
      return worker?.workerState === "done" &&
        worker.lastReceipt?.changedFiles?.includes("NOTES.md")
        ? worker
        : null;
    });
    assert(settledProse, "prose-only edit must settle cleanly");
    assert.equal(proseOnlyWorkerTurns, 1, "prose-only .md edit must not trigger extra verify turn");

    // =========================================================================
    // 2. Tree-Hash Bound Post-Edit Verification: pass npm test -> edit code -> must re-verify!
    // =========================================================================
    const wsPostEdit = join(dir, "ws-post-edit");
    await mkdir(wsPostEdit, { recursive: true });
    await writeFile(
      join(wsPostEdit, "package.json"),
      JSON.stringify({
        name: "post-edit-pkg",
        type: "module",
        scripts: { check: "node --check math-tree.mjs", test: "node --test" },
      }),
      "utf8",
    );
    await writeFile(
      join(wsPostEdit, "math-tree.mjs"),
      "export const double = (n) => n * 2;\n",
      "utf8",
    );
    await writeFile(
      join(wsPostEdit, "math-tree.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { double } from "./math-tree.mjs";',
        'test("double", () => { assert.equal(double(4), 8); });',
      ].join("\n"),
      "utf8",
    );
    const topicPostEditRes = await api("POST", "/api/v1/desk/topics", {
      title: "写后树哈希绑定复验主题",
      workspacePath: wsPostEdit,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicPostEditRes.status, 201);
    const topicPostEditId = topicPostEditRes.json.id;
    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicPostEditId,
      text: `SCENARIO_EDIT_AFTER_VERIFY TOPIC_ID=${topicPostEditId}`,
    });
    const settledPostEdit = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topicPostEditId)?.workers?.[0];
      return worker?.workerState === "done" && secretaryPostEditUpdateXml.length > 0
        ? worker
        : null;
    });
    assert(settledPostEdit, "post-test edit must trigger empirical re-verify and settle cleanly");
    assert.equal(
      postEditStaleTurns,
      2,
      "must reject pre-edit npm test pass and run 2nd turn to re-verify final tree",
    );
    assert.equal(settledPostEdit.lastReceipt?.verificationStatus, "passed");
    assert.equal(settledPostEdit.lastReceipt?.treeVerified, true);
    assert.match(settledPostEdit.lastReceipt?.verifiedTreeSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.equal(settledPostEdit.lastReceipt?.unverified, undefined);
    assert(secretaryPostEditUpdateXml.includes('verificationStatus="passed"'));
    assert(secretaryPostEditUpdateXml.includes('treeVerified="true"'));

    // =========================================================================
    // 3. Callback-turn same-session retry hard lock (rejects new Coworker creation)
    // =========================================================================
    const topicCbRes = await api("POST", "/api/v1/desk/topics", {
      title: "回调轮同会话硬锁主题",
      workspacePath: wsCallback,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const topicCbId = topicCbRes.json.id;

    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicCbId,
      text: `SCENARIO_CALLBACK_LOCK TOPIC_ID=${topicCbId}`,
    });
    const settledCb = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const topic = snap.json.topics.find((t) => t.id === topicCbId);
      const worker = topic?.workers?.[0];
      if (
        worker?.workerState === "done" &&
        worker.lastReceipt?.verification?.includes("npm test: ok (exit 0)")
      ) {
        return topic;
      }
      return null;
    });
    assert(settledCb, "callback retry to original workerSessionId must complete verification");
    assert.equal(settledCb.workers.length, 1, "callback turn must never create extra Coworkers");
    assert.equal(callbackRejectedResults.length, 3);
    for (const rejected of callbackRejectedResults) {
      assert.equal(rejected.accepted, false);
      assert.equal(rejected.code, "callback_target_locked");
    }

    // =========================================================================
    // 4. Coworker -> spawn_subagent mid-turn CAS Read-Set Seeding + stale/sensitive skip
    // =========================================================================
    const topicSeedRes = await api("POST", "/api/v1/desk/topics", {
      title: "子代理读集直传验证主题",
      workspacePath: wsSeed,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const topicSeedId = topicSeedRes.json.id;

    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicSeedId,
      text: `SCENARIO_SUBAGENT_SEED TOPIC_ID=${topicSeedId}`,
    });
    const settledSeed = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topicSeedId)?.workers?.[0];
      return worker?.workerState === "done" && subagentReceivedTaskPrompt.length > 0
        ? worker
        : null;
    });
    assert(settledSeed, "parent coworker and seeded subagent must settle cleanly");
    assert(
      subagentReceivedTaskPrompt.includes("&lt;inherited-file-reads") ||
        subagentReceivedTaskPrompt.includes("<inherited-file-reads"),
      "subagent initial task must include <inherited-file-reads> block",
    );
    assert(
      subagentReceivedTaskPrompt.includes("fresh_cas_slice_v1"),
      "unchanged fresh.mjs slice must be seeded into subagent prompt",
    );
    assert(
      !subagentReceivedTaskPrompt.includes("before_parent_edit") &&
        !subagentReceivedTaskPrompt.includes("after_parent_edit"),
      "stale.mjs modified after parent read must be skipped due to SHA-256 mismatch",
    );
    assert(
      !subagentReceivedTaskPrompt.includes("never_seed_me"),
      "sensitive .env.secret must never be injected into subagent prompt",
    );

    // =========================================================================
    // 5. Single-path no-join workflow: terminal verify auto-promotes & task-only retains snapshot
    // =========================================================================
    const topicWfRes = await api("POST", "/api/v1/desk/topics", {
      title: "单路工作流不丢成果主题",
      workspacePath: wsLinearWf,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicWfRes.status, 201);
    const topicWfId = topicWfRes.json.id;

    // 5A: autoPromoteOnVerify omitted (defaults false), writeScope uses ["src/", "test"], ends at verify_gate
    const wfVerifyRes = await api("POST", "/api/v1/desk/actions", {
      action: "dispatch_workflow",
      topicId: topicWfId,
      blueprint: {
        id: "linear-verify-promote",
        title: "单路验证自动落盘",
        entryNodeId: "impl",
        nodes: [
          {
            kind: "task",
            nodeId: "impl",
            title: "隔离改代码",
            agentType: "general",
            sandboxMode: "cow_isolated",
            writeScope: ["src/", "test"],
            promptTemplate: "WF_LINEAR_VERIFY_NO_AUTOPROMOTE",
          },
          {
            kind: "verify_gate",
            nodeId: "verify",
            title: "跑测试",
            gate: { kind: "script_exit_zero", command: "npm", args: ["test"] },
            onFail: "escalate",
          },
        ],
        edges: [{ kind: "next", edgeId: "e1", fromNodeId: "impl", toNodeId: "verify" }],
      },
    });
    assert.equal(wfVerifyRes.status, 200);
    const wfVerifyId = wfVerifyRes.json.workflowRun.id;
    const settledWfVerify = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      const list = await api(
        `GET`,
        `/api/v1/desk/projects/${encodeURIComponent(topicWfId)}?view=workflows`,
      );
      const run = list.json.workflowRuns.find((r) => r.id === wfVerifyId);
      return run?.status === "completed" ? run : null;
    });
    assert(
      settledWfVerify.mergedCheckpointId,
      "verified single-path workflow must promote WAL checkpoint",
    );
    assert.match(await readFile(join(wsLinearWf, "src", "feature.mjs"), "utf8"), /migrated/);

    // 5B: single-node task-only cow_isolated workflow without verify_gate retains snapshot in waiting_human
    const wfRetainRes = await api("POST", "/api/v1/desk/actions", {
      action: "dispatch_workflow",
      topicId: topicWfId,
      blueprint: {
        id: "linear-task-retain",
        title: "单路无门禁保留快照",
        entryNodeId: "draft",
        autoPromoteOnVerify: false,
        nodes: [
          {
            kind: "task",
            nodeId: "draft",
            title: "隔离草稿",
            agentType: "general",
            sandboxMode: "cow_isolated",
            writeScope: ["src"],
            promptTemplate: "WF_LINEAR_TASK_ONLY_RETAIN",
          },
        ],
        edges: [],
      },
    });
    assert.equal(wfRetainRes.status, 200);
    const wfRetainId = wfRetainRes.json.workflowRun.id;
    const waitingWf = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      const list = await api(
        "GET",
        `/api/v1/desk/projects/${encodeURIComponent(topicWfId)}?view=workflows`,
      );
      const run = list.json.workflowRuns.find((r) => r.id === wfRetainId);
      return run?.status === "waiting_human" ? run : null;
    });
    assert.equal(
      waitingWf.status,
      "waiting_human",
      "unverified cow_isolated run must retain snapshot",
    );

    const manualPromo = await api("POST", "/api/v1/desk/actions", {
      action: "promote_workflow_branch",
      workflowRunId: wfRetainId,
      branchKey: "main",
    });
    assert.equal(manualPromo.status, 200);
    assert(
      manualPromo.json.checkpointId,
      "retained snapshot must be promotable via promote_workflow_branch",
    );
    assert.match(
      await readFile(join(wsLinearWf, "src", "unverified-draft.mjs"), "utf8"),
      /draft = true/,
    );

    // =========================================================================
    // 6. Atomic Multi-Hunk edit_project_file + Failure Settlement Tree-Hash Proof
    // =========================================================================
    const wsVerifiedFail = join(dir, "ws-verified-fail");
    await mkdir(wsVerifiedFail, { recursive: true });
    await writeFile(
      join(wsVerifiedFail, "package.json"),
      JSON.stringify({
        name: "vf-pkg",
        type: "module",
        scripts: { check: "node --check math-fail.mjs", test: "node --test" },
      }),
      "utf8",
    );
    await writeFile(
      join(wsVerifiedFail, "math-fail.mjs"),
      "export const add = (a, b) => a - b;   \r\nexport const mul = (a, b) => a + b;\t\r\n",
      "utf8",
    );
    await writeFile(
      join(wsVerifiedFail, "math-fail.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { add, mul } from "./math-fail.mjs";',
        'test("math", () => { assert.equal(add(2, 3), 5); assert.equal(mul(2, 3), 6); });',
      ].join("\n"),
      "utf8",
    );

    const topicVfRes = await api("POST", "/api/v1/desk/topics", {
      title: "多块编辑验证后中断主题",
      workspacePath: wsVerifiedFail,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicVfRes.status, 201);
    const topicVfId = topicVfRes.json.id;
    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicVfId,
      text: `SCENARIO_MULTIHUNK_VERIFIED_FAILURE TOPIC_ID=${topicVfId}`,
    });
    const settledVf = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topicVfId)?.workers?.[0];
      return worker?.workerState === "stalled" && secretaryVerifiedFailureUpdateXml.length > 0
        ? worker
        : null;
    });
    assert(settledVf, "failed turn after passing verification must settle and notify secretary");
    assert.equal(settledVf.lastReceipt?.status, "error");
    assert.equal(settledVf.lastReceipt?.verificationStatus, "passed");
    assert.equal(settledVf.lastReceipt?.treeVerified, true);
    assert.match(settledVf.lastReceipt?.verifiedTreeSha256 ?? "", /^[0-9a-f]{64}$/);
    assert(secretaryVerifiedFailureUpdateXml.includes('verificationStatus="passed"'));
    assert(secretaryVerifiedFailureUpdateXml.includes('treeVerified="true"'));
    assert(
      secretaryVerifiedFailureUpdateXml.includes(
        `verifiedTreeSha256="${settledVf.lastReceipt.verifiedTreeSha256}"`,
      ),
    );

    // 6B: Dirty tree after passing test -> upstream failure must mark treeVerified: false
    const wsDirtyFail = join(dir, "ws-dirty-fail");
    await mkdir(wsDirtyFail, { recursive: true });
    await writeFile(
      join(wsDirtyFail, "package.json"),
      JSON.stringify({ name: "df-pkg", type: "module", scripts: { test: "node --test" } }),
      "utf8",
    );
    await writeFile(join(wsDirtyFail, "math-dirty.mjs"), "export const val = () => 7;\n", "utf8");
    await writeFile(
      join(wsDirtyFail, "math-dirty.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { val } from "./math-dirty.mjs";',
        'test("val", () => { assert.equal(val(), 7); });',
      ].join("\n"),
      "utf8",
    );
    const topicDfRes = await api("POST", "/api/v1/desk/topics", {
      title: "脏工作树中断主题",
      workspacePath: wsDirtyFail,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    assert.equal(topicDfRes.status, 201);
    const topicDfId = topicDfRes.json.id;
    await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: topicDfId,
      text: `SCENARIO_DIRTY_TREE_FAILURE TOPIC_ID=${topicDfId}`,
    });
    const settledDf = await waitUntil(async () => {
      if (fixtureError) throw fixtureError;
      if (service.desk.store.getActiveRunId("secretary")) return null;
      const snap = await api("GET", "/api/v1/desk");
      const worker = snap.json.topics.find((t) => t.id === topicDfId)?.workers?.[0];
      return worker?.workerState === "stalled" && secretaryDirtyFailureUpdateXml.length > 0
        ? worker
        : null;
    });
    assert(settledDf, "failed turn on post-test dirty tree must settle and notify secretary");
    assert.equal(settledDf.lastReceipt?.status, "error");
    assert.equal(settledDf.lastReceipt?.verificationStatus, "unverified");
    assert.equal(settledDf.lastReceipt?.treeVerified, false);
    assert.equal(settledDf.lastReceipt?.verifiedTreeSha256, undefined);
    assert(secretaryDirtyFailureUpdateXml.includes('verificationStatus="unverified"'));
    assert(secretaryDirtyFailureUpdateXml.includes('treeVerified="false"'));
    assert(!secretaryDirtyFailureUpdateXml.includes("verifiedTreeSha256="));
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

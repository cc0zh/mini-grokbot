import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../contracts/agent-primitives.js";
import type { WorkspaceToolHooks } from "../contracts/workspace-port.js";
import { createTopicCapabilityRegistry } from "../governance/capabilities.js";
import { createAgentTurnDriver } from "../runtime/agent-turn-driver.js";
import { runProjectScript } from "../runtime/project-exec.js";
import { TEST_DEFINED_TOOLS, TEST_TOOL_POLICY_VIEW } from "../runtime/tool-test-fixture.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../state/workspace-query.js";
import { settleForkedCoworkerTurnOp } from "./checkpoint-fork-operations.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import {
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  listWorkflowsOp,
  promoteWorkflowBranchOp,
} from "./workflow-runner.js";

interface WireMsg {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
}

interface WireReq {
  readonly tools?: ReadonlyArray<{ type?: string; name?: string; function?: { name?: string } }>;
  readonly messages?: readonly WireMsg[];
}

function readMsgText(msg: WireMsg | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((p) =>
        typeof p === "object" && p && "text" in p
          ? String((p as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return String(msg.content ?? "");
}

function sseText(text: string): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const chunks = [
    { delta: { role: "assistant" }, finishReason: null },
    { delta: { content: text }, finishReason: null },
    { delta: {}, finishReason: "stop" },
  ];
  const body = `${chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "empirical-ops-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function sseTools(
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const chunks = [
    { delta: { role: "assistant" }, finishReason: null },
    {
      delta: {
        tool_calls: calls.map((c, index) => ({
          index,
          id: `call_${randomUUID().slice(0, 8)}`,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      },
      finishReason: null,
    },
    { delta: {}, finishReason: "tool_calls" },
  ];
  const body = `${chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "empirical-ops-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("empirical-settlement-ops follow-up gate, tree-hash proof, callback lock, read seeding, linear workflow & k=2 retry budget", () => {
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];
  const origFetch = globalThis.fetch;

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces empirical auto-verify vs prose fast-path, post-edit treeSha256 re-verify, callback_target_locked, spawn_subagent read seeding, single-path workflow WAL promotion/retention, failure tree-hash proof, and DESK_VERIFICATION_RETRY_BUDGET=2 cap", async () => {
    const dir = makeTempDir("mgb-empirical-ops-");
    const wsAuto = path.join(dir, "ws-auto-verify");
    const wsCallback = path.join(dir, "ws-callback-lock");
    const wsSeed = path.join(dir, "ws-subagent-seed");
    const wsLinearWf = path.join(dir, "ws-linear-wf");
    const wsK2 = path.join(dir, "ws-verif-k2");
    mkdirSync(wsAuto, { recursive: true });
    mkdirSync(wsCallback, { recursive: true });
    mkdirSync(wsSeed, { recursive: true });
    mkdirSync(path.join(wsLinearWf, "src"), { recursive: true });
    mkdirSync(path.join(wsLinearWf, "test"), { recursive: true });
    mkdirSync(wsK2, { recursive: true });

    writeFileSync(
      path.join(wsLinearWf, "package.json"),
      JSON.stringify({ name: "linear-wf-pkg", type: "module", scripts: { test: "node --test" } }),
      "utf8",
    );
    writeFileSync(
      path.join(wsK2, "check-fail.mjs"),
      'console.error("UNIT_TEST_FAILED_BUG"); process.exit(1);\n',
      "utf8",
    );

    const writeDirectNodeGateFixtures = (ws: string, targetRel: string) => {
      mkdirSync(path.join(ws, "tools", "typescript", "bin"), { recursive: true });
      mkdirSync(path.join(ws, "scripts"), { recursive: true });
      writeFileSync(
        path.join(ws, "tools", "typescript", "bin", "tsc.mjs"),
        `await import("../../../${targetRel}");\n`,
        "utf8",
      );
      writeFileSync(
        path.join(ws, "scripts", "arch-check.mjs"),
        `await import("../${targetRel}");\n`,
        "utf8",
      );
    };

    for (const ws of [wsAuto, wsCallback]) {
      writeDirectNodeGateFixtures(ws, "calc.mjs");
      writeFileSync(path.join(ws, "calc.mjs"), "export const double = (n) => n + 1;\n", "utf8");
      writeFileSync(
        path.join(ws, "calc.test.mjs"),
        [
          'import assert from "node:assert/strict";',
          'import { double } from "./calc.mjs";',
          "assert.equal(double(4), 8);",
        ].join("\n"),
        "utf8",
      );
    }

    writeFileSync(
      path.join(wsSeed, "fresh.mjs"),
      'export const FRESH_MARKER = "fresh_cas_slice_v1";\n',
      "utf8",
    );
    writeFileSync(
      path.join(wsSeed, "stale.mjs"),
      'export const STALE_MARKER = "before_parent_edit";\n',
      "utf8",
    );
    writeFileSync(path.join(wsSeed, ".env.secret"), "API_SECRET=never_seed_me\n", "utf8");

    let autoVerifyWorkerTurns = 0;
    let proseOnlyWorkerTurns = 0;
    let postEditStaleTurns = 0;
    let secretaryUpdatesForAuto = 0;
    let secretaryPostEditUpdateXml = "";
    let secretaryVerifiedFailureUpdateXml = "";
    let secretaryDirtyFailureUpdateXml = "";
    const callbackRejectedResults: Array<Record<string, unknown>> = [];
    let subagentReceivedTaskPrompt = "";
    let verifK2WorkerId: string | null = null;
    let verifK2Dispatches = 0;
    let verifK2TopicId = "";
    let verifK2ExhaustedObserved = false;

    const host = "empirical-ops-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "emp-key",
      OPENAI_MODEL: "empirical-ops-model",
      DESK_SANDBOX_ROOT: path.join(dir, "sandboxes"),
      DESK_VERIFICATION_RETRY_BUDGET: "2",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = body.messages ?? [];
      const lastUserIdx = msgs.findLastIndex(
        (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? readMsgText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(readMsgText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t.type === "function" ? t.function?.name : t.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const isSubagent = !isSecretary && !toolNames.includes("spawn_subagent");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResults = currentTurnMsgs.filter((m) => m.role === "tool");
      const toolResultCount = toolResults.length;

      if (
        !isSecretary &&
        ((lastUserText.includes("TASK_MULTIHUNK_PASS_THEN_FAIL") && toolResultCount === 4) ||
          (lastUserText.includes("TASK_PASS_THEN_DIRTY_THEN_FAIL") && toolResultCount === 2))
      ) {
        return new Response(
          JSON.stringify({
            error: {
              message: "simulated_upstream_circuit_breaker_mid_turn",
              type: "invalid_request_error",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (isSecretary) {
        expect(toolNames).not.toContain("memory_read");

        if (lastUserText.includes("DISPATCH_FAIL_VERIF")) {
          if (toolResultCount > 0) {
            const out = JSON.parse(readMsgText(toolResults.at(-1))) as { workerSessionId?: string };
            verifK2WorkerId = out.workerSessionId ?? verifK2WorkerId;
            return sseText("已派发验证失败排查任务。");
          }
          verifK2Dispatches = 1;
          return sseTools([
            {
              name: "dispatch_worker",
              args: { topicId: verifK2TopicId, brief: "执行测试并修复", prompt: "VERIF_K2_TASK" },
            },
          ]);
        }

        const topicId = /TOPIC_ID=([\w-]+)/.exec(lastUserText)?.[1] ?? "";
        const simpleDispatches: ReadonlyArray<readonly [string, string, string]> = [
          ["SCENARIO_AUTO_VERIFY", "修复 calc 模块", "TASK_EDIT_WITHOUT_SCRIPT"],
          ["SCENARIO_PROSE_ONLY", "补充文档说明", "TASK_WRITE_PROSE_MD"],
          ["SCENARIO_EDIT_AFTER_VERIFY", "先跑测试再改代码试图假完成", "TASK_PASS_THEN_EDIT_STALE"],
          ["SCENARIO_CALLBACK_LOCK", "修改但不跑验证触发残余追发", "TASK_SKIP_VERIFY_TWICE"],
          ["SCENARIO_SUBAGENT_SEED", "读取文件后派生子代理", "TASK_PARENT_READ_AND_SPAWN"],
          [
            "SCENARIO_MULTIHUNK_VERIFIED_FAILURE",
            "多块原子编辑跑通门禁后遭遇上游熔断",
            "TASK_MULTIHUNK_PASS_THEN_FAIL",
          ],
          [
            "SCENARIO_DIRTY_TREE_FAILURE",
            "测试通过后再改脏工作树遭遇熔断",
            "TASK_PASS_THEN_DIRTY_THEN_FAIL",
          ],
        ];
        for (const [marker, brief, prompt] of simpleDispatches) {
          if (lastUserText.includes(marker)) {
            if (toolResultCount === 0) {
              return sseTools([{ name: "dispatch_worker", args: { topicId, brief, prompt } }]);
            }
            return sseText("已派发任务。");
          }
        }

        if (lastUserText.includes("<desk-updates")) {
          if (verifK2WorkerId && lastUserText.includes(verifK2WorkerId)) {
            if (toolResultCount > 0) return sseText("已跟进验证失败回调。");
            const canRetry = verifK2Dispatches < 3 && lastUserText.includes('retryBudget="1"');
            if (canRetry) {
              verifK2Dispatches += 1;
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: verifK2TopicId,
                    workerSessionId: verifK2WorkerId,
                    brief: "修复验证失败",
                    prompt: "VERIF_K2_TASK",
                  },
                },
              ]);
            }
            if (lastUserText.includes('retryBudget="0"')) verifK2ExhaustedObserved = true;
            return sseText("验证重派预算已耗尽，停止重派并报告阻塞。");
          }

          const updatesSlice = lastUserText.slice(lastUserText.indexOf("<desk-updates"));
          if (updatesSlice.includes("多块编辑验证后中断主题")) {
            secretaryVerifiedFailureUpdateXml = updatesSlice;
            return sseText("已确认中断前工作树已通过门禁，免重派。");
          }
          if (updatesSlice.includes("脏工作树中断主题")) {
            secretaryDirtyFailureUpdateXml = updatesSlice;
            return sseText("已确认中断时工作树处于未验证脏态。");
          }
          if (updatesSlice.includes("已对末次编辑后的最终工作树补跑测试")) {
            secretaryPostEditUpdateXml = updatesSlice;
            return sseText("末次写后树哈希绑定验证已通过。");
          }
          if (updatesSlice.includes("calc.mjs") && updatesSlice.includes("验证结果：")) {
            secretaryUpdatesForAuto += 1;
            return sseText("修复已通过脚本验证。");
          }
          if (
            updatesSlice.includes("回调轮同会话硬锁主题") &&
            lastUserText.includes("未验证项：") &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const cbTopicId = /topicId="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
            const cbWorkerId = /workerSessionId="([^"]+)"/.exec(lastUserText)?.[1] ?? "";
            if (toolResultCount === 0) {
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: { topicId: cbTopicId, brief: "违规新建同事", prompt: "ILLEGAL_NEW_WORKER" },
                },
              ]);
            }
            if (toolResultCount === 1) {
              callbackRejectedResults.push(
                JSON.parse(readMsgText(toolResults.at(-1))) as Record<string, unknown>,
              );
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: cbTopicId,
                    workerSessionId: "worker-other-bogus",
                    brief: "违规改派其他同事",
                    prompt: "ILLEGAL_OTHER_WORKER",
                  },
                },
              ]);
            }
            if (toolResultCount === 2) {
              callbackRejectedResults.push(
                JSON.parse(readMsgText(toolResults.at(-1))) as Record<string, unknown>,
              );
              return sseTools([
                {
                  name: "dispatch_workflow",
                  args: {
                    topicId: cbTopicId,
                    presetId: "tdd-critic-loop",
                    prompt: "ILLEGAL_CALLBACK_WORKFLOW",
                    verifyCommand: "npm test",
                  },
                },
              ]);
            }
            if (toolResultCount === 3) {
              callbackRejectedResults.push(
                JSON.parse(readMsgText(toolResults.at(-1))) as Record<string, unknown>,
              );
              return sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: cbTopicId,
                    workerSessionId: cbWorkerId,
                    brief: "向原同事追发验证",
                    prompt: "TASK_CALLBACK_RUN_VERIFY_NOW",
                  },
                },
              ]);
            }
            return sseText("已向原会话追发验证指令。");
          }
          return sseText("后台回执已汇总。");
        }
        return sseText("收到。");
      }

      if (isSubagent && lastUserText.includes("SUBAGENT_CHECK_INHERITED_READS")) {
        subagentReceivedTaskPrompt = lastUserText;
        return sseText("子代理已直接利用继承读集完成核对，零重复读盘。");
      }

      if (lastUserText.includes("VERIF_K2_TASK")) {
        if (toolResultCount > 0) {
          return sseText("已修改并运行测试脚本，当前输出供审阅。");
        }
        return sseTools([
          {
            name: "write_project_file",
            args: {
              path: "verif-target.mjs",
              content: `export const run = ${verifK2Dispatches};\n`,
            },
          },
          { name: "run_project_script", args: { command: "node", args: ["check-fail.mjs"] } },
        ]);
      }

      if (lastUserText.includes("TASK_EDIT_WITHOUT_SCRIPT")) {
        if (toolResultCount === 0) {
          autoVerifyWorkerTurns += 1;
          return sseTools([
            {
              name: "edit_project_file",
              args: { path: "calc.mjs", oldText: "n + 1", newText: "n * 2" },
            },
          ]);
        }
        return sseText("已修改 calc.mjs 乘法逻辑。");
      }
      if (
        lastUserText.includes("[系统实证收口提示]") &&
        allText.includes("TASK_EDIT_WITHOUT_SCRIPT")
      ) {
        if (toolResultCount === 0) {
          autoVerifyWorkerTurns += 1;
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            { name: "run_project_script", args: { command: "node", args: ["calc.test.mjs"] } },
          ]);
        }
        return sseText("已补跑静态检查与 calc.test.mjs 验证通过。");
      }

      if (lastUserText.includes("TASK_WRITE_PROSE_MD")) {
        if (toolResultCount === 0) {
          proseOnlyWorkerTurns += 1;
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "NOTES.md", content: "# 设计纪要\n纯文本改动无需强制跑脚本。\n" },
            },
          ]);
        }
        return sseText("已写入 NOTES.md。");
      }

      if (lastUserText.includes("TASK_PASS_THEN_EDIT_STALE")) {
        if (toolResultCount === 0) {
          postEditStaleTurns += 1;
          return sseTools([
            { name: "run_project_script", args: { command: "node", args: ["math-tree.test.mjs"] } },
          ]);
        }
        if (toolResultCount === 1) {
          return sseTools([
            {
              name: "edit_project_file",
              args: { path: "math-tree.mjs", oldText: "n * 2", newText: "(n * 2) + 0" },
            },
          ]);
        }
        return sseText("测试已通过且顺手微调了表达式，全部完成！");
      }
      if (
        lastUserText.includes("[系统实证收口提示]") &&
        allText.includes("TASK_PASS_THEN_EDIT_STALE")
      ) {
        if (toolResultCount === 0) {
          postEditStaleTurns += 1;
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            { name: "run_project_script", args: { command: "node", args: ["math-tree.test.mjs"] } },
          ]);
        }
        return sseText("已对末次编辑后的最终工作树补跑测试通过。");
      }

      if (
        lastUserText.includes("TASK_SKIP_VERIFY_TWICE") ||
        (lastUserText.includes("[系统实证收口提示]") && allText.includes("TASK_SKIP_VERIFY_TWICE"))
      ) {
        if (lastUserText.includes("TASK_SKIP_VERIFY_TWICE") && toolResultCount === 0) {
          return sseTools([
            {
              name: "edit_project_file",
              args: { path: "calc.mjs", oldText: "n + 1", newText: "n * 2" },
            },
          ]);
        }
        return sseText("仅完成代码编辑，仍未执行脚本。");
      }
      if (lastUserText.includes("TASK_CALLBACK_RUN_VERIFY_NOW")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            { name: "run_project_script", args: { command: "node", args: ["calc.test.mjs"] } },
          ]);
        }
        return sseText("已在原会话完成最终脚本验证。");
      }

      if (lastUserText.includes("TASK_PARENT_READ_AND_SPAWN")) {
        if (toolResultCount === 0)
          return sseTools([{ name: "read_project_file", args: { path: "fresh.mjs" } }]);
        if (toolResultCount === 1)
          return sseTools([{ name: "read_project_file", args: { path: "stale.mjs" } }]);
        if (toolResultCount === 2)
          return sseTools([{ name: "read_project_file", args: { path: ".env.secret" } }]);
        if (toolResultCount === 3) {
          return sseTools([
            {
              name: "edit_project_file",
              args: {
                path: "stale.mjs",
                oldText: "before_parent_edit",
                newText: "after_parent_edit",
              },
            },
          ]);
        }
        if (toolResultCount === 4) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                agentType: "scout",
                brief: "只读核对模块导出",
                prompt: "SUBAGENT_CHECK_INHERITED_READS",
              },
            },
          ]);
        }
        return sseText("已派生 scout 子代理，等待汇流。");
      }

      if (lastUserText.includes("WF_LINEAR_VERIFY_NO_AUTOPROMOTE")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/feature.mjs", content: "export const migrated = () => 42;\n" },
            },
          ]);
        }
        if (toolResultCount === 1) {
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "test/feature.test.mjs",
                content: [
                  'import assert from "node:assert/strict";',
                  'import { migrated } from "../src/feature.mjs";',
                  "assert.equal(migrated(), 42);",
                ].join("\n"),
              },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["test/feature.test.mjs"] },
            },
          ]);
        }
        return sseText("单路迁移并测试通过。");
      }

      if (lastUserText.includes("WF_LINEAR_TASK_ONLY_RETAIN")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/unverified-draft.mjs", content: "export const draft = true;\n" },
            },
          ]);
        }
        return sseText("已完成隔离草稿修改。");
      }

      if (lastUserText.includes("TASK_MULTIHUNK_PASS_THEN_FAIL")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "edit_project_file",
              args: {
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
              },
            },
          ]);
        }
        if (toolResultCount === 1) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
          ]);
        }
        return sseTools([
          { name: "run_project_script", args: { command: "node", args: ["math-fail.test.mjs"] } },
        ]);
      }

      if (lastUserText.includes("TASK_PASS_THEN_DIRTY_THEN_FAIL")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["math-dirty.test.mjs"] },
            },
          ]);
        }
        return sseTools([
          {
            name: "edit_project_file",
            args: {
              path: "math-dirty.mjs",
              oldText: "export const val = () => 7;",
              newText: "export const val = () => 8;",
            },
          },
        ]);
      }

      return sseText("已完成子代理回执汇总。");
    };

    const workspaceHooks: WorkspaceToolHooks = {
      listProjectFiles: (_tid, wp) =>
        isBoundWorkspaceDir(wp)
          ? { ok: true, entries: listWorkspaceTree(wp) }
          : { ok: false, code: "workspace_not_bound" },
      readProjectFile: (_tid, wp, relPath, options) =>
        isBoundWorkspaceDir(wp)
          ? readWorkspaceFileRange(wp, relPath, options)
          : { ok: false, code: "workspace_not_bound" },
      writeProjectFile: (_tid, wp, relPath, content) =>
        isBoundWorkspaceDir(wp)
          ? writeWorkspaceFile(wp, relPath, content)
          : { ok: false, code: "workspace_not_bound" },
      editProjectFile: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? editWorkspaceFile(wp, input.path, input)
          : { ok: false, code: "workspace_not_bound" },
      grepProjectFiles: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? grepWorkspaceFiles(wp, input)
          : { ok: false, code: "workspace_not_bound" },
      findProjectFiles: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? findWorkspaceFiles(wp, input)
          : { ok: false, code: "workspace_not_bound" },
      runProjectScript: async (wp, input) => {
        const rootDir = input.executionRootDir ?? wp;
        if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
        const res = await runProjectScript({
          rootDir,
          command: input.command,
          ...(input.args ? { args: input.args } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.readonlyMounts ? { readonlyMounts: input.readonlyMounts } : {}),
          env,
        });
        const postExecTreeSha256 = computeManifestTreeSha256(scanWorkspaceManifest(rootDir));
        return { ...res, postExecTreeSha256 };
      },
    };

    const spawnHarness = () => {
      let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
      let engine!: ReturnType<typeof createSessionTurnEngine>;
      const driver = createAgentTurnDriver({
        env,
        capabilityRegistry: createTopicCapabilityRegistry(
          (tid) => fx.store.getTopicCapabilityPackIds(tid),
          TEST_TOOL_POLICY_VIEW,
        ),
        tools: TEST_DEFINED_TOOLS,
        workspaceHooks,
      });
      fx = createNarrowRuntimeContextFixture({
        driver,
        env,
        workspaceHooks,
        onDrainMailbox: (target) => engine.drainMailbox(target),
        onSpawnDelegatedTurn: (wid, task, owner, opts) =>
          engine.spawnDelegatedTurn(wid, task, owner, opts),
        onTurnSettled: async (threadId, status) => {
          const handled = await settleSubagentTurnOp(fx.ctx, threadId, status);
          if (!handled) {
            settleForkedCoworkerTurnOp(fx.ctx, threadId);
            await handleWorkerTurnSettledOp(fx.ctx, threadId, status);
          }
        },
      });
      fixtures.push(fx);
      engine = createSessionTurnEngine(fx.ctx);

      const waitForPredicate = async (predicate: () => boolean): Promise<void> => {
        if (predicate()) return;
        const ac = new AbortController();
        const cursor = fx.events.cursor();
        try {
          for await (const _evt of fx.events.follow(cursor, ac.signal)) {
            if (predicate()) {
              ac.abort();
              return;
            }
          }
        } finally {
          ac.abort();
        }
      };
      return { fx, engine, waitForPredicate };
    };

    await Promise.all([
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();

        // 1. Empirical Settlement Gate: code edit without script auto-runs 1 turn, prose (.md) does not
        const topicAuto = fx.ctx.createTopic({
          title: "实证收口验证主题",
          workspacePath: wsAuto,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicAuto.id,
          text: `SCENARIO_AUTO_VERIFY TOPIC_ID=${topicAuto.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicAuto.id).workers[0];
          return w?.workerState === "done" && secretaryUpdatesForAuto >= 1;
        });
        const settledAuto = fx.buildTopicView(topicAuto.id).workers[0];
        expect(autoVerifyWorkerTurns).toBe(2);
        expect(secretaryUpdatesForAuto).toBe(1);
        expect(settledAuto?.lastReceipt?.changedFiles).toContain("calc.mjs");
        expect(settledAuto?.lastReceipt?.verification).toContain("node calc.test.mjs: ok (exit 0)");
        expect(settledAuto?.lastReceipt?.unverified).toBeUndefined();
        expect(readFileSync(path.join(wsAuto, "calc.mjs"), "utf8")).toContain("n * 2");

        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicAuto.id,
          text: `SCENARIO_PROSE_ONLY TOPIC_ID=${topicAuto.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicAuto.id).workers[0];
          return (
            w?.workerState === "done" && Boolean(w.lastReceipt?.changedFiles?.includes("NOTES.md"))
          );
        });
        expect(proseOnlyWorkerTurns).toBe(1);
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        // 2. Tree-Hash Bound Post-Edit Verification
        const wsPostEdit = path.join(dir, "ws-post-edit");
        mkdirSync(wsPostEdit, { recursive: true });
        writeDirectNodeGateFixtures(wsPostEdit, "math-tree.mjs");
        writeFileSync(
          path.join(wsPostEdit, "math-tree.mjs"),
          "export const double = (n) => n * 2;\n",
          "utf8",
        );
        writeFileSync(
          path.join(wsPostEdit, "math-tree.test.mjs"),
          [
            'import assert from "node:assert/strict";',
            'import { double } from "./math-tree.mjs";',
            "assert.equal(double(4), 8);",
          ].join("\n"),
          "utf8",
        );
        const topicPostEdit = fx.ctx.createTopic({
          title: "写后树哈希绑定复验主题",
          workspacePath: wsPostEdit,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicPostEdit.id,
          text: `SCENARIO_EDIT_AFTER_VERIFY TOPIC_ID=${topicPostEdit.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicPostEdit.id).workers[0];
          return w?.workerState === "done" && secretaryPostEditUpdateXml.length > 0;
        });
        const settledPostEdit = fx.buildTopicView(topicPostEdit.id).workers[0];
        expect(postEditStaleTurns).toBe(2);
        expect(settledPostEdit?.lastReceipt?.verificationStatus).toBe("passed");
        expect(settledPostEdit?.lastReceipt?.treeVerified).toBe(true);
        expect(settledPostEdit?.lastReceipt?.verifiedTreeSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(settledPostEdit?.lastReceipt?.unverified).toBeUndefined();
        expect(secretaryPostEditUpdateXml).toContain('verificationStatus="passed"');
        expect(secretaryPostEditUpdateXml).toContain('treeVerified="true"');
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        // 3. Callback-turn same-session retry hard lock
        const topicCb = fx.ctx.createTopic({
          title: "回调轮同会话硬锁主题",
          workspacePath: wsCallback,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicCb.id,
          text: `SCENARIO_CALLBACK_LOCK TOPIC_ID=${topicCb.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicCb.id).workers[0];
          return (
            w?.workerState === "done" &&
            Boolean(w.lastReceipt?.verification?.includes("node calc.test.mjs: ok (exit 0)"))
          );
        });
        expect(fx.buildTopicView(topicCb.id).workers).toHaveLength(1);
        expect(callbackRejectedResults).toHaveLength(3);
        for (const rejected of callbackRejectedResults) {
          expect(rejected).toMatchObject({ accepted: false, code: "callback_target_locked" });
        }
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        // 4. Mid-turn spawn_subagent CAS Read-Set Seeding + stale/sensitive skip
        const topicSeed = fx.ctx.createTopic({
          title: "子代理读集直传验证主题",
          workspacePath: wsSeed,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicSeed.id,
          text: `SCENARIO_SUBAGENT_SEED TOPIC_ID=${topicSeed.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicSeed.id).workers[0];
          return w?.workerState === "done" && subagentReceivedTaskPrompt.length > 0;
        });
        expect(
          subagentReceivedTaskPrompt.includes("&lt;inherited-file-reads") ||
            subagentReceivedTaskPrompt.includes("<inherited-file-reads"),
        ).toBe(true);
        expect(subagentReceivedTaskPrompt).toContain("fresh_cas_slice_v1");
        expect(subagentReceivedTaskPrompt).not.toContain("before_parent_edit");
        expect(subagentReceivedTaskPrompt).not.toContain("after_parent_edit");
        expect(subagentReceivedTaskPrompt).not.toContain("never_seed_me");
      })(),
      (async () => {
        const { fx, waitForPredicate } = spawnHarness();
        // 5. Single-path workflow: terminal verify_gate auto-promotes WAL checkpoint & task-only retains snapshot
        const topicWf = fx.ctx.createTopic({
          title: "单路工作流不丢成果主题",
          workspacePath: wsLinearWf,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        const wfVerifyRes = dispatchWorkflowOp(fx.ctx, {
          topicId: topicWf.id,
          blueprint: {
            id: "linear-verify-promote",
            title: "单路验证自动落盘",
            entryNodeId: "impl",
            autoPromoteOnVerify: false,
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
                gate: {
                  kind: "script_exit_zero",
                  command: "node",
                  args: ["test/feature.test.mjs"],
                },
                onFail: "escalate",
              },
            ],
            edges: [{ kind: "next", edgeId: "e1", fromNodeId: "impl", toNodeId: "verify" }],
          },
        });
        expect(wfVerifyRes.status).toBe(200);
        if (wfVerifyRes.status !== 200) return;
        const wfVerifyId = wfVerifyRes.data.workflowRun.id;
        await waitForPredicate(() => {
          const list = listWorkflowsOp(fx.ctx, topicWf.id);
          if (list.status !== 200) return false;
          const run = list.data.workflowRuns.find((r) => r.id === wfVerifyId);
          return run?.status === "completed";
        });
        const listVerifyAfter = listWorkflowsOp(fx.ctx, topicWf.id);
        if (listVerifyAfter.status === 200) {
          const settledWf = listVerifyAfter.data.workflowRuns.find((r) => r.id === wfVerifyId);
          expect(settledWf?.mergedCheckpointId).toBeTruthy();
        }
        expect(readFileSync(path.join(wsLinearWf, "src", "feature.mjs"), "utf8")).toContain(
          "migrated",
        );

        const wfRetainRes = dispatchWorkflowOp(fx.ctx, {
          topicId: topicWf.id,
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
        expect(wfRetainRes.status).toBe(200);
        if (wfRetainRes.status !== 200) return;
        const wfRetainId = wfRetainRes.data.workflowRun.id;
        await waitForPredicate(() => {
          const list = listWorkflowsOp(fx.ctx, topicWf.id);
          if (list.status !== 200) return false;
          const run = list.data.workflowRuns.find((r) => r.id === wfRetainId);
          return run?.status === "waiting_human";
        });
        const manualPromo = promoteWorkflowBranchOp(fx.ctx, {
          workflowRunId: wfRetainId,
          branchKey: "main",
        });
        expect(manualPromo.status).toBe(200);
        if (manualPromo.status === 200) expect(manualPromo.data.checkpointId).toBeTruthy();
        expect(
          readFileSync(path.join(wsLinearWf, "src", "unverified-draft.mjs"), "utf8"),
        ).toContain("draft = true");
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        // 6A. Multi-hunk CRLF edit + passing verification followed by mid-turn HTTP 400 preserves treeVerified:true
        const wsVerifiedFail = path.join(dir, "ws-verified-fail");
        mkdirSync(wsVerifiedFail, { recursive: true });
        writeDirectNodeGateFixtures(wsVerifiedFail, "math-fail.mjs");
        writeFileSync(
          path.join(wsVerifiedFail, "math-fail.mjs"),
          "export const add = (a, b) => a - b;   \r\nexport const mul = (a, b) => a + b;\t\r\n",
          "utf8",
        );
        writeFileSync(
          path.join(wsVerifiedFail, "math-fail.test.mjs"),
          [
            'import assert from "node:assert/strict";',
            'import { add, mul } from "./math-fail.mjs";',
            "assert.equal(add(2, 3), 5); assert.equal(mul(2, 3), 6);",
          ].join("\n"),
          "utf8",
        );
        const topicVf = fx.ctx.createTopic({
          title: "多块编辑验证后中断主题",
          workspacePath: wsVerifiedFail,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicVf.id,
          text: `SCENARIO_MULTIHUNK_VERIFIED_FAILURE TOPIC_ID=${topicVf.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicVf.id).workers[0];
          return w?.workerState === "stalled" && secretaryVerifiedFailureUpdateXml.length > 0;
        });
        const settledVf = fx.buildTopicView(topicVf.id).workers[0];
        expect(settledVf?.lastReceipt?.status).toBe("error");
        expect(settledVf?.lastReceipt?.verificationStatus).toBe("passed");
        expect(settledVf?.lastReceipt?.treeVerified).toBe(true);
        expect(settledVf?.lastReceipt?.verifiedTreeSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(secretaryVerifiedFailureUpdateXml).toContain('verificationStatus="passed"');
        expect(secretaryVerifiedFailureUpdateXml).toContain('treeVerified="true"');
        expect(secretaryVerifiedFailureUpdateXml).toContain(
          `verifiedTreeSha256="${settledVf?.lastReceipt?.verifiedTreeSha256 ?? ""}"`,
        );
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        // 6B. Post-test dirty edit followed by HTTP 400 marks treeVerified:false & verificationStatus:"unverified"
        const wsDirtyFail = path.join(dir, "ws-dirty-fail");
        mkdirSync(wsDirtyFail, { recursive: true });
        writeFileSync(
          path.join(wsDirtyFail, "package.json"),
          JSON.stringify({ name: "df-pkg", type: "module", scripts: { test: "node --test" } }),
          "utf8",
        );
        writeFileSync(
          path.join(wsDirtyFail, "math-dirty.mjs"),
          "export const val = () => 7;\n",
          "utf8",
        );
        writeFileSync(
          path.join(wsDirtyFail, "math-dirty.test.mjs"),
          [
            'import assert from "node:assert/strict";',
            'import { val } from "./math-dirty.mjs";',
            "assert.equal(val(), 7);",
          ].join("\n"),
          "utf8",
        );
        const topicDf = fx.ctx.createTopic({
          title: "脏工作树中断主题",
          workspacePath: wsDirtyFail,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicDf.id,
          text: `SCENARIO_DIRTY_TREE_FAILURE TOPIC_ID=${topicDf.id}`,
        });
        await waitForPredicate(() => {
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.buildTopicView(topicDf.id).workers[0];
          return w?.workerState === "stalled" && secretaryDirtyFailureUpdateXml.length > 0;
        });
        const settledDf = fx.buildTopicView(topicDf.id).workers[0];
        expect(settledDf?.lastReceipt?.status).toBe("error");
        expect(settledDf?.lastReceipt?.verificationStatus).toBe("unverified");
        expect(settledDf?.lastReceipt?.treeVerified).toBe(false);
        expect(settledDf?.lastReceipt?.verifiedTreeSha256).toBeUndefined();
        expect(secretaryDirtyFailureUpdateXml).toContain('verificationStatus="unverified"');
        expect(secretaryDirtyFailureUpdateXml).toContain('treeVerified="false"');
        expect(secretaryDirtyFailureUpdateXml).not.toContain("verifiedTreeSha256=");
      })(),
      (async () => {
        const { fx, engine, waitForPredicate } = spawnHarness();
        // 7 (#14): DESK_VERIFICATION_RETRY_BUDGET=2 -> 1 initial + 2 retries = 3 dispatches, terminates stalled + verification_failed
        const topicK2 = fx.ctx.createTopic({
          title: "验证失败重试上限主题",
          workspacePath: wsK2,
          autoDispatch: true,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
        });
        verifK2TopicId = topicK2.id;
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          topicId: topicK2.id,
          text: "DISPATCH_FAIL_VERIF",
        });
        await waitForPredicate(() => {
          if (!verifK2WorkerId || !verifK2ExhaustedObserved) return false;
          if (fx.store.getActiveRunId("secretary") !== null) return false;
          const w = fx.store.getWorkerSession(verifK2WorkerId);
          return Boolean(w && w.workerState !== "running");
        });
        const verifSettled = verifK2WorkerId ? fx.store.getWorkerSession(verifK2WorkerId) : null;
        expect(verifSettled?.workerState).toBe("stalled");
        expect(verifSettled?.lastReceipt?.status).toBe("error");
        expect(verifSettled?.lastReceipt?.verificationStatus).toBe("failed");
        expect(verifSettled?.lastReceipt?.blocker).toBe("verification_failed");
        expect(Boolean(verifSettled?.lastReceipt?.unverified)).toBe(true);
        expect(verifK2Dispatches).toBe(3);
      })(),
    ]);
  });
});

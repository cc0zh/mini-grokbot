import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { createAgentTurnDriver } from "../http/agent-turn-driver.js";
import { askTool } from "../tools/ask.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { dispatchWorkerTool } from "../tools/dispatch-worker.js";
import { inspectReceiptTool } from "../tools/inspect-receipt.js";
import { runProjectScript } from "../tools/project-exec.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { replyWorkerAskTool } from "../tools/reply-worker-ask.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { sessionActivityTool } from "../tools/session-activity.js";
import { sessionReadTool } from "../tools/session-read.js";
import { sessionStatsTool } from "../tools/session-stats.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../workspace/workspace-fs.js";
import type { WorkspaceToolHooks } from "../workspace/workspace-port.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../workspace/workspace-query.js";
import { resolveAttentionItemOp } from "./attention-resolution.js";
import { isNoticeTargetClaimable } from "./control-role-spec.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { dismissCoworkerOp, stopWorkerOp } from "./worker-lifecycle.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkerTool,
  sessionStatsTool,
  sessionActivityTool,
  sessionReadTool,
  inspectReceiptTool,
  replyWorkerAskTool,
  readProjectFileTool,
  runProjectScriptTool,
  askTool,
]);

interface WireMsg {
  readonly role?: string;
  readonly content?: unknown;
}

interface WireReq {
  readonly tools?: ReadonlyArray<{ type?: string; name?: string; function?: { name?: string } }>;
  readonly messages?: readonly WireMsg[];
}

function readMessageContent(msg: WireMsg | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) =>
        typeof part === "object" && part && "text" in part
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

function makeSseChunksResponse(
  chunks: ReadonlyArray<{
    readonly delta: Record<string, unknown>;
    readonly finishReason?: string | null;
  }>,
): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const body = `${chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-receipt-relay-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason ?? null }],
        })}\n\n`,
    )
    .join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function sseText(text: string): Response {
  return makeSseChunksResponse([
    { delta: { role: "assistant" } },
    { delta: { content: text } },
    { delta: {}, finishReason: "stop" },
  ]);
}

function sseToolCall(name: string, argsObj: Record<string, unknown>): Response {
  return makeSseChunksResponse([
    { delta: { role: "assistant" } },
    {
      delta: {
        tool_calls: [
          {
            index: 0,
            id: `call_${randomUUID().slice(0, 8)}`,
            type: "function",
            function: { name, arguments: JSON.stringify(argsObj) },
          },
        ],
      },
    },
    { delta: {}, finishReason: "tool_calls" },
  ]);
}

describe("receipt-and-ask-ops >64KB spill replay, <stale-reads>, Secretary ask relay, stop_worker anti-resurrection, A1/A4 regressions & recommended_index plumbing", () => {
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies >64KB spill + CAS inspect without re-run, external <stale-reads>, Secretary inspect+reply_worker_ask, stop_worker anti-resurrection, A1 non-blocking READY_FOR_REVIEW, A4 post-settle NEED_DECISION + instant resolve, recommended_index bounds/inherit/override/clear, and interrupted ask auto-cancel", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mgb-receipt-ask-ops-"));
    tempDirs.push(dir);
    const workspaceDir = path.join(dir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });

    writeFileSync(
      path.join(workspaceDir, "emit-log.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(".runs.log", "run\\n");',
        "for (let i = 1; i <= 2100; i += 1) {",
        '  if (i === 1050) console.log("LINE 1050 FATAL ERR_QUORUM_7742 quorum lost");',
        '  else console.log("LINE " + i + " info heartbeat payload=" + "x".repeat(24));',
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(path.join(workspaceDir, "app.txt"), "version=1\nport=8080\n", "utf8");
    writeFileSync(
      path.join(workspaceDir, "fail-build.mjs"),
      'console.error("FATAL: ERR_PORT_CONFLICT_8080 address already in use"); process.exit(1);\n',
      "utf8",
    );
    writeFileSync(
      path.join(workspaceDir, "ok-build.mjs"),
      'console.log("BUILD_OK listening on port 9090");\n',
      "utf8",
    );

    let a4AskStreamingResolve!: () => void;
    const a4AskStreaming = new Promise<void>((r) => {
      a4AskStreamingResolve = r;
    });
    let releaseA4FinishStream!: () => void;
    const a4FinishStreamGate = new Promise<void>((r) => {
      releaseA4FinishStream = r;
    });

    const state = {
      topicId: "",
      a1TopicId: "",
      a4TopicId: "",
      observedReceiptReplay: false,
      observedStaleNotice: false,
      observedSecretaryInspect: false,
      lateReplyResult: null as Record<string, unknown> | null,
      secretaryStep: 0,
      askWorkerId: "",
      stoppedWorkerId: "",
      stoppedAskId: "",
      a1WorkerId: "",
      a1ReplyResult: null as Record<string, unknown> | null,
      a4WorkerId: "",
      a4StopSent: false,
      rec7InheritWorkerId: "",
      rec7OverrideWorkerId: "",
      rec7ClearWorkerId: "",
      rec7WorkerUpdateSeen: false,
      rec7SessionReadBeforeEscalate: null as Record<string, unknown> | null,
      rec7InheritEscalateResult: null as Record<string, unknown> | null,
      rec7WorkerStep: 0,
      rec7InvalidWorkerResults: [] as Array<Record<string, unknown>>,
      rec7InvalidEscalateResult: null as Record<string, unknown> | null,
      rec7OverrideEscalateResult: null as Record<string, unknown> | null,
      rec7ClearEscalateResult: null as Record<string, unknown> | null,
    };

    const host = "receipt-ask-ops-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "fixture-receipt-relay-key",
      OPENAI_MODEL: "fixture-receipt-relay-model",
      DESK_WORKSPACES_DIR: path.join(dir, "managed"),
      DESK_GLOBAL_MEMORY_DIR: path.join(dir, "global-memory"),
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
      const toolNames = new Set(
        (body.tools ?? []).map((t) => (t.type === "function" ? (t.function?.name ?? "") : "")),
      );
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const rawUser = readMessageContent([...msgs].reverse().find((m) => m.role === "user"));
      const histEnd = rawUser.lastIndexOf("</history>");
      const lastUserText =
        histEnd >= 0 ? rawUser.slice(histEnd + "</history>".length).trim() : rawUser;

      if (toolNames.has("reply_worker_ask")) {
        const updatesStart = lastUserText.indexOf("<desk-updates");
        const updatesBlock = updatesStart >= 0 ? lastUserText.slice(updatesStart) : "";

        if (lastUserText.includes("A1 启动任务")) {
          if (lastMsg?.role === "tool") {
            const out = JSON.parse(readMessageContent(lastMsg)) as { workerSessionId: string };
            state.a1WorkerId = out.workerSessionId;
            return sseText("已派发 A1 首次交付。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.a1TopicId,
            brief: "A1 首次交付",
            prompt: "A1 生成初稿",
          });
        }
        if (lastUserText.includes("A1 第二轮求助")) {
          if (lastMsg?.role === "tool") return sseText("已派发 A1 第二轮。");
          return sseToolCall("dispatch_worker", {
            topicId: state.a1TopicId,
            workerSessionId: state.a1WorkerId,
            brief: "A1 二轮确认",
            prompt: "A1 触发技术提问",
          });
        }
        if (lastUserText.includes("REC7_DISPATCH_INHERIT")) {
          if (lastMsg?.role === "tool") {
            state.rec7InheritWorkerId = (
              JSON.parse(readMessageContent(lastMsg)) as { workerSessionId: string }
            ).workerSessionId;
            return sseText("已派发 REC7_INHERIT。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.topicId,
            brief: "推荐继承测试",
            prompt: "REC7_WORKER_INHERIT",
          });
        }
        if (lastUserText.includes("REC7_DISPATCH_OVERRIDE")) {
          if (lastMsg?.role === "tool") {
            state.rec7OverrideWorkerId = (
              JSON.parse(readMessageContent(lastMsg)) as { workerSessionId: string }
            ).workerSessionId;
            return sseText("已派发 REC7_OVERRIDE。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.topicId,
            brief: "推荐覆写测试",
            prompt: "REC7_WORKER_OVERRIDE",
          });
        }
        if (lastUserText.includes("REC7_DISPATCH_CLEAR")) {
          if (lastMsg?.role === "tool") {
            state.rec7ClearWorkerId = (
              JSON.parse(readMessageContent(lastMsg)) as { workerSessionId: string }
            ).workerSessionId;
            return sseText("已派发 REC7_CLEAR。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.topicId,
            brief: "推荐清空测试",
            prompt: "REC7_WORKER_CLEAR",
          });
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
            const parsed = JSON.parse(readMessageContent(lastMsg)) as Record<string, unknown>;
            if (!state.rec7SessionReadBeforeEscalate) {
              state.rec7SessionReadBeforeEscalate = parsed;
              return sseToolCall("reply_worker_ask", {
                workerSessionId: state.rec7InheritWorkerId,
                action: "escalate_to_human",
              });
            }
            state.rec7InheritEscalateResult = parsed;
            return sseText("已继承同事推荐并升级人类审批。");
          }
          return sseToolCall("session_read", { threadId: state.rec7InheritWorkerId });
        }
        if (
          updatesBlock.includes("worker_ask") &&
          state.rec7OverrideWorkerId &&
          updatesBlock.includes(state.rec7OverrideWorkerId)
        ) {
          if (lastMsg?.role === "tool") {
            const parsed = JSON.parse(readMessageContent(lastMsg)) as Record<string, unknown>;
            if (!state.rec7InvalidEscalateResult) {
              state.rec7InvalidEscalateResult = parsed;
              return sseToolCall("reply_worker_ask", {
                workerSessionId: state.rec7OverrideWorkerId,
                action: "escalate_to_human",
                recommended_index: 1,
              });
            }
            state.rec7OverrideEscalateResult = parsed;
            return sseText("已拒绝越界下标并覆写推荐项。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.rec7OverrideWorkerId,
            action: "escalate_to_human",
            recommended_index: 2,
          });
        }
        if (
          updatesBlock.includes("worker_ask") &&
          state.rec7ClearWorkerId &&
          updatesBlock.includes(state.rec7ClearWorkerId)
        ) {
          if (lastMsg?.role === "tool") {
            state.rec7ClearEscalateResult = JSON.parse(readMessageContent(lastMsg)) as Record<
              string,
              unknown
            >;
            return sseText("已清空主观取舍推荐项并升级。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.rec7ClearWorkerId,
            action: "escalate_to_human",
            recommended_index: -1,
          });
        }
        if (lastUserText.includes("A4 触发人工拍板")) {
          if (lastMsg?.role === "tool") {
            const out = JSON.parse(readMessageContent(lastMsg)) as { workerSessionId: string };
            state.a4WorkerId = out.workerSessionId;
            return sseText("已派发 A4 商务拍板。");
          }
          return sseToolCall("dispatch_worker", {
            topicId: state.a4TopicId,
            brief: "A4 商务拍板",
            prompt: "A4 需要人工拍板",
          });
        }
        if (
          lastUserText.includes("<desk-updates") &&
          lastUserText.includes("worker_ask") &&
          state.a1WorkerId &&
          lastUserText.includes(state.a1WorkerId)
        ) {
          if (lastMsg?.role === "tool") {
            state.a1ReplyResult = JSON.parse(readMessageContent(lastMsg)) as Record<
              string,
              unknown
            >;
            return sseText("已直接代答 A1 技术提问。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.a1WorkerId,
            action: "answer",
            answer: "A1 使用端口 7070",
          });
        }
        if (lastUserText.includes("执行迟到回复测试")) {
          if (lastMsg?.role === "tool") {
            state.lateReplyResult = JSON.parse(readMessageContent(lastMsg)) as Record<
              string,
              unknown
            >;
            return sseText("已尝试回复已停止专员。");
          }
          return sseToolCall("reply_worker_ask", {
            workerSessionId: state.stoppedWorkerId,
            ...(state.stoppedAskId ? { askId: state.stoppedAskId } : {}),
            action: "answer",
            answer: "迟到的回复不应复活专员",
          });
        }
        if (lastUserText.includes("<desk-updates") && lastUserText.includes("worker_ask")) {
          if (state.secretaryStep === 0) {
            state.secretaryStep = 1;
            return sseToolCall("session_stats", { threadId: state.askWorkerId });
          }
          if (state.secretaryStep === 1) {
            state.secretaryStep = 2;
            return sseToolCall("session_activity", { threadId: state.askWorkerId, limit: 10 });
          }
          if (state.secretaryStep === 2) {
            state.secretaryStep = 3;
            const activity = JSON.parse(readMessageContent(lastMsg)) as {
              items?: ReadonlyArray<{ ok?: boolean; receipt_id?: string }>;
            };
            const failed = (activity.items ?? []).find((item) => item.ok === false);
            expect(failed?.receipt_id).toBeTruthy();
            return sseToolCall("inspect_receipt", {
              receipt_id: failed?.receipt_id ?? "",
              tail_lines: 20,
            });
          }
          if (state.secretaryStep === 3) {
            state.secretaryStep = 4;
            const inspected = JSON.parse(readMessageContent(lastMsg)) as { content?: string };
            if (String(inspected.content ?? "").includes("ERR_PORT_CONFLICT_8080")) {
              state.observedSecretaryInspect = true;
            }
            return sseToolCall("reply_worker_ask", {
              workerSessionId: state.askWorkerId,
              action: "answer",
              answer: "改用端口 9090 并重试",
            });
          }
          return sseText("已巡检报错存根并回复解封执行助手。");
        }
        return sseText("收到更新。");
      }

      // Worker turns
      if (lastUserText.includes("提问后模型中断")) {
        if (lastMsg?.role === "tool") {
          return makeSseChunksResponse([
            { delta: { role: "assistant" } },
            { delta: {}, finishReason: "content_filter" },
          ]);
        }
        return sseToolCall("ask", { question: "未结算的问题" });
      }

      if (lastUserText.includes("采集长日志")) {
        if (lastMsg?.role === "tool") return sseText("已完成长日志采集。");
        return sseToolCall("run_project_script", { command: "node", args: ["emit-log.mjs"] });
      }

      if (lastUserText.includes("第 1050 行错误码")) {
        const allToolTexts = msgs.filter((m) => m.role === "tool").map(readMessageContent);
        const bounded = allToolTexts.find((t) => t.includes(".mgb-tmp/tool-outputs/"));
        if (bounded && !bounded.includes("[receipt #r_")) {
          state.observedReceiptReplay = true;
        }
        if (lastMsg?.role === "tool" && readMessageContent(lastMsg).includes("ERR_QUORUM_7742")) {
          return sseText("第 1050 行错误码是 ERR_QUORUM_7742。");
        }
        const match = /(\.mgb-tmp\/tool-outputs\/[^\s"\\]+)/.exec(bounded ?? "");
        expect(match?.[1]).toBeTruthy();
        return sseToolCall("read_project_file", {
          path: match?.[1] ?? "",
          offset: 1045,
          limit: 15,
        });
      }

      if (lastUserText.includes("读取配置文件")) {
        if (lastMsg?.role === "tool") return sseText("已读取 app.txt。");
        return sseToolCall("read_project_file", { path: "app.txt" });
      }

      if (lastUserText.includes("确认文件变化")) {
        if (lastUserText.includes("<stale-reads>") && lastUserText.includes("app.txt")) {
          state.observedStaleNotice = true;
        }
        return sseText("已感知文件变更。");
      }

      if (lastUserText.includes("改用端口 9090")) {
        if (lastMsg?.role === "tool") return sseText("已按秘书方案切换至端口 9090 并完成修复。");
        return sseToolCall("run_project_script", {
          command: "node",
          args: ["ok-build.mjs", "--port=9090"],
        });
      }

      if (lastUserText.includes("执行失败构建并求助")) {
        if (lastMsg?.role === "tool") {
          if (readMessageContent(lastMsg).includes('"accepted":true')) {
            return sseText("已发起求助，等待排障回复。");
          }
          return sseToolCall("ask", { question: "构建报端口冲突，请协助排障" });
        }
        return sseToolCall("run_project_script", { command: "node", args: ["fail-build.mjs"] });
      }

      if (lastUserText.includes("等待停止测试")) {
        if (lastMsg?.role === "tool") return sseText("已提交提问，等待确认。");
        return sseToolCall("ask", { question: "需要确认部署目标环境" });
      }

      if (lastUserText.includes("A1 生成初稿")) return sseText("A1 初稿已完成交付。");
      if (lastUserText.includes("A1 触发技术提问")) {
        if (lastMsg?.role === "tool") return sseText("已发起 A1 技术求助。");
        return sseToolCall("ask", { question: "A1 技术参数选哪个端口？", must_ask_human: false });
      }
      if (lastUserText.includes("A1 使用端口 7070"))
        return sseText("A1 已按端口 7070 完成第二轮交付。");

      if (lastUserText.includes("A4 需要人工拍板")) {
        if (lastMsg?.role === "tool") {
          const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    id,
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "fixture-receipt-relay-model",
                    choices: [
                      {
                        index: 0,
                        delta: { role: "assistant", content: "正在汇总请示问题..." },
                        finish_reason: null,
                      },
                    ],
                  })}\n\n`,
                ),
              );
              a4AskStreamingResolve();
              await a4FinishStreamGate;
              state.a4StopSent = true;
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    id,
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "fixture-receipt-relay-model",
                    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  })}\n\ndata: [DONE]\n\n`,
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return sseToolCall("ask", {
          question: "A4 商务方案请拍板",
          options: ["方案 A", "方案 B"],
          must_ask_human: true,
        });
      }

      if (lastUserText.includes("采纳方案 A")) return sseText("A4 已按方案 A 落盘。");

      if (lastUserText.includes("REC7_DIRECT_HUMAN")) {
        if (lastMsg?.role === "tool") return sseText("已完成直连人类推荐请示。");
        return sseToolCall("ask", {
          question: "选哪种迁移策略？",
          options: ["激进切换", "灰度双写"],
          recommended_index: 1,
          must_ask_human: true,
        });
      }

      if (lastUserText.includes("REC7_WORKER_INHERIT")) {
        if (lastMsg?.role === "tool") return sseText("已通过秘书中继提交继承推荐提问。");
        return sseToolCall("ask", {
          question: "依赖升级方案选哪个？",
          options: ["保守方案", "激进方案"],
          recommended_index: 0,
          must_ask_human: false,
        });
      }

      if (lastUserText.includes("REC7_WORKER_OVERRIDE")) {
        if (lastMsg?.role === "tool") {
          const parsed = JSON.parse(readMessageContent(lastMsg)) as Record<string, unknown>;
          if (state.rec7WorkerStep === 1) {
            state.rec7InvalidWorkerResults.push(parsed);
            state.rec7WorkerStep = 2;
            return sseToolCall("ask", {
              question: "两选项越界测试",
              options: ["选项 0", "选项 1"],
              recommended_index: 2,
              must_ask_human: false,
            });
          }
          if (state.rec7WorkerStep === 2) {
            state.rec7InvalidWorkerResults.push(parsed);
            state.rec7WorkerStep = 3;
            return sseToolCall("ask", {
              question: "正式二选一请审批",
              options: ["选项 0", "选项 1"],
              recommended_index: 0,
              must_ask_human: false,
            });
          }
          return sseText("已发送有效覆写测试提问。");
        }
        state.rec7WorkerStep = 1;
        return sseToolCall("ask", {
          question: "无选项越界测试",
          recommended_index: 0,
          must_ask_human: false,
        });
      }

      if (lastUserText.includes("REC7_WORKER_CLEAR")) {
        if (lastMsg?.role === "tool") return sseText("已发起主观取舍请示。");
        return sseToolCall("ask", {
          question: "主观风格怎么选？",
          options: ["旧方案", "新方案"],
          recommended_index: 0,
          must_ask_human: false,
        });
      }

      return sseText("默认完成。");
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
          env,
        });
        const postExecTreeSha256 = computeManifestTreeSha256(scanWorkspaceManifest(rootDir));
        return { ...res, postExecTreeSha256 };
      },
    };

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => fx.store.getTopicCapabilityPackIds(tid),
        policyView,
      ),
      tools,
      workspaceHooks,
    });
    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      workspaceHooks,
      onDrainMailbox: (t) => engine.drainMailbox(t),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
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

    const topic = fx.ctx.createTopic({
      title: "存根与求助回归",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: workspaceDir,
    });
    state.topicId = topic.id;
    const topicA1 = fx.ctx.createTopic({
      title: "A1 死锁回归",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: workspaceDir,
    });
    state.a1TopicId = topicA1.id;
    const topicA4 = fx.ctx.createTopic({
      title: "A4 竞态回归",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: workspaceDir,
    });
    state.a4TopicId = topicA4.id;

    const sendWorkerAndWait = async (
      workerId: string,
      text: string,
      expectedAssistantCount: number,
    ) => {
      expect(
        (await engine.sendMessage(workerId, { submissionId: randomUUID(), text })).status,
      ).toBe(200);
      await waitForPredicate(() => {
        const w = fx.store.getWorkerSession(workerId);
        const assistants = fx.store.listMessages(workerId).filter((m) => m.author === "assistant");
        return w?.workerState !== "running" && assistants.length >= expectedAssistantCount;
      });
      return fx.store
        .listMessages(workerId)
        .filter((m) => m.author === "assistant")
        .at(-1);
    };

    // 1. Write-time >64KB spill + verbatim Turn N+1 replay + read_project_file(offset,limit) + CAS inspect without re-run
    const w1 = fx.store.createWorkerSession({ topicId: topic.id, name: "日志专员" });
    const a1 = await sendWorkerAndWait(w1.id, "请采集长日志", 1);
    expect(a1?.text).toBe("已完成长日志采集。");

    const a2 = await sendWorkerAndWait(w1.id, "第 1050 行错误码是什么？", 2);
    expect(state.observedReceiptReplay).toBe(true);
    expect(a2?.text).toContain("ERR_QUORUM_7742");
    expect(
      readFileSync(path.join(workspaceDir, ".runs.log"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
    const w1Receipts = fx.store.receipts.listReplayReceipts(w1.id);
    const inspectedScript = fx.store.receipts.inspect(
      { receiptId: w1Receipts[0]?.receiptId ?? "", grep: "mgb-tmp/tool-outputs" },
      workspaceDir,
    );
    expect(inspectedScript.ok).toBe(true);
    if (inspectedScript.ok) expect(inspectedScript.content).toContain(".mgb-tmp/tool-outputs/");
    const inspectedRead = fx.store.receipts.inspect(
      { receiptId: w1Receipts[1]?.receiptId ?? "", grep: "ERR_QUORUM_7742" },
      workspaceDir,
    );
    expect(inspectedRead.ok).toBe(true);
    if (inspectedRead.ok) expect(inspectedRead.content).toContain("ERR_QUORUM_7742");

    // 2. <stale-reads> tail notice on external file modification
    await sendWorkerAndWait(w1.id, "读取配置文件 app.txt", 3);
    writeFileSync(path.join(workspaceDir, "app.txt"), "version=2\nport=9090\n", "utf8");
    await sendWorkerAndWait(w1.id, "确认文件变化", 4);
    expect(state.observedStaleNotice).toBe(true);

    // 3. Worker ask -> Secretary session_stats / session_activity / inspect_receipt -> reply_worker_ask -> unblocked
    const w2 = fx.store.createWorkerSession({ topicId: topic.id, name: "构建专员" });
    state.askWorkerId = w2.id;
    expect(
      (await engine.sendMessage(w2.id, { submissionId: randomUUID(), text: "执行失败构建并求助" }))
        .status,
    ).toBe(200);
    await waitForPredicate(() => {
      const worker = fx.store.getWorkerSession(w2.id);
      const msgs = fx.store.listMessages(w2.id);
      return (
        worker?.workerState === "done" &&
        fx.store.getActiveRunId("secretary") === null &&
        msgs.some((m) => m.author === "assistant" && m.text.includes("端口 9090"))
      );
    });
    expect(state.observedSecretaryInspect).toBe(true);

    // 4. Anti-resurrection: stopWorkerOp cancels pending relay & rejects late reply_worker_ask
    const w3 = fx.store.createWorkerSession({ topicId: topic.id, name: "部署专员" });
    state.stoppedWorkerId = w3.id;
    expect(
      (await engine.sendMessage(w3.id, { submissionId: randomUUID(), text: "等待停止测试" }))
        .status,
    ).toBe(200);
    await waitForPredicate(() => {
      const worker = fx.store.getWorkerSession(w3.id);
      if (worker?.workerState === "running") return false;
      return fx.store.mailbox
        .listWorkerAskRelays(w3.id)
        .some((r) => r.status === "pending_secretary");
    });
    const pendingRelay = fx.store.mailbox
      .listWorkerAskRelays(w3.id)
      .find((r) => r.status === "pending_secretary");
    state.stoppedAskId = pendingRelay?.askId ?? "";

    expect(stopWorkerOp(fx.ctx, w3.id, { allowPreemptHuman: true }).status).toBe(200);
    const latestRunAfterStop = fx.store.getLatestRun(w3.id)?.id ?? null;
    const msgCountAfterStop = fx.store.listMessages(w3.id).length;

    expect(
      (
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          text: "执行迟到回复测试",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(
      () => state.lateReplyResult !== null && fx.store.getActiveRunId("secretary") === null,
    );
    expect(state.lateReplyResult?.ok).toBe(false);
    expect(fx.store.getWorkerSession(w3.id)?.workerState).toBe("paused");
    expect(fx.store.getLatestRun(w3.id)?.id ?? null).toBe(latestRunAfterStop);
    expect(fx.store.listMessages(w3.id)).toHaveLength(msgCountAfterStop);

    // 5. Regression A1: residual non-blocking READY_FOR_REVIEW must not deadlock reply_worker_ask
    expect(
      (await engine.sendMessage("secretary", { submissionId: randomUUID(), text: "A1 启动任务" }))
        .status,
    ).toBe(200);
    await waitForPredicate(() => {
      if (!state.a1WorkerId || fx.store.getActiveRunId("secretary") !== null) return false;
      const hasReview = fx.store
        .listAttentionItems({ status: "open" })
        .some((it) => it.type === "READY_FOR_REVIEW" && it.workerSessionId === state.a1WorkerId);
      return hasReview && fx.store.getWorkerSession(state.a1WorkerId)?.workerState === "done";
    });

    expect(
      (await engine.sendMessage("secretary", { submissionId: randomUUID(), text: "A1 第二轮求助" }))
        .status,
    ).toBe(200);
    await waitForPredicate(() => {
      if (!state.a1ReplyResult || fx.store.getActiveRunId("secretary") !== null) return false;
      const w = fx.store.getWorkerSession(state.a1WorkerId);
      const msgs = fx.store.listMessages(state.a1WorkerId);
      return (
        w?.workerState === "done" &&
        msgs.some((m) => m.author === "assistant" && m.text.includes("7070"))
      );
    });
    expect(state.a1ReplyResult).toMatchObject({ ok: true, accepted: true });
    expect(
      fx.store
        .listAttentionItems({ status: "open" })
        .some((it) => it.type === "NEED_DECISION" && it.workerSessionId === state.a1WorkerId),
    ).toBe(false);

    // 6. Regression A4: NEED_DECISION must not emit before run settles; zero-delay resolveAttentionItemOp returns 200
    const observedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    let instantResolution: ReturnType<typeof resolveAttentionItemOp> | null = null;
    let instantResolvedAfterStop = false;
    const eventAbort = new AbortController();
    const eventCursor = fx.events.cursor();
    const eventPump = (async () => {
      for await (const ev of fx.events.follow(eventCursor, eventAbort.signal)) {
        if (!ev) continue;
        const payload = ev.data as Record<string, unknown>;
        observedEvents.push({ event: ev.event, data: payload });
        if (
          ev.event === "desk.updated" &&
          payload.reason === "attention_updated" &&
          state.a4WorkerId &&
          payload.workerSessionId === state.a4WorkerId &&
          typeof payload.attentionItemId === "string" &&
          instantResolution === null
        ) {
          instantResolvedAfterStop = state.a4StopSent;
          instantResolution = resolveAttentionItemOp(
            fx.ctx,
            payload.attentionItemId,
            "resolve",
            "采纳方案 A",
          );
        }
      }
    })();

    try {
      expect(
        (
          await engine.sendMessage("secretary", {
            submissionId: randomUUID(),
            text: "A4 触发人工拍板",
          })
        ).status,
      ).toBe(200);
      await a4AskStreaming;
      for (let i = 0; i < 4; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(state.a4StopSent).toBe(false);
      expect(
        fx.store
          .listAttentionItems({ status: "open" })
          .some((it) => it.type === "NEED_DECISION" && it.workerSessionId === state.a4WorkerId),
      ).toBe(false);
      expect(
        observedEvents.some(
          (ev) =>
            ev.event === "desk.updated" &&
            ev.data.reason === "attention_updated" &&
            ev.data.workerSessionId === state.a4WorkerId,
        ),
      ).toBe(false);

      releaseA4FinishStream();
      await waitForPredicate(() => instantResolution !== null);
      expect(instantResolvedAfterStop).toBe(true);
      const settledResolution = instantResolution as ReturnType<
        typeof resolveAttentionItemOp
      > | null;
      expect(settledResolution?.status).toBe(200);
      if (settledResolution?.status === 200) {
        const resolvedItemId = settledResolution.data.attentionItem.id;
        expect(settledResolution.data.attentionItem.status).toBe("resolved");
        const direct = fx.store.mailbox
          .listWorkerAskRelays(state.a4WorkerId, false)
          .find((r) => r.attentionItemId === resolvedItemId);
        expect(direct?.status).toBe("answered");
        expect(direct?.answer).toBe("采纳方案 A");
        expect("suggestedAction" in (settledResolution.data.attentionItem.payload ?? {})).toBe(
          false,
        );
      }

      await waitForPredicate(() => {
        const w = fx.store.getWorkerSession(state.a4WorkerId);
        const msgs = fx.store.listMessages(state.a4WorkerId);
        return (
          w?.workerState === "done" &&
          msgs.some((m) => m.author === "assistant" && m.text.includes("方案 A"))
        );
      });
    } finally {
      eventAbort.abort();
      await eventPump.catch(() => {});
    }

    // 7. recommended_index plumbing: direct human, inherit, bounds rejection, override, and -1 clear
    const w7Direct = fx.store.createWorkerSession({ topicId: topic.id, name: "直连推荐专员" });
    await sendWorkerAndWait(w7Direct.id, "REC7_DIRECT_HUMAN", 1);
    const directCard = fx.store
      .listAttentionItems({ status: "open" })
      .find((it) => it.type === "NEED_DECISION" && it.workerSessionId === w7Direct.id);
    expect(directCard?.payload).toMatchObject({
      suggestedAction: "灰度双写",
      options: ["激进切换", "灰度双写"],
    });

    // Dismiss w1, w2 & w7Direct so topic active coworker cap (5) has room for REC7 dispatches
    expect(dismissCoworkerOp(fx.ctx, w1.id).status).toBe(200);
    expect(dismissCoworkerOp(fx.ctx, w2.id).status).toBe(200);
    expect(dismissCoworkerOp(fx.ctx, w7Direct.id).status).toBe(200);

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "REC7_DISPATCH_INHERIT",
    });
    await waitForPredicate(
      () =>
        Boolean(state.rec7InheritWorkerId && state.rec7InheritEscalateResult) &&
        fx.store.getActiveRunId("secretary") === null,
    );
    const inheritCard = fx.store
      .listAttentionItems({ status: "open" })
      .find(
        (it) => it.type === "NEED_DECISION" && it.workerSessionId === state.rec7InheritWorkerId,
      );
    expect(state.rec7WorkerUpdateSeen).toBe(true);
    const pendingAsks = state.rec7SessionReadBeforeEscalate?.pendingAsks as
      | ReadonlyArray<{ recommendedIndex?: number }>
      | undefined;
    expect(pendingAsks?.[0]?.recommendedIndex).toBe(0);
    expect(state.rec7InheritEscalateResult?.accepted).toBe(true);
    expect(
      (inheritCard?.payload as { suggestedAction?: string } | undefined)?.suggestedAction,
    ).toBe("保守方案");

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "REC7_DISPATCH_OVERRIDE",
    });
    await waitForPredicate(
      () =>
        Boolean(state.rec7OverrideWorkerId && state.rec7OverrideEscalateResult) &&
        fx.store.getActiveRunId("secretary") === null,
    );
    const overrideCard = fx.store
      .listAttentionItems({ status: "open" })
      .find(
        (it) => it.type === "NEED_DECISION" && it.workerSessionId === state.rec7OverrideWorkerId,
      );
    expect(state.rec7InvalidWorkerResults).toHaveLength(2);
    for (const bad of state.rec7InvalidWorkerResults) {
      expect(bad).toMatchObject({ accepted: false, code: "invalid_recommended_index" });
    }
    expect(state.rec7InvalidEscalateResult).toMatchObject({
      accepted: false,
      code: "invalid_recommended_index",
    });
    expect(state.rec7OverrideEscalateResult?.accepted).toBe(true);
    expect(
      (overrideCard?.payload as { suggestedAction?: string } | undefined)?.suggestedAction,
    ).toBe("选项 1");

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      text: "REC7_DISPATCH_CLEAR",
    });
    await waitForPredicate(
      () =>
        Boolean(state.rec7ClearWorkerId && state.rec7ClearEscalateResult) &&
        fx.store.getActiveRunId("secretary") === null,
    );
    const clearCard = fx.store
      .listAttentionItems({ status: "open" })
      .find((it) => it.type === "NEED_DECISION" && it.workerSessionId === state.rec7ClearWorkerId);
    expect(state.rec7ClearEscalateResult?.accepted).toBe(true);
    expect(clearCard?.payload).toMatchObject({ options: ["旧方案", "新方案"] });
    expect("suggestedAction" in (clearCard?.payload ?? {})).toBe(false);

    // 8. Mid-turn stream interruption after ask auto-cancels uncommitted ask relay & restores claimability
    const previousRelays = fx.store.mailbox.listWorkerAskRelays(w3.id, false).length;
    expect(
      (await engine.sendMessage(w3.id, { submissionId: randomUUID(), text: "提问后模型中断" }))
        .status,
    ).toBe(200);
    await waitForPredicate(() => fx.store.getLatestRun(w3.id)?.status === "failed");
    expect(
      fx.store.mailbox
        .listWorkerAskRelays(w3.id, false)
        .slice(previousRelays)
        .map((r) => r.status),
    ).toEqual(["canceled"]);
    expect(isNoticeTargetClaimable(fx.store, w3.id)).toBe(true);
  });
});

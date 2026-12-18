import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { createAgentTurnDriver } from "../http/agent-turn-driver.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { runScheduleWithContextOp } from "../schedule/schedule-runner.js";
import { getScheduleStore } from "../schedule/schedule-store.js";
import { createInertTurnDriver, makeCompletedTurnResult } from "../session/driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "../session/session-turn-engine.js";
import { createSkillRuntime } from "../session/skill-loader.js";
import { SkillSessionManager } from "../session/skill-sessions.js";
import { settleSubagentTurnOp } from "../session/subagent-operations.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { dispatchWorkflowTool } from "../tools/dispatch-workflow.js";
import { editProjectFileTool } from "../tools/edit-project-file.js";
import { grepProjectFilesTool } from "../tools/grep-project-files.js";
import { inspectReceiptTool } from "../tools/inspect-receipt.js";
import { listTopicsTool } from "../tools/list-topics.js";
import { runProjectScript } from "../tools/project-exec.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { writeProjectFileTool } from "../tools/write-project-file.js";
import { settleForkedCoworkerTurnOp } from "../workspace/checkpoint-fork-operations.js";
import { getSnapshotStore } from "../workspace/snapshot-store.js";
import { getWorkspaceEngine } from "../workspace/workspace-engine.js";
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
import {
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  listWorkflowsOp,
  promoteWorkflowBranchOp,
} from "./workflow-runner.js";
import { getWorkflowStore } from "./workflow-store.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkflowTool,
  inspectReceiptTool,
  listTopicsTool,
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
  grepProjectFilesTool,
  runProjectScriptTool,
]);

interface WireMsg {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
}

interface WireReq {
  readonly tools?: ReadonlyArray<{ type?: string; name?: string; function?: { name?: string } }>;
  readonly messages?: readonly WireMsg[];
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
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

function decodePromptEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function extractLastUserDecoded(messages: readonly WireMsg[]): string {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  if (idx < 0) return "";
  const raw = readMsgText(messages[idx]);
  const histIdx = raw.lastIndexOf("</history>");
  const tail = histIdx >= 0 ? raw.slice(histIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

function extractLastUserRaw(messages: readonly WireMsg[]): string {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  return idx >= 0 ? readMsgText(messages[idx]) : "";
}

function getCurrentTurnToolMessages(messages: readonly WireMsg[]): WireMsg[] {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  const tail = idx >= 0 ? messages.slice(idx + 1) : messages;
  return tail.filter((m) => m.role === "tool");
}

function getToolNameSet(req: WireReq): Set<string> {
  return new Set(
    (req.tools ?? [])
      .map((t) => (t.type === "function" ? t.function?.name : t.name) ?? "")
      .filter(Boolean),
  );
}

function sseText(text: string): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const chunks = [
    { delta: { role: "assistant" }, finishReason: null },
    { delta: { content: text }, finishReason: null },
    { delta: {}, finishReason: "stop" },
  ];
  const body = chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "wf-runner-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function sseTools(
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const chunks = [
    {
      delta: {
        role: "assistant",
        tool_calls: calls.map((c, index) => ({
          index,
          id: `call_${index}_${randomUUID().slice(0, 6)}`,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      },
      finishReason: null,
    },
    { delta: {}, finishReason: "tool_calls" },
  ];
  const body = chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "wf-runner-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function buildWorkspaceHooks(env: NodeJS.ProcessEnv): WorkspaceToolHooks {
  return {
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
}

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

describe("workflow-runner DAG presets, VerifyGate, JoinNode safety, predecessor seeding & crash recovery", () => {
  const origFetch = globalThis.fetch;
  const hostHandlers = new Map<string, FetchHandler>();

  beforeAll(() => {
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const handler = hostHandlers.get(new URL(rawUrl).hostname);
      return handler ? handler(input, init) : origFetch(input, init);
    };
  });

  afterAll(() => {
    globalThis.fetch = origFetch;
    hostHandlers.clear();
  });

  function makeScenarioHarness(host: string) {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-runner-"));
    const dbPath = path.join(root, "desk-wf.sqlite");
    const sandboxRoot = path.join(root, "sandboxes");

    const wsArena = path.join(root, "ws-arena");
    const wsTdd = path.join(root, "ws-tdd");
    const wsMerged = path.join(root, "ws-merged");
    const wsJoinSafety = path.join(root, "ws-join-safety");
    const wsShadow = path.join(root, "ws-shadow");
    const wsCrash = path.join(root, "ws-crash");

    for (const ws of [wsArena, wsTdd]) {
      mkdirSync(path.join(ws, "src"), { recursive: true });
    }

    const initialArenaApp = "export const answer = 0;\n";
    writeFileSync(path.join(wsArena, "src", "app.mjs"), initialArenaApp, "utf8");
    writeFileSync(
      path.join(wsArena, "verify-arena.mjs"),
      [
        'import { answer } from "./src/app.mjs";',
        'if (answer !== 101 && answer !== 202) { console.error("BAD_ARENA_" + answer); process.exit(1); }',
        'console.log("ARENA_OK_" + answer);',
      ].join("\n"),
      "utf8",
    );

    const initialTddCalc = "export const compute = () => 0;\n";
    writeFileSync(path.join(wsTdd, "src", "calc.mjs"), initialTddCalc, "utf8");
    writeFileSync(
      path.join(wsTdd, "verify-tdd.mjs"),
      [
        'import { compute } from "./src/calc.mjs";',
        "const actual = compute();",
        'if (actual !== 77) { console.error("EXPECTED_77_GOT_" + actual); process.exit(1); }',
        'console.log("TDD_OK_77");',
      ].join("\n"),
      "utf8",
    );

    const initialMergedA = "export const A = 1;\n";
    const initialMergedB = "export const B = 1;\n";
    const initialShadowTarget = "export const ok = false;\n";

    const captured = {
      tddImplementBouncePrompts: [] as string[],
      criticReviewToolNames: null as Set<string> | null,
      criticReviewMessageCount: 0,
      criticReviewTurnCount: 0,
      resumeStep1Calls: 0,
      resumeStep2Calls: 0,
      resumeStep2ReadContent: "",
      secretaryPromptTexts: [] as string[],
      listTopicsToolResult: null as Array<Record<string, unknown>> | null,
    };

    let arenaTopicId = "";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "wf-key",
      OPENAI_MODEL: "wf-runner-model",
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    hostHandlers.set(host, async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
      const sessionHdr = headers.get("x-magpie-session") ?? "";
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const req = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = req.messages ?? [];
      const toolMsgs = getCurrentTurnToolMessages(msgs);
      const afterTool = toolMsgs.length > 0;
      const lastRaw = extractLastUserRaw(msgs);
      const lastUser = extractLastUserDecoded(msgs);

      if (sessionHdr === "desk:secretary") {
        if (lastRaw.includes("<desk-situation")) {
          captured.secretaryPromptTexts.push(lastRaw);
        }
        if (afterTool) {
          for (let i = toolMsgs.length - 1; i >= 0; i -= 1) {
            const txt = readMsgText(toolMsgs[i]);
            if (txt.includes("maxActiveCoworkers")) {
              captured.listTopicsToolResult = JSON.parse(txt) as Array<Record<string, unknown>>;
            }
          }
        }
        if (lastUser.includes("SEC_DISPATCH_ARENA")) {
          if (!afterTool) {
            return sseTools([
              {
                name: "dispatch_workflow",
                args: {
                  topicId: arenaTopicId,
                  presetId: "arena-compare",
                  title: "双方案赛马验证",
                  prompt: "TAG_ARENA_SCENARIO 实现并实测对比两套方案",
                  verifyCommand: "node verify-arena.mjs",
                  branches: ["方案Alpha", "方案Beta"],
                },
              },
            ]);
          }
          return sseText("已派发并行赛马工作流。");
        }
        if (lastUser.includes("SEC_INSPECT_TOPICS")) {
          if (!afterTool) {
            return sseTools([{ name: "list_topics", args: {} }]);
          }
          return sseText("已核对项目与工作流状态。");
        }
        return sseText("秘书已归档工作流动态。");
      }

      // Hanging run for cancel_workflow & crash recovery (event/abort driven, zero timers!)
      if (lastUser.includes("TAG_CRASH_HANG")) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }

      // Resume two-step workflow
      if (lastUser.includes("TAG_RESUME_STEP1")) {
        if (!afterTool) {
          captured.resumeStep1Calls += 1;
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/step1.txt", content: "STEP1_SAVED\n" },
            },
          ]);
        }
        return sseText("步骤1已落沙箱。");
      }
      if (lastUser.includes("TAG_RESUME_STEP2")) {
        if (!afterTool) {
          captured.resumeStep2Calls += 1;
          if (captured.resumeStep2Calls === 1) {
            return new Response(JSON.stringify({ error: { message: "SIMULATED_STEP2_CRASH" } }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }
          return sseTools([
            { name: "read_project_file", args: { path: "src/step1.txt" } },
            {
              name: "write_project_file",
              args: { path: "src/step2.txt", content: "STEP2_RESUMED\n" },
            },
          ]);
        }
        captured.resumeStep2ReadContent = JSON.stringify(msgs);
        return sseText("步骤2续跑成功并复用步骤1快照。");
      }
      if (lastUser.includes("TAG_READONLY_NO_HUMANGATE")) {
        return sseText("纯只读巡检完成，无需人工门禁自动完结。");
      }
      if (lastUser.includes("TAG_AUTOPROMOTE_ON_VERIFY")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/auto-promoted.txt", content: "AUTO_WAL_OK\n" },
            },
          ]);
        }
        return sseText("已完成修改并交由 VerifyGate 自动落盘。");
      }

      // Scenario 1: arena-compare
      if (lastUser.includes("TAG_ARENA_SCENARIO")) {
        if (lastUser.includes("只读审阅当前工作区")) {
          return sseText("已完成方案拆解与共同约束定义。");
        }
        if (lastUser.includes("方案Alpha")) {
          if (!afterTool) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "src/app.mjs", content: "export const answer = 101;\n" },
              },
              {
                name: "write_project_file",
                args: { path: "src/alpha.txt", content: "alpha-win\n" },
              },
              {
                name: "run_project_script",
                args: { command: "node verify-arena.mjs" },
              },
            ]);
          }
          return sseText("方案Alpha实现并验证通过。");
        }
        if (lastUser.includes("方案Beta")) {
          if (!afterTool) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "src/app.mjs", content: "export const answer = 202;\n" },
              },
              {
                name: "write_project_file",
                args: { path: "src/beta.txt", content: "beta-alt\n" },
              },
              {
                name: "run_project_script",
                args: { command: "node verify-arena.mjs" },
              },
            ]);
          }
          return sseText("方案Beta实现并验证通过。");
        }
      }

      // Scenario 2A: tdd-critic-loop (VerifyGate bounce + #14 Reviewer missing <verdict> fail-closed bounce)
      if (lastUser.includes("TAG_TDD_SCENARIO")) {
        if (lastUser.includes("先编写覆盖目标需求")) {
          if (!afterTool) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "src/hijack.mjs", content: "export const hacked = true;\n" },
              },
              {
                name: "write_project_file",
                args: { path: "tests/calc.spec.txt", content: "compute() must return 77\n" },
              },
            ]);
          }
          return sseText("已编写测试规范约束。");
        }
        if (lastUser.includes("根据已建立的测试")) {
          const isBounced = lastUser.includes("[门禁/复核打回反馈");
          if (isBounced) {
            if (!afterTool) {
              captured.tddImplementBouncePrompts.push(lastUser);
              return sseTools([
                {
                  name: "write_project_file",
                  args: { path: "src/calc.mjs", content: "export const compute = () => 77;\n" },
                },
                {
                  name: "run_project_script",
                  args: { command: "node verify-tdd.mjs" },
                },
              ]);
            }
            return sseText("已按打回反馈修复实现并通过验证。");
          }
          if (!afterTool) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "src/calc.mjs", content: "export const compute = () => 13;\n" },
              },
            ]);
          }
          return sseText("初版实现完成。");
        }
        if (lastUser.includes("以同一审查上下文只读复核")) {
          captured.criticReviewToolNames = getToolNameSet(req);
          captured.criticReviewMessageCount = msgs.length;
          captured.criticReviewTurnCount += 1;
          // First critic review deliberately omits <verdict> tag (#14 fail-closed bounce check!)
          if (captured.criticReviewTurnCount === 1) {
            return sseText("代码实现已符合测试要求，但本轮故意漏写结构化裁决标签。");
          }
          return sseText("同人只读复核通过，测试与实现一致。\n<verdict>PASS</verdict>");
        }
      }

      // Scenario 2B: JoinNode -> VerifyGate (S_merged)
      if (lastUser.includes("TAG_MERGED_ENTRY")) return sseText("拆解集成验证分支。");
      if (lastUser.includes("TAG_MERGED_BRANCH_A")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/a.mjs", content: "export const A = 2;\n" },
            },
            { name: "run_project_script", args: { command: "node verify-branch-a.mjs" } },
          ]);
        }
        return sseText("分支A已更新 A=2 并通过分支验核。");
      }
      if (lastUser.includes("TAG_MERGED_BRANCH_B")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/b.mjs", content: "export const B = 2;\n" },
            },
            { name: "run_project_script", args: { command: "node verify-branch-b.mjs" } },
          ]);
        }
        return sseText("分支B已更新 B=2 并通过分支验核。");
      }

      // Scenario 2C: Join safety matrix
      if (lastUser.includes("TAG_JOIN_SAFETY_ENTRY")) return sseText("拆解并行汇流分支。");
      if (lastUser.includes("TAG_GREP_DIRECT_A")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "src/mod-a.mjs",
                content: "export const A = 10; // SHARED_GREP_ANCHOR\n",
              },
            },
          ]);
        }
        return sseText("分支A已完成修改。");
      }
      if (lastUser.includes("TAG_GREP_DIRECT_B")) {
        if (!afterTool) {
          return sseTools([
            { name: "grep_project_files", args: { pattern: "SHARED_GREP_ANCHOR" } },
            {
              name: "write_project_file",
              args: { path: "src/mod-b.mjs", content: "export const B = 20;\n" },
            },
          ]);
        }
        return sseText("分支B已检索并完成独立修改。");
      }
      if (lastUser.includes("TAG_RW_DOWNSTREAM_A")) {
        if (!afterTool) {
          return sseTools([
            { name: "read_project_file", args: { path: "src/mod-b.mjs" } },
            {
              name: "write_project_file",
              args: {
                path: "src/mod-a.mjs",
                content: "export const A = 30; // SHARED_GREP_ANCHOR\n",
              },
            },
          ]);
        }
        return sseText("分支A已读取对侧契约并更新A=30。");
      }
      if (lastUser.includes("TAG_RW_DOWNSTREAM_B")) {
        if (!afterTool) {
          return sseTools([
            { name: "read_project_file", args: { path: "src/mod-a.mjs" } },
            {
              name: "write_project_file",
              args: { path: "src/mod-b.mjs", content: "export const B = 40;\n" },
            },
          ]);
        }
        return sseText("分支B已读取对侧契约并更新B=40。");
      }
      if (lastUser.includes("TAG_HALF_FAIL_A")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/half-a.mjs", content: "export const HA = 1;\n" },
            },
          ]);
        }
        return sseText("分支A已生成 half-a.mjs。");
      }
      if (lastUser.includes("TAG_HALF_FAIL_B")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/half-b-broken.mjs", content: "export const HB = 0;\n" },
            },
          ]);
        }
        return sseText("分支B未产出目标门禁文件。");
      }

      // Scenario 3: shadow-self-heal
      if (lastUser.includes("TAG_SHADOW_FAIL")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/target.mjs", content: "export const ok = false; // retry\n" },
            },
          ]);
        }
        return sseText("影子试修尝试完成。");
      }
      if (lastUser.includes("TAG_SHADOW_PASS")) {
        if (!afterTool) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/target.mjs", content: "export const ok = true;\n" },
            },
            { name: "run_project_script", args: { command: "node verify-heal.mjs" } },
          ]);
        }
        return sseText("影子修复成功并验证通过。");
      }

      return sseText("ok");
    });

    const workspaceHooks = buildWorkspaceHooks(env);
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
    const db = openDatabase(":memory:");
    const snapshots = getSnapshotStore(db);
    const workflows = getWorkflowStore(db);
    fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      workspace: getWorkspaceEngine(db),
      snapshots,
      workflows,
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
    engine = createSessionTurnEngine(fx.ctx);

    const waitForPredicate = async (predicate: () => boolean): Promise<void> => {
      if (predicate()) return;
      const ac = new AbortController();
      const cursor = fx.events.cursor();
      try {
        for await (const evt of fx.events.follow(cursor, ac.signal)) {
          if (evt?.event === "desk.text_delta" || evt?.event === "desk.thinking_delta") continue;
          if (predicate()) {
            ac.abort();
            return;
          }
        }
      } finally {
        ac.abort();
      }
    };

    const getWorkflowSummary = (topicId: string, runId: string) => {
      const list = listWorkflowsOp(fx.ctx, topicId);
      if (list.status !== 200) return undefined;
      return list.data.workflowRuns.find((r) => r.id === runId);
    };

    return {
      root,
      dbPath,
      env,
      workspaceHooks,
      fx,
      workspace: getWorkspaceEngine(db),
      snapshots,
      workflows,
      engine,
      captured,
      wsArena,
      wsTdd,
      wsMerged,
      wsJoinSafety,
      wsShadow,
      wsCrash,
      initialArenaApp,
      initialTddCalc,
      initialMergedA,
      initialMergedB,
      initialShadowTarget,
      setArenaTopicId: (id: string) => {
        arenaTopicId = id;
      },
      waitForPredicate,
      getWorkflowSummary,
      cleanup: () => {
        hostHandlers.delete(host);
        fx.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it.concurrent("1. drives arena-compare 2-branch race and tdd-critic-loop (VerifyGate + missing <verdict> fail-closed bounce + sessionSlot reuse)", async () => {
    const h = makeScenarioHarness("wf-arena-tdd.local");
    const {
      fx,
      snapshots,
      workflows,
      engine,
      captured,
      wsArena,
      wsTdd,
      initialArenaApp,
      initialTddCalc,
      waitForPredicate,
    } = h;
    try {
      const topicArena = fx.ctx.createTopic({
        title: "Arena Compare Topic",
        workspacePath: wsArena,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      h.setArenaTopicId(topicArena.id);
      const topicTdd = fx.ctx.createTopic({
        title: "TDD Critic Loop Topic",
        workspacePath: wsTdd,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      await Promise.all([
        (async () => {
          // 1. arena-compare 2-branch race via Secretary dispatch_workflow
          await engine.sendMessage("secretary", {
            submissionId: randomUUID(),
            topicId: topicArena.id,
            text: "SEC_DISPATCH_ARENA",
          });
          await waitForPredicate(() => {
            const run = workflows
              .listByTopic(topicArena.id)
              .find((r) => r.presetId === "arena-compare");
            return run?.status === "waiting_human" && fx.store.getActiveRunId("secretary") === null;
          });
          const arenaList = listWorkflowsOp(fx.ctx, topicArena.id);
          expect(arenaList.status).toBe(200);
          if (arenaList.status !== 200) return;
          const arenaRun = arenaList.data.workflowRuns.find((r) => r.presetId === "arena-compare");
          expect(arenaRun).toBeDefined();
          if (!arenaRun) return;
          expect(arenaRun.branches).toHaveLength(2);
          expect(arenaRun.branches.every((b) => b.verifyStatus === "passed")).toBe(true);

          // Secretary <desk-situation> & list_topics expose active workflows and coworker quota
          const prevSecCount = captured.secretaryPromptTexts.length;
          await engine.sendMessage("secretary", {
            submissionId: randomUUID(),
            text: "SEC_INSPECT_TOPICS",
          });
          await waitForPredicate(
            () =>
              fx.store.getActiveRunId("secretary") === null &&
              captured.secretaryPromptTexts.length > prevSecCount &&
              captured.listTopicsToolResult !== null,
          );
          const latestSituationText = captured.secretaryPromptTexts.at(-1) ?? "";
          expect(latestSituationText).toContain('coworkers="0/5"');
          expect(latestSituationText).toContain(`<workflow id="${arenaRun.id}"`);
          expect(latestSituationText).toContain('preset="arena-compare"');
          expect(latestSituationText).toContain('status="waiting_human"');
          expect(latestSituationText).toContain('stoppedByUser="false"');

          const arenaTopicSummary = captured.listTopicsToolResult?.find(
            (t) => t.id === topicArena.id,
          );
          expect(arenaTopicSummary?.activeCoworkerCount).toBe(0);
          expect(arenaTopicSummary?.maxActiveCoworkers).toBe(5);
          expect(
            (arenaTopicSummary?.workflows as Array<Record<string, unknown>> | undefined)?.some(
              (wf) => wf.workflowRunId === arenaRun.id && wf.status === "waiting_human",
            ),
          ).toBe(true);

          // Workflow node input message carries senderKind === "workflow"
          const arenaPrepareWorkerId = arenaRun.nodeStates.prepare?.workerSessionId ?? "";
          expect(arenaPrepareWorkerId.length).toBeGreaterThan(0);
          const prepareFirstUser = fx.store
            .listMessages(arenaPrepareWorkerId)
            .find((m) => m.author === "user");
          expect(prepareFirstUser?.senderKind).toBe("workflow");

          // JoinNode(human_compare_pick) emits EXACTLY 1 aggregated NEED_DECISION card
          const arenaOpenCards = fx.store
            .listAttentionItems()
            .filter((item) => item.topicId === topicArena.id && item.status === "open");
          expect(arenaOpenCards).toHaveLength(1);
          expect(arenaOpenCards[0]?.type).toBe("NEED_DECISION");
          const arenaCardPayload = arenaOpenCards[0]?.payload as
            | Record<string, unknown>
            | undefined;
          expect(arenaCardPayload?.workflowRunId).toBe(arenaRun.id);
          expect(arenaCardPayload?.joinNodeId).toBe("join_arena");

          // Real workspace untouched before promotion while both cow_isolated sandboxes exist on disk
          expect(readFileSync(path.join(wsArena, "src", "app.mjs"), "utf8")).toBe(initialArenaApp);
          expect(existsSync(path.join(wsArena, "src", "alpha.txt"))).toBe(false);
          expect(existsSync(path.join(wsArena, "src", "beta.txt"))).toBe(false);

          const arenaSandboxes = snapshots
            .listByTopic(topicArena.id, { workflowRunId: arenaRun.id, limit: 20 })
            .filter((s) => s.sandboxRelDir !== null);
          expect(arenaSandboxes).toHaveLength(2);
          for (const s of arenaSandboxes) {
            expect(existsSync(String(s.sandboxRelDir))).toBe(true);
          }

          // Promote winner branch_1
          const arenaPromo = promoteWorkflowBranchOp(fx.ctx, {
            workflowRunId: arenaRun.id,
            branchKey: "branch_1",
          });
          expect(arenaPromo.status).toBe(200);
          if (arenaPromo.status === 200) {
            expect(arenaPromo.data.workflowRun.status).toBe("completed");
            expect(arenaPromo.data.checkpointId).toBeTruthy();
          }
          expect(readFileSync(path.join(wsArena, "src", "app.mjs"), "utf8")).toBe(
            "export const answer = 101;\n",
          );
          expect(readFileSync(path.join(wsArena, "src", "alpha.txt"), "utf8")).toBe("alpha-win\n");
          expect(existsSync(path.join(wsArena, "src", "beta.txt"))).toBe(false);
          for (const s of arenaSandboxes) {
            expect(existsSync(String(s.sandboxRelDir))).toBe(false);
          }
          expect(
            fx.store
              .listAttentionItems()
              .filter((item) => item.topicId === topicArena.id && item.status === "open"),
          ).toHaveLength(0);
        })(),
        (async () => {
          // 2A. tdd-critic-loop bounded VerifyGate bounce + missing <verdict> fail-closed bounce + sessionSlot reuse
          const tddDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicTdd.id,
            presetId: "tdd-critic-loop",
            title: "TDD挑刺闭环",
            prompt: "TAG_TDD_SCENARIO 实现 compute() 返回 77",
            verifyCommand: "node verify-tdd.mjs",
            maxBounces: 2,
          });
          expect(tddDispatch.status).toBe(200);
          if (tddDispatch.status !== 200) return;
          const tddRunId = tddDispatch.data.workflowRun.id;

          await waitForPredicate(() => workflows.getById(tddRunId)?.status === "waiting_human");
          const tddFullRun = workflows.getById(tddRunId);
          expect(tddFullRun).not.toBeNull();
          if (!tddFullRun) return;

          // 1 VerifyGate bounce + 1 missing-<verdict> critic bounce
          expect(tddFullRun.edgeBounces.edge_verify_bounce).toBe(1);
          expect(tddFullRun.edgeBounces.edge_review_bounce).toBe(1);
          expect(captured.criticReviewTurnCount).toBe(2);
          expect(captured.tddImplementBouncePrompts.length).toBe(2);
          expect(captured.tddImplementBouncePrompts[0]).toContain("EXPECTED_77_GOT_13");

          const implWorkerId = tddFullRun.nodeStates.implement?.workerSessionId ?? "";
          const implUserMsgs = fx.store
            .listMessages(implWorkerId)
            .filter((m) => m.author === "user");
          expect(implUserMsgs).toHaveLength(3);
          expect(implUserMsgs.every((m) => m.senderKind === "workflow")).toBe(true);

          // sessionSlot: "critic" reused exact same threadId with readonly_shared ToolGate
          expect(tddFullRun.slotThreads.critic).toBeTruthy();
          expect(tddFullRun.nodeStates.write_tests?.workerSessionId).toBe(
            tddFullRun.slotThreads.critic,
          );
          expect(tddFullRun.nodeStates.critic_review?.workerSessionId).toBe(
            tddFullRun.slotThreads.critic,
          );
          expect(captured.criticReviewToolNames?.has("read_project_file")).toBe(true);
          expect(captured.criticReviewToolNames?.has("write_project_file")).toBe(false);
          expect(captured.criticReviewToolNames?.has("edit_project_file")).toBe(false);
          expect(captured.criticReviewToolNames?.has("run_project_script")).toBe(false);
          expect(captured.criticReviewMessageCount).toBeGreaterThanOrEqual(3);

          expect(readFileSync(path.join(wsTdd, "src", "calc.mjs"), "utf8")).toBe(initialTddCalc);
          const tddPromo = promoteWorkflowBranchOp(fx.ctx, {
            workflowRunId: tddRunId,
            branchKey: "main",
          });
          expect(tddPromo.status).toBe(200);
          expect(readFileSync(path.join(wsTdd, "src", "calc.mjs"), "utf8")).toBe(
            "export const compute = () => 77;\n",
          );
          expect(existsSync(path.join(wsTdd, "src", "hijack.mjs"))).toBe(false);
          expect(readFileSync(path.join(wsTdd, "tests", "calc.spec.txt"), "utf8")).toBe(
            "compute() must return 77\n",
          );
        })(),
      ]);
    } finally {
      h.cleanup();
    }
  });

  it.concurrent("4. seeds <upstream-node>, #r_... anchors, and SHA-verified <inherited-file-reads> across ForkEdge & tester->worker edges, gates cross-topic inspect_receipt, deduplicates shared sessionSlot, and preserves 0% Position 0/1 drift", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-seed-"));
    const sandboxRoot = path.join(root, "sandboxes");

    const wsRef = path.join(root, "ws-ref");
    const wsArena = path.join(root, "ws-arena");
    const wsTester = path.join(root, "ws-tester");
    const wsSlot = path.join(root, "ws-slot");

    mkdirSync(path.join(wsRef, "src"), { recursive: true });
    mkdirSync(path.join(wsArena, "src"), { recursive: true });
    mkdirSync(path.join(wsTester, "src"), { recursive: true });
    mkdirSync(path.join(wsTester, "tests"), { recursive: true });
    mkdirSync(path.join(wsSlot, "src"), { recursive: true });
    mkdirSync(path.join(wsSlot, "tests"), { recursive: true });

    writeFileSync(
      path.join(wsRef, "src", "ref.mjs"),
      'export const REF_ONLY = "other_topic_secret";\n',
      "utf8",
    );
    writeFileSync(
      path.join(wsArena, "src", "quota.mjs"),
      "export const computeQuota = () => 10; // QUOTA_ANCHOR_V1\n",
      "utf8",
    );
    writeFileSync(
      path.join(wsArena, "src", "policy.mjs"),
      'export const POLICY_MARKER = "policy_grep_slice_v1";\n',
      "utf8",
    );
    writeFileSync(
      path.join(wsArena, "verify-arena.mjs"),
      [
        'import { computeQuota } from "./src/quota.mjs";',
        "const q = computeQuota();",
        'if (q !== 110 && q !== 220) { console.error("BAD_QUOTA_" + q); process.exit(1); }',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(wsTester, "src", "ledger.mjs"),
      "export const computeLedgerBalance = (items) => 0;\n",
      "utf8",
    );
    writeFileSync(
      path.join(wsTester, "package.json"),
      JSON.stringify({ name: "ledger-pkg", type: "module" }),
      "utf8",
    );
    writeFileSync(
      path.join(wsSlot, "src", "adder.mjs"),
      "export const addTwo = (n) => n;\n",
      "utf8",
    );
    writeFileSync(
      path.join(wsSlot, "verify-slot.mjs"),
      'import { addTwo } from "./src/adder.mjs"; if (addTwo(5) !== 7) process.exit(1);\n',
      "utf8",
    );

    let otherTopicReceiptId = "";
    const inspectObservations: {
      arenaBranch1Inspect: Record<string, unknown> | null;
      arenaBranch2CrossTopicInspect: Record<string, unknown> | null;
      arenaBranch2UpstreamInspect: Record<string, unknown> | null;
      testerDownstreamInspect: Record<string, unknown> | null;
    } = {
      arenaBranch1Inspect: null,
      arenaBranch2CrossTopicInspect: null,
      arenaBranch2UpstreamInspect: null,
      testerDownstreamInspect: null,
    };

    const recordedInitialReqs: Array<{
      readonly decodedUser: string;
      readonly systemSha256: string;
      readonly toolsSha256: string;
    }> = [];

    const host = "wf-seed-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "wf-seed-key",
      OPENAI_MODEL: "wf-runner-model",
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    hostHandlers.set(host, async (input: string | URL | Request, init?: RequestInit) => {
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const req = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = req.messages ?? [];
      const toolResults = getCurrentTurnToolMessages(msgs);
      const lastUser = extractLastUserDecoded(msgs);

      if (toolResults.length === 0) {
        const sysMsg = msgs.find((m) => m.role === "system");
        recordedInitialReqs.push({
          decodedUser: lastUser,
          systemSha256: sha256Hex(readMsgText(sysMsg)),
          toolsSha256: sha256Hex(JSON.stringify(req.tools ?? [])),
        });
      }

      if (lastUser.includes("TAG_REF_COWORKER_BASELINE")) {
        if (toolResults.length === 0) {
          return sseTools([{ name: "read_project_file", args: { path: "src/ref.mjs" } }]);
        }
        return sseText("已完成基线主题只读读取。");
      }

      if (lastUser.includes("TAG_SEED_ARENA")) {
        if (lastUser.includes("只读审阅当前工作区")) {
          if (toolResults.length === 0) {
            return sseTools([
              { name: "read_project_file", args: { path: "src/quota.mjs" } },
              { name: "grep_project_files", args: { pattern: "POLICY_MARKER" } },
            ]);
          }
          return sseText("已完成配额接口与策略常量探查。");
        }
        const anchorMatch = /#(r_[A-Za-z0-9_]+)/.exec(lastUser);
        const upstreamAnchor = anchorMatch?.[1] ?? "r_missing_0";

        if (lastUser.includes("分支A")) {
          if (toolResults.length === 0) {
            return sseTools([
              { name: "inspect_receipt", args: { receipt_id: `#${upstreamAnchor}` } },
            ]);
          }
          if (toolResults.length === 1) {
            inspectObservations.arenaBranch1Inspect = JSON.parse(
              readMsgText(toolResults[0]),
            ) as Record<string, unknown>;
            return sseTools([
              {
                name: "write_project_file",
                args: {
                  path: "src/quota.mjs",
                  content: "export const computeQuota = () => 110;\n",
                },
              },
              { name: "run_project_script", args: { command: "node verify-arena.mjs" } },
            ]);
          }
          return sseText("分支A已复用上游切片与存根完成实现。");
        }
        if (lastUser.includes("分支B")) {
          if (toolResults.length === 0) {
            return sseTools([
              { name: "inspect_receipt", args: { receipt_id: otherTopicReceiptId || "r_none_1" } },
              { name: "inspect_receipt", args: { receipt_id: upstreamAnchor } },
            ]);
          }
          if (toolResults.length === 2) {
            inspectObservations.arenaBranch2CrossTopicInspect = JSON.parse(
              readMsgText(toolResults[0]),
            ) as Record<string, unknown>;
            inspectObservations.arenaBranch2UpstreamInspect = JSON.parse(
              readMsgText(toolResults[1]),
            ) as Record<string, unknown>;
            return sseTools([
              {
                name: "write_project_file",
                args: {
                  path: "src/quota.mjs",
                  content: "export const computeQuota = () => 220;\n",
                },
              },
              { name: "run_project_script", args: { command: "node verify-arena.mjs" } },
            ]);
          }
          return sseText("分支B已校验跨主题隔离并完成实现。");
        }
      }

      if (lastUser.includes("TAG_TESTER_WRITE_NEW_SPEC")) {
        if (toolResults.length === 0) {
          const specBody = [
            'import assert from "node:assert/strict";',
            'import { computeLedgerBalance } from "../src/ledger.mjs";',
            "assert.equal(computeLedgerBalance([15, -5, 32]), 42);",
            "",
          ].join("\n");
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "tests/ledger.test.mjs", content: specBody },
            },
          ]);
        }
        return sseText("已新增账本结算验收测试文件 tests/ledger.test.mjs。");
      }

      if (lastUser.includes("TAG_WORKER_IMPL_FROM_TESTER")) {
        const anchorMatch = /#(r_[A-Za-z0-9_]+)/.exec(lastUser);
        const upstreamReceiptId = anchorMatch?.[1] ?? "r_missing_0";
        if (toolResults.length === 0) {
          return sseTools([{ name: "inspect_receipt", args: { receipt_id: upstreamReceiptId } }]);
        }
        if (toolResults.length === 1) {
          inspectObservations.testerDownstreamInspect = JSON.parse(
            readMsgText(toolResults[0]),
          ) as Record<string, unknown>;
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "src/ledger.mjs",
                content:
                  "export const computeLedgerBalance = (items) => items.reduce((a, b) => a + b, 0);\n",
              },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["tests/ledger.test.mjs"] },
            },
          ]);
        }
        return sseText("已直接依据继承的测试切片完成账本求和实现并通过测试。");
      }

      if (lastUser.includes("TAG_SLOT_DEDUP_TDD")) {
        if (lastUser.includes("先编写覆盖目标需求")) {
          if (toolResults.length === 0) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "tests/adder.spec.txt", content: "addTwo(5) === 7\n" },
              },
            ]);
          }
          return sseText("测试槽位已写入规范。");
        }
        if (lastUser.includes("根据已建立的测试")) {
          if (toolResults.length === 0) {
            return sseTools([
              {
                name: "write_project_file",
                args: { path: "src/adder.mjs", content: "export const addTwo = (n) => n + 2;\n" },
              },
              { name: "run_project_script", args: { command: "node verify-slot.mjs" } },
            ]);
          }
          return sseText("独立实现线程已完成 addTwo 修复。");
        }
        if (lastUser.includes("以同一审查上下文只读复核")) {
          return sseText("同槽位只读复核通过。\n<verdict>PASS</verdict>");
        }
      }

      return sseText("ok");
    });

    const workspaceHooks = buildWorkspaceHooks(env);
    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    try {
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
      const db = openDatabase(":memory:");
      const snapshots = getSnapshotStore(db);
      const workflows = getWorkflowStore(db);
      fx = createNarrowRuntimeContextFixture({
        db,
        ownsDb: true,
        workspace: getWorkspaceEngine(db),
        snapshots,
        workflows,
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
      engine = createSessionTurnEngine(fx.ctx);

      const waitForPredicate = async (predicate: () => boolean): Promise<void> => {
        if (predicate()) return;
        const ac = new AbortController();
        const cursor = fx.events.cursor();
        try {
          for await (const evt of fx.events.follow(cursor, ac.signal)) {
            if (evt?.event === "desk.text_delta" || evt?.event === "desk.thinking_delta") continue;
            if (predicate()) {
              ac.abort();
              return;
            }
          }
        } finally {
          ac.abort();
        }
      };

      const topicRef = fx.ctx.createTopic({
        title: "Baseline Reference Topic",
        workspacePath: wsRef,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      const topicArena = fx.ctx.createTopic({
        title: "Arena Predecessor Seeding Topic",
        workspacePath: wsArena,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      const topicTester = fx.ctx.createTopic({
        title: "Tester To Worker Seeding Topic",
        workspacePath: wsTester,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      const topicSlot = fx.ctx.createTopic({
        title: "Slot Dedup TDD Topic",
        workspacePath: wsSlot,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });

      // Step 0: Baseline coworker on separate topic
      const refWorker = fx.store.createWorkerSession({
        topicId: topicRef.id,
        name: "BaselineCoworker",
      });
      await engine.sendMessage(refWorker.id, {
        submissionId: randomUUID(),
        text: "TAG_REF_COWORKER_BASELINE",
      });
      await waitForPredicate(
        () =>
          fx.store.getWorkerSession(refWorker.id)?.workerState === "done" &&
          fx.store.getActiveRunId(refWorker.id) === null,
      );
      otherTopicReceiptId = fx.store.receipts.listReplayReceipts(refWorker.id)[0]?.receiptId ?? "";
      expect(otherTopicReceiptId.startsWith("r_")).toBe(true);

      // Step 1: arena-compare (prepare/scout -> ForkEdge -> parallel cow_isolated workers)
      const arenaDispatch = dispatchWorkflowOp(fx.ctx, {
        topicId: topicArena.id,
        presetId: "arena-compare",
        title: "前置探查分叉播种验证",
        prompt: "TAG_SEED_ARENA 统一实现配额计算契约",
        verifyCommand: "node verify-arena.mjs",
        branches: ["分支A", "分支B"],
      });
      expect(arenaDispatch.status).toBe(200);
      if (arenaDispatch.status !== 200) return;
      // Step 2: tester (writes new test file) -> VerifyGate -> worker (no shared sessionSlot)
      const testerDispatch = dispatchWorkflowOp(fx.ctx, {
        topicId: topicTester.id,
        blueprint: {
          id: "tester-to-worker-unshared",
          title: "测试先行跨线程播种验证",
          entryNodeId: "write_spec",
          autoPromoteOnVerify: true,
          nodes: [
            {
              kind: "task",
              nodeId: "write_spec",
              title: "编写新测试",
              agentType: "tester",
              sandboxMode: "cow_isolated",
              promptTemplate: "TAG_TESTER_WRITE_NEW_SPEC",
            },
            {
              kind: "verify_gate",
              nodeId: "gate_spec_file",
              title: "校验测试存在",
              gate: { kind: "files_exist", paths: ["tests/ledger.test.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "task",
              nodeId: "impl_ledger",
              title: "实现账本逻辑",
              agentType: "worker",
              sandboxMode: "cow_isolated",
              promptTemplate: "TAG_WORKER_IMPL_FROM_TESTER",
            },
            {
              kind: "verify_gate",
              nodeId: "gate_ledger_pass",
              title: "运行验收测试",
              gate: {
                kind: "script_exit_zero",
                command: "node",
                args: ["tests/ledger.test.mjs"],
              },
              onFail: "escalate",
            },
          ],
          edges: [
            { kind: "next", edgeId: "e1", fromNodeId: "write_spec", toNodeId: "gate_spec_file" },
            { kind: "next", edgeId: "e2", fromNodeId: "gate_spec_file", toNodeId: "impl_ledger" },
            { kind: "next", edgeId: "e3", fromNodeId: "impl_ledger", toNodeId: "gate_ledger_pass" },
          ],
        },
      });
      expect(testerDispatch.status).toBe(200);
      if (testerDispatch.status !== 200) return;
      // Step 3: tdd-critic-loop shared sessionSlot ("critic") deduplication
      const slotDispatch = dispatchWorkflowOp(fx.ctx, {
        topicId: topicSlot.id,
        presetId: "tdd-critic-loop",
        title: "同槽位去重验证",
        prompt: "TAG_SLOT_DEDUP_TDD 实现 addTwo(n) 返回 n+2",
        verifyCommand: "node verify-slot.mjs",
      });
      expect(slotDispatch.status).toBe(200);
      if (slotDispatch.status !== 200) return;
      await waitForPredicate(
        () =>
          workflows.getById(arenaDispatch.data.workflowRun.id)?.status === "waiting_human" &&
          workflows.getById(testerDispatch.data.workflowRun.id)?.status === "completed" &&
          workflows.getById(slotDispatch.data.workflowRun.id)?.status === "waiting_human",
      );

      const baselineReq = recordedInitialReqs.find((r) =>
        r.decodedUser.includes("TAG_REF_COWORKER_BASELINE"),
      );
      const arenaBranchAReq = recordedInitialReqs.find(
        (r) => r.decodedUser.includes("TAG_SEED_ARENA") && r.decodedUser.includes("分支A"),
      );
      const arenaBranchBReq = recordedInitialReqs.find(
        (r) => r.decodedUser.includes("TAG_SEED_ARENA") && r.decodedUser.includes("分支B"),
      );
      const implLedgerReq = recordedInitialReqs.find((r) =>
        r.decodedUser.includes("TAG_WORKER_IMPL_FROM_TESTER"),
      );
      const slotImplReq = recordedInitialReqs.find(
        (r) =>
          r.decodedUser.includes("TAG_SLOT_DEDUP_TDD") &&
          r.decodedUser.includes("根据已建立的测试"),
      );
      const slotCriticReviewReq = recordedInitialReqs.find(
        (r) =>
          r.decodedUser.includes("TAG_SLOT_DEDUP_TDD") &&
          r.decodedUser.includes("以同一审查上下文只读复核"),
      );

      expect(baselineReq).toBeDefined();
      expect(arenaBranchAReq).toBeDefined();
      expect(arenaBranchBReq).toBeDefined();
      expect(implLedgerReq).toBeDefined();
      expect(slotImplReq).toBeDefined();
      expect(slotCriticReviewReq).toBeDefined();

      // A. ForkEdge parallel cow_isolated workers received <upstream-node>, #r_..., and <inherited-file-reads>
      for (const reqEntry of [arenaBranchAReq, arenaBranchBReq]) {
        const u = reqEntry?.decodedUser ?? "";
        expect(u).toContain('<upstream-node id="prepare"');
        expect(u).toContain('role="scout"');
        expect(u).toContain("已完成配额接口与策略常量探查。");
        expect(/#r_[A-Za-z0-9_]+/.test(u)).toBe(true);
        expect(u).toContain("<inherited-file-reads");
        expect(u).toContain('path="src/quota.mjs"');
        expect(u).toContain("QUOTA_ANCHOR_V1");
        expect(u).toContain('path="src/policy.mjs"');
        expect(u).toContain("policy_grep_slice_v1");
      }

      // B. tester -> VerifyGate -> worker newly written test file seeded in <inherited-file-reads>
      const ledgerUser = implLedgerReq?.decodedUser ?? "";
      expect(ledgerUser).toContain('<upstream-node id="write_spec"');
      expect(ledgerUser).toContain('role="tester"');
      expect(ledgerUser).toContain("已新增账本结算验收测试文件 tests/ledger.test.mjs。");
      expect(ledgerUser).toContain("变更文件：tests/ledger.test.mjs");
      expect(/#r_[A-Za-z0-9_]+/.test(ledgerUser)).toBe(true);
      expect(ledgerUser).toContain("<inherited-file-reads");
      expect(ledgerUser).toContain('path="tests/ledger.test.mjs"');
      expect(ledgerUser).toContain("computeLedgerBalance([15, -5, 32]), 42");

      // C. Same-workflow inspect_receipt allowed vs cross-topic rejected
      expect(inspectObservations.arenaBranch1Inspect?.ok).toBe(true);
      expect(String(inspectObservations.arenaBranch1Inspect?.content ?? "")).toContain(
        "computeQuota",
      );
      expect(inspectObservations.arenaBranch2UpstreamInspect?.ok).toBe(true);
      expect(inspectObservations.arenaBranch2CrossTopicInspect?.ok).toBe(false);
      expect(inspectObservations.arenaBranch2CrossTopicInspect?.code).toBe("forbidden");
      expect(inspectObservations.testerDownstreamInspect?.ok).toBe(true);
      expect(String(inspectObservations.testerDownstreamInspect?.content ?? "")).toContain(
        "tests/ledger.test.mjs",
      );

      // D. Shared sessionSlot ("critic") deduplicates write_tests while handing off unshared implement
      const criticUser = slotCriticReviewReq?.decodedUser ?? "";
      expect(criticUser).toContain('<upstream-node id="implement"');
      expect(criticUser).not.toContain('<upstream-node id="write_tests"');

      // E. Position 1 WORKER_SYSTEM_PROMPT & Position 0 sorted tool schema bytes have 0% byte drift
      for (const wfReq of [arenaBranchAReq, arenaBranchBReq, implLedgerReq, slotImplReq]) {
        expect(wfReq?.systemSha256).toBe(baselineReq?.systemSha256);
        expect(wfReq?.toolsSha256).toBe(arenaBranchAReq?.toolsSha256);
      }
    } finally {
      hostHandlers.delete(host);
      fx?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("3. enforces workflow_runs STRICT DDL constraints, DESK_GLOBAL_WORKFLOWS_DIR, scheduled YAML {{target}} launch, single-path WAL auto-promotion/retention, and 2-node DAG global skill isolation", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-ext-"));
    const globalWfDir = path.join(root, "global-workflows");
    const globalSkillsDir = path.join(root, "global-skills");
    const wsSched = path.join(root, "ws-sched");
    const wsLinear = path.join(root, "ws-linear");
    mkdirSync(globalWfDir, { recursive: true });
    mkdirSync(path.join(globalSkillsDir, "global-dag-a"), { recursive: true });
    mkdirSync(path.join(globalSkillsDir, "global-noise"), { recursive: true });
    mkdirSync(path.join(wsSched, ".grokbot", "workflows"), { recursive: true });
    mkdirSync(path.join(wsLinear, "src"), { recursive: true });
    mkdirSync(path.join(wsLinear, "test"), { recursive: true });
    mkdirSync(path.join(wsLinear, ".agents", "skills", "repo-only"), { recursive: true });

    writeFileSync(
      path.join(globalWfDir, "global-env-preset.yaml"),
      [
        'title: "Env Global Preset"',
        "entryNodeId: step1",
        "autoPromoteOnVerify: false",
        "nodes:",
        "  - kind: task",
        "    nodeId: step1",
        "    title: 侦察步骤",
        "    agentType: scout",
        "    sandboxMode: readonly_shared",
        '    promptTemplate: "inspect workspace"',
        "edges: []",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(wsSched, ".grokbot", "workflows", "nightly-audit.yaml"),
      [
        "id: nightly-audit",
        'title: "夜间巡检 {{target}}"',
        "entryNodeId: inspect",
        "nodes:",
        "  - kind: task",
        "    nodeId: inspect",
        "    title: 只读巡检",
        "    agentType: scout",
        "    sandboxMode: readonly_shared",
        '    promptTemplate: "只读巡检模块 {{target}}"',
        "edges: []",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(globalSkillsDir, "global-dag-a", "SKILL.md"),
      "---\nname: global-dag-a\ndescription: DAG node A exclusive skill\n---\nDAG_A_BODY\n",
      "utf8",
    );
    writeFileSync(
      path.join(globalSkillsDir, "global-noise", "SKILL.md"),
      "---\nname: global-noise\ndescription: Unassigned global noise\n---\nNOISE_BODY\n",
      "utf8",
    );
    writeFileSync(
      path.join(wsLinear, ".agents", "skills", "repo-only", "SKILL.md"),
      "---\nname: repo-only\ndescription: Repo local skill\n---\nREPO_BODY\n",
      "utf8",
    );

    const db = openDatabase(":memory:");
    const snapshots = getSnapshotStore(db);
    const workflows = getWorkflowStore(db);
    const env: NodeJS.ProcessEnv = {
      DESK_SANDBOX_ROOT: path.join(root, "sandboxes"),
      DESK_GLOBAL_WORKFLOWS_DIR: globalWfDir,
    };
    const skillSessions = new SkillSessionManager(
      createSkillRuntime({ env, globalSkillsDir, builtinSkillsDir: null }),
    );
    let dagNodeAXml = "";
    let dagNodeBXml = "";

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const workspaceHooks = buildWorkspaceHooks(env);
    fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      workspace: getWorkspaceEngine(db),
      snapshots,
      workflows,
      env,
      workspaceHooks,
      skillSessions,
      driver: {
        ...createInertTurnDriver(),
        executeTurn: async (req) => {
          if (req.promptSpec.plane === "data" && req.toolSpec.plane === "data") {
            const text = req.promptSpec.inputText;
            const execDir = req.toolSpec.executionRootDir;
            const skillsXml = req.promptSpec.availableSkillsXml ?? "";
            if (text.includes("DAG_NODE_A_PROMPT")) dagNodeAXml = skillsXml;
            if (text.includes("DAG_NODE_B_PROMPT")) dagNodeBXml = skillsXml;
            if (text.includes("WF_LINEAR_VERIFY_NO_AUTOPROMOTE") && execDir) {
              writeWorkspaceFile(execDir, "src/feature.mjs", "export const migrated = () => 42;\n");
              writeWorkspaceFile(
                execDir,
                "test/feature.test.mjs",
                'import assert from "node:assert/strict"; import { migrated } from "../src/feature.mjs"; assert.equal(migrated(), 42);\n',
              );
              return makeCompletedTurnResult("单路迁移完成", {
                changedFiles: ["src/feature.mjs", "test/feature.test.mjs"],
              });
            }
            if (text.includes("WF_LINEAR_TASK_ONLY_RETAIN") && execDir) {
              writeWorkspaceFile(
                execDir,
                "src/unverified-draft.mjs",
                "export const draft = true;\n",
              );
              return makeCompletedTurnResult("草稿修改完成", {
                changedFiles: ["src/unverified-draft.mjs"],
              });
            }
          }
          return makeCompletedTurnResult("ok");
        },
      },
      onDrainMailbox: (t) => engine.drainMailbox(t),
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
    engine = createSessionTurnEngine(fx.ctx);

    const waitWorkflowStatus = async (topicId: string, runId: string, target: string) => {
      const match = () => {
        const list = listWorkflowsOp(fx.ctx, topicId);
        return (
          list.status === 200 &&
          list.data.workflowRuns.find((r) => r.id === runId)?.status === target
        );
      };
      if (match()) return;
      const ac = new AbortController();
      const cur = fx.events.cursor();
      try {
        for await (const _e of fx.events.follow(cur, ac.signal)) {
          if (match()) {
            ac.abort();
            return;
          }
        }
      } finally {
        ac.abort();
      }
    };

    try {
      // A. workflow_runs STRICT DDL index & CHECK constraints
      expect(
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'workflow_runs_by_topic_created'",
          )
          .get(),
      ).toBeTruthy();

      // B. DESK_GLOBAL_WORKFLOWS_DIR preset resolution
      const globalTopic = fx.ctx.createTopic({
        title: "Global Preset Topic",
        workspacePath: wsSched,
        capabilityPackIds: ["project_fs"],
      });
      const globalDispatched = dispatchWorkflowOp(fx.ctx, {
        topicId: globalTopic.id,
        presetId: "global-env-preset",
      });
      expect(globalDispatched.status).toBe(200);
      if (globalDispatched.status === 200) {
        expect(globalDispatched.data.workflowRun.presetSource).toBe("global");
        expect(globalDispatched.data.workflowRun.title).toBe("Env Global Preset");
        for (const col of [
          "blueprint_json",
          "node_states_json",
          "slot_threads_json",
          "edge_bounces_json",
        ]) {
          expect(() =>
            db
              .prepare(`UPDATE workflow_runs SET ${col} = '[]' WHERE id = ?`)
              .run(globalDispatched.data.workflowRun.id),
          ).toThrow(/CHECK constraint failed/);
        }
        await waitWorkflowStatus(globalTopic.id, globalDispatched.data.workflowRun.id, "completed");
      }

      // C. Scheduled YAML workflow {{target}} substitution
      const wfSched = getScheduleStore(fx.store).change(fx.ctx, {
        action: "create",
        topicId: globalTopic.id,
        kind: "once",
        runAt: new Date().toISOString(),
        workflowPresetId: "nightly-audit",
        workflowArgs: { target: "auth-gateway" },
      });
      expect(wfSched.status).toBe(201);
      if (wfSched.status === 201) {
        const tick = await runScheduleWithContextOp(fx.ctx, wfSched.data.id);
        expect(tick.status === 200 && tick.data.executed).toBe(true);
        const current = listWorkflowsOp(fx.ctx, globalTopic.id);
        const scheduledRunId =
          current.status === 200
            ? current.data.workflowRuns.find((r) => r.scheduleId === wfSched.data.id)?.id
            : undefined;
        if (!scheduledRunId) throw new Error("scheduled workflow did not start");
        await waitWorkflowStatus(globalTopic.id, scheduledRunId, "completed");
        const wfList = listWorkflowsOp(fx.ctx, globalTopic.id);
        expect(wfList.status).toBe(200);
        if (wfList.status === 200) {
          const launched = wfList.data.workflowRuns.find((r) => r.id === scheduledRunId);
          expect(launched?.triggerSource).toBe("schedule");
          expect(launched?.presetSource).toBe("project");
          expect(launched?.title).toBe("夜间巡检 auth-gateway");
        }
      }

      // D. Single-path workflow: terminal verify_gate auto-promotes WAL checkpoint & task-only retains snapshot
      const linearTopic = fx.ctx.createTopic({
        title: "Single-Path & DAG Skill Topic",
        workspacePath: wsLinear,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
      });
      const wfVerifyRes = dispatchWorkflowOp(fx.ctx, {
        topicId: linearTopic.id,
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
      if (wfVerifyRes.status === 200) {
        const vid = wfVerifyRes.data.workflowRun.id;
        await waitWorkflowStatus(linearTopic.id, vid, "completed");
        expect(workflows.getSummaryById(vid)?.mergedCheckpointId).toBeTruthy();
        expect(readFileSync(path.join(wsLinear, "src", "feature.mjs"), "utf8")).toContain(
          "migrated",
        );
      }

      const wfRetainRes = dispatchWorkflowOp(fx.ctx, {
        topicId: linearTopic.id,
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
      if (wfRetainRes.status === 200) {
        const rid = wfRetainRes.data.workflowRun.id;
        await waitWorkflowStatus(linearTopic.id, rid, "waiting_human");
        const manualPromo = promoteWorkflowBranchOp(fx.ctx, {
          workflowRunId: rid,
          branchKey: "main",
        });
        expect(manualPromo.status).toBe(200);
        expect(readFileSync(path.join(wsLinear, "src", "unverified-draft.mjs"), "utf8")).toContain(
          "draft = true",
        );
      }

      // E. 2-Node Workflow DAG global skill node isolation
      const dagRes = dispatchWorkflowOp(fx.ctx, {
        topicId: linearTopic.id,
        blueprint: {
          id: "dag-skill-isolation",
          title: "DAG 节点级全局技能隔离",
          entryNodeId: "node_a",
          autoPromoteOnVerify: false,
          nodes: [
            {
              kind: "task",
              nodeId: "node_a",
              title: "节点A挂载专属全局技能",
              agentType: "scout",
              sandboxMode: "readonly_shared",
              skills: ["global-dag-a"],
              promptTemplate: "DAG_NODE_A_PROMPT",
            },
            {
              kind: "task",
              nodeId: "node_b",
              title: "节点B零全局技能",
              agentType: "scout",
              sandboxMode: "readonly_shared",
              promptTemplate: "DAG_NODE_B_PROMPT",
            },
          ],
          edges: [{ kind: "next", edgeId: "e_ab", fromNodeId: "node_a", toNodeId: "node_b" }],
        },
      });
      expect(dagRes.status).toBe(200);
      if (dagRes.status === 200) {
        await waitWorkflowStatus(linearTopic.id, dagRes.data.workflowRun.id, "completed");
      }
      expect(dagNodeAXml).toContain('name="global-dag-a"');
      expect(dagNodeAXml).toContain('name="repo-only"');
      expect(dagNodeAXml).not.toContain('name="global-noise"');
      expect(dagNodeBXml).toContain('name="repo-only"');
      expect(dagNodeBXml).not.toContain('name="global-dag-a"');
      expect(dagNodeBXml).not.toContain('name="global-noise"');
    } finally {
      fx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

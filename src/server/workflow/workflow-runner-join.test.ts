import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type { WorkflowBlueprint, WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import { createAgentTurnDriver } from "../http/agent-turn-driver.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { createSessionTurnEngine } from "../session/session-turn-engine.js";
import { reconcileOrphansOnStartupOp } from "../session/startup-recovery.js";
import { settleSubagentTurnOp } from "../session/subagent-operations.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { dispatchWorkflowTool } from "../tools/dispatch-workflow.js";
import { editProjectFileTool } from "../tools/edit-project-file.js";
import { grepProjectFilesTool } from "../tools/grep-project-files.js";
import { listProjectFilesTool } from "../tools/list-project-files.js";
import { listTopicsTool } from "../tools/list-topics.js";
import { runProjectScript } from "../tools/project-exec.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { writeProjectFileTool } from "../tools/write-project-file.js";
import { settleForkedCoworkerTurnOp } from "../workspace/checkpoint-fork-operations.js";
import { getSnapshotStore } from "../workspace/snapshot-store.js";
import { getWorkspaceEngine, rewindCheckpointOp } from "../workspace/workspace-engine.js";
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
  cancelWorkflowOp,
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  listWorkflowsOp,
  promoteWorkflowBranchOp,
  resumeWorkflowOp,
} from "./workflow-runner.js";
import { getWorkflowStore } from "./workflow-store.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkflowTool,
  listTopicsTool,
  listProjectFilesTool,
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

function _sha256Hex(value: string): string {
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

  function makeScenarioHarness(host: string, mode: "join" | "lifecycle") {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-runner-"));
    const dbPath = path.join(root, "desk-wf.sqlite");
    const sandboxRoot = path.join(root, "sandboxes");

    const wsArena = path.join(root, "ws-arena");
    const wsTdd = path.join(root, "ws-tdd");
    const wsMerged = path.join(root, "ws-merged");
    const wsJoinSafety = path.join(root, "ws-join-safety");
    const wsShadow = path.join(root, "ws-shadow");
    const wsCrash = path.join(root, "ws-crash");

    const initialArenaApp = "export const answer = 0;\n";
    const initialTddCalc = "export const compute = () => 0;\n";
    const initialMergedA = "export const A = 1;\n";
    const initialMergedB = "export const B = 1;\n";
    const initialShadowTarget = "export const ok = false;\n";

    if (mode === "join") {
      mkdirSync(path.join(wsMerged, "src"), { recursive: true });
      mkdirSync(path.join(wsJoinSafety, "src"), { recursive: true });
      writeFileSync(path.join(wsMerged, "src", "a.mjs"), initialMergedA, "utf8");
      writeFileSync(path.join(wsMerged, "src", "b.mjs"), initialMergedB, "utf8");
      writeFileSync(
        path.join(wsMerged, "verify-branch-a.mjs"),
        'import { A } from "./src/a.mjs"; if (A !== 2) { console.error("BAD_A"); process.exit(1); }\n',
        "utf8",
      );
      writeFileSync(
        path.join(wsMerged, "verify-branch-b.mjs"),
        'import { B } from "./src/b.mjs"; if (B !== 2) { console.error("BAD_B"); process.exit(1); }\n',
        "utf8",
      );
      writeFileSync(
        path.join(wsMerged, "verify-merged.mjs"),
        [
          'import { A } from "./src/a.mjs";',
          'import { B } from "./src/b.mjs";',
          'if (A + B !== 3) { console.error("INTEGRATION_CONFLICT_SUM_" + (A + B)); process.exit(1); }',
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        path.join(wsJoinSafety, "src", "mod-a.mjs"),
        "export const A = 1; // SHARED_GREP_ANCHOR\n",
        "utf8",
      );
      writeFileSync(path.join(wsJoinSafety, "src", "mod-b.mjs"), "export const B = 1;\n", "utf8");
      writeFileSync(
        path.join(wsJoinSafety, "verify-rw-merged.mjs"),
        [
          'import { A } from "./src/mod-a.mjs";',
          'import { B } from "./src/mod-b.mjs";',
          'if (A + B !== 70) { console.error("RW_MERGED_SUM_" + (A + B)); process.exit(1); }',
          'console.log("RW_MERGED_OK_70");',
        ].join("\n"),
        "utf8",
      );
    } else {
      mkdirSync(path.join(wsShadow, "src"), { recursive: true });
      mkdirSync(path.join(wsCrash, "src"), { recursive: true });
      writeFileSync(path.join(wsShadow, "src", "target.mjs"), initialShadowTarget, "utf8");
      writeFileSync(
        path.join(wsShadow, "verify-heal.mjs"),
        'import { ok } from "./src/target.mjs"; if (!ok) { console.error("STILL_BROKEN"); process.exit(1); }\n',
        "utf8",
      );
      writeFileSync(path.join(wsCrash, "src", "note.txt"), "initial-crash-note\n", "utf8");
    }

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

    const getWorkflowStatus = (runId: string) => workflows.getById(runId)?.status;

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
      getWorkflowStatus,
      getWorkflowSummary,
      cleanup: () => {
        hostHandlers.delete(host);
        fx.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it.concurrent("2. enforces S_merged post-join VerifyGate and JoinNode safety matrix (grep readSet exclusion, cross-branch read + downstream VerifyGate, 1/2 half-branch failure guard)", async () => {
    const h = makeScenarioHarness("wf-join-safety.local", "join");
    const {
      fx,
      workflows,
      wsMerged,
      wsJoinSafety,
      initialMergedA,
      initialMergedB,
      waitForPredicate,
      getWorkflowStatus,
      getWorkflowSummary,
    } = h;
    try {
      const topicMerged = fx.ctx.createTopic({
        title: "Post-Merge Verify Topic",
        workspacePath: wsMerged,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      const topicJoinSafety = fx.ctx.createTopic({
        title: "Join Safety & Grep ReadSet Topic",
        workspacePath: wsJoinSafety,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      });
      await Promise.all([
        (async () => {
          // 2B. JoinNode -> VerifyGate (S_merged) catches post-merge integration break
          const postMergeBlueprint: WorkflowBlueprint = {
            id: "post-merge-verify-e2e",
            title: "合并后集成门禁拦截",
            entryNodeId: "entry",
            autoPromoteOnVerify: false,
            nodes: [
              {
                kind: "task",
                nodeId: "entry",
                title: "拆解分支",
                agentType: "scout",
                promptTemplate: "TAG_MERGED_ENTRY",
                sandboxMode: "readonly_shared",
              },
              {
                kind: "task",
                nodeId: "impl_a",
                title: "修改A",
                agentType: "general",
                promptTemplate: "TAG_MERGED_BRANCH_A",
                sandboxMode: "cow_isolated",
              },
              {
                kind: "verify_gate",
                nodeId: "verify_a",
                title: "验核A",
                gate: { kind: "script_exit_zero", command: "node verify-branch-a.mjs" },
                onFail: "escalate",
              },
              {
                kind: "task",
                nodeId: "impl_b",
                title: "修改B",
                agentType: "general",
                promptTemplate: "TAG_MERGED_BRANCH_B",
                sandboxMode: "cow_isolated",
              },
              {
                kind: "verify_gate",
                nodeId: "verify_b",
                title: "验核B",
                gate: { kind: "script_exit_zero", command: "node verify-branch-b.mjs" },
                onFail: "escalate",
              },
              {
                kind: "join",
                nodeId: "join_merged",
                title: "自动合流",
                joinMode: "auto_disjoint_merge",
                waitPolicy: "all_settled",
              },
              {
                kind: "verify_gate",
                nodeId: "verify_merged",
                title: "集成验核",
                gate: { kind: "script_exit_zero", command: "node verify-merged.mjs" },
                onFail: "escalate",
              },
            ],
            edges: [
              {
                kind: "fork",
                edgeId: "e_fork",
                fromNodeId: "entry",
                branches: [
                  { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                  { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
                ],
              },
              { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
              { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_merged" },
              { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
              { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_merged" },
              {
                kind: "next",
                edgeId: "e_j_vm",
                fromNodeId: "join_merged",
                toNodeId: "verify_merged",
              },
            ],
          };
          const mergedDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicMerged.id,
            blueprint: postMergeBlueprint,
          });
          expect(mergedDispatch.status).toBe(200);
          if (mergedDispatch.status !== 200) return;
          const mergedRunId = mergedDispatch.data.workflowRun.id;
          await waitForPredicate(() => {
            const s = getWorkflowStatus(mergedRunId);
            return Boolean(s && s !== "running");
          });
          const mergedFull = workflows.getById(mergedRunId);
          expect(mergedFull?.status).toBe("failed");
          expect(mergedFull?.nodeStates["branch_a:verify_a"]?.status).toBe("passed");
          expect(mergedFull?.nodeStates["branch_b:verify_b"]?.status).toBe("passed");
          expect(mergedFull?.nodeStates.join_merged?.status).toBe("passed");
          expect(mergedFull?.nodeStates.verify_merged?.status).toBe("failed");
          expect(mergedFull?.nodeStates.verify_merged?.errorMessage).toContain(
            "INTEGRATION_CONFLICT_SUM_4",
          );
          expect(readFileSync(path.join(wsMerged, "src", "a.mjs"), "utf8")).toBe(initialMergedA);
          expect(readFileSync(path.join(wsMerged, "src", "b.mjs"), "utf8")).toBe(initialMergedB);
        })(),
        (async () => {
          // 2C. Join safety matrix: (1) grep direct merge, (2) cross-branch read + downstream VerifyGate, (3) 1/2 half-branch failure guard
          const grepDirectDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicJoinSafety.id,
            blueprint: {
              id: "grep-direct-disjoint-merge",
              title: "检索不污染可串行化读集直接合流",
              entryNodeId: "entry",
              autoPromoteOnVerify: false,
              nodes: [
                {
                  kind: "task",
                  nodeId: "entry",
                  title: "拆解任务",
                  agentType: "scout",
                  promptTemplate: "TAG_JOIN_SAFETY_ENTRY",
                  sandboxMode: "readonly_shared",
                },
                {
                  kind: "task",
                  nodeId: "impl_a",
                  title: "修改A",
                  agentType: "general",
                  promptTemplate: "TAG_GREP_DIRECT_A",
                  sandboxMode: "cow_isolated",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_a",
                  title: "验核A",
                  gate: { kind: "files_exist", paths: ["src/mod-a.mjs"] },
                  onFail: "escalate",
                },
                {
                  kind: "task",
                  nodeId: "impl_b",
                  title: "检索并改B",
                  agentType: "general",
                  promptTemplate: "TAG_GREP_DIRECT_B",
                  sandboxMode: "cow_isolated",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_b",
                  title: "验核B",
                  gate: { kind: "files_exist", paths: ["src/mod-b.mjs"] },
                  onFail: "escalate",
                },
                {
                  kind: "join",
                  nodeId: "join_direct",
                  title: "直接合流",
                  joinMode: "auto_disjoint_merge",
                  waitPolicy: "all_settled",
                },
              ],
              edges: [
                {
                  kind: "fork",
                  edgeId: "e_fork",
                  fromNodeId: "entry",
                  branches: [
                    { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                    { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
                  ],
                },
                { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
                { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_direct" },
                { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
                { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_direct" },
              ],
            },
          });
          expect(grepDirectDispatch.status).toBe(200);
          if (grepDirectDispatch.status !== 200) return;
          const grepRunId = grepDirectDispatch.data.workflowRun.id;
          await waitForPredicate(() => {
            const s = getWorkflowStatus(grepRunId);
            return Boolean(s && s !== "running");
          });
          const grepRun = getWorkflowSummary(topicJoinSafety.id, grepRunId);
          expect(grepRun?.status).toBe("completed");
          expect(grepRun?.mergedCheckpointId).toBeTruthy();
          expect(readFileSync(path.join(wsJoinSafety, "src", "mod-a.mjs"), "utf8")).toBe(
            "export const A = 10; // SHARED_GREP_ANCHOR\n",
          );
          expect(readFileSync(path.join(wsJoinSafety, "src", "mod-b.mjs"), "utf8")).toBe(
            "export const B = 20;\n",
          );

          const rwDownstreamDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicJoinSafety.id,
            blueprint: {
              id: "rw-downstream-verified-merge",
              title: "下游门禁放行跨分支只读参考合流",
              entryNodeId: "entry",
              autoPromoteOnVerify: true,
              nodes: [
                {
                  kind: "task",
                  nodeId: "entry",
                  title: "拆解任务",
                  agentType: "scout",
                  promptTemplate: "TAG_JOIN_SAFETY_ENTRY",
                  sandboxMode: "readonly_shared",
                },
                {
                  kind: "task",
                  nodeId: "impl_a",
                  title: "读B改A",
                  agentType: "general",
                  promptTemplate: "TAG_RW_DOWNSTREAM_A",
                  sandboxMode: "cow_isolated",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_a",
                  title: "验核A",
                  gate: { kind: "files_exist", paths: ["src/mod-a.mjs"] },
                  onFail: "escalate",
                },
                {
                  kind: "task",
                  nodeId: "impl_b",
                  title: "读A改B",
                  agentType: "general",
                  promptTemplate: "TAG_RW_DOWNSTREAM_B",
                  sandboxMode: "cow_isolated",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_b",
                  title: "验核B",
                  gate: { kind: "files_exist", paths: ["src/mod-b.mjs"] },
                  onFail: "escalate",
                },
                {
                  kind: "join",
                  nodeId: "join_rw",
                  title: "沙箱合流",
                  joinMode: "auto_disjoint_merge",
                  waitPolicy: "all_settled",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_merged_rw",
                  title: "集成验核",
                  gate: { kind: "script_exit_zero", command: "node verify-rw-merged.mjs" },
                  onFail: "escalate",
                },
              ],
              edges: [
                {
                  kind: "fork",
                  edgeId: "e_fork",
                  fromNodeId: "entry",
                  branches: [
                    { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                    { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
                  ],
                },
                { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
                { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_rw" },
                { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
                { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_rw" },
                {
                  kind: "next",
                  edgeId: "e_j_vm",
                  fromNodeId: "join_rw",
                  toNodeId: "verify_merged_rw",
                },
              ],
            },
          });
          expect(rwDownstreamDispatch.status).toBe(200);
          if (rwDownstreamDispatch.status !== 200) return;
          const rwRunId = rwDownstreamDispatch.data.workflowRun.id;
          await waitForPredicate(() => {
            const s = getWorkflowStatus(rwRunId);
            return Boolean(s && s !== "running");
          });
          expect(getWorkflowSummary(topicJoinSafety.id, rwRunId)?.status).toBe("completed");
          expect(readFileSync(path.join(wsJoinSafety, "src", "mod-a.mjs"), "utf8")).toBe(
            "export const A = 30; // SHARED_GREP_ANCHOR\n",
          );
          expect(readFileSync(path.join(wsJoinSafety, "src", "mod-b.mjs"), "utf8")).toBe(
            "export const B = 40;\n",
          );
        })(),
        (async () => {
          const halfFailDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicJoinSafety.id,
            blueprint: {
              id: "half-branch-fail-guard",
              title: "半边分支失败阻断残缺早晋升",
              entryNodeId: "entry",
              autoPromoteOnVerify: false,
              nodes: [
                {
                  kind: "task",
                  nodeId: "entry",
                  title: "拆解任务",
                  agentType: "scout",
                  promptTemplate: "TAG_JOIN_SAFETY_ENTRY",
                  sandboxMode: "readonly_shared",
                },
                {
                  kind: "task",
                  nodeId: "impl_a",
                  title: "成功分支A",
                  agentType: "general",
                  promptTemplate: "TAG_HALF_FAIL_A",
                  sandboxMode: "cow_isolated",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_a",
                  title: "验核A通过",
                  gate: { kind: "files_exist", paths: ["src/half-a.mjs"] },
                  onFail: "escalate",
                },
                {
                  kind: "task",
                  nodeId: "impl_b",
                  title: "失败分支B",
                  agentType: "general",
                  promptTemplate: "TAG_HALF_FAIL_B",
                  sandboxMode: "cow_isolated",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_b",
                  title: "验核B失败",
                  gate: { kind: "files_exist", paths: ["src/half-b.mjs"] },
                  onFail: "escalate",
                },
                {
                  kind: "join",
                  nodeId: "join_half",
                  title: "拦截残缺合流",
                  joinMode: "auto_disjoint_merge",
                  waitPolicy: "all_settled",
                },
              ],
              edges: [
                {
                  kind: "fork",
                  edgeId: "e_fork",
                  fromNodeId: "entry",
                  branches: [
                    { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                    { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
                  ],
                },
                { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
                { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_half" },
                { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
                { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_half" },
              ],
            },
          });
          expect(halfFailDispatch.status).toBe(200);
          if (halfFailDispatch.status !== 200) return;
          const halfFailRunId = halfFailDispatch.data.workflowRun.id;
          await waitForPredicate(() => {
            const s = getWorkflowStatus(halfFailRunId);
            return Boolean(s && s !== "running");
          });
          const halfFailRun = getWorkflowSummary(topicJoinSafety.id, halfFailRunId);
          expect(halfFailRun?.status).toBe("waiting_human");
          expect(halfFailRun?.mergedCheckpointId).toBeNull();
          expect(existsSync(path.join(wsJoinSafety, "src", "half-a.mjs"))).toBe(false);
          expect(existsSync(path.join(wsJoinSafety, "src", "half-b-broken.mjs"))).toBe(false);

          const halfFailCards = fx.store
            .listAttentionItems()
            .filter((item) => item.topicId === topicJoinSafety.id && item.status === "open");
          const halfFailOpenCards = halfFailCards.filter((item) => {
            const p = item.payload as Record<string, unknown> | undefined;
            return p?.workflowRunId === halfFailRunId;
          });
          expect(halfFailOpenCards).toHaveLength(1);
          expect(halfFailOpenCards[0]?.type).toBe("NEED_DECISION");
          const halfFailPayload = halfFailOpenCards[0]?.payload as
            | Record<string, unknown>
            | undefined;
          expect(halfFailPayload?.workflowRunId).toBe(halfFailRunId);
          expect(halfFailPayload?.candidateBranchCount).toBe(2);
          expect([...((halfFailPayload?.options as string[] | undefined) ?? [])].sort()).toEqual([
            "branch_a",
            "branch_b",
          ]);
          expect(String(halfFailOpenCards[0]?.payload.summary ?? "")).toContain(
            "1/2 branch(es) verified",
          );
        })(),
      ]);
    } finally {
      h.cleanup();
    }
  });

  it.concurrent("3. drives shadow-self-heal quiet drop vs green review, cascading cancel/ro/autoPromote/resume, and SQLite startup crash recovery", async () => {
    const h = makeScenarioHarness("wf-lifecycle-crash.local", "lifecycle");
    const {
      fx,
      snapshots,
      dbPath,
      env,
      workspaceHooks,
      captured,
      wsShadow,
      wsCrash,
      initialShadowTarget,
      waitForPredicate,
      getWorkflowStatus,
      getWorkflowSummary,
    } = h;
    try {
      await Promise.all([
        (async () => {
          const topicShadow = fx.ctx.createTopic({
            title: "Shadow Self-Heal Topic",
            workspacePath: wsShadow,
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
            autoDispatch: true,
          });
          // 3. shadow-self-heal quiet drop vs green review
          const shadowFailDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicShadow.id,
            presetId: "shadow-self-heal",
            title: "影子静默失败",
            prompt: "TAG_SHADOW_FAIL 尝试修复",
            verifyCommand: "node verify-heal.mjs",
          });
          expect(shadowFailDispatch.status).toBe(200);
          if (shadowFailDispatch.status !== 200) return;
          const shadowFailId = shadowFailDispatch.data.workflowRun.id;
          await waitForPredicate(() => getWorkflowStatus(shadowFailId) === "dropped");
          expect(
            fx.store.listAttentionItems().filter((item) => item.topicId === topicShadow.id),
          ).toHaveLength(0);
          expect(readFileSync(path.join(wsShadow, "src", "target.mjs"), "utf8")).toBe(
            initialShadowTarget,
          );
          for (const s of snapshots.listByTopic(topicShadow.id, {
            workflowRunId: shadowFailId,
            limit: 10,
          })) {
            if (s.sandboxRelDir) expect(existsSync(s.sandboxRelDir)).toBe(false);
          }

          const shadowPassDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicShadow.id,
            presetId: "shadow-self-heal",
            title: "影子修复通过",
            prompt: "TAG_SHADOW_PASS 修复问题",
            verifyCommand: "node verify-heal.mjs",
          });
          expect(shadowPassDispatch.status).toBe(200);
          if (shadowPassDispatch.status !== 200) return;
          const shadowPassId = shadowPassDispatch.data.workflowRun.id;
          await waitForPredicate(() => getWorkflowStatus(shadowPassId) === "waiting_human");
          const shadowCards = fx.store
            .listAttentionItems()
            .filter((item) => item.topicId === topicShadow.id && item.status === "open");
          expect(shadowCards).toHaveLength(1);
          expect(shadowCards[0]?.type).toBe("READY_FOR_REVIEW");
          const shadowCardPayload = shadowCards[0]?.payload as Record<string, unknown> | undefined;
          expect(shadowCardPayload?.workflowRunId).toBe(shadowPassId);

          // 3B. Cascading cancelWorkflowOp + read-only auto-complete + autoPromoteOnVerify + resumeWorkflowOp
          const cancelDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicShadow.id,
            presetId: "shadow-self-heal",
            title: "级联终止验证",
            prompt: "TAG_CRASH_HANG 挂起等待级联取消",
            verifyCommand: "node verify-heal.mjs",
          });
          expect(cancelDispatch.status).toBe(200);
          if (cancelDispatch.status !== 200) return;
          const cancelRunId = cancelDispatch.data.workflowRun.id;
          let cancelSandboxDir = "";
          await waitForPredicate(() => {
            const snap = snapshots
              .listByTopic(topicShadow.id, { workflowRunId: cancelRunId, limit: 10 })
              .find(
                (s) =>
                  s.sandboxMode === "cow_isolated" &&
                  s.sandboxRelDir &&
                  existsSync(s.sandboxRelDir),
              );
            if (snap?.sandboxRelDir) {
              cancelSandboxDir = snap.sandboxRelDir;
              return true;
            }
            return false;
          });
          const cancelRes = cancelWorkflowOp(fx.ctx, { workflowRunId: cancelRunId });
          expect(cancelRes.status).toBe(200);
          if (cancelRes.status === 200) {
            expect(cancelRes.data.workflowRun.status).toBe("cancelled");
            expect(cancelRes.data.workflowRun.stoppedByUser).toBe(true);
          }
          expect(existsSync(cancelSandboxDir)).toBe(false);

          const roNoGateRes = dispatchWorkflowOp(fx.ctx, {
            topicId: topicShadow.id,
            blueprint: {
              id: "ro-no-gate",
              title: "无人工门禁只读流",
              entryNodeId: "inspect",
              autoPromoteOnVerify: false,
              nodes: [
                {
                  kind: "task",
                  nodeId: "inspect",
                  title: "只读巡检",
                  agentType: "scout",
                  sandboxMode: "readonly_shared",
                  promptTemplate: "TAG_READONLY_NO_HUMANGATE",
                },
              ],
              edges: [],
            },
          });
          expect(roNoGateRes.status).toBe(200);
          if (roNoGateRes.status === 200) {
            const roId = roNoGateRes.data.workflowRun.id;
            await waitForPredicate(() => getWorkflowStatus(roId) === "completed");
          }

          const autoPromoRes = dispatchWorkflowOp(fx.ctx, {
            topicId: topicShadow.id,
            blueprint: {
              id: "auto-promo-no-gate",
              title: "验证通过自动落盘流",
              entryNodeId: "impl",
              autoPromoteOnVerify: true,
              nodes: [
                {
                  kind: "task",
                  nodeId: "impl",
                  title: "隔离修改",
                  agentType: "worker",
                  sandboxMode: "cow_isolated",
                  promptTemplate: "TAG_AUTOPROMOTE_ON_VERIFY",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_file",
                  title: "文件实证",
                  gate: { kind: "files_exist", paths: ["src/auto-promoted.txt"] },
                  onFail: "escalate",
                },
              ],
              edges: [{ kind: "next", edgeId: "e1", fromNodeId: "impl", toNodeId: "verify_file" }],
            },
          });
          expect(autoPromoRes.status).toBe(200);
          if (autoPromoRes.status === 200) {
            const autoId = autoPromoRes.data.workflowRun.id;
            await waitForPredicate(() => getWorkflowStatus(autoId) === "completed");
            expect(getWorkflowSummary(topicShadow.id, autoId)?.mergedCheckpointId).toBeTruthy();
            expect(readFileSync(path.join(wsShadow, "src", "auto-promoted.txt"), "utf8")).toBe(
              "AUTO_WAL_OK\n",
            );
          }

          const resumeDispatch = dispatchWorkflowOp(fx.ctx, {
            topicId: topicShadow.id,
            blueprint: {
              id: "resume-two-step",
              title: "断点续跑验证流",
              entryNodeId: "step1",
              autoPromoteOnVerify: true,
              nodes: [
                {
                  kind: "task",
                  nodeId: "step1",
                  title: "首步落快照",
                  agentType: "worker",
                  sandboxMode: "cow_isolated",
                  promptTemplate: "TAG_RESUME_STEP1",
                },
                {
                  kind: "task",
                  nodeId: "step2",
                  title: "次步续跑",
                  agentType: "worker",
                  sandboxMode: "cow_isolated",
                  promptTemplate: "TAG_RESUME_STEP2",
                },
                {
                  kind: "verify_gate",
                  nodeId: "verify_step2",
                  title: "续跑实证",
                  gate: { kind: "files_exist", paths: ["src/step2.txt"] },
                  onFail: "escalate",
                },
              ],
              edges: [
                { kind: "next", edgeId: "e12", fromNodeId: "step1", toNodeId: "step2" },
                { kind: "next", edgeId: "e2v", fromNodeId: "step2", toNodeId: "verify_step2" },
              ],
            },
          });
          expect(resumeDispatch.status).toBe(200);
          if (resumeDispatch.status !== 200) return;
          const resumeRunId = resumeDispatch.data.workflowRun.id;
          await waitForPredicate(() => getWorkflowStatus(resumeRunId) === "failed");
          expect(captured.resumeStep1Calls).toBe(1);
          expect(captured.resumeStep2Calls).toBe(1);

          const resumeAction = resumeWorkflowOp(fx.ctx, { workflowRunId: resumeRunId });
          expect(resumeAction.status).toBe(200);
          await waitForPredicate(() => getWorkflowStatus(resumeRunId) === "completed");
          expect(captured.resumeStep1Calls).toBe(1);
          expect(captured.resumeStep2ReadContent).toContain("STEP1_SAVED");
          expect(readFileSync(path.join(wsShadow, "src", "step1.txt"), "utf8")).toBe(
            "STEP1_SAVED\n",
          );
          expect(readFileSync(path.join(wsShadow, "src", "step2.txt"), "utf8")).toBe(
            "STEP2_RESUMED\n",
          );
        })(),
        (async () => {
          // 4. Startup Crash Recovery over SQLite with an in-progress workflow_runs row
          let crashFx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
          let crashEngine!: ReturnType<typeof createSessionTurnEngine>;
          const crashDriver = createAgentTurnDriver({
            env,
            capabilityRegistry: createTopicCapabilityRegistry(
              (tid) => crashFx.store.getTopicCapabilityPackIds(tid),
              policyView,
            ),
            tools,
            workspaceHooks,
          });
          const crashDb = openDatabase(dbPath);
          const crashSnapshots = getSnapshotStore(crashDb);
          const crashWorkflows = getWorkflowStore(crashDb);
          crashFx = createNarrowRuntimeContextFixture({
            db: crashDb,
            ownsDb: true,
            workspace: getWorkspaceEngine(crashDb),
            snapshots: crashSnapshots,
            workflows: crashWorkflows,
            driver: crashDriver,
            env,
            workspaceHooks,
            onDrainMailbox: (target) => crashEngine.drainMailbox(target),
            onSpawnDelegatedTurn: (wid, task, owner, opts) =>
              crashEngine.spawnDelegatedTurn(wid, task, owner, opts),
            onTurnSettled: async (threadId, status) => {
              const handled = await settleSubagentTurnOp(crashFx.ctx, threadId, status);
              if (!handled) {
                settleForkedCoworkerTurnOp(crashFx.ctx, threadId);
                await handleWorkerTurnSettledOp(crashFx.ctx, threadId, status);
              }
            },
          });
          crashEngine = createSessionTurnEngine(crashFx.ctx);
          const topicCrash = crashFx.ctx.createTopic({
            title: "Crash Recovery Topic",
            workspacePath: wsCrash,
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
            autoDispatch: true,
          });

          const crashDispatch = dispatchWorkflowOp(crashFx.ctx, {
            topicId: topicCrash.id,
            presetId: "shadow-self-heal",
            title: "崩溃恢复验证",
            prompt: "TAG_CRASH_HANG 挂起模拟崩溃",
            verifyCommand: "node verify-heal.mjs",
          });
          expect(crashDispatch.status).toBe(200);
          if (crashDispatch.status !== 200) return;
          const crashRunId = crashDispatch.data.workflowRun.id;

          let orphanSandboxDir = "";
          const waitCrashPredicate = async (predicate: () => boolean): Promise<void> => {
            if (predicate()) return;
            const ac = new AbortController();
            const cursor = crashFx.events.cursor();
            try {
              for await (const _evt of crashFx.events.follow(cursor, ac.signal)) {
                if (predicate()) {
                  ac.abort();
                  return;
                }
              }
            } finally {
              ac.abort();
            }
          };
          await waitCrashPredicate(() => {
            const snap = crashSnapshots
              .listByTopic(topicCrash.id, { workflowRunId: crashRunId, limit: 10 })
              .find(
                (s) =>
                  s.sandboxMode === "cow_isolated" &&
                  s.sandboxRelDir &&
                  existsSync(s.sandboxRelDir),
              );
            if (snap?.sandboxRelDir) {
              orphanSandboxDir = snap.sandboxRelDir;
              return true;
            }
            return false;
          });

          // Abruptly close crashFx runtime (simulating crash while workflow_runs.status === "running")
          await crashFx.flushBackground();
          crashFx.close();

          // Open fresh runtime over same SQLite file -> confirm row was still "running" before startup recovery
          const db2 = openDatabase(dbPath);
          const snapshots2 = getSnapshotStore(db2);
          const workflows2 = getWorkflowStore(db2);
          const fx2 = createNarrowRuntimeContextFixture({
            db: db2,
            ownsDb: true,
            snapshots: snapshots2,
            workflows: workflows2,
            env,
            workspaceHooks,
          });
          expect(workflows2.getById(crashRunId)?.status).toBe("running");
          expect(existsSync(orphanSandboxDir)).toBe(true);

          reconcileOrphansOnStartupOp(fx2.ctx);

          const recovered = workflows2.getById(crashRunId);
          expect(recovered?.status).toBe("failed");
          expect(recovered?.nodeStates.shadow_fix?.status).toBe("failed");
          expect(recovered?.nodeStates.shadow_fix?.errorMessage).toBe("service_restarted");
          expect(existsSync(orphanSandboxDir)).toBe(false);
          const remainingActiveSnaps = snapshots2
            .listByTopic(topicCrash.id, { workflowRunId: crashRunId, limit: 20 })
            .filter((s) => s.status === "active");
          expect(remainingActiveSnaps).toHaveLength(0);
          fx2.close();
        })(),
      ]);
    } finally {
      h.cleanup();
    }
  });
});

import { selectTopicWorkflowSummaries } from "../session/desk-actions.js";
import { buildSituationXml } from "../session/desk-prompt-parts.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
} from "../session/driver-port.js";
import { createCoworkerSessionOp } from "../session/project-operations.js";
import type { ProjectToolRuntimeContext } from "../tools/define-tool.js";
import { commitPreparedCheckpoint, prepareCheckpointDiffAssets } from "../workspace/checkpoints.js";
import {
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  resolveSnapshotExecutionDir,
} from "../workspace/snapshot-operations.js";
import { SnapshotMergePolicy } from "../workspace/snapshot-policy.js";

const fxTool = (id: string) => {
  const found = tools.find((t) => t.descriptor.id === id);
  if (!found) throw new Error(`Missing fixture tool: ${id}`);
  return found;
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function computeTreeSha256(wsPath: string): string {
  return SnapshotMergePolicy.computeTreeSha256(scanWorkspaceManifest(wsPath));
}

function makeWorkspaceHooks() {
  return {
    listProjectFiles: (_topicId: string, wsPath: string | null) =>
      wsPath ? listWorkspaceTree(wsPath) : { ok: false, code: "workspace_not_bound" },
    readProjectFile: (
      _topicId: string,
      wsPath: string | null,
      relPath: string,
      options?: { offset?: number; limit?: number },
    ) =>
      wsPath
        ? readWorkspaceFileRange(wsPath, relPath, options)
        : { ok: false, code: "workspace_not_bound" },
    writeProjectFile: (
      _topicId: string,
      wsPath: string | null,
      relPath: string,
      content: string,
    ) =>
      wsPath
        ? writeWorkspaceFile(wsPath, relPath, content)
        : { ok: false, code: "workspace_not_bound" },
    editProjectFile: (
      _topicId: string,
      wsPath: string | null,
      input: Parameters<typeof editWorkspaceFile>[2] & { path: string },
    ) =>
      wsPath
        ? editWorkspaceFile(wsPath, input.path, input)
        : { ok: false, code: "workspace_not_bound" },
    runProjectScript: (wsPath: string | null) => ({
      ok: true,
      exitCode: 0,
      stdout: "VERIFY_OK\n",
      stderr: "",
      durationMs: 1,
      ...(wsPath ? { postExecTreeSha256: computeTreeSha256(wsPath) } : {}),
    }),
  };
}

function makeOkResult(
  text: string,
  extra?: Partial<AgentTurnExecutionResult["evidence"]>,
): AgentTurnExecutionResult {
  return {
    status: "completed",
    finalTurnText: text,
    lastAnyTurnText: text,
    stopReason: "stop",
    errorMessage: null,
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 1,
    historyStats: { historyTotal: 0, historyIncluded: 0, historyOmitted: 0 },
    evidence: {
      dispatchedWorkers: [],
      changedFiles: [],
      verificationNotes: [],
      askRequest: null,
      ...extra,
    },
  };
}

function createBranchLifecycleHarness(
  db: ReturnType<typeof openDatabase>,
  driver: AgentTurnDriver,
  env: NodeJS.ProcessEnv,
  hooks: ReturnType<typeof makeWorkspaceHooks>,
) {
  const snapshots = getSnapshotStore(db);
  const workflows = getWorkflowStore(db);
  let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
  let engine!: ReturnType<typeof createSessionTurnEngine>;
  fx = createNarrowRuntimeContextFixture({
    db,
    ownsDb: false,
    workspace: getWorkspaceEngine(db),
    snapshots,
    workflows,
    driver,
    env,
    workspaceHooks: hooks,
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
  return {
    workspace: getWorkspaceEngine(db),
    snapshots,
    workflows,
    desk: {
      store: fx.store,
      events: fx.events,
      ctx: fx.ctx,
      createTopic: fx.ctx.createTopic,
      sendMessage: (tid: string, body: Parameters<typeof engine.sendMessage>[1]) =>
        engine.sendMessage(tid, body),
      stop: () => fx.close(),
    },
  };
}

async function waitForWorkflowStatus(
  desk: ReturnType<typeof createBranchLifecycleHarness>["desk"],
  workflowRunId: string,
  expected: WorkflowRunSummary["status"],
): Promise<WorkflowRunSummary> {
  const workflows = getWorkflowStore(desk.store);
  const immediate = workflows.getSummaryById(workflowRunId);
  if (immediate?.status === expected) return immediate;
  const ac = new AbortController();
  try {
    for await (const frame of desk.events.follow(0, ac.signal)) {
      if (!frame) continue;
      const latest = workflows.getSummaryById(workflowRunId);
      if (latest?.status === expected) {
        return latest;
      }
      if (latest && (latest.status === "failed" || latest.status === "cancelled")) {
        throw new Error(
          `Workflow ${workflowRunId} terminated as ${latest.status} while waiting for ${expected}`,
        );
      }
    }
  } finally {
    ac.abort();
  }
  throw new Error(`Event stream ended before workflow ${workflowRunId} reached ${expected}`);
}

describe("concurrent candidate branches, cross-branch reads, drift promotion & multi-gen derivation", () => {
  const makeEnv = (root: string): NodeJS.ProcessEnv => ({
    DESK_SANDBOX_ROOT: path.join(root, "sandboxes"),
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
  });

  it.concurrent("1. isolates waiting_human candidate branches from main-workspace checkpoint rewind and reconciles orphan waiting_human workflows", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-branch-rewind-"));
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const resumeFile = path.join(ws, "resume.md");
    writeFileSync(resumeFile, "# V1 initial\n", "utf8");

    const db = openDatabase(":memory:");
    const env = makeEnv(root);
    const hooks = makeWorkspaceHooks();

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req: AgentTurnExecutionRequest) => {
        if (req.toolSpec.plane === "data") {
          const nodeId = req.toolSpec.workflowNodeId ?? "";
          if (nodeId === "prepare") {
            return makeOkResult("契约：直接修改根目录 resume.md");
          }
          const execRoot = req.toolSpec.executionRootDir;
          if (!execRoot) throw new Error("Missing executionRootDir for branch worker");
          const variant = nodeId.includes("branch_1") ? "# Branch A\n" : "# Branch B\n";
          writeWorkspaceFile(execRoot, "resume.md", variant);
          const treeSha = computeTreeSha256(execRoot);
          return makeOkResult(`已完成 ${nodeId}`, {
            changedFiles: ["resume.md"],
            fileMutations: [{ path: "resume.md", seq: 1 }],
            currentTreeSha256: treeSha,
          });
        }
        return makeOkResult("ok");
      },
    };

    const { snapshots, workflows, desk } = createBranchLifecycleHarness(db, driver, env, hooks);
    try {
      const topic = desk.createTopic({
        title: "简历优化",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      const m0 = {};
      const m1 = scanWorkspaceManifest(ws);
      const cp1 = commitPreparedCheckpoint(
        db,
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: m0,
          currentManifest: m1,
          taskId: null,
          kind: "task_complete",
          intentSummary: "初版简历 V1",
        }),
      );

      writeFileSync(resumeFile, "# V2 main\n", "utf8");
      const m2 = scanWorkspaceManifest(ws);
      const cp2 = commitPreparedCheckpoint(
        db,
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: m1,
          currentManifest: m2,
          taskId: null,
          kind: "task_complete",
          intentSummary: "主线改版 V2",
        }),
      );

      const dispatched = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        presetId: "arena-compare",
        title: "并发候选简历对比",
        prompt: "产出两版简历",
        verifyCommand: "node -e 0",
        branches: ["严谨架构版", "高并发实战版"],
      });
      expect(dispatched.status).toBe(200);
      if (dispatched.status !== 200) throw new Error("dispatch failed");
      const wfId = dispatched.data.workflowRun.id;

      const settled = await waitForWorkflowStatus(desk, wfId, "waiting_human");
      expect(settled.branches).toHaveLength(2);

      writeFileSync(path.join(ws, "fusion.md"), "# Bad fusion\n", "utf8");
      const m3 = scanWorkspaceManifest(ws);
      commitPreparedCheckpoint(
        db,
        prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: m2,
          currentManifest: m3,
          taskId: null,
          kind: "task_complete",
          intentSummary: "主线融合草稿 V3",
        }),
      );

      // Rewind main workspace back to checkpoint #2!
      const rewound = rewindCheckpointOp(desk.ctx, cp2.id);
      expect(rewound.status).toBe(200);
      expect(existsSync(path.join(ws, "fusion.md"))).toBe(false);
      expect(readFileSync(resumeFile, "utf8")).toBe("# V2 main\n");

      // Candidate branches & sandboxes & open attention MUST remain completely untouched!
      const afterRewind = workflows.getSummaryById(wfId);
      expect(afterRewind?.status).toBe("waiting_human");
      for (const br of afterRewind?.branches ?? []) {
        const snap = snapshots.getById(br.snapshotId);
        expect(snap?.status).toBe("verified");
        expect(Boolean(snap?.sandboxRelDir && existsSync(snap.sandboxRelDir))).toBe(true);
      }
      const openAttentions = desk.store
        .listAttentionItems({ status: "open", topicId: topic.id })
        .filter((item) => (item.payload as { workflowRunId?: string }).workflowRunId === wfId);
      expect(openAttentions).toHaveLength(1);

      // Simulate all non-root snapshots of wfId becoming dropped (orphan waiting_human state),
      // then rewind to cp1 -> orphan waiting_human workflow is automatically cancelled & attention dismissed!
      for (const br of afterRewind?.branches ?? []) {
        snapshots.dropSubtreeInTx(br.snapshotId);
      }
      expect(rewindCheckpointOp(desk.ctx, cp1.id).status).toBe(200);
      expect(workflows.getSummaryById(wfId)?.status).toBe("cancelled");
      const remainingOpen = desk.store
        .listAttentionItems({ status: "open", topicId: topic.id })
        .filter((item) => (item.payload as { workflowRunId?: string }).workflowRunId === wfId);
      expect(remainingOpen).toHaveLength(0);
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("2. persists CAS blobs on refresh, guards dropped cow_isolated snapshots against main-workspace fallback, and promotes human branch overlays with automatic rewind_backup on drift", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-branch-drift-"));
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "resume.md"), "line-0\n", "utf8");

    const db = openDatabase(":memory:");
    const env = makeEnv(root);
    const hooks = makeWorkspaceHooks();

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req: AgentTurnExecutionRequest) => {
        if (req.toolSpec.plane === "data") {
          const nodeId = req.toolSpec.workflowNodeId ?? "";
          if (nodeId === "prepare") return makeOkResult("契约就绪");
          const execRoot = req.toolSpec.executionRootDir as string;
          const body = nodeId.includes("branch_1") ? "branch-1-text\n" : "branch-2-winner\n";
          writeWorkspaceFile(execRoot, "resume.md", body);
          writeWorkspaceFile(execRoot, "highlights.md", `extra-${nodeId}\n`);
          const treeSha = computeTreeSha256(execRoot);
          return makeOkResult("done", {
            changedFiles: ["resume.md", "highlights.md"],
            fileMutations: [
              { path: "resume.md", seq: 1 },
              { path: "highlights.md", seq: 2 },
            ],
            currentTreeSha256: treeSha,
          });
        }
        return makeOkResult("ok");
      },
    };

    const { snapshots, workflows, desk } = createBranchLifecycleHarness(db, driver, env, hooks);
    try {
      const topic = desk.createTopic({
        title: "漂移合入验证",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      const dispatched = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        presetId: "arena-compare",
        title: "漂移容忍测试",
        prompt: "写简历",
        verifyCommand: "node -e 0",
        branches: ["方案A", "方案B"],
      });
      if (dispatched.status !== 200) throw new Error("dispatch failed");
      const wf = await waitForWorkflowStatus(desk, dispatched.data.workflowRun.id, "waiting_human");

      const branch1 = wf.branches.find((b) => b.branchKey === "branch_1");
      const branch2 = wf.branches.find((b) => b.branchKey === "branch_2");
      if (!branch1 || !branch2) throw new Error("missing branches");

      // CAS blobs for branch_2 outputs were persisted immediately upon branch settle!
      expect(existsSync(path.join(ws, ".desk", "blobs", sha256("branch-2-winner\n")))).toBe(true);

      // Drop branch_1 and write unrelated main-workspace file -> dropped snapshot must NEVER scan main workspace
      // and summary must report verifyStatus === "failed" even though verify_gate had passed!
      snapshots.dropSubtreeInTx(branch1.snapshotId);
      const droppedSnap = snapshots.getById(branch1.snapshotId);
      if (!droppedSnap) throw new Error("missing droppedSnap");
      expect(resolveSnapshotExecutionDir(snapshots, droppedSnap, ws).executionRootDir).toBeNull();

      writeFileSync(path.join(ws, "resume.md"), "main-drifted-edit\n", "utf8");
      writeFileSync(path.join(ws, "unrelated-notes.md"), "keep-me\n", "utf8");

      expect(promoteSnapshotOp(desk.ctx, { snapshotId: branch1.snapshotId })).toEqual({
        ok: false,
        code: "invalid_snapshot_status",
      });
      expect(
        snapshots
          .getById(branch1.snapshotId)
          ?.writeSet.some((w) => w.path === "unrelated-notes.md"),
      ).toBe(false);
      const summaryWithDropped = workflows.getSummaryById(wf.id);
      expect(
        summaryWithDropped?.branches.find((b) => b.branchKey === "branch_1")?.verifyStatus,
      ).toBe("failed");

      // Strict automated promotion on branch_2 detects live_workspace_drift,
      // while human promoteWorkflowBranch (adopt_branch_tree) succeeds, preserves unrelated-notes.md,
      // and creates an automatic rewind_backup checkpoint of main-drifted-edit!
      const strictRes = promoteSnapshotOp(desk.ctx, {
        snapshotId: branch2.snapshotId,
        strategy: "strict_patch",
      });
      expect(strictRes.ok).toBe(false);
      if (!strictRes.ok) {
        expect(strictRes.code).toBe("snapshot_conflict");
      }

      const humanPromo = promoteWorkflowBranchOp(desk.ctx, {
        workflowRunId: wf.id,
        branchKey: "branch_2",
      });
      expect(humanPromo.status).toBe(200);
      if (humanPromo.status !== 200) throw new Error("human promote failed");
      expect(humanPromo.data.backupCheckpointId).toBeTruthy();

      expect(readFileSync(path.join(ws, "resume.md"), "utf8")).toBe("branch-2-winner\n");
      expect(readFileSync(path.join(ws, "highlights.md"), "utf8")).toBe("extra-impl_branch_2\n");
      expect(readFileSync(path.join(ws, "unrelated-notes.md"), "utf8")).toBe("keep-me\n");

      // Rewinding to backupCheckpointId restores the drifted main-workspace edit cleanly!
      const backupId = humanPromo.data.backupCheckpointId as string;
      expect(rewindCheckpointOp(desk.ctx, backupId).status).toBe(200);
      expect(readFileSync(path.join(ws, "resume.md"), "utf8")).toBe("main-drifted-edit\n");
      expect(existsSync(path.join(ws, "highlights.md"))).toBe(false);
      expect(readFileSync(path.join(ws, "unrelated-notes.md"), "utf8")).toBe("keep-me\n");
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent("3. supports cross-branch read_project_file/list_project_files by snapshotId without polluting main freshness, and multi-generation derivation (B -> B1, B2) with cumulative promotion", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-branch-derive-"));
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "doc.md"), "base-v0\n", "utf8");

    const db = openDatabase(":memory:");
    const env = makeEnv(root);
    const hooks = makeWorkspaceHooks();

    let coworkerCrossBranchRead: unknown = null;
    let coworkerCrossBranchList: unknown = null;
    let resolveFuseTurn: (() => void) | null = null;
    let rejectFuseTurn: ((err: unknown) => void) | null = null;
    const fuseTurnDone = new Promise<void>((res, rej) => {
      resolveFuseTurn = res;
      rejectFuseTurn = rej;
    });

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      formatDeskUpdates: () => "<desk-updates></desk-updates>",
      formatDeskDispatch: () => "",
      distillTopicMemory: async () => ({
        ok: true,
        rawText: '{"noop":true,"candidates":[]}',
        noop: true,
        candidates: [],
      }),
      executeTurn: async (req: AgentTurnExecutionRequest) => {
        const toolSpec = req.toolSpec;
        if (toolSpec.plane !== "data") return makeOkResult("ok");
        const promptText = req.promptSpec.plane === "data" ? req.promptSpec.inputText : "";
        const execRoot = toolSpec.executionRootDir ?? toolSpec.topic.workspacePath;

        // Main-workspace coworker cross-branch read test ("B + D 融合")
        if (promptText.startsWith("FUSE_FROM:")) {
          const snapBId = promptText.slice("FUSE_FROM:".length).trim();
          const topicId = toolSpec.topic.id;
          const toolCtx: ProjectToolRuntimeContext = {
            executionRootDir: execRoot,
            listProjectFiles: () => hooks.listProjectFiles(topicId, execRoot),
            readProjectFile: (p, opts) => hooks.readProjectFile(topicId, execRoot, p, opts),
            writeProjectFile: (p, c) => hooks.writeProjectFile(topicId, execRoot, p, c),
            editProjectFile: (inp) => hooks.editProjectFile?.(topicId, execRoot, inp),
            ...(toolSpec.listSnapshotFiles
              ? { listSnapshotFiles: (sid: string) => toolSpec.listSnapshotFiles?.(sid) }
              : {}),
            ...(toolSpec.readSnapshotFile
              ? { readSnapshotFile: (inp) => toolSpec.readSnapshotFile?.(inp) }
              : {}),
          };

          // Seed main-workspace freshness receipt for doc.md ("base-v0\n")
          const mainRead = await fxTool("read_project_file").execute(toolCtx, { path: "doc.md" });
          desk.store.receipts.recordTurnExecutions({
            threadId: req.threadId,
            runId: req.runId,
            workspacePath: ws,
            executionRootDir: execRoot,
            executions: [
              {
                seq: 1,
                toolCallId: "tc-read-main",
                toolName: "read_project_file",
                args: { path: "doc.md" },
                ok: !mainRead.isError,
                durationMs: 1,
                rawOutput: JSON.stringify(mainRead.details),
              },
            ],
          });

          const listSnapRes = await fxTool("list_project_files").execute(toolCtx, {
            snapshotId: snapBId,
          });
          coworkerCrossBranchList = listSnapRes.details;

          const readSnapOnly = await fxTool("read_project_file").execute(toolCtx, {
            path: "b-only.md",
            snapshotId: snapBId,
          });
          coworkerCrossBranchRead = readSnapOnly.details;

          // Cross-branch read of doc.md (which has "gen1-B\n" in snapshot B!)
          const readSnapDoc = await fxTool("read_project_file").execute(toolCtx, {
            path: "doc.md",
            snapshotId: snapBId,
          });
          desk.store.receipts.recordTurnExecutions({
            threadId: req.threadId,
            runId: req.runId,
            workspacePath: ws,
            executionRootDir: execRoot,
            executions: [
              {
                seq: 2,
                toolCallId: "tc-read-snap",
                toolName: "read_project_file",
                args: { path: "doc.md", snapshotId: snapBId },
                ok: !readSnapDoc.isError,
                durationMs: 1,
                rawOutput: JSON.stringify(readSnapDoc.details),
              },
            ],
          });

          try {
            // Freshness check on main-workspace doc.md MUST remain ok (not poisoned by snapshot B's read)!
            expect(toolSpec.checkFileWriteFreshness?.("doc.md")).toEqual({ ok: true });
            const editRes = await fxTool("edit_project_file").execute(toolCtx, {
              path: "doc.md",
              oldText: "base-v0",
              newText: "base-v0-checked",
            });
            expect(editRes.isError).toBe(false);
            await fxTool("write_project_file").execute(toolCtx, {
              path: "doc.md",
              content: "base-v0\n",
            });
            resolveFuseTurn?.();
            return makeOkResult("融合审阅完成");
          } catch (err) {
            rejectFuseTurn?.(err);
            throw err;
          }
        }

        const nodeId = toolSpec.workflowNodeId ?? "";
        if (nodeId === "prepare") {
          return makeOkResult("契约确认");
        }
        if (!execRoot) throw new Error("Missing execRoot");
        const isGen2 = promptText.includes("GEN2_DERIVE");

        if (!isGen2) {
          if (nodeId.includes("branch_1")) {
            writeWorkspaceFile(execRoot, "doc.md", "gen1-A\n");
          } else {
            writeWorkspaceFile(execRoot, "doc.md", "gen1-B\n");
            writeWorkspaceFile(execRoot, "b-only.md", "created-in-B\n");
          }
        } else {
          // Generation 2 (B1, B2) MUST inherit B's uncommitted files ("gen1-B\n" and "created-in-B\n")!
          expect(readFileSync(path.join(execRoot, "doc.md"), "utf8")).toBe("gen1-B\n");
          expect(readFileSync(path.join(execRoot, "b-only.md"), "utf8")).toBe("created-in-B\n");
          if (nodeId.includes("branch_1")) {
            writeWorkspaceFile(execRoot, "doc.md", "gen2-B1\n");
          } else {
            writeWorkspaceFile(execRoot, "doc.md", "gen2-B2-final\n");
            writeWorkspaceFile(execRoot, "b2-extra.md", "added-in-B2\n");
          }
        }

        const treeSha = computeTreeSha256(execRoot);
        return makeOkResult("done", {
          changedFiles: ["doc.md"],
          fileMutations: [{ path: "doc.md", seq: 1 }],
          currentTreeSha256: treeSha,
        });
      },
    };

    const { snapshots, workflows, desk } = createBranchLifecycleHarness(db, driver, env, hooks);
    try {
      const topic = desk.createTopic({
        title: "多代分支衍生",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      // Generation 1: A & B
      const gen1Res = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        presetId: "arena-compare",
        title: "第一代赛马",
        prompt: "GEN1",
        verifyCommand: "node -e 0",
        branches: ["方案A", "方案B"],
      });
      if (gen1Res.status !== 200) throw new Error("gen1 dispatch failed");
      const wf1 = await waitForWorkflowStatus(desk, gen1Res.data.workflowRun.id, "waiting_human");
      const branchB = wf1.branches.find((b) => b.branchKey === "branch_2");
      if (!branchB) throw new Error("missing branch_2");

      // Verify Position 3 <desk-situation> exposes candidate branch snapshotId & files to Secretary!
      const workflowsForSituation = selectTopicWorkflowSummaries(
        workflows.listSummariesByTopic(topic.id, 30),
      );
      const situationXml = buildSituationXml({
        openAttentionCount: 1,
        topics: [
          {
            topicId: topic.id,
            title: topic.title,
            openAttentionCount: 1,
            activeCoworkerCount: 0,
            maxActiveCoworkers: 4,
            workers: [],
            workflows: workflowsForSituation,
          },
        ],
      });
      expect(situationXml.xml).toContain(`snapshotId="${branchB.snapshotId}"`);
      expect(situationXml.xml).toContain("b-only.md");

      // Cross-branch read from a main-workspace coworker ("B + D 融合")
      const sessionCreated = createCoworkerSessionOp(desk.ctx, {
        topicId: topic.id,
        name: "融合执行者",
      });
      if (sessionCreated.status !== 201) throw new Error("createCoworkerSession failed");
      const coworkerId = sessionCreated.data.id;
      await desk.sendMessage(coworkerId, {
        submissionId: "sub-fuse-1",
        text: `FUSE_FROM:${branchB.snapshotId}`,
      });
      await fuseTurnDone;

      expect(coworkerCrossBranchList).toMatchObject({
        ok: true,
        snapshotId: branchB.snapshotId,
      });
      expect(coworkerCrossBranchRead).toMatchObject({
        ok: true,
        snapshotId: branchB.snapshotId,
        path: "b-only.md",
        content: "created-in-B\n",
      });

      // Generation 2: Derive B1 & B2 from Branch B (without promoting B to main workspace!)
      expect(existsSync(path.join(ws, "b-only.md"))).toBe(false);
      const gen2Res = dispatchWorkflowOp(desk.ctx, {
        topicId: topic.id,
        baseSnapshotId: branchB.snapshotId,
        presetId: "arena-compare",
        title: "基于方案B继续衍生",
        prompt: "GEN2_DERIVE",
        verifyCommand: "node -e 0",
        branches: ["B1子方案", "B2子方案"],
      });
      expect(gen2Res.status).toBe(200);
      if (gen2Res.status !== 200) throw new Error("gen2 dispatch failed");
      const wf2 = await waitForWorkflowStatus(desk, gen2Res.data.workflowRun.id, "waiting_human");

      expect(wf2.derivedFrom).toEqual({
        snapshotId: branchB.snapshotId,
        branchKey: "branch_2",
        workflowRunId: wf1.id,
      });

      const branchB2 = wf2.branches.find((b) => b.branchKey === "branch_2");
      if (!branchB2) throw new Error("missing B2");
      expect(branchB2.writeSet.map((w) => w.path).sort()).toEqual([
        "b-only.md",
        "b2-extra.md",
        "doc.md",
      ]);

      // Diff inspector against="base" shows cumulative diff from main baseline ("base-v0") -> "gen2-B2-final"
      const diffRes = snapshots.readFileDiff({
        topicId: topic.id,
        workspacePath: ws,
        snapshotId: branchB2.snapshotId,
        relPath: "doc.md",
        against: "base",
      });
      expect(diffRes.ok).toBe(true);
      if (diffRes.ok) {
        expect(diffRes.diff.baseText).toBe("base-v0\n");
        expect(diffRes.diff.branchText).toBe("gen2-B2-final\n");
        expect(diffRes.diff.unifiedDiff).toContain("-base-v0");
        expect(diffRes.diff.unifiedDiff).toContain("+gen2-B2-final");
      }

      // Promoting B2 applies cumulative (main -> B -> B2) files AND settles both wf2 and parent wf1!
      const promoB2 = promoteWorkflowBranchOp(desk.ctx, {
        workflowRunId: wf2.id,
        branchKey: "branch_2",
      });
      expect(promoB2.status).toBe(200);
      expect(readFileSync(path.join(ws, "doc.md"), "utf8")).toBe("gen2-B2-final\n");
      expect(readFileSync(path.join(ws, "b-only.md"), "utf8")).toBe("created-in-B\n");
      expect(readFileSync(path.join(ws, "b2-extra.md"), "utf8")).toBe("added-in-B2\n");

      expect(workflows.getSummaryById(wf2.id)?.status).toBe("completed");
      expect(workflows.getSummaryById(wf1.id)?.status).toBe("completed");
      expect(snapshots.getById(branchB.snapshotId)?.status).toBe("promoted");
      const openWfAttentions = desk.store
        .listAttentionItems({ status: "open", topicId: topic.id })
        .filter((item) => {
          const id = (item.payload as { workflowRunId?: string }).workflowRunId;
          return id === wf1.id || id === wf2.id;
        });
      expect(openWfAttentions).toHaveLength(0);

      const postPromoRefresh = refreshSnapshotStateOp(
        { store: desk.store, snapshots, env } as Parameters<typeof refreshSnapshotStateOp>[0],
        branchB2.snapshotId,
      );
      expect(postPromoRefresh.ok).toBe(true);
    } finally {
      desk.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../contracts/agent-primitives.js";
import type { WorkflowBlueprint } from "../contracts/workflow-schemas.js";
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
import { reconcileOrphansOnStartupOp } from "./startup-recovery.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import {
  cancelWorkflowOp,
  dispatchWorkflowOp,
  handleWorkerTurnSettledOp,
  listWorkflowsOp,
  resumeWorkflowOp,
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

    const getWorkflowStatus = (runId: string) => fx.store.workflows.getById(runId)?.status;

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
          const mergedFull = fx.store.workflows.getById(mergedRunId);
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
          for (const s of fx.store.snapshots.listByTopic(topicShadow.id, {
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
            const snap = fx.store.snapshots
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
              TEST_TOOL_POLICY_VIEW,
            ),
            tools: TEST_DEFINED_TOOLS,
            workspaceHooks,
          });
          crashFx = createNarrowRuntimeContextFixture({
            dbPath,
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
            const snap = crashFx.store.snapshots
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
          const fx2 = createNarrowRuntimeContextFixture({
            dbPath,
            env,
            workspaceHooks,
          });
          expect(fx2.store.workflows.getById(crashRunId)?.status).toBe("running");
          expect(existsSync(orphanSandboxDir)).toBe(true);

          reconcileOrphansOnStartupOp(fx2.ctx);

          const recovered = fx2.store.workflows.getById(crashRunId);
          expect(recovered?.status).toBe("failed");
          expect(recovered?.nodeStates.shadow_fix?.status).toBe("failed");
          expect(recovered?.nodeStates.shadow_fix?.errorMessage).toBe("service_restarted");
          expect(existsSync(orphanSandboxDir)).toBe(false);
          const remainingActiveSnaps = fx2.store.snapshots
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

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import type { WorkflowBlueprint, WorkflowRunSummary } from "../../shared/workflow-protocol.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { getScheduleStore } from "../schedule/schedule-runner.js";
import {
  createInertTurnDriver,
  extractLastUserDecoded,
  extractLastUserRaw,
  getCurrentTurnToolMessages,
  makeCompletedTurnResult,
  readWireMsgText as readMsgText,
  sseText,
  sseTools,
  type WireReq,
} from "../session/driver-test-fixture.js";
import { createNarrowRuntimeContextFixture } from "../session/narrow-runtime-fixture.js";
import { settleForkedCoworkerTurnOp } from "../session/session-checkpoints.js";
import { createAgentTurnDriver } from "../session/session-driver.js";
import { PromptSegments } from "../session/session-prompts.js";
import { SkillSessionManager } from "../session/session-skills.js";
import {
  promoteSnapshotOp,
  refreshSnapshotStateOp,
  resolveSnapshotExecutionDir,
} from "../session/session-snapshots.js";
import { createSessionTurnEngine } from "../session/session-turn-engine.js";
import type {
  AgentTurnDriver,
  AgentTurnExecutionRequest,
  AgentTurnExecutionResult,
} from "../session/session-types.js";
import { reconcileOrphansOnStartupOp } from "../session/worker-lifecycle.js";
import { ALL_DEFINED_TOOLS } from "../tools/registry.js";
import {
  createTopicCapabilityRegistry,
  defineToolSet,
  type ToolContext,
} from "../tools/tool-core.js";
import { insertCheckpoint, prepareCheckpointDiffAssets } from "../workspace/checkpoints.js";
import { getSnapshotStore, SnapshotMergePolicy } from "../workspace/snapshots.js";
import { scanWorkspaceManifest, writeWorkspaceFile } from "../workspace/workspace-fs.js";
import { createWorkflowRunner } from "./workflow-runner.js";
import { getWorkflowStore } from "./workflow-store.js";

const WORKFLOW_TEST_TOOL_IDS = new Set([
  "dispatch_workflow",
  "inspect_receipt",
  "list_topics",
  "list_project_files",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "grep_project_files",
  "run_project_script",
]);
const { tools, policyView } = defineToolSet(
  ALL_DEFINED_TOOLS.filter((t) => WORKFLOW_TEST_TOOL_IDS.has(t.descriptor.id)),
);

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function getToolNameSet(req: WireReq): Set<string> {
  return new Set(
    (req.tools ?? [])
      .map((t) => (t.type === "function" ? t.function?.name : t.name) ?? "")
      .filter(Boolean),
  );
}

type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

describe("workflow-runner admission queue & rollback fencing", () => {
  it.each(["queued", "waiting", "secondMount", "closed", "rolledBack"] as const)(
    "admits exactly the live workflow turns when cancellation is %s",
    async (phase) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-cancel-"));
      const db = openDatabase(":memory:");
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const workflows = getWorkflowStore(db);
      const fx = createNarrowRuntimeContextFixture({
        db,
        workflows,
        snapshots: getSnapshotStore(db),
        env: { DESK_MAX_CONCURRENT_WORKFLOW_TURNS: "1" },
        onSpawnDelegatedTurn: async () => blocked,
      });
      try {
        const topic = fx.ctx.createTopic({
          title: "queue",
          workspacePath: root,
          capabilityPackIds: ["project_fs"],
          autoDispatch: false,
        });
        function start(title: string) {
          const res = fx.workflowRunner.dispatch({
            topicId: topic.id,
            blueprint: {
              title,
              entryNodeId: "a",
              autoPromoteOnVerify: false,
              edges: [],
              nodes: [
                {
                  nodeId: "a",
                  kind: "task",
                  agentType: "worker",
                  title,
                  promptTemplate: title,
                  sandboxMode: "readonly_shared",
                },
              ],
            },
          });
          if (res.status !== 200) throw new Error(JSON.stringify(res));
          return res.data.workflowRun.id;
        }
        start("first");
        const next = start("next");
        await fx.flushBackground();
        expect(fx.delegatedSpawns).toHaveLength(0);
        if (phase !== "queued") {
          await nextImmediate();
          expect(fx.delegatedSpawns).toHaveLength(1);
        }
        const secondRunner = createWorkflowRunner({
          store: fx.store,
          workflows: getWorkflowStore(db),
          snapshots: fx.ctx.snapshots,
          liveHandles: fx.liveHandles,
          emitUpdate: fx.events.emitUpdate,
          env: fx.ctx.env,
          isClosed: fx.ctx.isClosed,
          drainMailbox: fx.ctx.drainMailbox,
          runGuarded: fx.ctx.runGuarded,
          spawnDelegatedTurn: fx.ctx.spawnDelegatedTurn,
        });
        const cancel = () =>
          expect(
            (phase === "secondMount" ? secondRunner : fx.workflowRunner).cancel({
              workflowRunId: next,
            }).status,
          ).toBe(200);
        if (phase === "closed") fx.close();
        else if (phase === "rolledBack") {
          expect(() =>
            fx.store.transaction(() => {
              cancel();
              throw new Error("rollback");
            }),
          ).toThrow("rollback");
          expect(workflows.getById(next)?.status).toBe("running");
        } else {
          cancel();
          expect(workflows.getById(next)?.status).toBe("cancelled");
        }
        release();
        await nextImmediate();
        await fx.flushBackground();
        expect(fx.delegatedSpawns).toHaveLength(phase === "rolledBack" ? 2 : 1);
      } finally {
        release();
        fx.close();
        db.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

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

  function makeScenarioHarness(
    host: string,
    mode: "arena-tdd" | "join" | "lifecycle" = "arena-tdd",
  ) {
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

    if (mode === "arena-tdd") {
      for (const ws of [wsArena, wsTdd]) {
        mkdirSync(path.join(ws, "src"), { recursive: true });
      }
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
    } else if (mode === "join") {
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
              args: {
                path: "src/auto-promoted.txt",
                content: "AUTO_WAL_OK\n",
              },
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
                args: {
                  path: "src/app.mjs",
                  content: "export const answer = 101;\n",
                },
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
                args: {
                  path: "src/app.mjs",
                  content: "export const answer = 202;\n",
                },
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
                args: {
                  path: "src/hijack.mjs",
                  content: "export const hacked = true;\n",
                },
              },
              {
                name: "write_project_file",
                args: {
                  path: "tests/calc.spec.txt",
                  content: "compute() must return 77\n",
                },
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
                  args: {
                    path: "src/calc.mjs",
                    content: "export const compute = () => 77;\n",
                  },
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
                args: {
                  path: "src/calc.mjs",
                  content: "export const compute = () => 13;\n",
                },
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
            {
              name: "run_project_script",
              args: { command: "node verify-branch-a.mjs" },
            },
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
            {
              name: "run_project_script",
              args: { command: "node verify-branch-b.mjs" },
            },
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
            {
              name: "grep_project_files",
              args: { pattern: "SHARED_GREP_ANCHOR" },
            },
            {
              name: "write_project_file",
              args: {
                path: "src/mod-b.mjs",
                content: "export const B = 20;\n",
              },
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
              args: {
                path: "src/mod-b.mjs",
                content: "export const B = 40;\n",
              },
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
              args: {
                path: "src/half-a.mjs",
                content: "export const HA = 1;\n",
              },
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
              args: {
                path: "src/half-b-broken.mjs",
                content: "export const HB = 0;\n",
              },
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
              args: {
                path: "src/target.mjs",
                content: "export const ok = false; // retry\n",
              },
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
              args: {
                path: "src/target.mjs",
                content: "export const ok = true;\n",
              },
            },
            {
              name: "run_project_script",
              args: { command: "node verify-heal.mjs" },
            },
          ]);
        }
        return sseText("影子修复成功并验证通过。");
      }

      return sseText("ok");
    });

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => fx.store.getTopicCapabilityPackIds(tid),
        policyView,
      ),
      tools,
    });
    const db = openDatabase(":memory:");
    const snapshots = getSnapshotStore(db);
    const workflows = getWorkflowStore(db);
    fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      snapshots,
      workflows,
      driver,
      env,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
      onTurnSettled: async (threadId, status) => {
        const handled = await fx.ctx.settleSubagentTurn(threadId, status);
        if (!handled) {
          settleForkedCoworkerTurnOp(fx.ctx, threadId);
          await fx.workflowRunner.handleWorkerTurnSettled(threadId, status);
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
      const list = workflows.queryTopicSummaries(topicId);
      if (list.status !== 200) return undefined;
      return list.data.workflowRuns.find((r) => r.id === runId);
    };

    return {
      root,
      dbPath,
      env,
      fx,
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
          const arenaList = workflows.queryTopicSummaries(topicArena.id);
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
            .listByTopic(topicArena.id, {
              workflowRunId: arenaRun.id,
              limit: 20,
            })
            .filter((s) => s.sandboxRelDir !== null);
          expect(arenaSandboxes).toHaveLength(2);
          for (const s of arenaSandboxes) {
            expect(existsSync(String(s.sandboxRelDir))).toBe(true);
          }

          // Promote winner branch_1
          const arenaPromo = fx.workflowRunner.promoteBranch({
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
          const tddDispatch = fx.workflowRunner.dispatch({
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
          const tddPromo = fx.workflowRunner.promoteBranch({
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
              {
                name: "grep_project_files",
                args: { pattern: "POLICY_MARKER" },
              },
            ]);
          }
          return sseText("已完成配额接口与策略常量探查。");
        }
        const anchorMatch = /#(r_[A-Za-z0-9_]+)/.exec(lastUser);
        const upstreamAnchor = anchorMatch?.[1] ?? "r_missing_0";

        if (lastUser.includes("分支A")) {
          if (toolResults.length === 0) {
            return sseTools([
              {
                name: "inspect_receipt",
                args: { receipt_id: `#${upstreamAnchor}` },
              },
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
              {
                name: "run_project_script",
                args: { command: "node verify-arena.mjs" },
              },
            ]);
          }
          return sseText("分支A已复用上游切片与存根完成实现。");
        }
        if (lastUser.includes("分支B")) {
          if (toolResults.length === 0) {
            return sseTools([
              {
                name: "inspect_receipt",
                args: { receipt_id: otherTopicReceiptId || "r_none_1" },
              },
              {
                name: "inspect_receipt",
                args: { receipt_id: upstreamAnchor },
              },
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
              {
                name: "run_project_script",
                args: { command: "node verify-arena.mjs" },
              },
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
          return sseTools([
            {
              name: "inspect_receipt",
              args: { receipt_id: upstreamReceiptId },
            },
          ]);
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
                args: {
                  path: "tests/adder.spec.txt",
                  content: "addTwo(5) === 7\n",
                },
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
                args: {
                  path: "src/adder.mjs",
                  content: "export const addTwo = (n) => n + 2;\n",
                },
              },
              {
                name: "run_project_script",
                args: { command: "node verify-slot.mjs" },
              },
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
      });
      const db = openDatabase(":memory:");
      const snapshots = getSnapshotStore(db);
      const workflows = getWorkflowStore(db);
      fx = createNarrowRuntimeContextFixture({
        db,
        ownsDb: true,
        snapshots,
        workflows,
        driver,
        env,
        onDrainMailbox: (target) => engine.drainMailbox(target),
        onSpawnDelegatedTurn: (wid, task, owner, opts) =>
          engine.spawnDelegatedTurn(wid, task, owner, opts),
        onTurnSettled: async (threadId, status) => {
          const handled = await fx.ctx.settleSubagentTurn(threadId, status);
          if (!handled) {
            settleForkedCoworkerTurnOp(fx.ctx, threadId);
            await fx.workflowRunner.handleWorkerTurnSettled(threadId, status);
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
      const arenaDispatch = fx.workflowRunner.dispatch({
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
      const testerDispatch = fx.workflowRunner.dispatch({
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
            {
              kind: "next",
              edgeId: "e1",
              fromNodeId: "write_spec",
              toNodeId: "gate_spec_file",
            },
            {
              kind: "next",
              edgeId: "e2",
              fromNodeId: "gate_spec_file",
              toNodeId: "impl_ledger",
            },
            {
              kind: "next",
              edgeId: "e3",
              fromNodeId: "impl_ledger",
              toNodeId: "gate_ledger_pass",
            },
          ],
        },
      });
      expect(testerDispatch.status).toBe(200);
      if (testerDispatch.status !== 200) return;
      // Step 3: tdd-critic-loop shared sessionSlot ("critic") deduplication
      const slotDispatch = fx.workflowRunner.dispatch({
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
    mkdirSync(path.join(wsLinear, ".agents", "skills", "repo-only"), {
      recursive: true,
    });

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
    const skillSessions = new SkillSessionManager({
      env,
      globalSkillsDir,
      builtinSkillsDir: null,
    });
    let dagNodeAXml = "";
    let dagNodeBXml = "";

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      snapshots,
      workflows,
      env,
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
        const handled = await fx.ctx.settleSubagentTurn(threadId, status);
        if (!handled) {
          settleForkedCoworkerTurnOp(fx.ctx, threadId);
          await fx.workflowRunner.handleWorkerTurnSettled(threadId, status);
        }
      },
    });
    engine = createSessionTurnEngine(fx.ctx);

    const waitWorkflowStatus = async (topicId: string, runId: string, target: string) => {
      const match = () => {
        const list = workflows.queryTopicSummaries(topicId);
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
      const globalDispatched = fx.workflowRunner.dispatch({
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
        const tick = await fx.scheduleRunner.runSchedule(wfSched.data.id);
        expect(tick.status === 200 && tick.data.executed).toBe(true);
        const current = workflows.queryTopicSummaries(globalTopic.id);
        const scheduledRunId =
          current.status === 200
            ? current.data.workflowRuns.find((r) => r.scheduleId === wfSched.data.id)?.id
            : undefined;
        if (!scheduledRunId) throw new Error("scheduled workflow did not start");
        await waitWorkflowStatus(globalTopic.id, scheduledRunId, "completed");
        const wfList = workflows.queryTopicSummaries(globalTopic.id);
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
      const wfVerifyRes = fx.workflowRunner.dispatch({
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
          edges: [
            {
              kind: "next",
              edgeId: "e1",
              fromNodeId: "impl",
              toNodeId: "verify",
            },
          ],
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

      const wfRetainRes = fx.workflowRunner.dispatch({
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
        const manualPromo = fx.workflowRunner.promoteBranch({
          workflowRunId: rid,
          branchKey: "main",
        });
        expect(manualPromo.status).toBe(200);
        expect(readFileSync(path.join(wsLinear, "src", "unverified-draft.mjs"), "utf8")).toContain(
          "draft = true",
        );
      }

      // E. 2-Node Workflow DAG global skill node isolation
      const dagRes = fx.workflowRunner.dispatch({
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
          edges: [
            {
              kind: "next",
              edgeId: "e_ab",
              fromNodeId: "node_a",
              toNodeId: "node_b",
            },
          ],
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
                gate: {
                  kind: "script_exit_zero",
                  command: "node verify-branch-a.mjs",
                },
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
                gate: {
                  kind: "script_exit_zero",
                  command: "node verify-branch-b.mjs",
                },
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
                gate: {
                  kind: "script_exit_zero",
                  command: "node verify-merged.mjs",
                },
                onFail: "escalate",
              },
            ],
            edges: [
              {
                kind: "fork",
                edgeId: "e_fork",
                fromNodeId: "entry",
                branches: [
                  {
                    branchKey: "branch_a",
                    label: "分支A",
                    targetNodeId: "impl_a",
                  },
                  {
                    branchKey: "branch_b",
                    label: "分支B",
                    targetNodeId: "impl_b",
                  },
                ],
              },
              {
                kind: "next",
                edgeId: "e_a_v",
                fromNodeId: "impl_a",
                toNodeId: "verify_a",
              },
              {
                kind: "next",
                edgeId: "e_v_ja",
                fromNodeId: "verify_a",
                toNodeId: "join_merged",
              },
              {
                kind: "next",
                edgeId: "e_b_v",
                fromNodeId: "impl_b",
                toNodeId: "verify_b",
              },
              {
                kind: "next",
                edgeId: "e_v_jb",
                fromNodeId: "verify_b",
                toNodeId: "join_merged",
              },
              {
                kind: "next",
                edgeId: "e_j_vm",
                fromNodeId: "join_merged",
                toNodeId: "verify_merged",
              },
            ],
          };
          const mergedDispatch = fx.workflowRunner.dispatch({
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
          const grepDirectDispatch = fx.workflowRunner.dispatch({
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
                    {
                      branchKey: "branch_a",
                      label: "分支A",
                      targetNodeId: "impl_a",
                    },
                    {
                      branchKey: "branch_b",
                      label: "分支B",
                      targetNodeId: "impl_b",
                    },
                  ],
                },
                {
                  kind: "next",
                  edgeId: "e_a_v",
                  fromNodeId: "impl_a",
                  toNodeId: "verify_a",
                },
                {
                  kind: "next",
                  edgeId: "e_v_ja",
                  fromNodeId: "verify_a",
                  toNodeId: "join_direct",
                },
                {
                  kind: "next",
                  edgeId: "e_b_v",
                  fromNodeId: "impl_b",
                  toNodeId: "verify_b",
                },
                {
                  kind: "next",
                  edgeId: "e_v_jb",
                  fromNodeId: "verify_b",
                  toNodeId: "join_direct",
                },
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

          const rwDownstreamDispatch = fx.workflowRunner.dispatch({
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
                  gate: {
                    kind: "script_exit_zero",
                    command: "node verify-rw-merged.mjs",
                  },
                  onFail: "escalate",
                },
              ],
              edges: [
                {
                  kind: "fork",
                  edgeId: "e_fork",
                  fromNodeId: "entry",
                  branches: [
                    {
                      branchKey: "branch_a",
                      label: "分支A",
                      targetNodeId: "impl_a",
                    },
                    {
                      branchKey: "branch_b",
                      label: "分支B",
                      targetNodeId: "impl_b",
                    },
                  ],
                },
                {
                  kind: "next",
                  edgeId: "e_a_v",
                  fromNodeId: "impl_a",
                  toNodeId: "verify_a",
                },
                {
                  kind: "next",
                  edgeId: "e_v_ja",
                  fromNodeId: "verify_a",
                  toNodeId: "join_rw",
                },
                {
                  kind: "next",
                  edgeId: "e_b_v",
                  fromNodeId: "impl_b",
                  toNodeId: "verify_b",
                },
                {
                  kind: "next",
                  edgeId: "e_v_jb",
                  fromNodeId: "verify_b",
                  toNodeId: "join_rw",
                },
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
          const halfFailDispatch = fx.workflowRunner.dispatch({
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
                    {
                      branchKey: "branch_a",
                      label: "分支A",
                      targetNodeId: "impl_a",
                    },
                    {
                      branchKey: "branch_b",
                      label: "分支B",
                      targetNodeId: "impl_b",
                    },
                  ],
                },
                {
                  kind: "next",
                  edgeId: "e_a_v",
                  fromNodeId: "impl_a",
                  toNodeId: "verify_a",
                },
                {
                  kind: "next",
                  edgeId: "e_v_ja",
                  fromNodeId: "verify_a",
                  toNodeId: "join_half",
                },
                {
                  kind: "next",
                  edgeId: "e_b_v",
                  fromNodeId: "impl_b",
                  toNodeId: "verify_b",
                },
                {
                  kind: "next",
                  edgeId: "e_v_jb",
                  fromNodeId: "verify_b",
                  toNodeId: "join_half",
                },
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
          const shadowFailDispatch = fx.workflowRunner.dispatch({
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

          const shadowPassDispatch = fx.workflowRunner.dispatch({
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
          const cancelDispatch = fx.workflowRunner.dispatch({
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
              .listByTopic(topicShadow.id, {
                workflowRunId: cancelRunId,
                limit: 10,
              })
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
          const cancelRes = fx.workflowRunner.cancel({
            workflowRunId: cancelRunId,
          });
          expect(cancelRes.status).toBe(200);
          if (cancelRes.status === 200) {
            expect(cancelRes.data.workflowRun.status).toBe("cancelled");
            expect(cancelRes.data.workflowRun.stoppedByUser).toBe(true);
          }
          expect(existsSync(cancelSandboxDir)).toBe(false);

          const roNoGateRes = fx.workflowRunner.dispatch({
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

          const autoPromoRes = fx.workflowRunner.dispatch({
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
                  gate: {
                    kind: "files_exist",
                    paths: ["src/auto-promoted.txt"],
                  },
                  onFail: "escalate",
                },
              ],
              edges: [
                {
                  kind: "next",
                  edgeId: "e1",
                  fromNodeId: "impl",
                  toNodeId: "verify_file",
                },
              ],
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

          const resumeDispatch = fx.workflowRunner.dispatch({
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
                {
                  kind: "next",
                  edgeId: "e12",
                  fromNodeId: "step1",
                  toNodeId: "step2",
                },
                {
                  kind: "next",
                  edgeId: "e2v",
                  fromNodeId: "step2",
                  toNodeId: "verify_step2",
                },
              ],
            },
          });
          expect(resumeDispatch.status).toBe(200);
          if (resumeDispatch.status !== 200) return;
          const resumeRunId = resumeDispatch.data.workflowRun.id;
          await waitForPredicate(() => getWorkflowStatus(resumeRunId) === "failed");
          expect(captured.resumeStep1Calls).toBe(1);
          expect(captured.resumeStep2Calls).toBe(1);

          const resumeAction = fx.workflowRunner.resume({
            workflowRunId: resumeRunId,
          });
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
          });
          const crashDb = openDatabase(dbPath);
          const crashSnapshots = getSnapshotStore(crashDb);
          const crashWorkflows = getWorkflowStore(crashDb);
          crashFx = createNarrowRuntimeContextFixture({
            db: crashDb,
            ownsDb: true,
            snapshots: crashSnapshots,
            workflows: crashWorkflows,
            driver: crashDriver,
            env,
            onDrainMailbox: (target) => crashEngine.drainMailbox(target),
            onSpawnDelegatedTurn: (wid, task, owner, opts) =>
              crashEngine.spawnDelegatedTurn(wid, task, owner, opts),
            onTurnSettled: async (threadId, status) => {
              const handled = await crashFx.ctx.settleSubagentTurn(threadId, status);
              if (!handled) {
                settleForkedCoworkerTurnOp(crashFx.ctx, threadId);
                await crashFx.workflowRunner.handleWorkerTurnSettled(threadId, status);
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

          const crashDispatch = crashFx.workflowRunner.dispatch({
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
              .listByTopic(topicCrash.id, {
                workflowRunId: crashRunId,
                limit: 10,
              })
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
            .listByTopic(topicCrash.id, {
              workflowRunId: crashRunId,
              limit: 20,
            })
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

const makeOkResult = (text: string, extra?: Partial<AgentTurnExecutionResult["evidence"]>) => ({
  ...makeCompletedTurnResult(text, extra),
  toolCallCount: 1,
});

function createBranchLifecycleHarness(
  db: ReturnType<typeof openDatabase>,
  driver: AgentTurnDriver,
  env: NodeJS.ProcessEnv,
) {
  const snapshots = getSnapshotStore(db);
  const workflows = getWorkflowStore(db);
  let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
  let engine!: ReturnType<typeof createSessionTurnEngine>;
  fx = createNarrowRuntimeContextFixture({
    db,
    ownsDb: false,
    snapshots,
    workflows,
    driver,
    env,
    onDrainMailbox: (target) => engine.drainMailbox(target),
    onSpawnDelegatedTurn: (wid, task, owner, opts) =>
      engine.spawnDelegatedTurn(wid, task, owner, opts),
    onTurnSettled: async (threadId, status) => {
      const handled = await fx.ctx.settleSubagentTurn(threadId, status);
      if (!handled) {
        settleForkedCoworkerTurnOp(fx.ctx, threadId);
        await fx.workflowRunner.handleWorkerTurnSettled(threadId, status);
      }
    },
  });
  engine = createSessionTurnEngine(fx.ctx);
  return {
    snapshots,
    workflows,
    desk: {
      store: fx.store,
      events: fx.events,
      workflowRunner: fx.workflowRunner,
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

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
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

    const { snapshots, workflows, desk } = createBranchLifecycleHarness(db, driver, env);
    try {
      const topic = desk.createTopic({
        title: "简历优化",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      const m0 = {};
      const m1 = scanWorkspaceManifest(ws);
      const cp1 = insertCheckpoint(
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
      const cp2 = insertCheckpoint(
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

      const dispatched = desk.workflowRunner.dispatch({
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
      insertCheckpoint(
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
      const rewound = desk.ctx.rewindCheckpoint(cp2.id);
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
      expect(desk.ctx.rewindCheckpoint(cp1.id).status).toBe(200);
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

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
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

    const { snapshots, workflows, desk } = createBranchLifecycleHarness(db, driver, env);
    try {
      const topic = desk.createTopic({
        title: "漂移合入验证",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      const dispatched = desk.workflowRunner.dispatch({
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

      const humanPromo = desk.workflowRunner.promoteBranch({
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
      expect(desk.ctx.rewindCheckpoint(backupId).status).toBe(200);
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
          const toolCtx: ToolContext = {
            topicId,
            workspacePath: execRoot,
            executionRootDir: execRoot,
            ...(toolSpec.listSnapshotFiles
              ? {
                  listSnapshotFiles: (sid: string) => toolSpec.listSnapshotFiles?.(sid),
                }
              : {}),
            ...(toolSpec.readSnapshotFile
              ? { readSnapshotFile: (inp) => toolSpec.readSnapshotFile?.(inp) }
              : {}),
          };

          // Seed main-workspace freshness receipt for doc.md ("base-v0\n")
          const mainRead = await fxTool("read_project_file").execute(toolCtx, {
            path: "doc.md",
          });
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
            expect(toolSpec.checkFileWriteFreshness?.("doc.md")).toEqual({
              ok: true,
            });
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

    const { snapshots, workflows, desk } = createBranchLifecycleHarness(db, driver, env);
    try {
      const topic = desk.createTopic({
        title: "多代分支衍生",
        workspacePath: ws,
        capabilityPackIds: ["project_fs", "project_exec"],
      });

      // Generation 1: A & B
      const gen1Res = desk.workflowRunner.dispatch({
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
      const situationXml = PromptSegments.buildSituationXml(desk.ctx.buildSituationSnapshot());
      expect(situationXml.xml).toContain(`snapshotId="${branchB.snapshotId}"`);
      expect(situationXml.xml).toContain("b-only.md");

      // Cross-branch read from a main-workspace coworker ("B + D 融合")
      const sessionCreated = desk.ctx.createCoworkerSession({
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
      const gen2Res = desk.workflowRunner.dispatch({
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
      const promoB2 = desk.workflowRunner.promoteBranch({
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

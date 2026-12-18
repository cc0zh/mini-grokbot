import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { dispatchWorkerTool, listTopicsTool } from "../tools/control-tools.js";
import { runProjectScriptTool } from "../tools/project-exec.js";
import {
  editProjectFileTool,
  readProjectFileTool,
  writeProjectFileTool,
} from "../tools/project-file-tools.js";
import { createTopicCapabilityRegistry, defineToolSet } from "../tools/tool-core.js";
import { webFetchTool, webSearchTool } from "../tools/web-tools.js";
import {
  askTool,
  inspectReceiptTool,
  memorySearchTool,
  spawnSubagentTool,
} from "../tools/worker-session-tools.js";
import { settleForkedCoworkerTurnOp } from "../workspace/checkpoint-fork-operations.js";
import {
  dropSnapshotSubtreeOp,
  forkSnapshotOp,
  promoteSnapshotOp,
} from "../workspace/snapshot-operations.js";
import { getSnapshotStore } from "../workspace/snapshot-store.js";
import {
  getWorkspaceEngine,
  listCheckpointsOp,
  rewindCheckpointOp,
} from "../workspace/workspace-engine.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createAgentTurnDriver, createWorkspaceHooks } from "./session-driver.js";
import { createSessionStore } from "./session-store.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { formatInheritedFileReadsBlock, ScoutHandoff } from "./subagent-operations.js";
import { dismissCoworkerOp, stopWorkerOp } from "./worker-lifecycle.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkerTool,
  inspectReceiptTool,
  listTopicsTool,
  memorySearchTool,
  webSearchTool,
  webFetchTool,
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
  runProjectScriptTool,
  askTool,
  spawnSubagentTool,
]);

const { tools: stage6Tools, policyView: stage6PolicyView } = defineToolSet([
  dispatchWorkerTool,
  listTopicsTool,
  readProjectFileTool,
  editProjectFileTool,
  runProjectScriptTool,
  spawnSubagentTool,
]);

import {
  extractLastUserDecoded as extractLastUserText,
  getCurrentTurnToolMessages,
  readWireMsgText as readMsgText,
  sseText,
  sseTools,
  type WireReq,
} from "./driver-test-fixture.js";

function countRemainingSandboxLeafDirs(sandboxRoot: string): number {
  if (!existsSync(sandboxRoot)) return 0;
  let count = 0;
  for (const bucket of readdirSync(sandboxRoot, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketPath = path.join(sandboxRoot, bucket.name);
    for (const leaf of readdirSync(bucketPath, { withFileTypes: true })) {
      if (leaf.isDirectory()) count += 1;
    }
  }
  return count;
}

describe("subagent-operations, ScoutHandoff, awaited scout & verifyCommand isolation", () => {
  const tempDirs: string[] = [];
  const dbs: Array<{ close(): void }> = [];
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
    while (dbs.length > 0) dbs.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows exactly 1 implementation dispatch after scout worker_done callback and blocks chained scout or second dispatch", () => {
    const db = openDatabase(":memory:");
    dbs.push(db);
    const store = createSessionStore(db);

    const { topic, scout } = store.transaction(() => {
      const sec = store.ensureSecretarySession();
      const t = store.createTopic({
        title: "Scout Handoff Topic",
        capabilityPackIds: ["project_fs"],
      });
      const sc = store.createWorkerSession({
        topicId: t.id,
        sessionKind: "coworker",
        agentType: "scout",
        name: "Scout-1",
        parentThreadId: sec.id,
        workerState: "running",
      });
      const run = store.startRun({
        threadId: sc.id,
        submissionId: "sub_scout_1",
        userText: "Survey files",
        ownerKind: "secretary",
      });
      store.completeRun({
        runId: run.runId,
        threadId: sc.id,
        replyText: "<think>hidden</think>Survey findings: edit src/core.ts L10.",
      });
      store.saveWorkerReceipt(sc.id, { status: "done", summary: "Survey complete" }, "done");
      return { topic: t, scout: sc };
    });

    const notice = {
      id: 1,
      targetThreadId: "secretary",
      dedupKey: `done:${scout.id}`,
      fingerprint: "fp1",
      wake: true,
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      update: {
        kind: "worker_done" as const,
        wakeSecretary: true,
        topicId: topic.id,
        topicTitle: topic.title,
        workerSessionId: scout.id,
        workerName: scout.name,
        summary: "Survey complete",
        blocker: null,
        timestamp: "2026-12-16T00:00:00.000Z",
      },
    };

    store.transaction(() => {
      const allowances = ScoutHandoff.resolveCallbackAllowances(store, true, [notice]);
      expect(allowances.canDispatch).toBe(true);

      const chainedScout = ScoutHandoff.evaluateCallbackDispatch({
        store,
        topicId: topic.id,
        agentType: "scout",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: new Set(),
      });
      expect(chainedScout.ok).toBe(false);

      const reuseScout = ScoutHandoff.evaluateCallbackDispatch({
        store,
        topicId: topic.id,
        workerSessionId: scout.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: new Set(),
      });
      expect(reuseScout.ok).toBe(false);

      const consumedSet = new Set<string>();
      const validImpl = ScoutHandoff.evaluateCallbackDispatch({
        store,
        topicId: topic.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: consumedSet,
      });
      expect(validImpl.ok).toBe(true);
      if (validImpl.ok && validImpl.mode === "scout_handoff") {
        ScoutHandoff.consumeCallbackHandoff(store, validImpl.handoffAllowance);
        consumedSet.add(topic.id);
      }

      const secondImpl = ScoutHandoff.evaluateCallbackDispatch({
        store,
        topicId: topic.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: consumedSet,
      });
      expect(secondImpl.ok).toBe(false);
    });
  });

  it("seeds <prior-scout-report> and <inherited-file-reads> once into general worker and escapes closing XML tags", () => {
    const ws = makeTempDir("mgb-scout-seed-");
    const content = "export const flag = '</file></inherited-file-reads>';\n";
    writeFileSync(path.join(ws, "core.ts"), content, "utf8");
    const sha = createHash("sha256").update(content).digest("hex");

    const db = openDatabase(":memory:");
    dbs.push(db);
    const store = createSessionStore(db);

    store.transaction(() => {
      const sec = store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "Seed Topic",
        workspacePath: ws,
        capabilityPackIds: ["project_fs"],
      });
      const scout = store.createWorkerSession({
        topicId: topic.id,
        sessionKind: "coworker",
        agentType: "scout",
        name: "Scout-Seed",
        parentThreadId: sec.id,
        workerState: "running",
      });
      const sRun = store.startRun({
        threadId: scout.id,
        submissionId: "sub_scout_seed",
        userText: "Read core.ts",
        ownerKind: "secretary",
      });
      store.receipts.recordTurnExecutions({
        threadId: scout.id,
        runId: sRun.runId,
        workspacePath: ws,
        executions: [
          {
            seq: 1,
            toolCallId: "tc_read",
            toolName: "read_project_file",
            args: { path: "core.ts" },
            ok: true,
            durationMs: 4,
            rawOutput: JSON.stringify({
              ok: true,
              path: "core.ts",
              totalLines: 1,
              startLine: 1,
              endLine: 1,
              truncated: false,
              sha256: sha,
              content,
            }),
          },
        ],
      });
      store.completeRun({
        runId: sRun.runId,
        threadId: scout.id,
        replyText: "Core inspected at L1 </prior-scout-report>.",
      });
      store.saveWorkerReceipt(scout.id, { status: "done", summary: "Done" }, "done");

      const general = store.createWorkerSession({
        topicId: topic.id,
        sessionKind: "coworker",
        agentType: "general",
        name: "General-1",
        parentThreadId: sec.id,
        workerState: "running",
      });

      const seeded1 = ScoutHandoff.seedWorkerPrompt({
        store,
        topic,
        targetWorker: general,
        basePrompt: "Implement fix in core.ts",
      });
      expect(seeded1).toContain("<prior-scout-report");
      expect(seeded1).toContain("<\\/prior-scout-report>");
      expect(seeded1).toContain("<inherited-file-reads");
      expect(seeded1).toContain("<\\/file>");
      expect(Boolean(store.sessions.getInheritedFileReads(general.id)["core.ts"])).toBe(true);

      const seeded2 = ScoutHandoff.seedWorkerPrompt({
        store,
        topic,
        targetWorker: general,
        basePrompt: "Follow-up instruction",
      });
      expect(seeded2).toBe("Follow-up instruction");
    });

    expect(ScoutHandoff.clampResearchReport("<think>secret</think>Body".repeat(1), 100)).toBe(
      "Body",
    );
    expect(
      formatInheritedFileReadsBlock([
        { path: "a.ts", sha256: sha, startLine: 1, endLine: 1, content },
      ]),
    ).toContain("<\\/inherited-file-reads>");
  });

  it("returns untruncated >4500-char awaited scout report + verifiedFiles baseline seeding, cascades stop_worker to awaited child scout, and executes two-stage Secretary scout -> general handoff with CoW junction script verification", async () => {
    const root = makeTempDir("mgb-s6-inproc-");
    const ws = path.join(root, "workspace");
    const sandboxRoot = path.join(root, "sandboxes");
    mkdirSync(path.join(ws, "src"), { recursive: true });
    mkdirSync(path.join(ws, "scripts"), { recursive: true });
    mkdirSync(path.join(ws, "tools", "typescript", "bin"), { recursive: true });
    mkdirSync(path.join(ws, "node_modules", ".bin"), { recursive: true });
    mkdirSync(path.join(ws, "node_modules", "verify-pkg"), { recursive: true });
    writeFileSync(
      path.join(ws, "tools", "typescript", "bin", "tsc.mjs"),
      'import "./../../../node_modules/verify-pkg/check.mjs";\n',
      "utf8",
    );
    writeFileSync(
      path.join(ws, "scripts", "arch-check.mjs"),
      'import "./../node_modules/verify-pkg/check.mjs";\n',
      "utf8",
    );
    writeFileSync(
      path.join(ws, "feature.test.mjs"),
      'import "./node_modules/verify-pkg/check.mjs";\n',
      "utf8",
    );

    writeFileSync(
      path.join(ws, "src", "target.ts"),
      'export const targetMode = "legacy";\n',
      "utf8",
    );
    writeFileSync(
      path.join(ws, "src", "drifted.ts"),
      'export const driftState = "clean";\n',
      "utf8",
    );
    writeFileSync(
      path.join(ws, "package.json"),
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
    writeFileSync(
      path.join(ws, "src", "feature.ts"),
      'export const featureValue = "v1";\n',
      "utf8",
    );
    writeFileSync(
      path.join(ws, "node_modules", "verify-pkg", "check.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'const txt = readFileSync("src/feature.ts", "utf8");',
        'if (!txt.includes("v2_from_scout_handoff")) process.exit(2);',
        'console.log("COW_JUNCTION_VERIFY_OK");',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(ws, "node_modules", ".bin", "verify-feature.cmd"),
      ["@ECHO off", 'SET "dp0=%~dp0"', 'node "%dp0%\\..\\verify-pkg\\check.mjs" %*'].join("\r\n"),
      "utf8",
    );

    const SUB_SCOUT_TAIL = "SUB_SCOUT_TAIL_MARKER_4600_VERIFIED";
    const TOPIC_SCOUT_TAIL = "TOPIC_SCOUT_TAIL_MARKER_5200_VERIFIED";

    let slowScoutStartedResolve!: () => void;
    const slowScoutStarted = new Promise<void>((resolve) => {
      slowScoutStartedResolve = resolve;
    });

    const captured = {
      topicId: "",
      parentSandboxDir: "",
      awaitedSpawnToolOutput: null as Record<string, unknown> | null,
      parentEditTargetOutput: null as Record<string, unknown> | null,
      parentStaleDriftOutput: null as Record<string, unknown> | null,
      unexpectedParentWakeNotices: 0,
      secretaryScoutCallbackTools: null as Set<string> | null,
      secretaryScoutCallbackUpdateText: "",
      secretaryLoopScoutAttempt: null as Record<string, unknown> | null,
      secretaryValidGeneralDispatch: null as Record<string, unknown> | null,
      secretarySecondDispatchAttempt: null as Record<string, unknown> | null,
      generalWorkerInputText: "",
      generalWorkerExecOutput: null as Record<string, unknown> | null,
      secretaryAfterGeneralCallbackTools: null as Set<string> | null,
      secretaryAfterGeneralBlockedDispatch: null as Record<string, unknown> | null,
    };

    const host = "stage6-handoff-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "s6-key",
      OPENAI_MODEL: "stage6-handoff-model",
      DESK_SANDBOX_ROOT: sandboxRoot,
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
      const messages = body.messages ?? [];
      const lastUser = extractLastUserText(messages);
      const toolMsgs = getCurrentTurnToolMessages(messages);
      const toolSet = new Set(
        (body.tools ?? [])
          .map((t) => (t.type === "function" ? t.function?.name : t.name))
          .filter((n): n is string => Boolean(n)),
      );
      const isSecretary = toolSet.has("dispatch_worker") || toolSet.has("list_topics");

      if (isSecretary) {
        if (lastUser.includes("TAG_S6_SECRETARY_START")) {
          if (toolMsgs.length === 0) {
            return sseTools(
              [
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: captured.topicId,
                    agentType: "scout",
                    brief: "前置代码侦察",
                    prompt: "TAG_S6_TOPIC_SCOUT_RUN",
                    task: "调研 src/feature.ts 并输出完整行号报告",
                    requiresApproval: false,
                  },
                },
              ],
              "stage6-handoff-model",
            );
          }
          return sseText("已派发前置只读侦察。", "stage6-handoff-model");
        }

        if (lastUser.includes("<desk-updates")) {
          const updatesXml = /<desk-updates[\s\S]*?<\/desk-updates>/.exec(lastUser)?.[0] ?? "";
          if (updatesXml.includes(TOPIC_SCOUT_TAIL)) {
            if (!captured.secretaryScoutCallbackTools) {
              captured.secretaryScoutCallbackTools = toolSet;
              captured.secretaryScoutCallbackUpdateText = lastUser;
            }
            if (toolMsgs.length === 0) {
              return sseTools(
                [
                  {
                    name: "dispatch_worker",
                    args: {
                      topicId: captured.topicId,
                      agentType: "scout",
                      brief: "违规二次侦察",
                      prompt: "SHOULD_NOT_RUN",
                      task: "违规二次侦察",
                      requiresApproval: false,
                    },
                  },
                ],
                "stage6-handoff-model",
              );
            }
            if (toolMsgs.length === 1) {
              captured.secretaryLoopScoutAttempt = JSON.parse(readMsgText(toolMsgs[0])) as Record<
                string,
                unknown
              >;
              return sseTools(
                [
                  {
                    name: "dispatch_worker",
                    args: {
                      topicId: captured.topicId,
                      agentType: "general",
                      brief: "执行代码落地",
                      prompt: "TAG_S6_TOPIC_GENERAL_RUN",
                      task: "根据前序侦察修改 src/feature.ts 并运行校验",
                      requiresApproval: false,
                    },
                  },
                ],
                "stage6-handoff-model",
              );
            }
            if (toolMsgs.length === 2) {
              captured.secretaryValidGeneralDispatch = JSON.parse(
                readMsgText(toolMsgs[1]),
              ) as Record<string, unknown>;
              return sseTools(
                [
                  {
                    name: "dispatch_worker",
                    args: {
                      topicId: captured.topicId,
                      agentType: "general",
                      brief: "违规超额派发",
                      prompt: "SHOULD_NOT_RUN_2",
                      task: "违规超额派发",
                      requiresApproval: false,
                    },
                  },
                ],
                "stage6-handoff-model",
              );
            }
            captured.secretarySecondDispatchAttempt = JSON.parse(
              readMsgText(toolMsgs[2]),
            ) as Record<string, unknown>;
            return sseText("已完成侦察交接并启动实现同事。", "stage6-handoff-model");
          }

          if (updatesXml.includes("已按侦察报告完成实现")) {
            if (!captured.secretaryAfterGeneralCallbackTools) {
              captured.secretaryAfterGeneralCallbackTools = toolSet;
            }
            if (toolMsgs.length === 0) {
              return sseTools(
                [
                  {
                    name: "dispatch_worker",
                    args: {
                      topicId: captured.topicId,
                      agentType: "general",
                      brief: "实现后禁二次派发",
                      prompt: "SHOULD_BE_BLOCKED_AFTER_GENERAL",
                      task: "实现后禁二次派发",
                      requiresApproval: false,
                    },
                  },
                ],
                "stage6-handoff-model",
              );
            }
            captured.secretaryAfterGeneralBlockedDispatch = JSON.parse(
              readMsgText(toolMsgs[0]),
            ) as Record<string, unknown>;
            return sseText("实现与校验均已完成。", "stage6-handoff-model");
          }
        }
        return sseText("收到。", "stage6-handoff-model");
      }

      if (lastUser.includes("<desk-updates") && lastUser.includes("内嵌只读探子")) {
        captured.unexpectedParentWakeNotices += 1;
        return sseText("不应触发异步唤醒", "stage6-handoff-model");
      }

      if (lastUser.includes("TAG_S6_PARENT_AWAITED_SCOUT")) {
        if (toolMsgs.length === 0) {
          return sseTools(
            [
              {
                name: "spawn_subagent",
                args: {
                  agentType: "scout",
                  brief: "内嵌只读探子",
                  prompt: "TAG_S6_CHILD_SCOUT_EXEC",
                  packs: ["project_fs"],
                },
              },
            ],
            "stage6-handoff-model",
          );
        }
        if (toolMsgs.length === 1) {
          captured.awaitedSpawnToolOutput = JSON.parse(readMsgText(toolMsgs[0])) as Record<
            string,
            unknown
          >;
          writeFileSync(
            path.join(captured.parentSandboxDir, "src", "drifted.ts"),
            'export const driftState = "externally_mutated";\n',
            "utf8",
          );
          return sseTools(
            [
              {
                name: "edit_project_file",
                args: {
                  path: "src/target.ts",
                  oldText: '"legacy"',
                  newText: '"awaited_scout_verified"',
                },
              },
              {
                name: "edit_project_file",
                args: {
                  path: "src/drifted.ts",
                  oldText: '"clean"',
                  newText: '"should_block"',
                },
              },
            ],
            "stage6-handoff-model",
          );
        }
        captured.parentEditTargetOutput = JSON.parse(readMsgText(toolMsgs[1])) as Record<
          string,
          unknown
        >;
        captured.parentStaleDriftOutput = JSON.parse(readMsgText(toolMsgs[2])) as Record<
          string,
          unknown
        >;
        return sseText("内嵌侦察同步返回并完成编辑校验。", "stage6-handoff-model");
      }

      if (lastUser.includes("TAG_S6_CHILD_SCOUT_EXEC")) {
        if (toolMsgs.length === 0) {
          return sseTools(
            [
              { name: "read_project_file", args: { path: "src/target.ts" } },
              { name: "read_project_file", args: { path: "src/drifted.ts" } },
            ],
            "stage6-handoff-model",
          );
        }
        return sseText(`${"R".repeat(4_520)}\n${SUB_SCOUT_TAIL}`, "stage6-handoff-model");
      }

      if (lastUser.includes("TAG_S6_PARENT_CANCEL_SCOUT")) {
        if (toolMsgs.length === 0) {
          return sseTools(
            [
              {
                name: "spawn_subagent",
                args: {
                  agentType: "scout",
                  wait: true,
                  brief: "待取消慢速探子",
                  prompt: "TAG_S6_SLOW_CHILD_SCOUT",
                  packs: ["project_fs"],
                },
              },
            ],
            "stage6-handoff-model",
          );
        }
        return sseText("已结束等待。", "stage6-handoff-model");
      }

      if (lastUser.includes("TAG_S6_SLOW_CHILD_SCOUT")) {
        slowScoutStartedResolve();
        await new Promise<void>((resolve) => {
          if (init?.signal?.aborted) {
            resolve();
            return;
          }
          init?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        throw new Error("aborted");
      }

      if (lastUser.includes("TAG_S6_TOPIC_SCOUT_RUN")) {
        if (toolMsgs.length === 0) {
          return sseTools(
            [{ name: "read_project_file", args: { path: "src/feature.ts" } }],
            "stage6-handoff-model",
          );
        }
        return sseText(
          `### Topic Scout Full Report\n${"S".repeat(5_100)}\n${TOPIC_SCOUT_TAIL}`,
          "stage6-handoff-model",
        );
      }

      if (lastUser.includes("TAG_S6_TOPIC_GENERAL_RUN")) {
        if (!captured.generalWorkerInputText) {
          captured.generalWorkerInputText = lastUser;
        }
        if (toolMsgs.length === 0) {
          return sseTools(
            [
              {
                name: "edit_project_file",
                args: {
                  path: "src/feature.ts",
                  oldText: '"v1"',
                  newText: '"v2_from_scout_handoff"',
                },
              },
            ],
            "stage6-handoff-model",
          );
        }
        if (toolMsgs.length === 1) {
          const checkCmd =
            process.platform === "win32" ? "verify-feature" : "node_modules/verify-pkg/check.mjs";
          return sseTools(
            [
              { name: "run_project_script", args: { command: checkCmd } },
              {
                name: "run_project_script",
                args: {
                  command: "node",
                  args: ["tools/typescript/bin/tsc.mjs"],
                },
              },
              {
                name: "run_project_script",
                args: { command: "node", args: ["scripts/arch-check.mjs"] },
              },
              {
                name: "run_project_script",
                args: { command: "node", args: ["feature.test.mjs"] },
              },
            ],
            "stage6-handoff-model",
          );
        }
        captured.generalWorkerExecOutput = JSON.parse(readMsgText(toolMsgs[1])) as Record<
          string,
          unknown
        >;
        return sseText(
          "已按侦察报告完成实现并通过 CoW Junction 脚本验证。",
          "stage6-handoff-model",
        );
      }

      return sseText("ok", "stage6-handoff-model");
    };

    const workspaceHooks = createWorkspaceHooks(env);
    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => fx.store.getTopicCapabilityPackIds(tid),
        stage6PolicyView,
      ),
      tools: stage6Tools,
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
        await fx.ctx.settleSubagentTurn(threadId, status);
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

    const topic = fx.ctx.createTopic({
      title: "Stage6 Two-Stage Execution Project",
      workspacePath: ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });
    captured.topicId = topic.id;

    const parentRes = fx.deskOps.createCoworkerSession({
      topicId: topic.id,
      name: "主编码同事",
    });
    expect(parentRes.status).toBe(201);
    if (parentRes.status !== 201) return;
    const parentThreadId = parentRes.data.id;
    captured.parentSandboxDir = ws;

    const prevParentRunId = fx.store.transaction(
      () => fx.store.getLatestRun(parentThreadId)?.id ?? null,
      "BEGIN",
    );
    expect(
      (
        await engine.sendMessage(parentThreadId, {
          submissionId: randomUUID(),
          text: "TAG_S6_PARENT_AWAITED_SCOUT",
        })
      ).status,
    ).toBe(200);
    await waitForPredicate(() => {
      const r = fx.store.transaction(() => fx.store.getLatestRun(parentThreadId), "BEGIN");
      return Boolean(r && r.id !== prevParentRunId && r.status !== "running");
    });

    expect(captured.awaitedSpawnToolOutput).toMatchObject({
      accepted: true,
      waited: true,
      status: "completed",
      verifiedFiles: ["src/drifted.ts", "src/target.ts"],
    });
    const reportText = String(captured.awaitedSpawnToolOutput?.report ?? "");
    expect(reportText.length).toBeGreaterThanOrEqual(4_500);
    expect(reportText).toContain(SUB_SCOUT_TAIL);
    expect(captured.parentEditTargetOutput?.ok).toBe(true);
    expect(captured.parentStaleDriftOutput).toMatchObject({
      ok: false,
      code: "stale_file_write_blocked",
    });

    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(captured.unexpectedParentWakeNotices).toBe(0);

    expect(
      (
        await engine.sendMessage(parentThreadId, {
          submissionId: randomUUID(),
          text: "TAG_S6_PARENT_CANCEL_SCOUT",
        })
      ).status,
    ).toBe(200);
    await slowScoutStarted;
    expect(stopWorkerOp(fx.ctx, parentThreadId, { allowPreemptHuman: true }).status).toBe(200);

    await waitForPredicate(() =>
      fx.store.transaction(() => {
        const allWorkers = fx.store.listWorkerSessions(topic.id, {
          includeSubagents: true,
          includeDismissed: true,
        });
        return allWorkers.every(
          (w) => w.workerState !== "running" && fx.store.getActiveRunId(w.id) === null,
        );
      }, "BEGIN"),
    );

    expect(dismissCoworkerOp(fx.ctx, parentThreadId).status).toBe(200);

    expect(
      (
        await engine.sendMessage("secretary", {
          submissionId: randomUUID(),
          text: "TAG_S6_SECRETARY_START",
        })
      ).status,
    ).toBe(200);

    await waitForPredicate(() => {
      if (captured.secretaryAfterGeneralBlockedDispatch === null) return false;
      return fx.store.transaction(() => {
        if (fx.store.getActiveRunId("secretary") !== null) return false;
        return fx.store
          .listWorkerSessions(topic.id, {
            includeSubagents: true,
            includeDismissed: true,
          })
          .every((w) => fx.store.getActiveRunId(w.id) === null && w.workerState !== "running");
      }, "BEGIN");
    });

    expect(captured.secretaryScoutCallbackTools?.has("dispatch_worker")).toBe(true);
    expect(captured.secretaryScoutCallbackUpdateText).toContain(TOPIC_SCOUT_TAIL);
    expect(captured.secretaryLoopScoutAttempt).toMatchObject({
      accepted: false,
      code: "callback_target_locked",
    });
    expect(captured.secretaryValidGeneralDispatch?.accepted).toBe(true);
    expect(captured.secretarySecondDispatchAttempt).toMatchObject({
      accepted: false,
      code: "callback_target_locked",
    });

    expect(captured.generalWorkerInputText).toContain("<prior-scout-report ");
    expect(captured.generalWorkerInputText).toContain(TOPIC_SCOUT_TAIL);
    expect(captured.generalWorkerInputText).toContain("<inherited-file-reads ");
    expect(captured.generalWorkerInputText).toContain('path="src/feature.ts"');

    expect(captured.generalWorkerExecOutput?.ok).toBe(true);
    expect(String(captured.generalWorkerExecOutput?.stdout ?? "")).toContain(
      "COW_JUNCTION_VERIFY_OK",
    );
    expect(readFileSync(path.join(ws, "src", "feature.ts"), "utf8")).toBe(
      'export const featureValue = "v2_from_scout_handoff";\n',
    );

    expect(captured.secretaryAfterGeneralCallbackTools?.has("dispatch_worker")).toBe(true);
    expect(captured.secretaryAfterGeneralBlockedDispatch).toMatchObject({
      accepted: false,
      code: "worker_running",
    });

    const lingeringScoutCards = fx.store.transaction(() => {
      const scoutIds = new Set(
        fx.store
          .listWorkerSessions(topic.id, {
            includeSubagents: true,
            includeDismissed: true,
          })
          .filter((w) => w.agentType === "scout")
          .map((w) => w.id),
      );
      return fx.store
        .listAttentionItems({ topicId: topic.id, status: "open" })
        .filter(
          (a) =>
            a.type === "READY_FOR_REVIEW" &&
            a.workerSessionId !== null &&
            scoutIds.has(a.workerSessionId),
        );
    }, "BEGIN");
    expect(lingeringScoutCards).toHaveLength(0);
  });

  it("enforces scout readonly_shared tool/receipt fences, subworker verifyCommand drop/merge/conflict, StageLoopView folding, cascading rewind with 0 leaked sandboxes, and readonly_shared anti-escape", async () => {
    const root = makeTempDir("mgb-s4-subagent-");
    const ws = path.join(root, "workspace");
    const sandboxRoot = path.join(root, "sandboxes");
    const globalMemoryDir = path.join(root, "global-memory");
    mkdirSync(path.join(ws, "src"), { recursive: true });
    mkdirSync(globalMemoryDir, { recursive: true });

    const initialInfo = "BASELINE_INFO_LINE_1\nSECRET_SCOUT_TOKEN_8848\n";
    const initialA = "a-initial\n";
    const initialShared = "shared-v0\n";
    const initialBaseline = "baseline-v0\n";

    writeFileSync(path.join(ws, "src", "info.txt"), initialInfo, "utf8");
    writeFileSync(path.join(ws, "src", "a.txt"), initialA, "utf8");
    writeFileSync(path.join(ws, "src", "shared.txt"), initialShared, "utf8");
    writeFileSync(path.join(ws, "src", "baseline.txt"), initialBaseline, "utf8");
    writeFileSync(
      path.join(ws, "verify-a.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'const text = readFileSync("src/a.txt", "utf8");',
        'if (!text.includes("A_VERIFIED_OK")) {',
        '  console.error("VERIFY_A_FAILED:" + text.trim());',
        "  process.exit(1);",
        "}",
        'console.log("VERIFY_A_PASSED");',
      ].join("\n"),
      "utf8",
    );

    let releaseConflictSubworker!: () => void;
    const conflictParentEdited = new Promise<void>((resolve) => {
      releaseConflictSubworker = resolve;
    });

    const captured = {
      topicId: "",
      parentReceiptId: "",
      scoutToolNames: null as Set<string> | null,
      scoutInspectParentResult: "",
      scoutForbiddenWriteResult: "",
      scoutParentNoticeText: "",
      parentInspectChildResult: "",
      subworker1FailNoticeText: "",
      subworker2MergeNoticeText: "",
      subworker3ConflictNoticeText: "",
    };

    const host = "subagent-ops-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "subagent-key",
      OPENAI_MODEL: "subagent-ops-model",
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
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
      const messages = body.messages ?? [];
      const lastUser = extractLastUserText(messages);
      const toolMsgs = getCurrentTurnToolMessages(messages);
      const toolSet = new Set(
        (body.tools ?? [])
          .map((t) => (t.type === "function" ? t.function?.name : t.name))
          .filter((n): n is string => Boolean(n)),
      );
      const isSecretary = toolSet.has("dispatch_worker") || toolSet.has("list_topics");

      if (isSecretary) {
        if (toolMsgs.length > 0 || lastUser.includes("<desk-updates")) {
          return sseText("已处理基线任务。");
        }
        if (lastUser.includes("TAG_SETUP_BASELINE_CP")) {
          return sseTools([
            {
              name: "dispatch_worker",
              args: {
                topicId: captured.topicId,
                brief: "基线检查点任务",
                prompt: "TAG_BASELINE_WORKER_RUN",
                requiresApproval: false,
              },
            },
          ]);
        }
        return sseText("收到。");
      }

      if (lastUser.includes("TAG_BASELINE_WORKER_RUN")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/baseline.txt", content: "baseline-v1\n" },
            },
          ]);
        }
        return sseText("已写入 baseline-v1。");
      }

      if (lastUser.includes("TAG_PARENT_READ_INFO")) {
        if (toolMsgs.length === 0) {
          return sseTools([{ name: "read_project_file", args: { path: "src/info.txt" } }]);
        }
        return sseText("父 Co-Worker 已读取 src/info.txt。");
      }

      if (lastUser.includes("TAG_PARENT_SPAWN_SCOUT")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                mode: "scout",
                wait: false,
                brief: "只读探子侦察",
                prompt: `TAG_SCOUT_EXEC parentReceipt=${captured.parentReceiptId}`,
                packs: ["project_fs"],
              },
            },
          ]);
        }
        return sseText("已派发只读探子，等待侦察回执。");
      }

      if (lastUser.includes("TAG_SCOUT_EXEC")) {
        if (!captured.scoutToolNames) captured.scoutToolNames = toolSet;
        if (toolMsgs.length === 0) {
          return sseTools([{ name: "read_project_file", args: { path: "src/info.txt" } }]);
        }
        if (toolMsgs.length === 1) {
          return sseTools([
            {
              name: "inspect_receipt",
              args: { receipt_id: captured.parentReceiptId },
            },
            {
              name: "write_project_file",
              args: { path: "src/info.txt", content: "SCOUT_ILLEGAL_WRITE\n" },
            },
          ]);
        }
        const toolTexts = toolMsgs.map(readMsgText);
        captured.scoutInspectParentResult =
          toolTexts.find((t) => t.includes("forbidden")) ?? toolTexts[1] ?? "";
        captured.scoutForbiddenWriteResult =
          toolTexts.find((t) => t.includes("readonly_sandbox_write_forbidden")) ??
          toolTexts[2] ??
          "";
        return sseText("只读探子已完成侦察并采集 src/info.txt 存根。");
      }

      if (lastUser.includes("TAG_PARENT_SPAWN_SUB1_FAIL")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                mode: "subworker",
                brief: "失败门禁帮手",
                prompt: "TAG_SUB1_FAIL_EXEC",
                verifyCommand: "node verify-a.mjs",
              },
            },
          ]);
        }
        return sseText("已派发失败门禁帮手。");
      }

      if (lastUser.includes("TAG_SUB1_FAIL_EXEC")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/a.txt", content: "a-broken-unverified\n" },
            },
          ]);
        }
        return sseText("已写入待验草稿。");
      }

      if (lastUser.includes("TAG_PARENT_SPAWN_SUB2_PASS")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                mode: "subworker",
                brief: "隔离实现帮手",
                prompt: "TAG_SUB2_PASS_EXEC",
                verifyCommand: "node verify-a.mjs",
              },
            },
          ]);
        }
        return sseText("已派发隔离实现帮手。");
      }

      if (lastUser.includes("TAG_SUB2_PASS_EXEC")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/a.txt", content: "A_VERIFIED_OK\n" },
            },
            {
              name: "run_project_script",
              args: { command: "node verify-a.mjs" },
            },
          ]);
        }
        return sseText("已完成 src/a.txt 实现并通过验证。");
      }

      if (lastUser.includes("TAG_PARENT_SPAWN_SUB3_CONFLICT")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: {
                mode: "subworker",
                brief: "冲突测试帮手",
                prompt: "TAG_SUB3_CONFLICT_EXEC",
              },
            },
          ]);
        }
        if (toolMsgs.length === 1) {
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/shared.txt", content: "parent-shared-v1\n" },
            },
          ]);
        }
        releaseConflictSubworker();
        return sseText("父 Co-Worker 已在 S_parent 修改 src/shared.txt。");
      }

      if (lastUser.includes("TAG_SUB3_CONFLICT_EXEC")) {
        if (toolMsgs.length === 0) {
          await conflictParentEdited;
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "src/shared.txt", content: "child3-shared-v2\n" },
            },
          ]);
        }
        return sseText("冲突测试帮手已修改 src/shared.txt。");
      }

      if (lastUser.includes("<desk-updates")) {
        if (lastUser.includes("只读探子侦察")) {
          if (toolMsgs.length === 0) {
            captured.scoutParentNoticeText = lastUser;
            const receiptIds =
              /receiptIds="([^"]+)"/.exec(lastUser)?.[1]?.split(",").filter(Boolean) ?? [];
            expect(receiptIds.length).toBeGreaterThan(0);
            return sseTools([
              {
                name: "inspect_receipt",
                args: { receipt_id: receiptIds[0] ?? "" },
              },
            ]);
          }
          captured.parentInspectChildResult = readMsgText(toolMsgs[0]);
          return sseText("父 Co-Worker 已按谱系权限成功查验探子存根。");
        }
        if (lastUser.includes("失败门禁帮手")) {
          captured.subworker1FailNoticeText = lastUser;
          return sseText("已收到失败门禁帮手丢弃回执。");
        }
        if (lastUser.includes("隔离实现帮手")) {
          captured.subworker2MergeNoticeText = lastUser;
          return sseText("已收到隔离实现帮手合入 S_parent 回执。");
        }
        if (lastUser.includes("冲突测试帮手")) {
          captured.subworker3ConflictNoticeText = lastUser;
          return sseText("已收到冲突测试帮手 snapshot_conflict 回执。");
        }
      }

      return sseText("ok");
    };

    const workspaceHooks = createWorkspaceHooks(env);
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
    fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      workspace: getWorkspaceEngine(db),
      snapshots,
      driver,
      env,
      globalMemoryDir,
      workspaceHooks,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
      onTurnSettled: async (threadId, status) => {
        const handled = await fx.ctx.settleSubagentTurn(threadId, status);
        if (!handled) {
          settleForkedCoworkerTurnOp(fx.ctx, threadId);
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

    const topicAllIdle = (tid: string): boolean =>
      fx.store.transaction(() => {
        if (fx.store.getActiveRunId("secretary") !== null) return false;
        const allWorkers = fx.store.listWorkerSessions(tid, {
          includeSubagents: true,
          includeDismissed: true,
        });
        return allWorkers.every(
          (w) => w.workerState !== "running" && fx.store.getActiveRunId(w.id) === null,
        );
      }, "BEGIN");

    const sendAndWait = async (threadId: string, text: string) => {
      const prevRunId = fx.store.transaction(
        () => fx.store.getLatestRun(threadId)?.id ?? null,
        "BEGIN",
      );
      const res = await engine.sendMessage(threadId, {
        submissionId: randomUUID(),
        text,
      });
      expect(res.status).toBe(200);
      await waitForPredicate(() => {
        const latest = fx.store.transaction(() => fx.store.getLatestRun(threadId), "BEGIN");
        return Boolean(latest && latest.id !== prevRunId && latest.status !== "running");
      });
    };

    const topic = fx.ctx.createTopic({
      title: "Slice4 Subagent Project",
      workspacePath: ws,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });
    captured.topicId = topic.id;

    const readTopicCheckpoints = () => {
      const res = listCheckpointsOp(fx.ctx, topic.id);
      return res.status === 200 ? res.data.checkpoints : [];
    };
    await sendAndWait("secretary", "TAG_SETUP_BASELINE_CP");
    await waitForPredicate(() => {
      const cps = readTopicCheckpoints();
      return cps.length >= 1 && topicAllIdle(topic.id);
    });
    const baselineCps = readTopicCheckpoints();
    const cpBaseline = baselineCps.at(-1);
    expect(cpBaseline?.id).toBeTruthy();
    expect(readFileSync(path.join(ws, "src", "baseline.txt"), "utf8")).toBe("baseline-v1\n");
    const baselineCheckpointCount = baselineCps.length;

    const parentBranch = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "coworker-parent",
      sandboxMode: "cow_isolated",
      createWorker: { name: "主协作Co-Worker", depth: 1 },
    });
    expect(parentBranch.ok).toBe(true);
    if (!parentBranch.ok || !parentBranch.workerThreadId || !parentBranch.sandboxDir) return;
    const parentThreadId = parentBranch.workerThreadId;
    const parentSnapId = parentBranch.snapshot.id;
    const parentSandboxDir = parentBranch.sandboxDir;

    await sendAndWait(parentThreadId, "TAG_PARENT_READ_INFO");
    const parentReceipts = fx.store.transaction(
      () => fx.store.receipts.listReplayReceipts(parentThreadId),
      "BEGIN",
    );
    expect(parentReceipts.length).toBeGreaterThan(0);
    captured.parentReceiptId = parentReceipts.at(-1)?.receiptId ?? "";

    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SCOUT");
    await waitForPredicate(
      () => captured.parentInspectChildResult.length > 0 && topicAllIdle(topic.id),
    );

    expect(captured.scoutToolNames).not.toBeNull();
    expect(captured.scoutToolNames?.has("read_project_file")).toBe(true);
    expect(captured.scoutToolNames?.has("inspect_receipt")).toBe(true);
    for (const forbidden of [
      "write_project_file",
      "edit_project_file",
      "run_project_script",
      "memory_upsert",
      "spawn_subagent",
      "ask",
      "web_search",
      "web_fetch",
      "memory_search",
    ]) {
      expect(captured.scoutToolNames?.has(forbidden)).toBe(false);
    }

    expect(captured.scoutInspectParentResult).toContain("forbidden");
    expect(
      captured.scoutForbiddenWriteResult.includes("readonly_sandbox_write_forbidden") ||
        (captured.scoutForbiddenWriteResult.length > 0 &&
          !captured.scoutForbiddenWriteResult.includes('"ok":true')),
    ).toBe(true);
    expect(readFileSync(path.join(ws, "src", "info.txt"), "utf8")).toBe(initialInfo);
    expect(readFileSync(path.join(parentSandboxDir, "src", "info.txt"), "utf8")).toBe(initialInfo);
    expect(captured.parentInspectChildResult).toContain("SECRET_SCOUT_TOKEN_8848");

    const subagentIdsAfterScout = new Set(
      fx.store
        .transaction(
          () =>
            fx.store.listWorkerSessions(topic.id, {
              includeSubagents: true,
              includeDismissed: true,
            }),
          "BEGIN",
        )
        .filter((w) => w.depth >= 2)
        .map((w) => w.id),
    );
    const scoutAttentions = fx.store
      .transaction(() => fx.store.listAttentionItems({ topicId: topic.id }), "BEGIN")
      .filter((a) => a.workerSessionId && subagentIdsAfterScout.has(a.workerSessionId));
    expect(scoutAttentions).toHaveLength(0);
    expect(readTopicCheckpoints().length).toBe(baselineCheckpointCount);

    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB1_FAIL");
    await waitForPredicate(
      () => captured.subworker1FailNoticeText.length > 0 && topicAllIdle(topic.id),
    );
    expect(captured.subworker1FailNoticeText).toContain("验证门禁失败");

    const findChildSnapByName = (name: string) =>
      fx.store.transaction(() => {
        const child = fx.store
          .listWorkerSessions(topic.id, {
            includeSubagents: true,
            includeDismissed: true,
          })
          .find((w) => w.parentThreadId === parentThreadId && w.name === name);
        const snap = snapshots
          .listByTopic(topic.id, { limit: 50 })
          .find((s) => s.ownerThreadId === child?.id);
        return { child, snap };
      }, "BEGIN");

    const sub1 = findChildSnapByName("失败门禁帮手");
    expect(sub1.snap?.status).toBe("dropped");
    expect(sub1.snap?.sandboxRelDir).toBeNull();
    expect(readFileSync(path.join(parentSandboxDir, "src", "a.txt"), "utf8")).toBe(initialA);
    expect(readFileSync(path.join(ws, "src", "a.txt"), "utf8")).toBe(initialA);

    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB2_PASS");
    await waitForPredicate(
      () => captured.subworker2MergeNoticeText.length > 0 && topicAllIdle(topic.id),
    );
    expect(captured.subworker2MergeNoticeText).toContain("已合入父沙箱");
    expect(readFileSync(path.join(parentSandboxDir, "src", "a.txt"), "utf8")).toBe(
      "A_VERIFIED_OK\n",
    );
    expect(readFileSync(path.join(ws, "src", "a.txt"), "utf8")).toBe(initialA);

    const sub2 = findChildSnapByName("隔离实现帮手");
    expect(sub2.snap?.status).toBe("promoted");
    expect(sub2.snap?.sandboxRelDir).toBeNull();

    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB3_CONFLICT");
    await waitForPredicate(
      () => captured.subworker3ConflictNoticeText.length > 0 && topicAllIdle(topic.id),
    );
    expect(captured.subworker3ConflictNoticeText).toContain("snapshot_conflict");
    expect(captured.subworker3ConflictNoticeText).toContain("src/shared.txt");
    const sub3 = findChildSnapByName("冲突测试帮手");
    expect(sub3.snap?.status).toBe("conflicted");
    expect(readFileSync(path.join(parentSandboxDir, "src", "shared.txt"), "utf8")).toBe(
      "parent-shared-v1\n",
    );
    expect(readFileSync(path.join(ws, "src", "shared.txt"), "utf8")).toBe(initialShared);

    const subagentWorkers = fx.store
      .transaction(
        () =>
          fx.store.listWorkerSessions(topic.id, {
            includeSubagents: true,
            includeDismissed: true,
          }),
        "BEGIN",
      )
      .filter((w) => w.depth >= 2);
    expect(subagentWorkers).toHaveLength(4);
    for (const sub of subagentWorkers) {
      const msgs = fx.store.transaction(() => fx.store.listMessages(sub.id), "BEGIN");
      const firstUser = msgs.find((m) => m.author === "user");
      expect(firstUser?.senderKind).toBe("coworker");
    }
    const subagentIdSet = new Set(subagentWorkers.map((w) => w.id));

    const stageLoopRes = fx.deskOps.getStageLoopView(topic.id);
    expect(stageLoopRes.status).toBe(200);
    if (stageLoopRes.status === 200) {
      for (const item of stageLoopRes.data.items) {
        expect(subagentIdSet.has(item.taskId)).toBe(false);
      }
      const parentLoopItem = stageLoopRes.data.items.find((item) => item.taskId === parentThreadId);
      expect(parentLoopItem).toBeDefined();
      expect(parentLoopItem?.subagents).toHaveLength(4);
      expect(parentLoopItem?.subagents.filter((s) => s.mode === "scout")).toHaveLength(1);
      expect(parentLoopItem?.subagents.filter((s) => s.mode === "subworker")).toHaveLength(3);
      expect(parentLoopItem?.subagents.some((s) => s.receiptIds.length > 0)).toBe(true);
    }

    const rewindRes = rewindCheckpointOp(fx.ctx, cpBaseline?.id ?? "", {
      mode: "files_and_context",
      note: "级联回退子代理与父沙箱",
    });
    expect(rewindRes.status).toBe(200);
    if (rewindRes.status === 200) {
      expect("revertedMemoryIds" in rewindRes.data).toBe(true);
      if ("revertedMemoryIds" in rewindRes.data) {
        expect(rewindRes.data.revertedMemoryIds).toEqual([]);
      }
    }

    const parentSnapAfter = fx.store.transaction(() => snapshots.getById(parentSnapId), "BEGIN");
    expect(parentSnapAfter?.status).toBe("dropped");
    expect(parentSnapAfter?.sandboxRelDir).toBeNull();

    const sub3SnapAfter = fx.store.transaction(
      () => (sub3.snap ? snapshots.getById(sub3.snap.id) : null),
      "BEGIN",
    );
    expect(sub3SnapAfter?.status).toBe("dropped");
    expect(sub3SnapAfter?.sandboxRelDir).toBeNull();

    const remainingNonTerminalChildSnaps = fx.store
      .transaction(() => snapshots.listByTopic(topic.id, { limit: 100 }), "BEGIN")
      .filter(
        (s) => s.parentSnapshotId !== null && s.status !== "dropped" && s.status !== "promoted",
      );
    expect(remainingNonTerminalChildSnaps).toEqual([]);

    const subagentsAfterRewind = fx.store
      .transaction(
        () =>
          fx.store.listWorkerSessions(topic.id, {
            includeSubagents: true,
            includeDismissed: true,
          }),
        "BEGIN",
      )
      .filter((w) => w.depth >= 2);
    for (const sub of subagentsAfterRewind) {
      expect(sub.workerState).toBe("paused");
      expect(sub.activeSnapshotId).toBeNull();
    }

    expect(existsSync(parentSandboxDir)).toBe(false);
    expect(countRemainingSandboxLeafDirs(sandboxRoot)).toBe(0);
    expect(readFileSync(path.join(ws, "src", "baseline.txt"), "utf8")).toBe("baseline-v1\n");
    expect(readFileSync(path.join(ws, "src", "a.txt"), "utf8")).toBe(initialA);
    expect(readFileSync(path.join(ws, "src", "shared.txt"), "utf8")).toBe(initialShared);

    const sub2ThreadId = sub2.child?.id ?? "";
    expect(sub2ThreadId.length).toBeGreaterThan(0);
    const settledCfg = fx.store.transaction(
      () => fx.store.sessions.getExecutionConfig(sub2ThreadId),
      "BEGIN",
    );
    expect(settledCfg.subagentMode).toBeNull();
    expect(settledCfg.verifyCommand).toBeNull();

    fx.store.transaction(() =>
      fx.store.sessions.setExecutionConfig(sub2ThreadId, {
        verifyCommand: "node scripts/check.mjs",
        writeScope: ["tests/**"],
        subagentMode: "subworker",
      }),
    );
    const roundTripCfg = fx.store.transaction(
      () => fx.store.sessions.getExecutionConfig(sub2ThreadId),
      "BEGIN",
    );
    expect(roundTripCfg).toMatchObject({
      subagentMode: "subworker",
      verifyCommand: "node scripts/check.mjs",
      writeScope: ["tests/**"],
    });

    const roBranch = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      branchKey: "ro-scout-parent",
      sandboxMode: "readonly_shared",
      createWorker: { name: "只读探子驻场同事", agentType: "scout", depth: 1 },
    });
    expect(roBranch.ok).toBe(true);
    if (!roBranch.ok || !roBranch.workerThreadId) return;

    const directRoPromo = promoteSnapshotOp(fx.ctx, {
      snapshotId: roBranch.snapshot.id,
    });
    expect(directRoPromo).toMatchObject({
      ok: false,
      code: "readonly_sandbox_violation",
    });

    const escapedChild = forkSnapshotOp(fx.ctx, {
      topicId: topic.id,
      parentSnapshotId: roBranch.snapshot.id,
      branchKey: "ro-escaped-child",
      sandboxMode: "cow_isolated",
    });
    expect(escapedChild.ok).toBe(true);
    if (escapedChild.ok) {
      const childPromoUnderRoParent = promoteSnapshotOp(fx.ctx, {
        snapshotId: escapedChild.snapshot.id,
      });
      expect(childPromoUnderRoParent).toMatchObject({
        ok: false,
        code: "readonly_sandbox_violation",
      });
      dropSnapshotSubtreeOp(fx.ctx, escapedChild.snapshot.id);
    }

    const dismissRes = dismissCoworkerOp(fx.ctx, roBranch.workerThreadId);
    expect(dismissRes.status).toBe(200);
    if (dismissRes.status === 200) {
      expect(dismissRes.workerSession.dismissedAt).not.toBeNull();
    }
    expect(fx.buildTopicView(topic.id).workers.some((w) => w.id === roBranch.workerThreadId)).toBe(
      false,
    );
  });
});

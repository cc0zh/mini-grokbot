import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../infra/sqlite-executor.js";
import {
  clampResearchReport,
  consumeCallbackHandoffInTx,
  evaluateControlCallbackDispatchInTx,
  formatInheritedFileReadsBlock,
  resolveCallbackDispatchAllowancesInTx,
  seedWorkerFromPriorTopicScoutInTx,
} from "./scout-handoff.js";
import { createSessionStore } from "./session-store.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkerTool,
  listTopicsTool,
  readProjectFileTool,
  editProjectFileTool,
  runProjectScriptTool,
  spawnSubagentTool,
]);

describe("scout-handoff & inherited file-read seeding", () => {
  const tempDirs: string[] = [];
  const dbs: Array<{ close(): void }> = [];

  afterEach(() => {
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
      const allowances = resolveCallbackDispatchAllowancesInTx(store, true, [notice]);
      expect(allowances.canDispatch).toBe(true);

      // Chained read-only scout is rejected
      const chainedScout = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        agentType: "scout",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: new Set(),
      });
      expect(chainedScout.ok).toBe(false);

      // Reusing the read-only scout session ID for write implementation is rejected
      const reuseScout = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        workerSessionId: scout.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: new Set(),
      });
      expect(reuseScout.ok).toBe(false);

      // Dispatching 1 general implementation coworker succeeds and consumes handoff
      const consumedSet = new Set<string>();
      const validImpl = evaluateControlCallbackDispatchInTx({
        store,
        topicId: topic.id,
        agentType: "general",
        allowedCallbackWorkerIds: allowances.allowedWorkerIds,
        allowedHandoffTopics: allowances.allowedHandoffTopics,
        consumedHandoffTopics: consumedSet,
      });
      expect(validImpl.ok).toBe(true);
      if (validImpl.ok && validImpl.mode === "scout_handoff") {
        consumeCallbackHandoffInTx(store, validImpl.handoffAllowance);
        consumedSet.add(topic.id);
      }

      // Second dispatch in same callback turn is blocked
      const secondImpl = evaluateControlCallbackDispatchInTx({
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
    const ws = mkdtempSync(path.join(os.tmpdir(), "mgb-scout-seed-"));
    tempDirs.push(ws);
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

      const seeded1 = seedWorkerFromPriorTopicScoutInTx({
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

      // Second invocation does not duplicate already-seeded scout run
      const seeded2 = seedWorkerFromPriorTopicScoutInTx({
        store,
        topic,
        targetWorker: general,
        basePrompt: "Follow-up instruction",
      });
      expect(seeded2).toBe("Follow-up instruction");
    });

    expect(clampResearchReport("<think>secret</think>Body".repeat(1), 100)).toBe("Body");
    expect(
      formatInheritedFileReadsBlock([
        { path: "a.ts", sha256: sha, startLine: 1, endLine: 1, content },
      ]),
    ).toContain("<\\/inherited-file-reads>");
  });
});

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { createAgentTurnDriver } from "../http/agent-turn-driver.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { dispatchWorkerTool } from "../tools/dispatch-worker.js";
import { editProjectFileTool } from "../tools/edit-project-file.js";
import { listTopicsTool } from "../tools/list-topics.js";
import { runProjectScript } from "../tools/project-exec.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { spawnSubagentTool } from "../tools/spawn-subagent.js";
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
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { createCoworkerSessionOp } from "./project-operations.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";
import { dismissCoworkerOp, stopWorkerOp } from "./worker-lifecycle.js";

interface Stage6WireMsg {
  readonly role?: string;
  readonly content?: unknown;
}

interface Stage6WireReq {
  readonly tools?: ReadonlyArray<{ type?: string; name?: string; function?: { name?: string } }>;
  readonly messages?: readonly Stage6WireMsg[];
}

function readStage6MsgText(msg: Stage6WireMsg | undefined): string {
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

function decodeStage6Entities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function extractStage6LastUser(messages: readonly Stage6WireMsg[]): string {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readStage6MsgText(m).includes("<steer>"),
  );
  if (idx < 0) return "";
  const raw = readStage6MsgText(messages[idx]);
  const historyIdx = raw.lastIndexOf("</history>");
  const tail = historyIdx >= 0 ? raw.slice(historyIdx + "</history>".length) : raw;
  return decodeStage6Entities(tail.trim());
}

function getStage6TurnTools(messages: readonly Stage6WireMsg[]): Stage6WireMsg[] {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readStage6MsgText(m).includes("<steer>"),
  );
  const tail = idx >= 0 ? messages.slice(idx + 1) : messages;
  return tail.filter((m) => m.role === "tool");
}

function stage6SseText(text: string): Response {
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
          model: "stage6-handoff-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function stage6SseTools(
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
          model: "stage6-handoff-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("stage6 two-stage awaited subagent scout & Secretary scout -> general relay", () => {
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

  it("returns untruncated >4500-char awaited scout report + verifiedFiles baseline seeding, cascades stop_worker to awaited child scout, and executes two-stage Secretary scout -> general handoff with CoW junction script verification", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-s6-inproc-"));
    tempDirs.push(root);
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
      const body = (bodyStr ? JSON.parse(bodyStr) : {}) as Stage6WireReq;
      const messages = body.messages ?? [];
      const lastUser = extractStage6LastUser(messages);
      const toolMsgs = getStage6TurnTools(messages);
      const toolSet = new Set(
        (body.tools ?? [])
          .map((t) => (t.type === "function" ? t.function?.name : t.name))
          .filter((n): n is string => Boolean(n)),
      );
      const isSecretary = toolSet.has("dispatch_worker") || toolSet.has("list_topics");

      if (isSecretary) {
        if (lastUser.includes("TAG_S6_SECRETARY_START")) {
          if (toolMsgs.length === 0) {
            return stage6SseTools([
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
            ]);
          }
          return stage6SseText("已派发前置只读侦察。");
        }

        if (lastUser.includes("<desk-updates")) {
          const updatesXml = /<desk-updates[\s\S]*?<\/desk-updates>/.exec(lastUser)?.[0] ?? "";
          if (updatesXml.includes(TOPIC_SCOUT_TAIL)) {
            if (!captured.secretaryScoutCallbackTools) {
              captured.secretaryScoutCallbackTools = toolSet;
              captured.secretaryScoutCallbackUpdateText = lastUser;
            }
            if (toolMsgs.length === 0) {
              return stage6SseTools([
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
              ]);
            }
            if (toolMsgs.length === 1) {
              captured.secretaryLoopScoutAttempt = JSON.parse(
                readStage6MsgText(toolMsgs[0]),
              ) as Record<string, unknown>;
              return stage6SseTools([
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
              ]);
            }
            if (toolMsgs.length === 2) {
              captured.secretaryValidGeneralDispatch = JSON.parse(
                readStage6MsgText(toolMsgs[1]),
              ) as Record<string, unknown>;
              return stage6SseTools([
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
              ]);
            }
            captured.secretarySecondDispatchAttempt = JSON.parse(
              readStage6MsgText(toolMsgs[2]),
            ) as Record<string, unknown>;
            return stage6SseText("已完成侦察交接并启动实现同事。");
          }

          if (updatesXml.includes("已按侦察报告完成实现")) {
            if (!captured.secretaryAfterGeneralCallbackTools) {
              captured.secretaryAfterGeneralCallbackTools = toolSet;
            }
            if (toolMsgs.length === 0) {
              return stage6SseTools([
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
              ]);
            }
            captured.secretaryAfterGeneralBlockedDispatch = JSON.parse(
              readStage6MsgText(toolMsgs[0]),
            ) as Record<string, unknown>;
            return stage6SseText("实现与校验均已完成。");
          }
        }
        return stage6SseText("收到。");
      }

      if (lastUser.includes("<desk-updates") && lastUser.includes("内嵌只读探子")) {
        captured.unexpectedParentWakeNotices += 1;
        return stage6SseText("不应触发异步唤醒");
      }

      if (lastUser.includes("TAG_S6_PARENT_AWAITED_SCOUT")) {
        if (toolMsgs.length === 0) {
          return stage6SseTools([
            {
              name: "spawn_subagent",
              args: {
                agentType: "scout",
                brief: "内嵌只读探子",
                prompt: "TAG_S6_CHILD_SCOUT_EXEC",
                packs: ["project_fs"],
              },
            },
          ]);
        }
        if (toolMsgs.length === 1) {
          captured.awaitedSpawnToolOutput = JSON.parse(readStage6MsgText(toolMsgs[0])) as Record<
            string,
            unknown
          >;
          writeFileSync(
            path.join(captured.parentSandboxDir, "src", "drifted.ts"),
            'export const driftState = "externally_mutated";\n',
            "utf8",
          );
          return stage6SseTools([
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
          ]);
        }
        captured.parentEditTargetOutput = JSON.parse(readStage6MsgText(toolMsgs[1])) as Record<
          string,
          unknown
        >;
        captured.parentStaleDriftOutput = JSON.parse(readStage6MsgText(toolMsgs[2])) as Record<
          string,
          unknown
        >;
        return stage6SseText("内嵌侦察同步返回并完成编辑校验。");
      }

      if (lastUser.includes("TAG_S6_CHILD_SCOUT_EXEC")) {
        if (toolMsgs.length === 0) {
          return stage6SseTools([
            { name: "read_project_file", args: { path: "src/target.ts" } },
            { name: "read_project_file", args: { path: "src/drifted.ts" } },
          ]);
        }
        return stage6SseText(`${"R".repeat(4_520)}\n${SUB_SCOUT_TAIL}`);
      }

      if (lastUser.includes("TAG_S6_PARENT_CANCEL_SCOUT")) {
        if (toolMsgs.length === 0) {
          return stage6SseTools([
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
          ]);
        }
        return stage6SseText("已结束等待。");
      }

      if (lastUser.includes("TAG_S6_SLOW_CHILD_SCOUT")) {
        slowScoutStartedResolve();
        await new Promise<void>((resolve) => {
          if (init?.signal?.aborted) {
            resolve();
            return;
          }
          init?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("aborted");
      }

      if (lastUser.includes("TAG_S6_TOPIC_SCOUT_RUN")) {
        if (toolMsgs.length === 0) {
          return stage6SseTools([{ name: "read_project_file", args: { path: "src/feature.ts" } }]);
        }
        return stage6SseText(
          `### Topic Scout Full Report\n${"S".repeat(5_100)}\n${TOPIC_SCOUT_TAIL}`,
        );
      }

      if (lastUser.includes("TAG_S6_TOPIC_GENERAL_RUN")) {
        if (!captured.generalWorkerInputText) {
          captured.generalWorkerInputText = lastUser;
        }
        if (toolMsgs.length === 0) {
          return stage6SseTools([
            {
              name: "edit_project_file",
              args: {
                path: "src/feature.ts",
                oldText: '"v1"',
                newText: '"v2_from_scout_handoff"',
              },
            },
          ]);
        }
        if (toolMsgs.length === 1) {
          const checkCmd =
            process.platform === "win32" ? "verify-feature" : "node_modules/verify-pkg/check.mjs";
          return stage6SseTools([
            { name: "run_project_script", args: { command: checkCmd } },
            {
              name: "run_project_script",
              args: { command: "node", args: ["tools/typescript/bin/tsc.mjs"] },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["scripts/arch-check.mjs"] },
            },
            { name: "run_project_script", args: { command: "node", args: ["feature.test.mjs"] } },
          ]);
        }
        captured.generalWorkerExecOutput = JSON.parse(readStage6MsgText(toolMsgs[1])) as Record<
          string,
          unknown
        >;
        return stage6SseText("已按侦察报告完成实现并通过 CoW Junction 脚本验证。");
      }

      return stage6SseText("ok");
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
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
      onTurnSettled: async (threadId, status) => {
        await settleSubagentTurnOp(fx.ctx, threadId, status);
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

    // 1. Awaited subagent scout (>4500 chars report + verifiedFiles read baseline seeding + 0 async parent wake notices)
    const parentRes = createCoworkerSessionOp(fx.ctx, {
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

    // 2. Mid-flight stopWorkerOp cascades to awaited child scout without leaving running orphans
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

    // 3. Two-stage Secretary -> scout -> general -> Secretary pipeline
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
          .listWorkerSessions(topic.id, { includeSubagents: true, includeDismissed: true })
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
          .listWorkerSessions(topic.id, { includeSubagents: true, includeDismissed: true })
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
});

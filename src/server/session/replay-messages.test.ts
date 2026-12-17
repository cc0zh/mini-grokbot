import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { createAgentTurnDriver } from "../http/agent-turn-driver.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { defineToolSet } from "../tools/define-tool.js";
import { dispatchWorkerTool } from "../tools/dispatch-worker.js";
import { inspectReceiptTool } from "../tools/inspect-receipt.js";
import { listTopicsTool } from "../tools/list-topics.js";
import { runProjectScript } from "../tools/project-exec.js";
import { readProjectFileTool } from "../tools/read-project-file.js";
import { runProjectScriptTool } from "../tools/run-project-script.js";
import { writeProjectFileTool } from "../tools/write-project-file.js";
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
  createNarrowRuntimeContextFixture as createBaseFixture,
  type NarrowRuntimeFixtureOptions,
} from "./narrow-runtime-fixture.js";

function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  return createBaseFixture({
    ...options,
    db,
    ownsDb,
    workspace: options.workspace ?? getWorkspaceEngine(db),
  });
}

import {
  getWorkspaceEngine,
  listCheckpointsOp,
  rewindCheckpointOp,
} from "../workspace/workspace-engine.js";
import { createCoworkerSessionOp, handoffSessionOp } from "./project-operations.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkerTool,
  inspectReceiptTool,
  listTopicsTool,
  readProjectFileTool,
  writeProjectFileTool,
  runProjectScriptTool,
]);

interface WireMessage {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
}

interface WireBody {
  readonly tools?: ReadonlyArray<{ type?: string; function?: { name?: string }; name?: string }>;
  readonly messages?: readonly WireMessage[];
}

function readMsgText(msg: WireMessage | undefined): string {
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

function makeSseStreamResponse(chunks: readonly Record<string, unknown>[]): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const lines = chunks.map(
    (c) =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model: "w4-replay-model",
        choices: [
          {
            index: 0,
            delta: c.delta ?? {},
            finish_reason: c.finishReason ?? null,
          },
        ],
      })}\n\n`,
  );
  lines.push("data: [DONE]\n\n");
  return new Response(lines.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function sseTextResponse(text: string): Response {
  return makeSseStreamResponse([
    { delta: { role: "assistant" } },
    { delta: { content: text } },
    { delta: {}, finishReason: "stop" },
  ]);
}

function sseToolCallsResponse(
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
): Response {
  return makeSseStreamResponse([
    { delta: { role: "assistant" } },
    {
      delta: {
        tool_calls: calls.map((call, index) => ({
          index,
          id: `call_${randomUUID().slice(0, 8)}`,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      },
    },
    { delta: {}, finishReason: "tool_calls" },
  ]);
}

function makeLocalWorkspaceHooks(env: NodeJS.ProcessEnv): WorkspaceToolHooks {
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
        ...(input.activatedGlobalSkillDirs
          ? { activatedGlobalSkillDirs: input.activatedGlobalSkillDirs }
          : {}),
        env,
      });
      const postExecTreeSha256 = computeManifestTreeSha256(scanWorkspaceManifest(rootDir));
      return { ...res, postExecTreeSha256 };
    },
  };
}

function assertWireAlternation(wireMsgs: readonly WireMessage[], label: string): void {
  let prev: string | null = null;
  for (let i = 0; i < wireMsgs.length; i += 1) {
    const m = wireMsgs[i];
    if (!m) continue;
    const hasCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    if (m.role === "system") {
      expect(i, `${label}: system must only appear at index 0`).toBe(0);
      prev = "system";
    } else if (m.role === "user") {
      expect(
        prev === "system" || prev === "assistant",
        `${label}: user at ${i} cannot follow ${String(prev)}`,
      ).toBe(true);
      prev = "user";
    } else if (m.role === "assistant") {
      expect(
        prev === "user" || prev === "tool",
        `${label}: assistant at ${i} must follow user or tool, got ${String(prev)}`,
      ).toBe(true);
      prev = hasCalls ? "assistant_tool" : "assistant";
    } else if (m.role === "tool") {
      expect(
        prev === "assistant_tool" || prev === "tool",
        `${label}: tool at ${i} must follow assistant(tool_calls), got ${String(prev)}`,
      ).toBe(true);
      prev = "tool";
    }
  }
  expect(wireMsgs.at(-1)?.role, `${label}: initial turn request must end on user`).toBe("user");
}

describe("replay-messages W4 orphan receipt replay, rewind cut & post-handoff CAS inspect", () => {
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replays orphan receipts from a 429-interrupted run without fake assistant rows, cuts rewound dirty receipts, anchors #r_ in handoff summary for CAS inspect_receipt, and keeps 0% WORKER_SYSTEM_PROMPT drift", async () => {
    const ws4 = mkdtempSync(path.join(os.tmpdir(), "mgb-w4-replay-"));
    tempDirs.push(ws4);
    writeFileSync(path.join(ws4, "seed.txt"), "seed-v0\n", "utf8");
    writeFileSync(
      path.join(ws4, "emit-w4-log.mjs"),
      'for (let i = 1; i <= 35; i++) console.log("W4_LONG_LOG_LINE_" + i + "_MARKER_8821_PADDING_ABCDEF");\n',
      "utf8",
    );

    const host = "w4-inproc-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "w4-fixture-key",
      OPENAI_MODEL: "w4-replay-model",
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    const workerSystemPromptHashes = new Set<string>();
    const w4State = {
      rateLimitAttempt: 0,
      rateLimitRetryWireMsgs: null as readonly WireMessage[] | null,
      afterRewindWireMsgs: null as readonly WireMessage[] | null,
      postHandoffWireMsgs: null as readonly WireMessage[] | null,
      inspectedContent: "",
    };

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const workspaceHooks = makeLocalWorkspaceHooks(env);
    const capabilityRegistry = createTopicCapabilityRegistry(
      (tid) => fx.store.getTopicCapabilityPackIds(tid),
      policyView,
    );
    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry,
      tools,
      workspaceHooks,
    });
    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      workspaceHooks,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (workerSessionId, task, ownerKind, options) =>
        engine.spawnDelegatedTurn(workerSessionId, task, ownerKind, options),
    });
    fixtures.push(fx);
    engine = createSessionTurnEngine(fx.ctx);

    const waitForSettled = async (predicate: () => boolean): Promise<void> => {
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

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl);
      if (url.hostname !== host) return origFetch(input, init);
      const bodyText =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const body = (bodyText ? JSON.parse(bodyText) : {}) as WireBody;
      const msgs = body.messages ?? [];
      const lastMsg = msgs.at(-1);
      const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
      const lastUserText = lastUserIdx >= 0 ? readMsgText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(readMsgText).join("\n");
      const toolNames = (body.tools ?? []).map((t) =>
        t?.type === "function" ? t.function?.name : t?.name,
      );
      const isSecretary =
        toolNames.includes("dispatch_worker") || toolNames.includes("list_topics");
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;

      if (!isSecretary) {
        const sysMsg = msgs.find((m) => m.role === "system");
        if (sysMsg) {
          workerSystemPromptHashes.add(
            createHash("sha256").update(readMsgText(sysMsg)).digest("hex"),
          );
        }
      }

      if (!isSecretary && lastUserText.includes("TASK_W4_SAME_TEXT_429")) {
        if (toolResultCount === 0) {
          w4State.rateLimitAttempt += 1;
          if (w4State.rateLimitAttempt >= 2) {
            w4State.rateLimitRetryWireMsgs = msgs;
          }
        }
        if (w4State.rateLimitAttempt === 1 && toolResultCount >= 3) {
          return new Response(
            JSON.stringify({
              error: { message: "429 rate limit exceeded mid-turn", type: "rate_limit_error" },
            }),
            {
              status: 429,
              headers: { "Content-Type": "application/json", "Retry-After": "0" },
            },
          );
        }
      }

      if (
        !isSecretary &&
        lastUserText.includes("TASK_W4_DIRTY_BRANCH_FAIL") &&
        toolResultCount >= 1
      ) {
        return new Response(
          JSON.stringify({
            error: { message: "bad parameter in downstream call", type: "invalid_request_error" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      if (isSecretary) {
        if (lastMsg?.role === "tool") {
          return sseTextResponse("已记录后台状态。");
        }
        if (lastUserText.includes("<desk-updates")) {
          if (
            lastUserText.includes('kind="worker_error"') &&
            lastUserText.includes('retryBudget="1"')
          ) {
            const topicMatch = /topicId="([^"]+)"/.exec(lastUserText);
            const workerMatch = /workerSessionId="([^"]+)"/.exec(lastUserText);
            return sseToolCallsResponse([
              {
                name: "dispatch_worker",
                args: {
                  topicId: topicMatch?.[1] ?? "",
                  workerSessionId: workerMatch?.[1] ?? "",
                  brief: "续跑未完成步骤",
                  prompt: "TASK_W4_SAME_TEXT_429",
                },
              },
            ]);
          }
          return sseTextResponse("任务已完成。");
        }
        if (lastUserText.includes("START_W4_429_CONTINUATION")) {
          const topicMatch = /TOPIC_ID=([\w-]+)/.exec(lastUserText);
          const workerMatch = /WORKER_ID=([\w-]+)/.exec(lastUserText);
          return sseToolCallsResponse([
            {
              name: "dispatch_worker",
              args: {
                topicId: topicMatch?.[1] ?? "",
                ...(workerMatch?.[1] ? { workerSessionId: workerMatch[1] } : {}),
                brief: "验证 429 同文本续跑回执重放",
                prompt: "TASK_W4_SAME_TEXT_429",
              },
            },
          ]);
        }
        return sseTextResponse("收到。");
      }

      if (lastUserText.includes("TASK_W4_SAME_TEXT_429")) {
        if (w4State.rateLimitAttempt === 1) {
          if (toolResultCount === 0) {
            return sseToolCallsResponse([
              { name: "read_project_file", args: { path: "seed.txt" } },
              {
                name: "write_project_file",
                args: { path: "partial-429.txt", content: "from-failed-run\n" },
              },
            ]);
          }
          if (toolResultCount === 2) {
            return sseToolCallsResponse([
              { name: "run_project_script", args: { command: "node", args: ["emit-w4-log.mjs"] } },
            ]);
          }
        } else if (toolResultCount === 0) {
          return sseToolCallsResponse([
            {
              name: "write_project_file",
              args: { path: "phase2-done.txt", content: "done-after-429\n" },
            },
          ]);
        }
        return sseTextResponse("已复用前序 429 中断回执完成续跑。");
      }

      if (lastUserText.includes("TASK_W4_DIRTY_BRANCH_FAIL")) {
        return sseToolCallsResponse([
          {
            name: "write_project_file",
            args: { path: "rewound-dirty.txt", content: "MUST_BE_EXCLUDED_BY_REWIND\n" },
          },
        ]);
      }

      if (lastUserText.includes("TASK_W4_AFTER_REWIND")) {
        w4State.afterRewindWireMsgs = msgs;
        return sseTextResponse("回滚后确认脏分支回执已剔除。");
      }

      if (lastUserText.includes("TASK_W4_POST_HANDOFF_INSPECT")) {
        if (toolResultCount === 0) {
          w4State.postHandoffWireMsgs = msgs;
          const match = allText.match(/#(r_[a-zA-Z0-9]+_3)/);
          expect(match?.[1]).toBeTruthy();
          return sseToolCallsResponse([
            {
              name: "inspect_receipt",
              args: { receipt_id: match?.[1] ?? "", grep: "LINE_20_MARKER_8821" },
            },
          ]);
        }
        w4State.inspectedContent = readMsgText(lastMsg);
        return sseTextResponse("已通过 inspect_receipt 无损读取压缩前的失败 Run CAS 回执。");
      }

      return sseTextResponse("done");
    };

    try {
      const topic4 = fx.ctx.createTopic({
        title: "W4 孤儿回执闭环验证",
        workspacePath: ws4,
        autoDispatch: true,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
      });
      const w4Created = createCoworkerSessionOp(fx.ctx, {
        topicId: topic4.id,
        name: "W4-专员",
      });
      expect(w4Created.status).toBe(201);
      if (w4Created.status !== 201) return;
      const worker4Id = w4Created.data.id;

      // 4a. 429 mid-turn failure + Secretary retryBudget="1" same-text continuation
      const start429 = await engine.sendMessage("secretary", {
        submissionId: randomUUID(),
        topicId: topic4.id,
        text: `START_W4_429_CONTINUATION TOPIC_ID=${topic4.id} WORKER_ID=${worker4Id}`,
      });
      expect(start429.status).toBe(200);

      await waitForSettled(() =>
        fx.store.transaction(() => {
          const w = fx.store.getWorkerSession(worker4Id);
          const secBusy = fx.store.getActiveRunId("secretary") !== null;
          return w?.workerState === "done" && !secBusy && w4State.rateLimitAttempt === 2;
        }, "BEGIN"),
      );

      const msgsAfter429 = fx.store.transaction(() => fx.store.listMessages(worker4Id), "BEGIN");
      expect(msgsAfter429).toHaveLength(3);
      expect(msgsAfter429.map((m) => m.author)).toEqual(["user", "user", "assistant"]);

      expect(Array.isArray(w4State.rateLimitRetryWireMsgs)).toBe(true);
      if (!w4State.rateLimitRetryWireMsgs) return;
      assertWireAlternation(w4State.rateLimitRetryWireMsgs, "w4-429-retry");
      const retryWireStr = JSON.stringify(w4State.rateLimitRetryWireMsgs);
      expect(retryWireStr).toContain("partial-429.txt");
      expect(retryWireStr).toContain("W4_LONG_LOG_LINE_15_MARKER_8821_PADDING_ABCDEF");
      expect(/\[receipt #r_[a-zA-Z0-9]+_3\b/.test(retryWireStr)).toBe(false);
      expect(retryWireStr).toContain("[本轮执行中断，以上为已落盘工具回执。]");

      // 4b. Baseline checkpoint -> failed dirty Run 3 -> rewindCheckpoint(files_and_context)
      const cpsRes = listCheckpointsOp(fx.ctx, topic4.id);
      expect(cpsRes.status).toBe(200);
      if (cpsRes.status !== 200) return;
      const cpBeforeDirty = cpsRes.data.checkpoints[0];
      expect(cpBeforeDirty?.id).toBeTruthy();
      if (!cpBeforeDirty) return;

      const dirtySend = await engine.sendMessage(worker4Id, {
        submissionId: randomUUID(),
        text: "TASK_W4_DIRTY_BRANCH_FAIL",
      });
      expect(dirtySend.status).toBe(200);
      await waitForSettled(() =>
        fx.store.transaction(() => {
          const active = fx.store.getActiveRunId(worker4Id);
          const w = fx.store.getWorkerSession(worker4Id);
          const secBusy = fx.store.getActiveRunId("secretary") !== null;
          return active === null && !secBusy && w?.workerState === "stalled";
        }, "BEGIN"),
      );
      expect(fx.store.transaction(() => fx.store.listMessages(worker4Id), "BEGIN")).toHaveLength(4);

      const rwRes = rewindCheckpointOp(fx.ctx, cpBeforeDirty.id, {
        mode: "files_and_context",
        note: "剔除失败脏分支",
      });
      expect(rwRes.status).toBe(200);

      const afterRewindSend = await engine.sendMessage(worker4Id, {
        submissionId: randomUUID(),
        text: "TASK_W4_AFTER_REWIND",
      });
      expect(afterRewindSend.status).toBe(200);
      await waitForSettled(
        () =>
          fx.store.transaction(() => fx.store.getActiveRunId(worker4Id) === null, "BEGIN") &&
          w4State.afterRewindWireMsgs !== null,
      );
      expect(Array.isArray(w4State.afterRewindWireMsgs)).toBe(true);
      if (!w4State.afterRewindWireMsgs) return;
      assertWireAlternation(w4State.afterRewindWireMsgs, "w4-after-rewind");
      const afterRewindStr = JSON.stringify(w4State.afterRewindWireMsgs.slice(1, -1));
      expect(afterRewindStr).toContain("partial-429.txt");
      expect(afterRewindStr).not.toContain("rewound-dirty.txt");

      // 4c. Rolling handoff compaction -> summary anchors & post-boundary CAS inspect_receipt
      const handoffRes = handoffSessionOp(fx.ctx, worker4Id, "验证失败回执锚点归档与边界剔除");
      expect(handoffRes.status).toBe(200);
      if (handoffRes.status !== 200) return;
      expect(handoffRes.data.rolled).toBe(true);
      const handoffSummary = handoffRes.data.handoffSummary ?? "";
      expect(handoffSummary).toContain("partial-429.txt");
      expect(/#r_[a-zA-Z0-9]+_3\b/.test(handoffSummary)).toBe(true);
      expect(handoffSummary).not.toContain("rewound-dirty.txt");

      const postHandoffSend = await engine.sendMessage(worker4Id, {
        submissionId: randomUUID(),
        text: "TASK_W4_POST_HANDOFF_INSPECT",
      });
      expect(postHandoffSend.status).toBe(200);
      await waitForSettled(
        () =>
          fx.store.transaction(() => fx.store.getActiveRunId(worker4Id) === null, "BEGIN") &&
          w4State.inspectedContent.length > 0,
      );
      expect(Array.isArray(w4State.postHandoffWireMsgs)).toBe(true);
      if (!w4State.postHandoffWireMsgs) return;
      assertWireAlternation(w4State.postHandoffWireMsgs, "w4-post-handoff");
      expect(w4State.postHandoffWireMsgs.filter((m) => m.role === "tool")).toHaveLength(0);
      expect(w4State.inspectedContent).toContain("W4_LONG_LOG_LINE_20_MARKER_8821");
      expect(workerSystemPromptHashes.size).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

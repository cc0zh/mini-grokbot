import { randomUUID } from "node:crypto";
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
import { dismissCoworkerOp } from "./desk-actions.js";
import { listMemoryOp } from "./memory-operations.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import { getStageLoopViewOp, listCheckpointsOp, rewindCheckpointOp } from "./project-operations.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { dropSnapshotSubtreeOp, forkSnapshotOp, promoteSnapshotOp } from "./snapshot-operations.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";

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

function decodePromptEntities(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function extractLastUserText(messages: readonly WireMsg[]): string {
  const lastUserIdx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  if (lastUserIdx < 0) return "";
  const raw = readMsgText(messages[lastUserIdx]);
  const historyIdx = raw.lastIndexOf("</history>");
  const tail = historyIdx >= 0 ? raw.slice(historyIdx + "</history>".length) : raw;
  return decodePromptEntities(tail.trim());
}

function getCurrentTurnToolMessages(messages: readonly WireMsg[]): WireMsg[] {
  const lastUserIdx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  const tail = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages;
  return tail.filter((m) => m.role === "tool");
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
          model: "subagent-ops-model",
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
  const body = chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "subagent-ops-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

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

describe("subagent-operations scout/subworker isolation, verifyCommand gate, StageLoop folding & cascading rewind", () => {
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
            { name: "inspect_receipt", args: { receipt_id: captured.parentReceiptId } },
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
            { name: "write_project_file", args: { path: "src/a.txt", content: "A_VERIFIED_OK\n" } },
            { name: "run_project_script", args: { command: "node verify-a.mjs" } },
          ]);
        }
        return sseText("已完成 src/a.txt 实现并通过验证。");
      }

      if (lastUser.includes("TAG_PARENT_SPAWN_SUB3_CONFLICT")) {
        if (toolMsgs.length === 0) {
          return sseTools([
            {
              name: "spawn_subagent",
              args: { mode: "subworker", brief: "冲突测试帮手", prompt: "TAG_SUB3_CONFLICT_EXEC" },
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
              { name: "inspect_receipt", args: { receipt_id: receiptIds[0] ?? "" } },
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
        TEST_TOOL_POLICY_VIEW,
      ),
      tools: TEST_DEFINED_TOOLS,
      workspaceHooks,
    });
    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      globalMemoryDir,
      workspaceHooks,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
      onTurnSettled: async (threadId, status) => {
        const handled = await settleSubagentTurnOp(fx.ctx, threadId, status);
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
      const res = await engine.sendMessage(threadId, { submissionId: randomUUID(), text });
      expect(res.status).toBe(200);
      await waitForPredicate(() => {
        const latest = fx.store.transaction(() => fx.store.getLatestRun(threadId), "BEGIN");
        return Boolean(latest && latest.id !== prevRunId && latest.status !== "running");
      });
    };

    // Phase 0: Create topic + seed baseline mainline checkpoint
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

    // Phase 1: Fork isolated Co-Worker (S_parent) + scout fanout + lineage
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

    // Phase 2A: Subworker 1 failing verifyCommand -> dropped
    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB1_FAIL");
    await waitForPredicate(
      () => captured.subworker1FailNoticeText.length > 0 && topicAllIdle(topic.id),
    );
    expect(captured.subworker1FailNoticeText).toContain("验证门禁失败");

    const findChildSnapByName = (name: string) =>
      fx.store.transaction(() => {
        const child = fx.store
          .listWorkerSessions(topic.id, { includeSubagents: true, includeDismissed: true })
          .find((w) => w.parentThreadId === parentThreadId && w.name === name);
        const snap = fx.store.snapshots
          .listByTopic(topic.id, { limit: 50 })
          .find((s) => s.ownerThreadId === child?.id);
        return { child, snap };
      }, "BEGIN");

    const sub1 = findChildSnapByName("失败门禁帮手");
    expect(sub1.snap?.status).toBe("dropped");
    expect(sub1.snap?.sandboxRelDir).toBeNull();
    expect(readFileSync(path.join(parentSandboxDir, "src", "a.txt"), "utf8")).toBe(initialA);
    expect(readFileSync(path.join(ws, "src", "a.txt"), "utf8")).toBe(initialA);

    // Phase 2B: Subworker 2 passing verifyCommand -> merges into S_parent (promoted), mainline untouched, V0 memory decoupled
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

    const mainlineCommitted = fx.store.transaction(() =>
      fx.store.memory.recordExperience({
        topicId: topic.id,
        summary: "Mainline V0 experience decoupled from subagent snapshots",
        detail: "Remains active across subagent merges and cascading checkpoint rewinds.",
      }),
    );
    expect(mainlineCommitted.ok).toBe(true);
    const coupledSnapCount = Number(
      (
        fx.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM memory_items WHERE topic_id = ? AND snapshot_id IS NOT NULL",
          )
          .get(topic.id) as { cnt?: number } | undefined
      )?.cnt ?? 0,
    );
    expect(coupledSnapCount).toBe(0);
    const mainlineMemList = listMemoryOp(fx.ctx, {
      scope: "topic",
      topicId: topic.id,
      status: "all",
    });
    if (mainlineCommitted.ok) {
      expect(
        mainlineMemList.items.some(
          (m) =>
            m.id === mainlineCommitted.item.id && m.snapshotId === null && m.checkpointId === null,
        ),
      ).toBe(true);
    }

    // Phase 2C: Subworker 3 concurrent edit on src/shared.txt -> snapshot_conflict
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

    // Phase 3: StageLoopView folding + senderKind="coworker" + Cascading Rewind + 0 Leaked Sandboxes
    const subagentWorkers = fx.store
      .transaction(
        () =>
          fx.store.listWorkerSessions(topic.id, { includeSubagents: true, includeDismissed: true }),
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

    const stageLoopRes = getStageLoopViewOp(fx.ctx, topic.id);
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

    const parentSnapAfter = fx.store.transaction(
      () => fx.store.snapshots.getById(parentSnapId),
      "BEGIN",
    );
    expect(parentSnapAfter?.status).toBe("dropped");
    expect(parentSnapAfter?.sandboxRelDir).toBeNull();

    const sub3SnapAfter = fx.store.transaction(
      () => (sub3.snap ? fx.store.snapshots.getById(sub3.snap.id) : null),
      "BEGIN",
    );
    expect(sub3SnapAfter?.status).toBe("dropped");
    expect(sub3SnapAfter?.sandboxRelDir).toBeNull();

    const remainingNonTerminalChildSnaps = fx.store
      .transaction(() => fx.store.snapshots.listByTopic(topic.id, { limit: 100 }), "BEGIN")
      .filter(
        (s) => s.parentSnapshotId !== null && s.status !== "dropped" && s.status !== "promoted",
      );
    expect(remainingNonTerminalChildSnaps).toEqual([]);

    const subagentsAfterRewind = fx.store
      .transaction(
        () =>
          fx.store.listWorkerSessions(topic.id, { includeSubagents: true, includeDismissed: true }),
        "BEGIN",
      )
      .filter((w) => w.depth >= 2);
    for (const sub of subagentsAfterRewind) {
      expect(sub.workerState).toBe("paused");
      expect(sub.activeSnapshotId).toBeNull();
    }

    if (mainlineCommitted.ok) {
      const memRowAfter = fx.db
        .prepare("SELECT status, snapshot_id, checkpoint_id FROM memory_items WHERE id = ?")
        .get(mainlineCommitted.item.id) as
        | { status?: string; snapshot_id?: string | null; checkpoint_id?: string | null }
        | undefined;
      expect(memRowAfter).toEqual({ status: "active", snapshot_id: null, checkpoint_id: null });
    }

    expect(existsSync(parentSandboxDir)).toBe(false);
    expect(countRemainingSandboxLeafDirs(sandboxRoot)).toBe(0);
    expect(readFileSync(path.join(ws, "src", "baseline.txt"), "utf8")).toBe("baseline-v1\n");
    expect(readFileSync(path.join(ws, "src", "a.txt"), "utf8")).toBe(initialA);
    expect(readFileSync(path.join(ws, "src", "shared.txt"), "utf8")).toBe(initialShared);

    // Phase 4: DB-persisted subagent execution config + readonly_shared anti-escape + dismissCoworkerOp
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

    const directRoPromo = promoteSnapshotOp(fx.ctx, { snapshotId: roBranch.snapshot.id });
    expect(directRoPromo).toMatchObject({ ok: false, code: "readonly_sandbox_violation" });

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

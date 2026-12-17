import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  handleDirectiveChatCompletion,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function getToolNames(body) {
  return new Set(
    (Array.isArray(body?.tools) ? body.tools : [])
      .map((t) => (t?.type === "function" ? t.function?.name : t?.name))
      .filter(Boolean),
  );
}

function getCurrentTurnToolMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const tail = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  return tail.filter(
    (msg) =>
      msg?.role === "tool" ||
      (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result")),
  );
}

function readMsgText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return String(msg.content ?? "");
}

async function pollUntil(label, fn, timeoutMs = 20_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${label} (last=${JSON.stringify(lastVal)})`);
}

function countRemainingSandboxLeafDirs(sandboxRoot) {
  if (!existsSync(sandboxRoot)) return 0;
  let count = 0;
  for (const bucket of readdirSync(sandboxRoot, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    const bucketPath = join(sandboxRoot, bucket.name);
    for (const leaf of readdirSync(bucketPath, { withFileTypes: true })) {
      if (leaf.isDirectory()) count += 1;
    }
  }
  return count;
}

export default async function verifyCoworkerSubagentAndRewind() {
  const root = await mkdtemp(join(tmpdir(), "mini-grokbot-s4-subagent-"));
  const ws = join(root, "workspace");
  const sandboxRoot = join(root, "sandboxes");
  const globalMemoryDir = join(root, "global-memory");
  const dbPath = join(root, "desk.sqlite");
  const token = `s4-${randomUUID()}`;

  await mkdir(join(ws, "src"), { recursive: true });
  await mkdir(globalMemoryDir, { recursive: true });

  const initialInfo = "BASELINE_INFO_LINE_1\nSECRET_SCOUT_TOKEN_8848\n";
  const initialA = "a-initial\n";
  const initialShared = "shared-v0\n";
  const initialBaseline = "baseline-v0\n";

  await writeFile(join(ws, "src", "info.txt"), initialInfo, "utf8");
  await writeFile(join(ws, "src", "a.txt"), initialA, "utf8");
  await writeFile(join(ws, "src", "shared.txt"), initialShared, "utf8");
  await writeFile(join(ws, "src", "baseline.txt"), initialBaseline, "utf8");
  await writeFile(
    join(ws, "verify-a.mjs"),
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

  // Synchronization barrier so Subworker 3 commits its edit after Parent edits src/shared.txt
  let releaseConflictSubworker = () => {};
  const conflictParentEdited = new Promise((resolve) => {
    releaseConflictSubworker = resolve;
  });

  const captured = {
    topicId: "",
    parentReceiptId: "",
    scoutToolNames: null,
    scoutInspectParentResult: "",
    scoutForbiddenWriteResult: "",
    scoutParentNoticeText: "",
    parentInspectChildResult: "",
    subworker1FailNoticeText: "",
    subworker2MergeNoticeText: "",
    subworker3ConflictNoticeText: "",
  };

  const fixture = await startOpenAiFixture(async ({ res, body, model }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const toolMsgs = getCurrentTurnToolMessages(messages);

    // Secretary turn: create baseline mainline checkpoint via dispatch_worker
    if (isSecretaryRequest(body)) {
      if (toolMsgs.length > 0) {
        await sseText(res, "已派发基线检查点任务。", { model });
        return;
      }
      if (lastUser.includes("<desk-updates")) {
        await sseText(res, "基线任务已完成。", { model });
        return;
      }
      if (lastUser.includes("TAG_SETUP_BASELINE_CP")) {
        await sseToolCalls(
          res,
          [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: captured.topicId,
                brief: "基线检查点任务",
                prompt: "TAG_BASELINE_WORKER_RUN",
                requiresApproval: false,
              },
            },
          ],
          { model },
        );
        return;
      }
      await handleDirectiveChatCompletion({ res, body, model });
      return;
    }

    // Mainline baseline worker
    if (lastUser.includes("TAG_BASELINE_WORKER_RUN")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/baseline.txt", content: "baseline-v1\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已写入 baseline-v1。", { model });
      return;
    }

    // Parent Co-Worker Turn 1: read src/info.txt to produce a parent receipt
    if (lastUser.includes("TAG_PARENT_READ_INFO")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [{ name: "read_project_file", arguments: { path: "src/info.txt" } }],
          { model },
        );
        return;
      }
      await sseText(res, "父 Co-Worker 已读取 src/info.txt。", { model });
      return;
    }

    // Parent Co-Worker Turn 2: spawn read-only scout
    if (lastUser.includes("TAG_PARENT_SPAWN_SCOUT")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "spawn_subagent",
              arguments: {
                mode: "scout",
                wait: false,
                brief: "只读探子侦察",
                prompt: `TAG_SCOUT_EXEC parentReceipt=${captured.parentReceiptId}`,
                packs: ["project_fs"],
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已派发只读探子，等待侦察回执。", { model });
      return;
    }

    // Scout (depth = 2, readonly_shared): read file -> try forbidden inspect parent receipt & write
    if (lastUser.includes("TAG_SCOUT_EXEC")) {
      if (!captured.scoutToolNames) {
        captured.scoutToolNames = getToolNames(body);
      }
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [{ name: "read_project_file", arguments: { path: "src/info.txt" } }],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 1) {
        await sseToolCalls(
          res,
          [
            { name: "inspect_receipt", arguments: { receipt_id: captured.parentReceiptId } },
            {
              name: "write_project_file",
              arguments: { path: "src/info.txt", content: "SCOUT_ILLEGAL_WRITE\n" },
            },
          ],
          { model },
        );
        return;
      }
      const toolTexts = toolMsgs.map(readMsgText);
      captured.scoutInspectParentResult =
        toolTexts.find((t) => t.includes("forbidden")) ?? toolTexts[1] ?? "";
      captured.scoutForbiddenWriteResult =
        toolTexts.find((t) => t.includes("readonly_sandbox_write_forbidden")) ?? toolTexts[2] ?? "";
      await sseText(res, "只读探子已完成侦察并采集 src/info.txt 存根。", { model });
      return;
    }

    // Parent Co-Worker Turn 3: spawn subworker 1 with failing verifyCommand
    if (lastUser.includes("TAG_PARENT_SPAWN_SUB1_FAIL")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "spawn_subagent",
              arguments: {
                mode: "subworker",
                brief: "失败门禁帮手",
                prompt: "TAG_SUB1_FAIL_EXEC",
                verifyCommand: "node verify-a.mjs",
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已派发失败门禁帮手。", { model });
      return;
    }

    if (lastUser.includes("TAG_SUB1_FAIL_EXEC")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/a.txt", content: "a-broken-unverified\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已写入待验草稿。", { model });
      return;
    }

    // Parent Co-Worker Turn 4: spawn subworker 2 with passing verifyCommand + staged memory
    if (lastUser.includes("TAG_PARENT_SPAWN_SUB2_PASS")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "spawn_subagent",
              arguments: {
                mode: "subworker",
                brief: "隔离实现帮手",
                prompt: "TAG_SUB2_PASS_EXEC",
                verifyCommand: "node verify-a.mjs",
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已派发隔离实现帮手。", { model });
      return;
    }

    if (lastUser.includes("TAG_SUB2_PASS_EXEC")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/a.txt", content: "A_VERIFIED_OK\n" },
            },
            {
              name: "run_project_script",
              arguments: { command: "node verify-a.mjs" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已完成 src/a.txt 实现并通过验证。", { model });
      return;
    }

    // Parent Co-Worker Turn 5: spawn subworker 3, then concurrently edit src/shared.txt in S_parent
    if (lastUser.includes("TAG_PARENT_SPAWN_SUB3_CONFLICT")) {
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "spawn_subagent",
              arguments: {
                mode: "subworker",
                brief: "冲突测试帮手",
                prompt: "TAG_SUB3_CONFLICT_EXEC",
              },
            },
          ],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 1) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/shared.txt", content: "parent-shared-v1\n" },
            },
          ],
          { model },
        );
        return;
      }
      releaseConflictSubworker();
      await sseText(res, "父 Co-Worker 已在 S_parent 修改 src/shared.txt。", { model });
      return;
    }

    if (lastUser.includes("TAG_SUB3_CONFLICT_EXEC")) {
      if (toolMsgs.length === 0) {
        await conflictParentEdited;
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/shared.txt", content: "child3-shared-v2\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "冲突测试帮手已修改 src/shared.txt。", { model });
      return;
    }

    // Parent Co-Worker wake turns triggered by <desk-updates> parent_notice
    if (lastUser.includes("<desk-updates")) {
      if (lastUser.includes("只读探子侦察")) {
        if (toolMsgs.length === 0) {
          captured.scoutParentNoticeText = lastUser;
          const match = lastUser.match(/receiptIds="([^"]+)"/);
          const receiptIds = match?.[1]?.split(",").filter(Boolean) ?? [];
          assert(
            receiptIds.length > 0,
            `expected child receiptIds attribute in scout parent_notice: ${lastUser}`,
          );
          await sseToolCalls(
            res,
            [{ name: "inspect_receipt", arguments: { receipt_id: receiptIds[0] } }],
            { model },
          );
          return;
        }
        captured.parentInspectChildResult = readMsgText(toolMsgs[0]);
        await sseText(res, "父 Co-Worker 已按谱系权限成功查验探子存根。", { model });
        return;
      }
      if (lastUser.includes("失败门禁帮手")) {
        captured.subworker1FailNoticeText = lastUser;
        await sseText(res, "已收到失败门禁帮手丢弃回执。", { model });
        return;
      }
      if (lastUser.includes("隔离实现帮手")) {
        captured.subworker2MergeNoticeText = lastUser;
        await sseText(res, "已收到隔离实现帮手合入 S_parent 回执。", { model });
        return;
      }
      if (lastUser.includes("冲突测试帮手")) {
        captured.subworker3ConflictNoticeText = lastUser;
        await sseText(res, "已收到冲突测试帮手 snapshot_conflict 回执。", { model });
        return;
      }
    }

    await handleDirectiveChatCompletion({ res, body, model });
  });

  let service = null;
  let db = null;

  try {
    service = createService({
      dbPath,
      accessToken: token,
      env: {
        ...process.env,
        ...fixture.env,
        DESK_SANDBOX_ROOT: sandboxRoot,
        DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_OPEN_DRY_RUN: "1",
      },
    });

    const api = async (path, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      if (init.body !== undefined) headers.set("Content-Type", "application/json");
      const res = await service.app.request(`http://desk.local${path}`, {
        method: init.method ?? "GET",
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    };

    const sendAndWait = async (threadId, text) => {
      const prevRunId = service.desk.getSessionSnapshot(threadId)?.latestRun?.id ?? null;
      const res = await service.desk.sendMessage(threadId, { text });
      assert.equal(res.status, 200, `sendMessage failed for ${threadId}: ${JSON.stringify(res)}`);
      return pollUntil(`turn settle for ${threadId}`, () => {
        const snap = service.desk.getSessionSnapshot(threadId);
        const run = snap?.latestRun;
        return run && run.id !== prevRunId && run.status !== "running" ? snap : null;
      });
    };

    // -------------------------------------------------------------------------
    // Phase 0: Create topic + seed baseline mainline checkpoint
    // -------------------------------------------------------------------------
    const topicRes = await api("/api/v1/desk/topics", {
      method: "POST",
      body: {
        title: "Slice4 Subagent Project",
        workspacePath: ws,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      },
    });
    assert.equal(topicRes.status, 201);
    const topic = topicRes.body;
    captured.topicId = topic.id;

    await sendAndWait("secretary", "TAG_SETUP_BASELINE_CP");
    db = new DatabaseSync(dbPath);

    const cpBaseline = await pollUntil("baseline mainline checkpoint", () => {
      const row = db
        .prepare("SELECT * FROM checkpoints WHERE topic_id = ? ORDER BY created_at ASC LIMIT 1")
        .get(topic.id);
      return row ?? null;
    });
    assert(cpBaseline.id, "baseline mainline checkpoint must exist");
    await pollUntil("no running workers after baseline setup", () => {
      const active = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM threads WHERE topic_id = ? AND session_kind IN ('coworker', 'subagent') AND worker_state = 'running'",
        )
        .get(topic.id);
      return Number(active?.cnt ?? 0) === 0;
    });
    assert.equal(await readFile(join(ws, "src", "baseline.txt"), "utf8"), "baseline-v1\n");

    const baselineCheckpointCount = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM checkpoints WHERE topic_id = ?").get(topic.id).cnt,
    );

    // -------------------------------------------------------------------------
    // Phase 1: Fork isolated Co-Worker (S_parent) + scout fanout + lineage
    // -------------------------------------------------------------------------
    const parentBranch = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "coworker-parent",
      sandboxMode: "cow_isolated",
      createWorker: { name: "主协作Co-Worker", depth: 1 },
    });
    assert.equal(parentBranch.ok, true);
    const parentThreadId = parentBranch.workerThreadId;
    const parentSnapId = parentBranch.snapshot.id;
    const parentSandboxDir = parentBranch.sandboxDir;
    assert(parentThreadId && parentSnapId && parentSandboxDir);

    // Turn 1: parent reads src/info.txt -> generates parentReceiptId
    await sendAndWait(parentThreadId, "TAG_PARENT_READ_INFO");
    const parentReceiptRow = db
      .prepare(
        "SELECT receipt_id FROM tool_receipts WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(parentThreadId);
    assert(parentReceiptRow?.receipt_id, "parent Co-Worker must record read_project_file receipt");
    captured.parentReceiptId = String(parentReceiptRow.receipt_id);

    // Turn 2: parent spawns scout -> scout runs -> parent wakes and inspects scout receipt
    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SCOUT");

    await pollUntil("parent woke up and inspected scout child receipt", () =>
      captured.parentInspectChildResult.length > 0 ? true : null,
    );
    await pollUntil("parent settled after scout inspection", () => {
      const snap = service.desk.getSessionSnapshot(parentThreadId);
      return snap?.latestRun?.status === "completed" &&
        !db
          .prepare(
            "SELECT 1 FROM runs WHERE thread_id IN (SELECT id FROM threads WHERE topic_id = ?) AND status = 'running'",
          )
          .get(topic.id)
        ? true
        : null;
    });

    // Verify scout LLM request stripped all write tools, spawn_subagent, ask, and ungranted packs
    assert(captured.scoutToolNames, "scout LLM request must be captured");
    assert.equal(captured.scoutToolNames.has("read_project_file"), true);
    assert.equal(captured.scoutToolNames.has("inspect_receipt"), true);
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
      assert.equal(
        captured.scoutToolNames.has(forbidden),
        false,
        `scout LLM request must not expose ${forbidden}`,
      );
    }

    // Verify child->parent inspect_receipt denied (forbidden) & write attempt blocked
    assert(
      captured.scoutInspectParentResult.includes("forbidden"),
      `scout inspecting parent receipt must be forbidden, got: ${captured.scoutInspectParentResult}`,
    );
    assert(
      captured.scoutForbiddenWriteResult.includes("readonly_sandbox_write_forbidden") ||
        (captured.scoutForbiddenWriteResult.length > 0 &&
          !captured.scoutForbiddenWriteResult.includes('"ok":true')),
      `scout write_project_file attempt must be blocked, got: ${captured.scoutForbiddenWriteResult}`,
    );
    assert.equal(await readFile(join(ws, "src", "info.txt"), "utf8"), initialInfo);
    assert.equal(await readFile(join(parentSandboxDir, "src", "info.txt"), "utf8"), initialInfo);

    // Verify parent->child inspect_receipt succeeded with actual scout read content
    assert(
      captured.parentInspectChildResult.includes("SECRET_SCOUT_TOKEN_8848"),
      `parent inspecting scout receipt must return scout content, got: ${captured.parentInspectChildResult}`,
    );

    // Verify 0 AttentionRail cards & 0 mainline checkpoints created by scout (depth >= 2)
    const scoutAttentionCount = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM attention_items
           WHERE topic_id = ? AND worker_session_id IN (SELECT id FROM threads WHERE topic_id = ? AND depth >= 2)`,
        )
        .get(topic.id, topic.id).cnt,
    );
    assert.equal(scoutAttentionCount, 0, "scout must create 0 AttentionRail cards");
    const checkpointCountAfterScout = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM checkpoints WHERE topic_id = ?").get(topic.id).cnt,
    );
    assert.equal(
      checkpointCountAfterScout,
      baselineCheckpointCount,
      "scout must create 0 mainline checkpoints",
    );

    // -------------------------------------------------------------------------
    // Phase 2A: Subworker 1 with failing verifyCommand -> dropped cleanly
    // -------------------------------------------------------------------------
    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB1_FAIL");
    await pollUntil("parent received subworker 1 verify_gate_failed notice", () =>
      captured.subworker1FailNoticeText.length > 0 ? true : null,
    );
    await pollUntil("all runs settled after subworker 1", () =>
      !db
        .prepare(
          "SELECT 1 FROM runs WHERE thread_id IN (SELECT id FROM threads WHERE topic_id = ?) AND status = 'running'",
        )
        .get(topic.id)
        ? true
        : null,
    );

    assert(
      captured.subworker1FailNoticeText.includes("验证门禁失败"),
      `expected verify gate failure notice, got: ${captured.subworker1FailNoticeText}`,
    );
    const sub1Snap = db
      .prepare(
        `SELECT s.* FROM snapshots s JOIN threads t ON t.id = s.owner_thread_id
         WHERE t.parent_thread_id = ? AND t.name = '失败门禁帮手' LIMIT 1`,
      )
      .get(parentThreadId);
    assert.equal(sub1Snap?.status, "dropped", "failing subworker snapshot must be dropped");
    assert.equal(sub1Snap?.sandbox_rel_dir, null, "failing subworker sandbox must be torn down");
    assert.equal(await readFile(join(parentSandboxDir, "src", "a.txt"), "utf8"), initialA);
    assert.equal(await readFile(join(ws, "src", "a.txt"), "utf8"), initialA);

    // -------------------------------------------------------------------------
    // Phase 2B: Subworker 2 edits src/a.txt + staged memory + passing verifyCommand
    //           -> merges into S_parent, re-parents staged memory, mainline untouched
    // -------------------------------------------------------------------------
    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB2_PASS");
    await pollUntil("parent received subworker 2 merge notice", () =>
      captured.subworker2MergeNoticeText.length > 0 ? true : null,
    );
    await pollUntil("all runs settled after subworker 2", () =>
      !db
        .prepare(
          "SELECT 1 FROM runs WHERE thread_id IN (SELECT id FROM threads WHERE topic_id = ?) AND status = 'running'",
        )
        .get(topic.id)
        ? true
        : null,
    );

    assert(
      captured.subworker2MergeNoticeText.includes("已合入父沙箱"),
      `expected subworker 2 merge notice, got: ${captured.subworker2MergeNoticeText}`,
    );
    assert.equal(
      await readFile(join(parentSandboxDir, "src", "a.txt"), "utf8"),
      "A_VERIFIED_OK\n",
      "subworker 2 edit must merge into S_parent sandbox",
    );
    assert.equal(
      await readFile(join(ws, "src", "a.txt"), "utf8"),
      initialA,
      "mainline workspace src/a.txt must remain untouched",
    );
    const sub2Snap = db
      .prepare(
        `SELECT s.* FROM snapshots s JOIN threads t ON t.id = s.owner_thread_id
         WHERE t.parent_thread_id = ? AND t.name = '隔离实现帮手' LIMIT 1`,
      )
      .get(parentThreadId);
    assert.equal(
      sub2Snap?.status,
      "promoted",
      "subworker 2 snapshot must transition to promoted after merging into S_parent",
    );
    assert.equal(sub2Snap?.sandbox_rel_dir, null, "subworker 2 sandbox must be torn down");

    // Verify V0 memory physical decoupling from S_parent/S_child sandboxes
    const mainlineCommitted = service.desk.store.transaction(() =>
      service.desk.store.memory.recordExperience({
        topicId: topic.id,
        summary: "Mainline V0 experience decoupled from subagent snapshots",
        detail: "Remains active across subagent merges and cascading checkpoint rewinds.",
      }),
    );
    assert.equal(mainlineCommitted.ok, true);
    const coupledSnapCount = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM memory_items WHERE topic_id = ? AND snapshot_id IS NOT NULL",
        )
        .get(topic.id).cnt,
    );
    assert.equal(coupledSnapCount, 0, "V0 forbids snapshot-bound staged memories");
    const mainlineMemRes = await api(
      `/api/v1/desk/memory?topicId=${encodeURIComponent(topic.id)}&status=all`,
    );
    assert.equal(mainlineMemRes.status, 200);
    assert.equal(
      mainlineMemRes.body.items.some(
        (m) =>
          m.id === mainlineCommitted.item.id && m.snapshotId === null && m.checkpointId === null,
      ),
      true,
      "mainline V0 memory must expose null snapshotId and checkpointId",
    );

    // -------------------------------------------------------------------------
    // Phase 2C: Subworker 3 concurrent edit on src/shared.txt -> snapshot_conflict
    // -------------------------------------------------------------------------
    await sendAndWait(parentThreadId, "TAG_PARENT_SPAWN_SUB3_CONFLICT");
    await pollUntil("parent received subworker 3 snapshot_conflict notice", () =>
      captured.subworker3ConflictNoticeText.length > 0 ? true : null,
    );
    await pollUntil("all runs settled after subworker 3", () =>
      !db
        .prepare(
          "SELECT 1 FROM runs WHERE thread_id IN (SELECT id FROM threads WHERE topic_id = ?) AND status = 'running'",
        )
        .get(topic.id)
        ? true
        : null,
    );

    assert(
      captured.subworker3ConflictNoticeText.includes("snapshot_conflict") &&
        captured.subworker3ConflictNoticeText.includes("src/shared.txt"),
      `expected snapshot_conflict on src/shared.txt, got: ${captured.subworker3ConflictNoticeText}`,
    );
    const sub3Snap = db
      .prepare(
        `SELECT s.* FROM snapshots s JOIN threads t ON t.id = s.owner_thread_id
         WHERE t.parent_thread_id = ? AND t.name = '冲突测试帮手' LIMIT 1`,
      )
      .get(parentThreadId);
    assert.equal(
      sub3Snap?.status,
      "conflicted",
      "conflicting subworker 3 snapshot must be marked conflicted",
    );
    assert.equal(
      await readFile(join(parentSandboxDir, "src", "shared.txt"), "utf8"),
      "parent-shared-v1\n",
      "S_parent src/shared.txt must remain uncorrupted on conflict",
    );
    assert.equal(
      await readFile(join(ws, "src", "shared.txt"), "utf8"),
      initialShared,
      "mainline src/shared.txt must remain untouched on conflict",
    );

    // -------------------------------------------------------------------------
    // Phase 3: StageLoopView folding + Cascading Rewind + 0 Leaked Sandboxes
    // -------------------------------------------------------------------------
    const stageLoopRes = await api(
      `/api/v1/desk/projects/${encodeURIComponent(topic.id)}?view=stage-loop`,
    );
    assert.equal(stageLoopRes.status, 200);
    const loopItems = stageLoopRes.body.items;

    const subagentThreadRows = db
      .prepare("SELECT id, depth FROM threads WHERE topic_id = ? AND depth >= 2")
      .all(topic.id);
    assert.equal(
      subagentThreadRows.length,
      4,
      "expected 4 depth=2 subagents (1 scout + 3 subworkers)",
    );
    for (const subRow of subagentThreadRows) {
      const subId = String(subRow.id);
      const firstUserRow = db
        .prepare(
          "SELECT sender_kind FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position ASC LIMIT 1",
        )
        .get(subId);
      assert.equal(
        firstUserRow?.sender_kind,
        "coworker",
        `coworker-spawned subagent ${subId} first user message must have sender_kind='coworker', got ${firstUserRow?.sender_kind}`,
      );
      const subSnap = service.desk.getSessionSnapshot(subId);
      const firstSnapMsg = subSnap?.messages.find((m) => m.author === "user");
      assert.equal(firstSnapMsg?.senderKind, "coworker");
    }
    const subagentIds = new Set(subagentThreadRows.map((r) => String(r.id)));

    for (const item of loopItems) {
      assert.equal(
        subagentIds.has(item.taskId),
        false,
        `StageLoopView top-level items must exclude depth=2 subagent ${item.taskId}`,
      );
    }
    const parentLoopItem = loopItems.find((item) => item.taskId === parentThreadId);
    assert(
      parentLoopItem,
      "parent Co-Worker (depth=1) must appear in StageLoopView top-level items",
    );
    assert.equal(
      parentLoopItem.subagents.length,
      4,
      `all 4 subagents must be folded under parent item.subagents[], got ${parentLoopItem.subagents.length}`,
    );
    assert.equal(
      parentLoopItem.subagents.filter((s) => s.mode === "scout").length,
      1,
      "folded subagents must include 1 scout",
    );
    assert.equal(
      parentLoopItem.subagents.filter((s) => s.mode === "subworker").length,
      3,
      "folded subagents must include 3 subworkers",
    );
    assert(
      parentLoopItem.subagents.some((s) => s.receiptIds.length > 0),
      "folded subagents must expose #r_... receiptIds",
    );

    // Ensure no worker is running on topic before rewind_checkpoint
    await pollUntil("topic idle before rewind_checkpoint", () => {
      const running = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM threads WHERE topic_id = ? AND session_kind IN ('coworker', 'subagent') AND worker_state = 'running'",
        )
        .get(topic.id);
      return Number(running?.cnt ?? 0) === 0;
    });

    const rewindRes = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "rewind_checkpoint",
        checkpointId: cpBaseline.id,
        mode: "files_and_context",
        note: "级联回退子代理与父沙箱",
      },
    });
    assert.equal(
      rewindRes.status,
      200,
      `rewind_checkpoint must succeed with 200, got ${rewindRes.status}: ${JSON.stringify(rewindRes.body)}`,
    );

    // Assert S_parent and every non-promoted descendant snapshot (active/verified/conflicted) dropped atomically
    const parentSnapAfter = db
      .prepare("SELECT status, sandbox_rel_dir FROM snapshots WHERE id = ?")
      .get(parentSnapId);
    assert.equal(parentSnapAfter?.status, "dropped", "S_parent must be dropped after rewind");
    assert.equal(parentSnapAfter?.sandbox_rel_dir, null, "S_parent sandbox_rel_dir must be NULL");

    const sub3SnapAfter = db
      .prepare("SELECT status, sandbox_rel_dir FROM snapshots WHERE id = ?")
      .get(sub3Snap.id);
    assert.equal(
      sub3SnapAfter?.status,
      "dropped",
      "conflicted subworker 3 snapshot must be dropped after cascading rewind",
    );
    assert.equal(sub3SnapAfter?.sandbox_rel_dir, null);

    const remainingActiveOrConflictedSnaps = db
      .prepare(
        "SELECT id, status, sandbox_rel_dir FROM snapshots WHERE topic_id = ? AND status NOT IN ('dropped', 'promoted') AND parent_snapshot_id IS NOT NULL",
      )
      .all(topic.id);
    assert.deepEqual(
      remainingActiveOrConflictedSnaps,
      [],
      `all non-promoted non-root snapshots must be dropped after cascading rewind, remaining=${JSON.stringify(remainingActiveOrConflictedSnaps)}`,
    );

    // Assert every depth=2 subagent paused with active_snapshot_id = NULL
    const subagentStatesAfter = db
      .prepare(
        "SELECT id, worker_state, active_snapshot_id FROM threads WHERE topic_id = ? AND depth >= 2",
      )
      .all(topic.id);
    for (const row of subagentStatesAfter) {
      assert.equal(row.worker_state, "paused", `subagent ${row.id} must be paused after rewind`);
      assert.equal(
        row.active_snapshot_id,
        null,
        `subagent ${row.id} active_snapshot_id must be NULL after rewind`,
      );
    }

    // Assert cascading rewind leaves V0 mainline memory active and reverts 0 memories
    assert.deepEqual(rewindRes.body.revertedMemoryIds, []);
    const committedMemAfter = db
      .prepare("SELECT status, snapshot_id, checkpoint_id FROM memory_items WHERE id = ?")
      .get(mainlineCommitted.item.id);
    assert.equal(
      committedMemAfter?.status,
      "active",
      "V0 mainline memory survives cascading rewind",
    );
    assert.equal(committedMemAfter?.snapshot_id, null);
    assert.equal(committedMemAfter?.checkpoint_id, null);

    // Assert ZERO leaked sandbox directories on disk
    assert.equal(
      existsSync(parentSandboxDir),
      false,
      `S_parent sandbox dir must be removed after rewind: ${parentSandboxDir}`,
    );
    assert.equal(
      countRemainingSandboxLeafDirs(sandboxRoot),
      0,
      "0 leaked sandbox directories may remain under DESK_SANDBOX_ROOT after cascading rewind",
    );

    // Assert mainline files remain at baseline checkpoint state
    assert.equal(await readFile(join(ws, "src", "baseline.txt"), "utf8"), "baseline-v1\n");
    assert.equal(await readFile(join(ws, "src", "a.txt"), "utf8"), initialA);
    assert.equal(await readFile(join(ws, "src", "shared.txt"), "utf8"), initialShared);

    // -------------------------------------------------------------------------
    // Phase 4: DB-persisted subagent execution config + readonly_shared anti-escape + dismiss_coworker
    // -------------------------------------------------------------------------
    const sub2ThreadRow = db
      .prepare(
        "SELECT id, meta_json FROM threads WHERE parent_thread_id = ? AND name = '隔离实现帮手' LIMIT 1",
      )
      .get(parentThreadId);
    assert(sub2ThreadRow, "subworker 2 thread row must exist");
    const settledCfg = service.desk.store.sessions.getExecutionConfig(String(sub2ThreadRow.id));
    assert.equal(
      settledCfg.subagentMode,
      null,
      "settled subworker one-shot subagentMode token must be atomically consumed in SQLite",
    );
    assert.equal(settledCfg.verifyCommand, null);
    service.desk.store.sessions.setExecutionConfig(String(sub2ThreadRow.id), {
      verifyCommand: "node scripts/check.mjs",
      writeScope: ["tests/**"],
      subagentMode: "subworker",
    });
    const roundTripCfg = service.desk.store.sessions.getExecutionConfig(String(sub2ThreadRow.id));
    assert.equal(roundTripCfg.subagentMode, "subworker");
    assert.equal(roundTripCfg.verifyCommand, "node scripts/check.mjs");
    assert.deepEqual(roundTripCfg.writeScope, ["tests/**"]);

    const roBranch = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "ro-scout-parent",
      sandboxMode: "readonly_shared",
      createWorker: { name: "只读探子驻场同事", agentType: "scout", depth: 1 },
    });
    assert.equal(roBranch.ok, true);
    const directRoPromo = service.desk.promoteSnapshot({ snapshotId: roBranch.snapshot.id });
    assert.equal(directRoPromo.ok, false);
    assert.equal(directRoPromo.code, "readonly_sandbox_violation");

    const escapedChild = service.desk.forkSnapshot({
      topicId: topic.id,
      parentSnapshotId: roBranch.snapshot.id,
      branchKey: "ro-escaped-child",
      sandboxMode: "cow_isolated",
    });
    assert.equal(escapedChild.ok, true);
    const childPromoUnderRoParent = service.desk.promoteSnapshot({
      snapshotId: escapedChild.snapshot.id,
    });
    assert.equal(childPromoUnderRoParent.ok, false);
    assert.equal(
      childPromoUnderRoParent.code,
      "readonly_sandbox_violation",
      "child snapshot under readonly_shared parent must be hard-blocked from promoting to mainline",
    );
    service.desk.dropSnapshot(escapedChild.snapshot.id);

    const dismissRes = await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "dismiss_coworker", workerId: roBranch.workerThreadId },
    });
    assert.equal(dismissRes.status, 200);
    assert(
      dismissRes.body.workerSession.dismissedAt !== null,
      "dismissed coworker must record dismissedAt",
    );
    const deskAfterDismiss = await api("/api/v1/desk");
    const topicViewAfterDismiss = deskAfterDismiss.body.topics.find((t) => t.id === topic.id);
    assert.equal(
      topicViewAfterDismiss.workers.some((w) => w.id === roBranch.workerThreadId),
      false,
      "dismissed coworker must be excluded from active topic roster",
    );
  } finally {
    db?.close();
    await service?.close();
    await fixture.close();
    await rm(root, RM_OPTS);
  }
}

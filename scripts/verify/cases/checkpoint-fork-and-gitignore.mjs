import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-fork-gitignore-model";
const KEY = "fork-gitignore-key";

function readMsgText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) return msg.content.map((p) => p?.text ?? "").join("");
  return "";
}

export default async function verifyCheckpointForkAndGitignore() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-fork-case-"));
  const ws = join(dir, "real-repo");
  const dbPath = join(dir, "desk.sqlite");
  const token = `fork-token-${randomUUID()}`;

  await mkdir(join(ws, "src"), { recursive: true });
  await mkdir(join(ws, "dist"), { recursive: true });
  await writeFile(
    join(ws, ".gitignore"),
    ["# repo ignore", ".env", "dist/", "*.log", "!important.log"].join("\n"),
    "utf8",
  );
  await writeFile(join(ws, ".env"), "OPENAI_API_KEY=local-secret-do-not-touch\n", "utf8");
  await writeFile(join(ws, "dist", "bundle.js"), "console.log('compiled-v0');\n", "utf8");
  await writeFile(join(ws, "noise.log"), "ephemeral debug noise\n", "utf8");
  await writeFile(join(ws, "important.log"), "tracked audit log\n", "utf8");
  await writeFile(join(ws, "src", "calc.js"), "export const calc = (n) => n;\n", "utf8");

  let llmCallCount = 0;
  const capturedHistories = [];

  const upstream = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    const msgs = body.messages ?? [];
    const lastMsg = msgs.at(-1);
    const lastUser = readMsgText([...msgs].reverse().find((m) => m.role === "user"));
    llmCallCount += 1;

    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta, finish_reason = null) => {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${randomUUID().slice(0, 8)}`,
          object: "chat.completion.chunk",
          created: 1,
          model: MODEL,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    };
    const sendToolCalls = (calls) => {
      chunk({
        tool_calls: calls.map((c, index) => ({
          index,
          id: `call_${randomUUID().slice(0, 8)}`,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      });
      chunk({}, "tool_calls");
    };

    chunk({ role: "assistant" });
    if (lastMsg?.role === "tool") {
      chunk({ content: "已完成本轮代码与经验更新。" });
      chunk({}, "stop");
    } else if (lastUser.includes("第一轮：写基础累加 v1")) {
      sendToolCalls([
        {
          name: "write_project_file",
          args: {
            path: "src/calc.js",
            content: "export const calc = (n) => n + 1; // v1 baseline\n",
          },
        },
      ]);
    } else if (lastUser.includes("第二轮：主线改成 for 循环 v2")) {
      sendToolCalls([
        {
          name: "write_project_file",
          args: {
            path: "src/calc.js",
            content:
              "export function calc(n) {\n  let s = 0;\n  for (let i = 0; i <= n; i++) s += i;\n  return s; // v2 loop\n}\n",
          },
        },
      ]);
    } else if (lastUser.includes("分叉实验：改用高斯公式 O(1) 方案 v3")) {
      capturedHistories.push(msgs.map(readMsgText).join("\n---\n"));
      sendToolCalls([
        {
          name: "write_project_file",
          args: {
            path: "src/calc.js",
            content: "export const calc = (n) => (n * (n + 1)) / 2; // v3 gauss formula\n",
          },
        },
      ]);
    } else {
      chunk({ content: "收到。" });
      chunk({}, "stop");
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });

  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const { port } = upstream.address();

  const service = createService({
    dbPath,
    accessToken: token,
    env: {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      OPENAI_API_KEY: KEY,
      OPENAI_MODEL: MODEL,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });

  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const api = async (path, init = {}) => {
    const res = await service.app.request(`http://desk${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers ?? {}) },
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  const waitForWorkerSettled = async (threadId) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = await api(`/api/v1/desk/sessions/${threadId}`);
      assert.equal(snap.status, 200);
      const state = snap.json.session.workerState;
      const latestRun = snap.json.latestRun;
      if (state !== "running" && latestRun && latestRun.status !== "running") {
        return snap.json;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for worker ${threadId} to settle`);
  };

  try {
    // 1. Create topic bound to real-repo workspace & verify .gitignore filtering in tree view
    const createdTopic = await api("/api/v1/desk/topics", {
      method: "POST",
      body: JSON.stringify({
        title: "算法方案对比仓库",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        workspacePath: ws,
      }),
    });
    assert.equal(createdTopic.status, 201);
    const topicId = createdTopic.json.id;

    const treeView = await api(`/api/v1/desk/projects/${topicId}?view=tree`);
    assert.equal(treeView.status, 200);
    const treePaths = treeView.json.entries.map((e) => e.path);
    assert.equal(treePaths.includes("src/calc.js"), true);
    assert.equal(treePaths.includes("important.log"), true);
    assert.equal(treePaths.includes(".env"), false);
    assert.equal(treePaths.includes("noise.log"), false);
    assert.equal(
      treePaths.some((p) => p.startsWith("dist")),
      false,
    );

    // 2. Create main coworker & run Turn 1 -> Checkpoint 1 (v1)
    const createdWorker = await api("/api/v1/desk/sessions", {
      method: "POST",
      body: JSON.stringify({ topicId, name: "主线工程师" }),
    });
    assert.equal(createdWorker.status, 201);
    const mainWorkerId = createdWorker.json.id;

    const turn1 = await api(`/api/v1/desk/sessions/${mainWorkerId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "第一轮：写基础累加 v1",
      }),
    });
    assert.equal(turn1.status, 200);
    await waitForWorkerSettled(mainWorkerId);

    const cpsAfterT1 = await api(`/api/v1/desk/projects/${topicId}?view=checkpoints`);
    assert.equal(cpsAfterT1.status, 200);
    assert.equal(cpsAfterT1.json.checkpoints.length, 1);
    const cp1 = cpsAfterT1.json.checkpoints[0];
    assert.deepEqual(
      cp1.files.map((f) => f.path),
      ["src/calc.js"],
    );

    // 3. Run Turn 2 on mainline -> Checkpoint 2 (v2) + mutate local ignored files
    const turn2 = await api(`/api/v1/desk/sessions/${mainWorkerId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "第二轮：主线改成 for 循环 v2",
      }),
    });
    assert.equal(turn2.status, 200);
    await waitForWorkerSettled(mainWorkerId);
    await writeFile(join(ws, "dist", "bundle.js"), "console.log('compiled-after-v2');\n", "utf8");

    const callsBeforeFork = llmCallCount;

    // 4. Fork from Checkpoint 1 (mid-timeline!) WITH immediate prompt -> runs v3 in isolated sandbox
    const forked = await api("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "fork_checkpoint",
        checkpointId: cp1.id,
        name: "高斯公式分叉",
        prompt: "分叉实验：改用高斯公式 O(1) 方案 v3",
      }),
    });
    assert.equal(forked.status, 200);
    assert.equal(forked.json.forkedFromCheckpointId, cp1.id);
    assert.equal(forked.json.clonedMessageCount, 2); // Only Turn 1 user + assistant cloned!
    assert.equal(forked.json.promptDispatched, true);

    const forkWorkerId = forked.json.workerSession.id;
    const forkSnapshotId = forked.json.snapshotId;
    const settledFork = await waitForWorkerSettled(forkWorkerId);
    assert.equal(settledFork.messages.length, 4); // 2 cloned from Turn 1 + 2 from Fork Turn

    // Zero LLM calls wasted replaying Turn 1 (only 2 calls for the fork's new tool call + final reply)
    assert.equal(llmCallCount - callsBeforeFork, 2);
    assert.equal(capturedHistories.length, 1);
    assert.equal(capturedHistories[0].includes("第一轮：写基础累加 v1"), true);
    assert.equal(capturedHistories[0].includes("第二轮：主线改成 for 循环 v2"), false);

    // Mainline workspace, mainline coworker timeline, and mainline memory remain 100% untouched!
    const liveCalcWhileForked = await readFile(join(ws, "src", "calc.js"), "utf8");
    assert.equal(liveCalcWhileForked.includes("v2 loop"), true);
    const mainSessionSnap = await api(`/api/v1/desk/sessions/${mainWorkerId}`);
    assert.equal(mainSessionSnap.json.messages.length, 4);
    const mainMemBeforePromote = await api(`/api/v1/desk/memory?topicId=${topicId}`);
    assert.equal(
      mainMemBeforePromote.json.items.some((m) => m.summary.includes("高斯公式")),
      false,
    );

    // 5. Inspect snapshot diff against base (cp1 v1 -> v3) AND against live workspace (v2 -> v3)
    const diffVsBase = await api(
      `/api/v1/desk/projects/${topicId}?view=snapshot-diff&snapshotId=${forkSnapshotId}&path=src/calc.js&against=base`,
    );
    assert.equal(diffVsBase.status, 200);
    assert.equal(diffVsBase.json.change, "modified");
    assert.equal(diffVsBase.json.baseText.includes("v1 baseline"), true);
    assert.equal(diffVsBase.json.branchText.includes("v3 gauss formula"), true);

    const diffVsLive = await api(
      `/api/v1/desk/projects/${topicId}?view=snapshot-diff&snapshotId=${forkSnapshotId}&path=src/calc.js&against=live`,
    );
    assert.equal(diffVsLive.status, 200);
    assert.equal(diffVsLive.json.change, "modified");
    assert.equal(diffVsLive.json.baseText.includes("v2 loop"), true);
    assert.equal(diffVsLive.json.branchText.includes("v3 gauss formula"), true);

    // 6. Create a second idle fork and discard_fork -> verifies clean teardown & coworker slot release
    const disposableFork = await api("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "fork_checkpoint",
        checkpointId: cp1.id,
        name: "待丢弃分叉",
      }),
    });
    assert.equal(disposableFork.status, 200);
    const discarded = await api("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "discard_fork",
        workerId: disposableFork.json.workerSession.id,
      }),
    });
    assert.equal(discarded.status, 200);
    assert.equal(discarded.json.discarded, true);
    assert.notEqual(discarded.json.workerSession.dismissedAt, null);

    // 7. strict_patch detects mainline drift since cp1 (409 live_workspace_drift)
    const strictAttempt = await api("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "promote_fork",
        workerId: forkWorkerId,
        strategy: "strict_patch",
      }),
    });
    assert.equal(strictAttempt.status, 409);
    assert.equal(strictAttempt.json.error.code, "live_workspace_drift");

    // 8. Default adopt_branch_tree backs up v2 mainline, promotes v3 + staged memories, preserves .env & dist/
    const promoted = await api("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "promote_fork",
        workerId: forkWorkerId,
        note: "采纳 O(1) 高斯公式实现",
      }),
    });
    const seededOwnerMem = await api("/api/v1/desk/memory", {
      method: "POST",
      body: JSON.stringify({
        action: "create",
        scope: "topic",
        topicId,
        kind: "experience",
        summary: "分叉实验保持记忆与文件回滚物理正交",
        detail: "V0 记忆不再随沙箱分叉或存档点回退。",
      }),
    });
    assert.equal(seededOwnerMem.status, 201);

    assert.equal(promoted.status, 200);
    assert.equal(promoted.json.workerSession.activeSnapshotId, null);
    assert.notEqual(promoted.json.backupCheckpoint, null);
    assert.deepEqual(promoted.json.promotedMemoryIds, []);

    const liveCalcAfterPromote = await readFile(join(ws, "src", "calc.js"), "utf8");
    assert.equal(liveCalcAfterPromote.includes("v3 gauss formula"), true);
    assert.equal(
      await readFile(join(ws, ".env"), "utf8"),
      "OPENAI_API_KEY=local-secret-do-not-touch\n",
    );
    assert.equal(
      await readFile(join(ws, "dist", "bundle.js"), "utf8"),
      "console.log('compiled-after-v2');\n",
    );

    const mainMemAfterPromote = await api(`/api/v1/desk/memory?topicId=${topicId}`);
    assert.equal(
      mainMemAfterPromote.json.items.some(
        (m) => m.id === seededOwnerMem.json.id && m.snapshotId === null,
      ),
      true,
    );

    // 9. One-click rewind to backupCheckpoint restores mainline v2 while keeping .env & dist/ intact
    const rewoundBack = await api("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "rewind_checkpoint",
        checkpointId: promoted.json.backupCheckpoint.id,
        mode: "files_only",
      }),
    });
    assert.equal(rewoundBack.status, 200);
    assert.equal((await readFile(join(ws, "src", "calc.js"), "utf8")).includes("v2 loop"), true);
    assert.equal(existsSync(join(ws, ".env")), true);
    assert.equal(existsSync(join(ws, "dist", "bundle.js")), true);
  } finally {
    await service.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

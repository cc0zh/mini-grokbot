import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { CapabilityPackId } from "../../shared/agent-primitives.js";
import { deskActions } from "../../shared/http.js";
import type { WorkerSession } from "../../shared/session-protocol.js";
import {
  createCompletionEncoder,
  extractLastUserDecoded,
  modelTransport,
  readWireMsgText as readMsgText,
  sseText,
  sseToolCall,
  sseTools,
  streamDeltas,
} from "../http/openai-stream-fixture.js";
import { createTurnProject } from "../http/turn-service-fixture.js";

const nodeScript = (file: string) => ({
  name: "run_project_script",
  args: { command: "node", args: [file] },
});
const checks = ["tools/typescript/bin/tsc.mjs", "scripts/arch-check.mjs"] as const;
function calculatorFiles(mode: "broken" | "correct" | "multi") {
  const multi = mode === "multi";
  const code = multi
    ? "export const add = (a,b) => a - b;   \r\nexport const mul = (a,b) => a + b;\t\r\n"
    : `export const double = (n) => ${mode === "correct" ? "n * 2" : "n + 1"};\n`;
  return {
    "calc.mjs": code,
    "calc.test.mjs":
      'import assert from "node:assert/strict"; import * as calc from "./calc.mjs";\n' +
      (multi
        ? "assert.equal(calc.add(2,3),5);assert.equal(calc.mul(2,3),6);"
        : "assert.equal(calc.double(4),8);"),
    [checks[0]]: 'import "../../../calc.mjs";',
    [checks[1]]: 'import "../calc.mjs";',
  };
}

type ModelReply = Parameters<typeof modelTransport>[0];
type ModelTurn = Parameters<ModelReply>[0];

async function dispatchChange({
  files,
  capabilityPackIds,
  worker,
  retry,
  settled = (session) => session.workerState === "done",
}: {
  files: Record<string, string>;
  capabilityPackIds?: CapabilityPackId[];
  worker: ModelReply;
  retry?: (input: {
    workerId: string;
    topicId: string;
    notice: string;
    results: ModelTurn["results"];
  }) => Response | undefined;
  settled?: (session: WorkerSession, lastNotice: string) => boolean;
}) {
  const updates: string[] = [];
  const secretaryTools: string[] = [];
  let workerTurns = 0;
  let workerId = "";
  const llmFetch = modelTransport((turn) => {
    const { results, user } = turn;
    if (!turn.secretary) {
      if (!results.length) workerTurns++;
      return worker(turn);
    }
    for (const tool of turn.body.tools ?? []) {
      if (tool.function?.name) secretaryTools.push(tool.function.name);
    }
    const start = user.indexOf("<desk-updates");
    if (start < 0) {
      if (!results.length)
        return sseToolCall("dispatch_worker", {
          topicId,
          brief: "处理模块变更",
          prompt: "CHANGE_MODULE",
        });
      workerId = JSON.parse(readMsgText(results[0])).workerSessionId;
      return sseText("已派发任务。");
    }
    const notice = user.slice(start);
    if (!results.length) updates.push(notice);
    if (notice.includes('retryBudget="1"')) {
      const next = retry?.({ topicId, workerId, notice, results });
      if (next) return next;
    }
    return sseText("已核对验证回执。");
  });
  const fx = await createTurnProject(llmFetch, {
    files,
    capabilityPackIds,
    topicTitle: "最终工作树验证",
    env: { DESK_VERIFICATION_RETRY_BUDGET: "2" },
  });
  const { topicId } = fx;
  expect((await fx.send("secretary", { topicId, text: "请处理模块变更。" })).status).toBe(200);
  await fx.wait(() => {
    const last = updates.at(-1);
    if (!workerId || fx.store.getActiveRunId("secretary") || !last) return false;
    const session = fx.store.getWorkerSession(workerId);
    return !!session && settled(session, last);
  });
  expect(secretaryTools).toContain("dispatch_worker");
  expect(secretaryTools).not.toContain("memory_read");
  const receipt = fx.store.getWorkerSession(workerId)?.lastReceipt;
  return { fx, receipt, updates, workerTurns, last: updates.at(-1) };
}

function fail() {
  return Response.json(
    {
      error: {
        message: "simulated_upstream_circuit_breaker_mid_turn",
        type: "invalid_request_error",
      },
    },
    { status: 400 },
  );
}

function verify(step: number) {
  if (step === 0) return sseTools(checks.map(nodeScript));
  if (step === 2) return sseTools([nodeScript("calc.test.mjs")]);
  return sseText("已在最终工作树完成验证。");
}

function fixDouble(step: number) {
  if (step) return sseText("已完成编辑。");
  return sseToolCall("edit_project_file", {
    path: "calc.mjs",
    oldText: "n + 1",
    newText: "n * 2",
  });
}

function editAfterTest(step: number, newText: string) {
  if (!step) return sseTools([nodeScript("calc.test.mjs")]);
  return sseToolCall("edit_project_file", { path: "calc.mjs", oldText: "n * 2", newText });
}

type Change = Awaited<ReturnType<typeof dispatchChange>>;

function expectVerifiedTree({ receipt }: Change) {
  expect(receipt).toMatchObject({
    verificationStatus: "passed",
    treeVerified: true,
    verifiedTreeSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
}

function expectVerifiedCalculation(change: Change) {
  expectVerifiedTree(change);
  const { fx, receipt } = change;
  expect(receipt?.changedFiles).toContain("calc.mjs");
  expect(receipt?.verification).toContain("node calc.test.mjs: ok (exit 0)");
  expect(receipt?.unverified).toBeUndefined();
  expect(readFileSync(path.join(fx.workspace, "calc.mjs"), "utf8")).toContain("n * 2");
}

function expectVerifiedNotice({ last }: Change) {
  expect(last).toContain('verificationStatus="passed"');
  expect(last).toContain('treeVerified="true"');
}

it.concurrent.for(["auto-verify", "verify-before-edit"])(
  "verifies the final tree in a follow-up turn and relays it once for %s",
  async (scenario) => {
    const beforeEdit = scenario === "verify-before-edit";
    const change = await dispatchChange({
      files: calculatorFiles(beforeEdit ? "correct" : "broken"),
      worker({ results, user }) {
        const step = results.length;
        if (user.includes("[系统实证收口提示]")) return verify(step);
        if (!beforeEdit) return fixDouble(step);
        return step < 2
          ? editAfterTest(step, "(n * 2) + 0")
          : sseText("测试通过，随后微调了表达式。");
      },
    });
    expectVerifiedCalculation(change);
    expectVerifiedNotice(change);
    expect(change.workerTurns).toBe(2);
    expect(change.updates).toHaveLength(1);
  },
);

it.concurrent("keeps a file-only worker's change unverified without asking for an unavailable command", async () => {
  const { receipt, last, workerTurns } = await dispatchChange({
    files: calculatorFiles("broken"),
    capabilityPackIds: ["project_fs"],
    worker({ body, results }) {
      expect(body.tools?.map((tool) => tool.function?.name)).not.toContain("run_project_script");
      return fixDouble(results.length);
    },
  });
  expect(workerTurns).toBe(1);
  expect(receipt).toMatchObject({
    status: "done",
    changedFiles: ["calc.mjs"],
    verificationStatus: "unverified",
    treeVerified: false,
  });
  expect(last).toContain('retryBudget="0"');
});

it.concurrent("settles prose edits without requesting an extra verification turn", async () => {
  const { receipt, workerTurns } = await dispatchChange({
    files: {},
    worker: ({ results }) =>
      results.length
        ? sseText("已完成编辑。")
        : sseToolCall("write_project_file", {
            path: "NOTES.md",
            content: "# 设计纪要\n纯文本改动。\n",
          }),
  });
  expect(workerTurns).toBe(1);
  expect(receipt?.changedFiles).toContain("NOTES.md");
});

it.concurrent("locks verification callbacks to the original worker and rejects unrelated dispatches", async () => {
  const rejected: unknown[] = [];
  const change = await dispatchChange({
    files: calculatorFiles("broken"),
    worker({ user, results }) {
      if (user.includes("FOLLOW_UP_CHECK")) return verify(results.length);
      if (user.includes("[系统实证收口提示]")) return sseText("未执行其他脚本。");
      return fixDouble(results.length);
    },
    retry({ workerId, topicId, notice, results }) {
      if (!notice.includes("未验证项：")) return;
      const step = results.length;
      if (step > 0 && step <= 3) rejected.push(JSON.parse(readMsgText(results.at(-1))));
      if (!step)
        return sseToolCall("dispatch_worker", {
          topicId,
          brief: "新建同事",
          prompt: "ILLEGAL_NEW_WORKER",
        });
      if (step === 1)
        return sseToolCall("dispatch_worker", {
          topicId,
          workerSessionId: "worker-other-bogus",
          brief: "改派其他同事",
          prompt: "ILLEGAL_OTHER_WORKER",
        });
      if (step === 2)
        return sseToolCall("dispatch_workflow", {
          topicId,
          presetId: "tdd-critic-loop",
          prompt: "ILLEGAL_WORKFLOW",
          verifyCommand: "npm test",
        });
      if (step === 3)
        return sseToolCall("dispatch_worker", {
          topicId,
          workerSessionId: workerId,
          brief: "追发验证",
          prompt: "FOLLOW_UP_CHECK",
        });
    },
    settled: (worker) => worker.workerState === "done" && worker.lastReceipt?.treeVerified === true,
  });
  expectVerifiedCalculation(change);
  expect(change.fx.store.listWorkerSessions(change.fx.topicId)).toHaveLength(1);
  expect(rejected).toHaveLength(3);
  for (const result of rejected)
    expect(result).toMatchObject({ accepted: false, code: "callback_target_locked" });
});

it.concurrent("relays the verified tree hash even if the model fails after the final successful script", async () => {
  const change = await dispatchChange({
    files: calculatorFiles("multi"),
    worker({ results }) {
      const step = results.length;
      if (!step)
        return sseToolCall("edit_project_file", {
          path: "calc.mjs",
          edits: [
            {
              oldText: "export const add = (a,b) => a - b;",
              newText: "export const add = (a,b) => a + b;",
            },
            {
              oldText: "export const mul = (a,b) => a + b;",
              newText: "export const mul = (a,b) => a * b;",
            },
          ],
        });
      return step === 4 ? fail() : verify(step - 1);
    },
    settled: (worker) => worker.workerState === "stalled",
  });
  expectVerifiedTree(change);
  expectVerifiedNotice(change);
  expect(change.receipt?.status).toBe("error");
  expect(change.last).toContain(`verifiedTreeSha256="${change.receipt?.verifiedTreeSha256}"`);
});

it.concurrent("drops pre-edit verification evidence when the model fails on a dirty tree", async () => {
  const { receipt, last } = await dispatchChange({
    files: calculatorFiles("correct"),
    worker: ({ results }) => (results.length < 2 ? editAfterTest(results.length, "n * 3") : fail()),
    settled: (worker) => worker.workerState === "stalled",
  });
  expect(receipt).toMatchObject({
    status: "error",
    verificationStatus: "unverified",
    treeVerified: false,
  });
  expect(receipt?.verifiedTreeSha256).toBeUndefined();
  expect(last).toContain('verificationStatus="unverified"');
  expect(last).toContain('treeVerified="false"');
  expect(last).not.toContain("verifiedTreeSha256=");
});

it.concurrent("exhausts two verification retries before relaying a stalled failure", async () => {
  let revision = 0;
  const { updates, receipt } = await dispatchChange({
    files: { "check-fail.mjs": 'console.error("UNIT_TEST_FAILED_BUG");process.exit(1);' },
    worker({ results, user }) {
      if (user.includes("[系统实证收口提示]")) return sseText("未执行其他脚本。");
      if (results.length) return sseText("测试未通过。");
      revision++;
      return sseTools([
        {
          name: "write_project_file",
          args: { path: "target.mjs", content: `export const run = ${revision};\n` },
        },
        nodeScript("check-fail.mjs"),
      ]);
    },
    retry({ topicId, workerId, results }) {
      if (!results.length && revision <= 2)
        return sseToolCall("dispatch_worker", {
          topicId,
          workerSessionId: workerId,
          brief: "修复验证失败",
          prompt: "CHANGE_MODULE",
        });
    },
    settled: (worker, last) => worker.workerState === "stalled" && last.includes('retryBudget="0"'),
  });
  expect(updates).toHaveLength(3);
  expect(receipt).toMatchObject({
    status: "error",
    verificationStatus: "failed",
    blocker: "verification_failed",
  });
  expect(receipt?.unverified).toBeTruthy();
});

it.concurrent("seeds the scout with fresh CAS reads but excludes changed and private files", async () => {
  let scoutInput = "";
  await dispatchChange({
    files: {
      "fresh.mjs": 'export const fresh = "fresh_cas_slice_v1";\n',
      "stale.mjs": 'export const stale = "before_parent_edit";\n',
      ".env.secret": "API_SECRET=never_seed_me\n",
    },
    worker({ user, results }) {
      if (user.includes("SCOUT_INHERITED")) {
        scoutInput = user;
        return sseText("已核对继承读集。");
      }
      if (user.includes("[系统实证收口提示]")) return sseText("未执行其他脚本。");
      const step = results.length;
      if (!step)
        return sseTools(
          ["fresh.mjs", "stale.mjs", ".env.secret"].map((path) => ({
            name: "read_project_file",
            args: { path },
          })),
        );
      if (step === 3)
        return sseToolCall("edit_project_file", {
          path: "stale.mjs",
          oldText: "before_parent_edit",
          newText: "after_parent_edit",
        });
      if (step === 4)
        return sseToolCall("spawn_subagent", {
          agentType: "scout",
          brief: "只读核对模块导出",
          prompt: "SCOUT_INHERITED",
        });
      return sseText("已核对侦察报告。");
    },
    settled: (worker) => worker.workerState === "done" && Boolean(scoutInput),
  });
  expect(scoutInput).toMatch(/(?:&lt;|<)inherited-file-reads/);
  expect(scoutInput).toContain("fresh_cas_slice_v1");
  for (const privateText of ["before_parent_edit", "after_parent_edit", "never_seed_me"])
    expect(scoutInput).not.toContain(privateText);
});

async function relayProject(reply: ModelReply, files: Record<string, string> = {}) {
  const fx = await createTurnProject(modelTransport(reply), {
    topicTitle: "回执与求助",
    files,
  });
  const send = async (id: string, text: string) => {
    const run = await fx.sendAndWait(id, text);
    return fx.store
      .listMessages(id)
      .findLast((m) => m.author === "assistant" && m.runId === run?.id)?.text;
  };
  return { ...fx, send };
}

it.concurrent("replays >64 KiB of spilled script output by page and inspects both CAS receipts without a rerun", async () => {
  let replayed = "";
  let spilledPath = "";
  const { workspace, store, coworker, send } = await relayProject(
    ({ messages, results, secretary }) => {
      const user = extractLastUserDecoded(messages);
      if (secretary) return sseText("收到。");
      if (user.includes("采集长日志"))
        return results.length
          ? sseText("已完成长日志采集。")
          : sseTools([nodeScript("emit-log.mjs")]);
      if (user.includes("第 1050 行")) {
        if (results.length)
          return sseText(
            readMsgText(results[0]).includes("ERR_QUORUM_7742") ? "ERR_QUORUM_7742" : "缺少目标行",
          );
        replayed =
          messages
            .filter((m) => m.role === "tool")
            .map(readMsgText)
            .find((t) => t.includes(".mgb-tmp/tool-outputs/")) ?? "";
        spilledPath = /(\.mgb-tmp\/tool-outputs\/[^\s"\\]+)/.exec(replayed)?.[1] ?? "";
        return sseToolCall("read_project_file", { path: spilledPath, offset: 1045, limit: 15 });
      }
      return sseText("完成。");
    },
    {
      "emit-log.mjs": [
        'import {appendFileSync} from "node:fs";',
        'appendFileSync(".runs.log","run\\n");',
        'for(let i=1;i<=2100;i++)console.log(i===1050?"ERR_QUORUM_7742":"heartbeat "+"x".repeat(64));',
      ].join("\n"),
    },
  );
  const id = await coworker();
  expect(await send(id, "请采集长日志")).toBe("已完成长日志采集。");
  expect(await send(id, "第 1050 行错误码是什么？")).toContain("ERR_QUORUM_7742");
  expect(replayed).toContain(".mgb-tmp/tool-outputs/");
  expect(replayed).not.toContain("[receipt #r_");
  expect(replayed).not.toContain("ERR_QUORUM_7742");
  const spilled = readFileSync(path.join(workspace, spilledPath));
  expect(spilled.byteLength).toBeGreaterThan(64 * 1024);
  expect(spilled.toString().split(/\r?\n/)[1049]).toBe("ERR_QUORUM_7742");
  expect(readFileSync(path.join(workspace, ".runs.log"), "utf8")).toBe("run\n");
  const receipts = store.receipts.listReplayReceipts(id);
  expect(receipts.map((r) => r.toolName)).toEqual(["run_project_script", "read_project_file"]);
  for (const [i, grep] of ["mgb-tmp/tool-outputs", "ERR_QUORUM_7742"].entries()) {
    const receipt = receipts[i];
    if (!receipt) throw new Error("Missing replay receipt");
    const blob = readFileSync(path.join(workspace, ".desk", "blobs", receipt.outputBlobId));
    expect(createHash("sha256").update(blob).digest("hex")).toBe(receipt.outputBlobId);
    expect(store.receipts.inspect({ receiptId: receipt.receiptId, grep }, workspace)).toMatchObject(
      { ok: true, content: expect.stringContaining(grep) },
    );
  }
});

it.concurrent("reports an external edit in <stale-reads> with the original read receipt", async () => {
  let observed = "";
  const { workspace, store, coworker, send } = await relayProject(
    ({ messages, results, secretary }) => {
      if (secretary) return sseText("收到。");
      const user = extractLastUserDecoded(messages);
      if (user.includes("读取配置文件") && !results.length)
        return sseToolCall("read_project_file", { path: "app.txt" });
      if (user.includes("确认文件变化")) observed = user;
      return sseText("完成。");
    },
    { "app.txt": "version=1\nport=8080\n" },
  );
  const id = await coworker();
  await send(id, "读取配置文件 app.txt");
  const [read] = store.receipts.listReplayReceipts(id);
  expect(read).toMatchObject({ ok: true, toolName: "read_project_file", targetPath: "app.txt" });
  writeFileSync(path.join(workspace, "app.txt"), "version=2\nport=9090\n");
  await send(id, "确认文件变化");
  expect(observed).toContain("<stale-reads>");
  expect(observed).toContain(
    `<stale path="app.txt" receiptId="${read?.receiptId}" reason="modified">`,
  );
});

it.concurrent("lets the secretary inspect a failed script receipt and answer worker_ask before a successful retry", async () => {
  let inspected = "",
    workerId = "";
  const { coworker, send, store, wait } = await relayProject(
    ({ secretary, messages, results }) => {
      const user = extractLastUserDecoded(messages);
      const step = results.length;
      if (secretary && user.includes("worker_ask")) {
        if (!step) return sseToolCall("session_stats", { threadId: workerId });
        if (step === 1) return sseToolCall("session_activity", { threadId: workerId, limit: 10 });
        if (step === 2) {
          const activity = JSON.parse(readMsgText(results[1])) as {
            items: { ok: boolean; receipt_id: string }[];
          };
          return sseToolCall("inspect_receipt", {
            receipt_id: activity.items.find((item) => !item.ok)?.receipt_id,
            tail_lines: 20,
          });
        }
        if (step === 3) {
          inspected = JSON.parse(readMsgText(results[2])).content;
          return sseToolCall("reply_worker_ask", {
            workerSessionId: workerId,
            action: "answer",
            answer: "改用端口 9090 并重试",
          });
        }
      }
      if (secretary) return sseText("已汇总。");
      if (user.includes("改用端口 9090"))
        return step ? sseText("已按回复切换至端口 9090。") : sseTools([nodeScript("ok-build.mjs")]);
      if (!step) return sseTools([nodeScript("fail-build.mjs")]);
      if (step === 1) return sseToolCall("ask", { question: "构建报端口冲突，请协助排障" });
      return sseText("等待排障回复。");
    },
    {
      "fail-build.mjs": 'console.error("ERR_PORT_CONFLICT_8080");process.exit(1);',
      "ok-build.mjs": 'console.log("BUILD_OK listening on port 9090");',
    },
  );
  workerId = await coworker();
  await send(workerId, "执行失败构建并求助");
  await wait(
    () =>
      store.getWorkerSession(workerId)?.workerState === "done" &&
      !store.getActiveRunId("secretary") &&
      store.listMessages(workerId).some((m) => m.author === "assistant" && m.text.includes("9090")),
  );
  expect(inspected).toContain("ERR_PORT_CONFLICT_8080");
  expect(store.mailbox.listWorkerAskRelays(workerId, false)).toMatchObject([
    { status: "answered", answer: "改用端口 9090 并重试" },
  ]);
  expect(store.receipts.listReplayReceipts(workerId).at(-1)).toMatchObject({
    toolName: "run_project_script",
    ok: true,
    argsSummary: expect.stringContaining("ok-build.mjs"),
  });
});

it.concurrent("fences a late reply_worker_ask after stop_worker without reviving the paused worker", async () => {
  let workerId = "",
    askId = "",
    late: unknown;
  const { send, store, coworker, action, wait } = await relayProject(
    ({ secretary, user, results }) => {
      if (secretary) {
        if (user.includes("执行迟到回复测试")) {
          if (!results.length)
            return sseToolCall("reply_worker_ask", {
              workerSessionId: workerId,
              askId,
              action: "answer",
              answer: "不应复活",
            });
          late = JSON.parse(readMsgText(results[0]));
        }
        return sseText("已处理。");
      }
      if (!results.length) return sseToolCall("ask", { question: "需要确认部署目标环境" });
      return sseText("已提交提问。");
    },
  );
  workerId = await coworker();
  const relays = () => store.mailbox.listWorkerAskRelays(workerId, false);
  await send(workerId, "等待停止测试");
  await wait(
    () =>
      !store.getActiveRunId("secretary") && relays().some((r) => r.status === "pending_secretary"),
  );
  const [pending] = relays();
  if (!pending) throw new Error("Missing pending ask");
  askId = pending.askId;
  expect(pending.workerEpoch).toBe(store.mailbox.getThreadEpoch(workerId));
  expect((await action({ action: "stop_worker", workerId })).status).toBe(200);
  const stoppedEpoch = store.mailbox.getThreadEpoch(workerId);
  expect(stoppedEpoch).toBeGreaterThan(pending.workerEpoch);
  expect(relays()).toMatchObject([{ askId, status: "canceled" }]);
  const latest = store.getLatestRun(workerId)?.id;
  const messages = store.listMessages(workerId);
  await send("secretary", "执行迟到回复测试");
  expect(late).toMatchObject({ ok: false, accepted: false, code: "ask_not_found" });
  expect(store.mailbox.getThreadEpoch(workerId)).toBe(stoppedEpoch);
  expect(store.getWorkerSession(workerId)?.workerState).toBe("paused");
  expect(store.getLatestRun(workerId)?.id).toBe(latest);
  expect(store.listMessages(workerId)).toEqual(messages);
});

it.concurrent("auto-cancels an interrupted ask and allows the next worker turn", async () => {
  const { send, store, coworker } = await relayProject(({ secretary, user, results }) => {
    if (secretary) return sseText("已处理。");
    if (user.includes("继续当前任务")) return sseText("继续执行。");
    if (!results.length) return sseToolCall("ask", { question: "需要确认部署目标环境" });
    return streamDeltas([], { finishReason: "content_filter" })("turn-model");
  });
  const workerId = await coworker();
  await send(workerId, "提问后模型中断");
  expect(store.getLatestRun(workerId)?.status).toBe("failed");
  expect(store.mailbox.listWorkerAskRelays(workerId, false)).toMatchObject([
    { status: "canceled", spec: { question: "需要确认部署目标环境" } },
  ]);
  expect(store.mailbox.listWorkerAskRelays(workerId, true)).toEqual([]);
  expect(await send(workerId, "继续当前任务")).toBe("继续执行。");
  expect(store.getLatestRun(workerId)?.status).toBe("completed");
});

it.concurrent("A1 allows a second-round technical question on a worker with an open review", async () => {
  let workerId = "",
    answer: unknown;
  const { topicId, send, store, cards, wait } = await relayProject(
    ({ secretary, messages, results }) => {
      const user = extractLastUserDecoded(messages);
      if (secretary) {
        if (user.includes("worker_ask")) {
          if (!results.length)
            return sseToolCall("reply_worker_ask", {
              workerSessionId: workerId,
              action: "answer",
              answer: "使用端口 7070",
            });
          answer = JSON.parse(readMsgText(results[0]));
        } else if (!user.includes("<desk-updates")) {
          const first = user.includes("启动任务");
          if (!results.length)
            return sseToolCall("dispatch_worker", {
              topicId,
              ...(!first ? { workerSessionId: workerId } : {}),
              brief: "交付确认",
              prompt: first ? "生成初稿" : "确认端口",
            });
          workerId = JSON.parse(readMsgText(results[0])).workerSessionId;
        }
        return sseText("已处理。");
      }
      if (user.includes("使用端口 7070")) return sseText("已按端口 7070 完成第二轮交付。");
      if (user.includes("确认端口") && !results.length)
        return sseToolCall("ask", { question: "使用哪个端口？", must_ask_human: false });
      return sseText("交付完成。");
    },
  );
  await send("secretary", "启动任务");
  const done = () =>
    !store.getActiveRunId("secretary") && store.getWorkerSession(workerId)?.workerState === "done";
  await wait(
    () =>
      done() &&
      cards().some((c) => c.type === "READY_FOR_REVIEW" && c.workerSessionId === workerId),
  );
  await send("secretary", "第二轮求助");
  await wait(
    () =>
      done() &&
      store.listMessages(workerId).some((m) => m.author === "assistant" && m.text.includes("7070")),
  );
  expect(answer).toMatchObject({ ok: true, accepted: true, workerSessionId: workerId });
  expect(store.mailbox.listWorkerAskRelays(workerId, false)).toMatchObject([
    { status: "answered", answer: "使用端口 7070" },
  ]);
  expect(cards().some((c) => c.type === "NEED_DECISION" && c.workerSessionId === workerId)).toBe(
    false,
  );
});

it.concurrent("A4 publishes a human decision only after stream settlement and accepts the first resolution immediately", async ({
  onTestFinished,
}) => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const frame = createCompletionEncoder();
  let workerId = "";
  let streaming = false;
  let sentStop = false;
  let early = false;
  const { topicId, send, events, store, action, wait, cards } = await relayProject(
    ({ secretary, messages, results }) => {
      const user = extractLastUserDecoded(messages);
      if (secretary) {
        if (user.includes("触发人工拍板")) {
          if (!results.length)
            return sseToolCall("dispatch_worker", {
              topicId,
              brief: "商务请示",
              prompt: "提交商务方案",
            });
          workerId = JSON.parse(readMsgText(results[0])).workerSessionId;
        }
        return sseText("收到。");
      }
      if (user.includes("采纳方案 A")) return sseText("已按方案 A 落盘。");
      if (!results.length)
        return sseToolCall("ask", {
          question: "商务方案请拍板",
          options: ["方案 A", "方案 B"],
          must_ask_human: true,
        });
      return new Response(stream.readable, { headers: { "Content-Type": "text/event-stream" } });
    },
  );
  const resolved = new Promise<Response>((resolve) => {
    const unsubscribe = events.subscribe(({ event, data }) => {
      if (event === "desk.text_delta" && data.threadId === workerId && data.delta) streaming = true;
      if (
        event !== "desk.updated" ||
        data.reason !== "attention_updated" ||
        !data.attentionItemId ||
        data.workerSessionId !== workerId
      )
        return;
      unsubscribe();
      early = !sentStop;
      resolve(
        action({
          action: "resolve_attention",
          attentionId: data.attentionItemId,
          decision: "resolve",
          note: "采纳方案 A",
        }),
      );
    });
    onTestFinished(unsubscribe);
  });
  await send("secretary", "触发人工拍板");
  await writer.write(frame({ role: "assistant", content: "正在汇总请示问题..." }));
  try {
    await wait(() => streaming);
    expect(store.getActiveRunId(workerId)).toBeTruthy();
    expect(cards().filter((c) => c.type === "NEED_DECISION")).toEqual([]);
    expect(early).toBe(false);
  } finally {
    sentStop = true;
    await writer.write(frame({}, "stop"));
    await writer.close();
  }
  const response = await resolved;
  expect(early).toBe(false);
  expect(response.status).toBe(200);
  const { attentionItem } = deskActions.resolve_attention.responseSchema.parse(
    await response.json(),
  );
  expect(attentionItem.status).toBe("resolved");
  expect("suggestedAction" in attentionItem.payload).toBe(false);
  expect(
    store.mailbox
      .listWorkerAskRelays(workerId, false)
      .find((r) => r.attentionItemId === attentionItem.id),
  ).toMatchObject({ status: "answered", answer: "采纳方案 A" });
  await wait(
    () =>
      store.getWorkerSession(workerId)?.workerState === "done" &&
      store
        .listMessages(workerId)
        .some((m) => m.author === "assistant" && m.text.includes("方案 A")),
  );
});

const options = ["保守方案", "激进方案"] as const;

function askRecommendation(recommended_index: number, must_ask_human: boolean) {
  return sseToolCall("ask", {
    question: "依赖升级方案选哪个？",
    options,
    recommended_index,
    must_ask_human,
  });
}

function escalate(workerSessionId: string, recommended_index?: number) {
  return sseToolCall("reply_worker_ask", {
    workerSessionId,
    action: "escalate_to_human",
    recommended_index,
  });
}

it.concurrent("maps a direct human ask's recommended_index to the suggested option", async () => {
  const { coworker, send, cards, store } = await relayProject(({ secretary, results }) =>
    secretary || results.length ? sseText("已发起请示。") : askRecommendation(1, true),
  );
  const workerId = await coworker();
  await send(workerId, "请选择方案");
  const card = cards().find(
    (item) => item.type === "NEED_DECISION" && item.workerSessionId === workerId,
  );
  expect(card?.payload).toMatchObject({ options, suggestedAction: options[1] });
  expect(store.mailbox.listWorkerAskRelays(workerId)).toMatchObject([
    { status: "escalated_human", spec: { recommendedIndex: 1 }, attentionItemId: card?.id },
  ]);
});

it.concurrent("rejects approve on NEED_DECISION without settling the card or relay", async () => {
  const fx = await relayProject(({ secretary, results }) =>
    secretary || results.length ? sseText("已收到。") : askRecommendation(0, true),
  );
  const workerId = await fx.coworker();
  await fx.send(workerId, "请选择方案");
  await fx.wait(() => fx.cards().some((item) => item.type === "NEED_DECISION"));
  const card = fx.cards().find((item) => item.type === "NEED_DECISION");
  if (!card) throw new Error("Missing open decision");
  const beforeRelay = fx.store.mailbox.listWorkerAskRelays(workerId, false);
  const beforeWorker = fx.store.getWorkerSession(workerId);
  const response = await fx.action({
    action: "resolve_attention",
    attentionId: card.id,
    decision: "approve",
  });
  expect(response.status).toBe(400);
  expect(fx.store.getAttentionItem(card.id)?.status).toBe("open");
  expect(fx.store.mailbox.listWorkerAskRelays(workerId, false)).toEqual(beforeRelay);
  expect(fx.store.getWorkerSession(workerId)?.workerState).toBe(beforeWorker?.workerState);
});

it.concurrent.each(["direct", "relay"])(
  "falls back to option zero for an empty %s answer",
  async (route) => {
    let workerId = "";
    const launches: string[] = [];
    const fx = await relayProject(({ secretary, messages, results }) => {
      const user = extractLastUserDecoded(messages);
      if (results.length) return sseText("已提交。");
      if (secretary) {
        if (user.includes("worker_ask")) return escalate(workerId);
        return sseText("收到。");
      }
      if (user.includes("请选择方案")) return askRecommendation(1, route === "direct");
      launches.push(user);
      return sseText("已执行。");
    });
    workerId = await fx.coworker();
    await fx.send(workerId, "请选择方案");
    await fx.wait(() => fx.cards().some((item) => item.type === "NEED_DECISION"));
    const card = fx.cards().find((item) => item.type === "NEED_DECISION");
    if (!card) throw new Error("Missing open decision");
    expect(
      (
        await fx.action({
          action: "resolve_attention",
          attentionId: card.id,
          decision: "resolve",
          note: "",
        })
      ).status,
    ).toBe(200);
    await fx.wait(() => fx.store.getWorkerSession(workerId)?.workerState === "done");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toContain("保守方案");
  },
);

it.concurrent.each(["direct", "relay", "approval"])(
  "refreshes and accepts exactly one resolution for %s",
  async (route) => {
    let workerId = "";
    const launches: string[] = [];
    const fx = await relayProject(({ secretary, messages, results }) => {
      const user = extractLastUserDecoded(messages);
      if (results.length) return sseText("已提交。");
      if (secretary) {
        if (user.includes("worker_ask")) return escalate(workerId);
        if (user.includes("派发审批"))
          return sseToolCall("dispatch_worker", {
            topicId: fx.topicId,
            workerSessionId: workerId,
            prompt: "核对依赖",
            requiresApproval: true,
          });
        return sseText("收到。");
      }
      if (user.includes("请选择方案")) return askRecommendation(1, route === "direct");
      launches.push(user);
      return sseText("已执行。");
    });
    workerId = await fx.coworker();
    const approval = route === "approval";
    if (approval) await fx.send("secretary", "派发审批");
    else await fx.send(workerId, "请选择方案");
    await fx.wait(() => fx.cards().length > 0 && !fx.store.getActiveRunId("secretary"));
    const [card] = fx.cards();
    if (!card) throw new Error("Missing open decision");
    expect((await fx.session(workerId)).attentionItems).toContainEqual(card);
    const input = {
      action: "resolve_attention",
      attentionId: card.id,
      decision: approval ? "approve" : "resolve",
      note: "  采用方案二  ",
    };
    const replies = await Promise.all([fx.action(input), fx.action(input)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    await fx.wait(() => fx.store.getWorkerSession(workerId)?.workerState === "done");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toContain(
      approval ? "【审批补充要求】采用方案二" : "【用户拍板决定】采用方案二",
    );
    expect((await fx.session(workerId)).attentionItems.some((item) => item.id === card.id)).toBe(
      false,
    );
    if (!approval)
      expect(fx.store.mailbox.listWorkerAskRelays(workerId, false)).toMatchObject([
        { status: "answered", answer: "采用方案二", attentionItemId: card.id },
      ]);
  },
);

async function relayRecommendation(
  reply: (workerId: string, results: ModelTurn["results"]) => Response | undefined,
  ask: (results: ModelTurn["results"]) => Response = (results) =>
    results.length ? sseText("已发起请示。") : askRecommendation(0, false),
) {
  let workerId = "";
  let notice = "";
  let escalated: unknown;
  const { topicId, send, store, cards, wait } = await relayProject(
    ({ secretary, messages, results }) => {
      if (!secretary) return ask(results);
      const user = extractLastUserDecoded(messages);
      if (user.includes("worker_ask")) {
        notice = user;
        const next = reply(workerId, results);
        if (next) return next;
        escalated = JSON.parse(readMsgText(results.at(-1)));
      } else if (user.includes("派发请示")) {
        if (!results.length)
          return sseToolCall("dispatch_worker", {
            topicId,
            brief: "推荐请示",
            prompt: "请选择方案",
          });
        workerId = JSON.parse(readMsgText(results[0])).workerSessionId;
      }
      return sseText("已处理。");
    },
  );
  await send("secretary", "派发请示");
  await wait(() => Boolean(escalated) && !store.getActiveRunId("secretary"));
  const decisions = cards().filter(
    (item) => item.type === "NEED_DECISION" && item.workerSessionId === workerId,
  );
  expect(decisions).toHaveLength(1);
  const [card] = decisions;
  expect(escalated).toMatchObject({ ok: true, accepted: true, attentionItemId: card?.id });
  expect(card?.payload).toMatchObject({ options });
  const relays = store.mailbox.listWorkerAskRelays(workerId, false);
  expect(relays).toMatchObject([{ status: "escalated_human", attentionItemId: card?.id }]);
  return { notice, payload: card?.payload, index: relays[0]?.spec.recommendedIndex };
}

it.concurrent("inherits recommended_index zero through worker_ask, session_read and human escalation", async () => {
  let pending: unknown;
  const { notice, payload, index } = await relayRecommendation((workerId, results) => {
    if (!results.length) return sseToolCall("session_read", { threadId: workerId });
    if (results.length === 1) {
      pending = JSON.parse(readMsgText(results[0]));
      return escalate(workerId);
    }
  });
  expect(notice).toContain('recommendedIndex="0"');
  expect(notice).toContain("[0] 保守方案（推荐）");
  expect(pending).toMatchObject({ pendingAsks: [{ recommendedIndex: 0 }] });
  expect(index).toBe(0);
  expect(payload).toMatchObject({ suggestedAction: options[0] });
});

it.concurrent("allows the secretary to override a worker's recommended_index", async () => {
  const { payload, index } = await relayRecommendation((workerId, results) => {
    if (!results.length) return escalate(workerId, 1);
  });
  expect(index).toBe(1);
  expect(payload).toMatchObject({ suggestedAction: options[1] });
});

it.concurrent("clears the inherited suggestion when the secretary passes recommended_index -1", async () => {
  const { payload, index } = await relayRecommendation((workerId, results) => {
    if (!results.length) return escalate(workerId, -1);
  });
  expect(index).toBeNull();
  expect(payload).not.toHaveProperty("suggestedAction");
});

it.concurrent("rejects missing options and out-of-range recommended_index values without consuming the ask", async () => {
  const invalid: unknown[] = [];
  const { payload, index } = await relayRecommendation(
    (workerId, results) => {
      if (!results.length) return escalate(workerId, 2);
      if (results.length === 1) {
        invalid.push(JSON.parse(readMsgText(results[0])));
        return escalate(workerId, 1);
      }
    },
    (results) => {
      if (!results.length)
        return sseToolCall("ask", {
          question: "缺少选项",
          recommended_index: 0,
          must_ask_human: false,
        });
      if (results.length <= 2) invalid.push(JSON.parse(readMsgText(results.at(-1))));
      if (results.length === 1) return askRecommendation(2, false);
      if (results.length === 2) return askRecommendation(0, false);
      return sseText("已发起请示。");
    },
  );
  expect(invalid).toHaveLength(3);
  for (const result of invalid)
    expect(result).toMatchObject({ accepted: false, code: "invalid_recommended_index" });
  expect(index).toBe(1);
  expect(payload).toMatchObject({ suggestedAction: options[1] });
});

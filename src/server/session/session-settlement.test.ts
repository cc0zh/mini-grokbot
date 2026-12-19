import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, type TestContext } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { deskActions } from "../../shared/http.js";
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
import { createTurnService } from "../http/turn-service-fixture.js";

const nodeScript = (file: string) => ({
  name: "run_project_script",
  args: { command: "node", args: [file] },
});
const checks = ["tools/typescript/bin/tsc.mjs", "scripts/arch-check.mjs"];
function prepareCalculator(ws: string, multi: boolean, correct: boolean) {
  const code = multi
    ? "export const add = (a,b) => a - b;   \r\nexport const mul = (a,b) => a + b;\t\r\n"
    : `export const double = (n) => ${correct ? "n * 2" : "n + 1"};\n`;
  writeFileSync(path.join(ws, "calc.mjs"), code);
  writeFileSync(
    path.join(ws, "calc.test.mjs"),
    'import assert from "node:assert/strict"; import * as calc from "./calc.mjs";\n' +
      (multi
        ? "assert.equal(calc.add(2,3),5);assert.equal(calc.mul(2,3),6);"
        : "assert.equal(calc.double(4),8);"),
  );
  // Portable Node entrypoints exercise command classification without running a compiler.
  for (const name of checks) {
    mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
    writeFileSync(
      path.join(ws, name),
      name.startsWith("tools/") ? 'import "../../../calc.mjs";' : 'import "../calc.mjs";',
    );
  }
}

it.concurrent.for([
  "auto-verify",
  "verify-before-edit",
  "prose",
  "callback-lock",
  "verified-failure",
  "dirty-failure",
  "retry-budget",
  "scout-seed",
])(
  "persists and relays the final worktree evidence for %s",
  async (scenario, { onTestFinished }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mgb-settlement-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const ws = path.join(root, "workspace");
    mkdirSync(ws);
    const verifiedFailure = scenario === "verified-failure";
    const dirtyFailure = scenario === "dirty-failure";
    const beforeEdit = scenario === "verify-before-edit";
    const retries = scenario === "retry-budget";
    const callback = scenario === "callback-lock";
    if (scenario === "scout-seed") {
      writeFileSync(path.join(ws, "fresh.mjs"), 'export const fresh = "fresh_cas_slice_v1";\n');
      writeFileSync(path.join(ws, "stale.mjs"), 'export const stale = "before_parent_edit";\n');
      writeFileSync(path.join(ws, ".env.secret"), "API_SECRET=never_seed_me\n");
    } else if (retries) {
      writeFileSync(
        path.join(ws, "check-fail.mjs"),
        'console.error("UNIT_TEST_FAILED_BUG");process.exit(1);',
      );
    } else if (scenario !== "prose")
      prepareCalculator(ws, verifiedFailure, beforeEdit || dirtyFailure);

    const updates: string[] = [],
      rejected: unknown[] = [];
    let workerTurns = 0,
      workerId = "",
      scoutInput = "";
    const fail = () =>
      Response.json(
        {
          error: {
            message: "simulated_upstream_circuit_breaker_mid_turn",
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    const verify = (step: number) =>
      step === 0
        ? sseTools(checks.map(nodeScript))
        : step === 2
          ? sseTools([nodeScript("calc.test.mjs")])
          : sseText("已在最终工作树完成验证。");
    const llmFetch = modelTransport(({ secretary, body, user, results }) => {
      const step = results.length;
      if (secretary) {
        expect(body.tools?.map((t) => t.function?.name)).not.toContain("memory_read");
        const start = user.indexOf("<desk-updates");
        if (start < 0) {
          if (!step)
            return sseToolCall("dispatch_worker", {
              topicId,
              brief: "处理模块变更",
              prompt: "CHANGE_MODULE",
            });
          workerId = JSON.parse(readMsgText(results[0])).workerSessionId;
          return sseText("已派发任务。");
        }
        const notice = user.slice(start);
        if (!step) updates.push(notice);
        if (notice.includes('retryBudget="1"')) {
          if (retries && updates.length <= 2 && !step)
            return sseToolCall("dispatch_worker", {
              topicId,
              workerSessionId: workerId,
              brief: "修复验证失败",
              prompt: "CHANGE_MODULE",
            });
          if (callback && notice.includes("未验证项：")) {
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
          }
        }
        return sseText("已核对验证回执。");
      }
      if (user.includes("SCOUT_INHERITED")) {
        scoutInput = user;
        return sseText("已核对继承读集。");
      }
      if (!step) workerTurns++;
      if (user.includes("FOLLOW_UP_CHECK")) return verify(step);
      if (user.includes("[系统实证收口提示]"))
        return beforeEdit || scenario === "auto-verify"
          ? verify(step)
          : sseText("未执行其他脚本。");
      if (retries) {
        return step
          ? sseText("测试未通过。")
          : sseTools([
              {
                name: "write_project_file",
                args: { path: "target.mjs", content: `export const run = ${workerTurns};\n` },
              },
              nodeScript("check-fail.mjs"),
            ]);
      }
      if (verifiedFailure) {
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
      }
      if (beforeEdit || dirtyFailure) {
        if (!step) return sseTools([nodeScript("calc.test.mjs")]);
        if (step === 1)
          return sseToolCall("edit_project_file", {
            path: "calc.mjs",
            oldText: "n * 2",
            newText: dirtyFailure ? "n * 3" : "(n * 2) + 0",
          });
        return dirtyFailure ? fail() : sseText("测试通过，随后微调了表达式。");
      }
      if (scenario === "scout-seed") {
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
      }
      if (step) return sseText("已完成编辑。");
      if (scenario === "prose")
        return sseToolCall("write_project_file", {
          path: "NOTES.md",
          content: "# 设计纪要\n纯文本改动。\n",
        });
      return sseToolCall("edit_project_file", {
        path: "calc.mjs",
        oldText: "n + 1",
        newText: "n * 2",
      });
    });
    const fx = createTurnService(llmFetch, {
      env: { DESK_SANDBOX_ROOT: path.join(root, "sandboxes"), DESK_VERIFICATION_RETRY_BUDGET: "2" },
    });
    onTestFinished(fx.close);
    const { id: topicId } = fx.desk.createTopic({
      title: "最终工作树验证",
      workspacePath: ws,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    expect((await fx.send("secretary", { topicId, text: "请处理模块变更。" })).status).toBe(200);
    await fx.wait(() => {
      if (!workerId || fx.store.getActiveRunId("secretary") || !updates.length) return false;
      const worker = fx.store.getWorkerSession(workerId);
      if (retries)
        return (
          worker?.workerState === "stalled" && Boolean(updates.at(-1)?.includes('retryBudget="0"'))
        );
      if (callback)
        return worker?.workerState === "done" && worker.lastReceipt?.treeVerified === true;
      if (scenario === "scout-seed") return worker?.workerState === "done" && Boolean(scoutInput);
      return worker?.workerState === (dirtyFailure || verifiedFailure ? "stalled" : "done");
    });
    const receipt = fx.store.getWorkerSession(workerId)?.lastReceipt;
    const last = updates.at(-1);
    if (scenario === "prose") {
      expect(workerTurns).toBe(1);
      expect(receipt?.changedFiles).toContain("NOTES.md");
    } else if (scenario === "scout-seed") {
      expect(scoutInput).toMatch(/(?:&lt;|<)inherited-file-reads/);
      expect(scoutInput).toContain("fresh_cas_slice_v1");
      for (const privateText of ["before_parent_edit", "after_parent_edit", "never_seed_me"])
        expect(scoutInput).not.toContain(privateText);
    } else if (retries) {
      expect(updates).toHaveLength(3);
      expect(receipt).toMatchObject({
        status: "error",
        verificationStatus: "failed",
        blocker: "verification_failed",
      });
      expect(receipt?.unverified).toBeTruthy();
    } else if (dirtyFailure) {
      expect(receipt).toMatchObject({
        status: "error",
        verificationStatus: "unverified",
        treeVerified: false,
      });
      expect(receipt?.verifiedTreeSha256).toBeUndefined();
      expect(last).toContain('verificationStatus="unverified"');
      expect(last).toContain('treeVerified="false"');
      expect(last).not.toContain("verifiedTreeSha256=");
    } else {
      expect(receipt).toMatchObject({
        verificationStatus: "passed",
        treeVerified: true,
        verifiedTreeSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      if (callback) {
        expect(fx.store.listWorkerSessions(topicId)).toHaveLength(1);
        expect(rejected).toHaveLength(3);
        for (const result of rejected)
          expect(result).toMatchObject({ accepted: false, code: "callback_target_locked" });
      } else {
        expect(last).toContain('verificationStatus="passed"');
        expect(last).toContain('treeVerified="true"');
      }
      if (verifiedFailure) {
        expect(receipt?.status).toBe("error");
        expect(last).toContain(`verifiedTreeSha256="${receipt?.verifiedTreeSha256}"`);
      } else {
        expect(receipt?.changedFiles).toContain("calc.mjs");
        expect(receipt?.verification).toContain("node calc.test.mjs: ok (exit 0)");
        expect(receipt?.unverified).toBeUndefined();
        expect(readFileSync(path.join(ws, "calc.mjs"), "utf8")).toContain("n * 2");
        if (!callback) {
          expect(workerTurns).toBe(2);
          expect(updates).toHaveLength(1);
        }
      }
    }
  },
);

function relayProject(
  finish: TestContext["onTestFinished"],
  reply: Parameters<typeof modelTransport>[0],
) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "mgb-relay-"));
  finish(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5 }));
  const fx = createTurnService(modelTransport(reply));
  finish(fx.close);
  const { store, desk } = fx;
  const { id: topicId } = desk.createTopic({
    title: "回执与求助",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    workspacePath: workspace,
    autoDispatch: true,
  });
  const coworker = () => {
    const worker = desk.createCoworkerSession({ topicId, name: "同事" });
    if (worker.status !== 201) throw new Error("Missing coworker");
    return worker.data.id;
  };
  const send = async (id: string, text: string) => {
    expect((await fx.send(id, { text })).status).toBe(200);
    await fx.wait(() => !store.getActiveRunId(id));
    return store.listMessages(id).findLast((m) => m.author === "assistant")?.text;
  };
  const cards = () => store.listAttentionItems({ topicId, status: "open" });
  return { ...fx, coworker, workspace, topicId, send, cards };
}
it("retrieves a page of spilled output from replayed receipts without rerunning and reports externally modified reads", async ({
  onTestFinished,
}) => {
  let replayed = "",
    observed = "";
  const { workspace, store, coworker, send } = relayProject(
    onTestFinished,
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
        const path = /(\.mgb-tmp\/tool-outputs\/[^\s"\\]+)/.exec(replayed)?.[1];
        return sseToolCall("read_project_file", { path, offset: 1045, limit: 15 });
      }
      if (user.includes("读取配置文件") && !results.length)
        return sseToolCall("read_project_file", { path: "app.txt" });
      if (user.includes("确认文件变化")) observed = user;
      return sseText("完成。");
    },
  );
  writeFileSync(
    path.join(workspace, "emit-log.mjs"),
    [
      'import {appendFileSync} from "node:fs";',
      'appendFileSync(".runs.log","run\\n");',
      'for(let i=1;i<=2100;i++)console.log(i===1050?"ERR_QUORUM_7742":"heartbeat "+"x".repeat(64));',
    ].join("\n"),
  );
  const config = path.join(workspace, "app.txt");
  writeFileSync(config, "version=1\nport=8080\n");
  const id = coworker();
  expect(await send(id, "请采集长日志")).toBe("已完成长日志采集。");
  expect(await send(id, "第 1050 行错误码是什么？")).toContain("ERR_QUORUM_7742");
  expect(replayed).toContain(".mgb-tmp/tool-outputs/");
  expect(replayed).not.toContain("[receipt #r_");
  expect(readFileSync(path.join(workspace, ".runs.log"), "utf8")).toBe("run\n");
  const receipts = store.receipts.listReplayReceipts(id);
  for (const [i, grep] of ["mgb-tmp/tool-outputs", "ERR_QUORUM_7742"].entries()) {
    expect(
      store.receipts.inspect({ receiptId: receipts[i]?.receiptId ?? "", grep }, workspace),
    ).toMatchObject({ ok: true, content: expect.stringContaining(grep) });
  }
  await send(id, "读取配置文件 app.txt");
  writeFileSync(config, "version=2\nport=9090\n");
  await send(id, "确认文件变化");
  expect(observed).toContain("<stale-reads>");
  expect(observed).toContain("app.txt");
});

it("lets the secretary inspect the failed script receipt before answering a worker", async ({
  onTestFinished,
}) => {
  let inspected = "",
    workerId = "";
  const { workspace, coworker, send, store, wait } = relayProject(
    onTestFinished,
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
  );
  writeFileSync(
    path.join(workspace, "fail-build.mjs"),
    'console.error("ERR_PORT_CONFLICT_8080");process.exit(1);',
  );
  writeFileSync(
    path.join(workspace, "ok-build.mjs"),
    'console.log("BUILD_OK listening on port 9090");',
  );
  workerId = coworker();
  await send(workerId, "执行失败构建并求助");
  await wait(
    () =>
      store.getWorkerSession(workerId)?.workerState === "done" &&
      !store.getActiveRunId("secretary") &&
      store.listMessages(workerId).some((m) => m.author === "assistant" && m.text.includes("9090")),
  );
  expect(inspected).toContain("ERR_PORT_CONFLICT_8080");
});

it("rejects a late reply after stop and cancels an interrupted ask without blocking the next turn", async ({
  onTestFinished,
}) => {
  let workerId = "",
    askId = "",
    late: unknown;
  const { send, store, coworker, action, wait } = relayProject(
    onTestFinished,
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
      if (user.includes("继续当前任务")) return sseText("继续执行。");
      if (!results.length) return sseToolCall("ask", { question: "需要确认部署目标环境" });
      if (user.includes("提问后模型中断"))
        return streamDeltas([], { finishReason: "content_filter" })("turn-model");
      return sseText("已提交提问。");
    },
  );
  workerId = coworker();
  const relays = () => store.mailbox.listWorkerAskRelays(workerId, false);
  await send(workerId, "等待停止测试");
  await wait(
    () =>
      !store.getActiveRunId("secretary") && relays().some((r) => r.status === "pending_secretary"),
  );
  askId = relays().find((r) => r.status === "pending_secretary")?.askId ?? "";
  expect((await action({ action: "stop_worker", workerId })).status).toBe(200);
  const latest = store.getLatestRun(workerId)?.id;
  const count = store.listMessages(workerId).length;
  await send("secretary", "执行迟到回复测试");
  expect(late).toMatchObject({ ok: false });
  expect(store.getWorkerSession(workerId)?.workerState).toBe("paused");
  expect(store.getLatestRun(workerId)?.id).toBe(latest);
  expect(store.listMessages(workerId)).toHaveLength(count);

  const previous = relays().length;
  await send(workerId, "提问后模型中断");
  expect(store.getLatestRun(workerId)?.status).toBe("failed");
  expect(
    relays()
      .slice(previous)
      .map((r) => r.status),
  ).toEqual(["canceled"]);
  expect(store.mailbox.listWorkerAskRelays(workerId, true)).toEqual([]);
  expect(await send(workerId, "继续当前任务")).toBe("继续执行。");
});

it("allows a second-round technical question on a worker with an open review", async ({
  onTestFinished,
}) => {
  let workerId = "",
    answer: unknown;
  const { topicId, send, store, cards, wait } = relayProject(
    onTestFinished,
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
  expect(answer).toMatchObject({ ok: true, accepted: true });
  expect(cards().some((c) => c.type === "NEED_DECISION" && c.workerSessionId === workerId)).toBe(
    false,
  );
});

it("publishes a human decision only after stream settlement and accepts the first resolution immediately", async ({
  onTestFinished,
}) => {
  let report!: () => void, release!: () => void;
  const streaming = new Promise<void>((resolve) => {
    report = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    release = resolve;
  });
  let workerId = "",
    sentStop = false,
    early = false;
  const { topicId, send, events, store, action, wait, cards } = relayProject(
    onTestFinished,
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
      const frame = createCompletionEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(frame({ role: "assistant", content: "正在汇总请示问题..." }));
            report();
            await finish;
            sentStop = true;
            controller.enqueue(frame({}, "stop"));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  );
  let resolve!: (res: Response | PromiseLike<Response>) => void;
  const resolved = new Promise<Response>((accept) => {
    resolve = accept;
  });
  const unsubscribe = events.subscribe(({ event, data }) => {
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
  await send("secretary", "触发人工拍板");
  await streaming;
  try {
    expect(cards().filter((c) => c.type === "NEED_DECISION")).toEqual([]);
    expect(early).toBe(false);
  } finally {
    release();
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

it.concurrent.for(["direct", "inherit", "override", "clear"])(
  "validates recommendation indexes and resolves a %s recommendation",
  async (mode, { onTestFinished }) => {
    const options = ["保守方案", "激进方案"];
    const invalid: unknown[] = [];
    let notice = "",
      pending: unknown,
      escalated: unknown,
      workerId = "";
    const { topicId, send, store, coworker, cards, wait } = relayProject(
      onTestFinished,
      ({ secretary, messages, results }) => {
        const user = extractLastUserDecoded(messages);
        const step = results.length;
        const last = () => JSON.parse(readMsgText(results.at(-1)));
        if (secretary) {
          if (user.includes("worker_ask")) {
            notice = user;
            const escalate = (recommended_index?: number) =>
              sseToolCall("reply_worker_ask", {
                workerSessionId: workerId,
                action: "escalate_to_human",
                recommended_index,
              });
            if (mode === "inherit") {
              if (!step) return sseToolCall("session_read", { threadId: workerId });
              if (step === 1) {
                pending = last();
                return escalate();
              }
            }
            if (mode === "override") {
              if (!step) return escalate(2);
              if (step === 1) {
                invalid.push(last());
                return escalate(1);
              }
            }
            if (!step) return escalate(-1);
            escalated = last();
          } else if (user.includes("派发请示")) {
            if (!step)
              return sseToolCall("dispatch_worker", {
                topicId,
                brief: "推荐请示",
                prompt: "请选择方案",
              });
            workerId = last().workerSessionId;
          }
          return sseText("已处理。");
        }
        if (mode === "override") {
          if (!step)
            return sseToolCall("ask", {
              question: "缺少选项",
              recommended_index: 0,
              must_ask_human: false,
            });
          if (step <= 2) invalid.push(last());
          if (step === 1)
            return sseToolCall("ask", {
              question: "下标越界",
              options,
              recommended_index: 2,
              must_ask_human: false,
            });
        }
        if (step === (mode === "override" ? 2 : 0))
          return sseToolCall("ask", {
            question: "依赖升级方案选哪个？",
            options,
            recommended_index: mode === "direct" ? 1 : 0,
            must_ask_human: mode === "direct",
          });
        return sseText("已发起请示。");
      },
    );
    if (mode === "direct") {
      workerId = coworker();
      await send(workerId, "请选择方案");
    } else {
      await send("secretary", "派发请示");
      await wait(() => Boolean(escalated) && !store.getActiveRunId("secretary"));
      expect(escalated).toMatchObject({ accepted: true });
    }
    const card = cards().find(
      (item) => item.type === "NEED_DECISION" && item.workerSessionId === workerId,
    );
    expect(card?.payload).toMatchObject({ options });
    if (mode === "inherit") {
      expect(notice).toContain('recommendedIndex="0"');
      expect(notice).toContain("[0] 保守方案（推荐）");
      expect(pending).toMatchObject({ pendingAsks: [{ recommendedIndex: 0 }] });
    }
    if (mode === "override") {
      expect(invalid).toHaveLength(3);
      for (const result of invalid)
        expect(result).toMatchObject({ accepted: false, code: "invalid_recommended_index" });
    }
    if (mode === "clear") expect(card?.payload).not.toHaveProperty("suggestedAction");
    else
      expect(card?.payload).toMatchObject({ suggestedAction: options[mode === "inherit" ? 0 : 1] });
  },
);

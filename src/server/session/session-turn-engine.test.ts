import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { httpEndpoints } from "../../shared/http.js";
import {
  modelTransport,
  sseText,
  sseToolCall,
  sseTools,
  type WireMessage as WireMsg,
  readWireMsgText as wireText,
} from "../http/openai-stream-fixture.js";
import {
  createTurnProject,
  createTurnService,
  createTurnTempDir,
} from "../http/turn-service-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { getScheduleStore } from "../schedule/schedule-runner.js";
import { checkpointText } from "./checkpoint-fixture.js";

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

it("starts committed dispatch before the secretary finishes and scopes polling restrictions to this worker and turn", async () => {
  const entered = gate(),
    finish = gate();
  const observed: Record<string, unknown>[][] = [];
  let topicId = "";
  const previous = "previous",
    target = "target";
  const inspect = (threadId: string) => [
    ...["session_activity", "session_stats", "session_read"].map((name) => ({
      name,
      args: { threadId },
    })),
    { name: "get_worker_receipt", args: { workerSessionId: threadId } },
  ];
  const fx = await createTurnProject(
    modelTransport(async ({ secretary, user, results }) => {
      if (!secretary) {
        entered.release();
        await finish.ready;
        return sseText("reviewed");
      }
      if (user.includes("<desk-updates")) return sseText("received");
      if (user.includes("Delegate")) {
        if (!results.length)
          return sseTools(
            [previous, target].map((workerSessionId) => ({
              name: "dispatch_worker",
              args: {
                topicId,
                prompt: "Review",
                workerSessionId,
                requiresApproval: workerSessionId === previous,
              },
            })),
          );
        if (results.length === 2) {
          await entered.ready;
          return sseTools([...inspect(target), ...inspect(previous)]);
        }
      } else if (!results.length) return sseTools(inspect(target));
      observed.push(results.map((m) => JSON.parse(wireText(m))));
      return sseText("checked");
    }),
    { topicTitle: "Dispatch" },
  );
  topicId = fx.topicId;
  for (const id of [target, previous]) fx.store.createWorkerSession({ id, name: id, topicId });
  await fx.send("secretary", { text: "Delegate" });
  await fx.wait(() => !fx.store.getActiveRunId("secretary"));
  const [approval, accepted, ...polls] = observed[0] ?? [];
  expect(approval).toMatchObject({ accepted: false, code: "approval_required" });
  expect(accepted).toMatchObject({ accepted: true, workerSessionId: target });
  expect(fx.store.getActiveRunId(previous)).toBeNull();
  expect(fx.store.getActiveRunId(target)).toBeTruthy();
  expect(polls).toHaveLength(8);
  for (const result of polls.slice(0, 4))
    expect(result).toMatchObject({ code: "await_worker_callback", workerSessionId: target });
  const readable = (id: string, state: string) => [
    { threadId: id, items: expect.any(Array) },
    { threadId: id, state },
    { threadId: id, state, messages: expect.any(Array) },
    { workerSessionId: id, workerState: state, receipt: null },
  ];
  expect(polls.slice(4)).toMatchObject(readable(previous, "idle"));
  await fx.send("secretary", { text: "Check later" });
  await fx.wait(() => !fx.store.getActiveRunId("secretary"));
  expect(observed[1]).toMatchObject(readable(target, "running"));
  finish.release();
  await fx.wait(() => !fx.store.getActiveRunId(target));
});

it.each(["budget", "overflow", "twice"])(
  "carries only valid receipts across %s continuation",
  async (scenario) => {
    const edit = (file: string, oldText: string, newText: string) =>
      sseToolCall("edit_project_file", { path: file, oldText, newText });
    const script = () =>
      sseToolCall("run_project_script", { command: "node", args: ["math.test.mjs"] });
    const overflow = () =>
      Response.json(
        {
          error: {
            message: "maximum context length exceeded: prompt too long",
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    const writeStep = (n: number) =>
      sseToolCall("write_project_file", {
        path: `step${n}.txt`,
        content: `checkpoint-step-${n}\n`,
      });
    const files: Record<string, string> = {};
    if (scenario === "budget") {
      files["add.mjs"] = "export const add=(a,b)=>a - b;\n";
      files["mul.mjs"] = "export const mul=(a,b)=>a + b;\n";
      files["math.test.mjs"] =
        'import { add } from "./add.mjs"; import { mul } from "./mul.mjs"; if (add(2,3)!==5 || mul(2,3)!==6) process.exit(1);';
    }
    let topicId = "";
    const updates: string[] = [];
    const starts: Array<readonly WireMsg[]> = [];
    const hashes = new Set<string>();
    const rejected: unknown[] = [];
    const fx = await createTurnProject(
      modelTransport(({ secretary, user, results, messages }) => {
        if (user.includes("<context-compaction>")) return sseText(checkpointText("继续 #1"));
        if (secretary) {
          const callback = user.includes("<desk-updates");
          if (results.length) {
            if (callback && user.includes('retryBudget="0"'))
              rejected.push(JSON.parse(wireText(results[0])));
            return sseText("已派发");
          }
          if (callback) {
            updates.push(messages.map(wireText).join("\n"));
            if (user.includes('kind="worker_done"')) return sseText("完成");
          }
          const workerSessionId = /workerSessionId="([^"]+)"/.exec(user)?.[1];
          return sseToolCall("dispatch_worker", {
            topicId,
            workerSessionId,
            prompt: callback ? "continue" : "start",
          });
        }
        if (user.includes("系统实证收口提示")) return sseText("请补充静态检查。");
        if (!results.length) starts.push(messages);
        hashes.add(
          createHash("sha256")
            .update(wireText(messages.find((m) => m.role === "system")))
            .digest("hex"),
        );
        if (scenario === "twice") return overflow();
        if (scenario === "overflow") {
          if (starts.length === 1) return results.length ? overflow() : writeStep(1);
          return results.length ? sseText("已恢复") : writeStep(2);
        }
        if (starts.length === 1)
          return results.length === 1 ? edit("add.mjs", "a - b", "a + b") : script();
        if (!results.length) return edit("mul.mjs", "a + b", "a * b");
        return results.length === 1 ? script() : sseText("修复完成");
      }),
      { files, topicTitle: scenario, env: { DESK_MAX_LLM_TURNS: "3" } },
    );
    const ws = fx.workspace;
    topicId = fx.topicId;
    expect((await fx.send("secretary", { topicId, text: "Start" })).status).toBe(200);
    await fx.wait(() => updates.length >= 2 && !fx.store.getActiveRunId("secretary"));
    const { attentionItems, topics } = fx.desk.getDeskSnapshot();
    const worker = topics[0]?.workers[0];
    expect(starts).toHaveLength(2);
    expect(hashes.size).toBe(1);
    expect(updates[0]).toContain('retryBudget="1"');
    const carried = starts[1]?.filter((m) => m.role === "tool");
    if (scenario === "twice") {
      expect(worker?.workerState).toBe("stalled");
      expect(updates[1]).toContain('retryBudget="0"');
      expect(rejected[0]).toMatchObject({ accepted: false });
      expect(attentionItems.filter((a) => a.type === "STALLED_OR_ERROR")).toHaveLength(1);
      return;
    }
    expect(worker?.workerState).toBe("done");
    if (scenario === "overflow") {
      for (const n of [1, 2])
        expect(readFileSync(path.join(ws, `step${n}.txt`), "utf8")).toBe(`checkpoint-step-${n}\n`);
      const resumed = starts[1]?.map(wireText).join("\n");
      expect(resumed).toContain("【工作区进度锚点】");
      expect(resumed).toContain("step1.txt");
      expect(resumed).toMatch(/#r_[a-zA-Z0-9]+_1/);
      expect(carried).toHaveLength(0);
    } else {
      expect(carried).toHaveLength(3);
      expect(readFileSync(path.join(ws, "add.mjs"), "utf8")).toContain("a + b");
      expect(readFileSync(path.join(ws, "mul.mjs"), "utf8")).toContain("a * b");
      expect(worker?.lastReceipt?.verification).toContain("node math.test.mjs: ok (exit 0)");
      expect(attentionItems.filter((a) => a.status === "open").map((a) => a.type)).toEqual([
        "READY_FOR_REVIEW",
      ]);
      expect(updates[1]).toContain('<desk-situation openAttentionCount="0" ');
      expect(fx.desk.getStageLoopView(topicId)).toMatchObject({
        status: 200,
        data: {
          counts: { pendingReview: 1, waitingUser: 0, done: 1 },
          items: [{ bucket: "done" }],
        },
      });
    }
  },
);

it("enforces steer_worker 3-way state rules, soft steer, non-sticky human checkpoint, sibling dispatch, approval note passthrough, hot capability toggles, mid-turn stop_worker zombie fence, and capability isolation", async () => {
  const designLines = Array.from({ length: 20 }, (_, idx) => {
    const n = String(idx + 1).padStart(3, "0");
    return idx === 9 ? "TARGET_RATE_LIMIT = 100" : `LINE_${n}: architecture note ${idx + 1}`;
  });
  const files = {
    "docs/design.md": `${designLines.join("\r\n")}\r\n`,
    "verify-doc.mjs": 'console.log("DOC_VERIFY_OK");\n',
    "wait.mjs":
      'import {writeFileSync} from "node:fs";writeFileSync("fence-started.txt","1");setTimeout(()=>{},10000);',
  };

  const workerEntered = gate(),
    workerRelease = gate(),
    humanEntered = gate(),
    humanRelease = gate(),
    softBgEntered = gate(),
    softBgRelease = gate();
  let topicId = "";
  let manualTopicId = "";
  let targetWorkerId = "";
  let steerSeenInWorkerRun = false;
  let initialPrefix = "";
  let steeredPrefix = "";
  let steeredReminder = "";
  let softSteerSeenInRun = false;
  let softSteerAborted = false;
  let scenarioADeskUpdates = "";
  let approvedWorkerPrompt = "";
  let siblingDispatchResult: Record<string, unknown> | null = null;
  const steerToolResults: Array<Record<string, unknown>> = [];
  const dispatchToolResults: Array<Record<string, unknown>> = [];
  const observedWorkerToolNames: Array<{ phase: string; tools: string[] }> = [];
  const observedReadToolProps = new Set<string>();

  const llmFetch = modelTransport(
    async ({ body, request, messages: msgs, secretary: isSecretary }) => {
      const lastMsg = msgs.at(-1);
      const lastUserIdx = msgs.findLastIndex(
        (m) => m.role === "user" && !wireText(m).includes("<steer>"),
      );
      const lastUserText = lastUserIdx >= 0 ? wireText(msgs[lastUserIdx]) : "";
      const allText = msgs.map(wireText).join("\n");
      const toolNames = (body.tools ?? [])
        .map((t) => (t.type === "function" ? t.function?.name : t.name))
        .filter((n): n is string => Boolean(n));
      const currentTurnMsgs = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs;
      const toolResultCount = currentTurnMsgs.filter((m) => m.role === "tool").length;

      if (isSecretary) {
        if (lastMsg?.role === "tool") {
          const parsed = JSON.parse(wireText(lastMsg)) as Record<string, unknown>;
          if ("delivered" in parsed || String(parsed.code ?? "").startsWith("worker_")) {
            steerToolResults.push(parsed);
          } else if ("accepted" in parsed) {
            dispatchToolResults.push(parsed);
            if (lastUserText.includes("CASE_SIBLING_DISPATCH")) siblingDispatchResult = parsed;
          }
          return sseText(`工具执行结果：${JSON.stringify(parsed)}`);
        }
        if (lastUserText.includes("<desk-updates")) {
          if (lastUserText.includes("docs/design.md")) {
            scenarioADeskUpdates = lastUserText;
          }
          return sseText("已收到后台完成回执。");
        }
        if (lastUserText.includes("CASE_STEER_"))
          return sseToolCall("steer_worker", {
            workerSessionId: targetWorkerId,
            instruction: "STEER_NOTE: 请补充 SLA 指标",
          });
        const tasks = [
          ["CASE_STRUCTURED_SURGICAL", "WORKER_SURGICAL_DOC", false],
          ["CASE_DISPATCH_STEER_TARGET", "WORKER_PHASE_STEER_TARGET", true],
          ["CASE_SIBLING_DISPATCH", "WORKER_SIBLING_OK", false],
          ["CASE_MANUAL_APPROVE_NOTE", "WORKER_APPROVED_TASK", false],
          ["CASE_SOFT_STEER_BG", "WORKER_SOFT_STEER_BG", false],
          ["CASE_DISPATCH_OMIT_APPROVAL", "WORKER_PHASE_CAP_CHECK", true],
          ["CASE_DISPATCH_WEB_CHECK", "WORKER_PHASE_WEB_CHECK", true],
          ["CASE_DISPATCH_ZOMBIE_FENCE", "WORKER_PHASE_ZOMBIE_FENCE", true],
        ] as const;
        for (const [tag, prompt, reuse] of tasks) {
          if (lastUserText.includes(tag))
            return sseToolCall("dispatch_worker", {
              topicId: tag === "CASE_MANUAL_APPROVE_NOTE" ? manualTopicId : topicId,
              ...(reuse && { workerSessionId: targetWorkerId }),
              prompt,
              brief: "完成本次派发任务",
            });
        }
        return sseText("收到。");
      }

      // Worker requests
      if (lastUserText.includes("WORKER_SURGICAL_DOC")) {
        const readDef = (body.tools ?? []).find(
          (t) => (t.type === "function" ? t.function?.name : t.name) === "read_project_file",
        );
        for (const k of Object.keys(readDef?.function?.parameters?.properties ?? {})) {
          observedReadToolProps.add(k);
        }
        observedWorkerToolNames.push({ phase: "surgical", tools: toolNames });
        if (toolResultCount === 0) {
          return sseTools([
            { name: "find_project_files", args: { pattern: "design.md" } },
            {
              name: "grep_project_files",
              args: { pattern: "TARGET_RATE_LIMIT" },
            },
          ]);
        }
        if (toolResultCount === 2) {
          return sseTools([
            {
              name: "read_project_file",
              args: { path: "docs/design.md", offset: 8, limit: 5 },
            },
          ]);
        }
        if (toolResultCount === 3) {
          return sseTools([
            {
              name: "edit_project_file",
              args: {
                path: "docs/design.md",
                oldText: "TARGET_RATE_LIMIT = 100",
                newText: "TARGET_RATE_LIMIT = 250",
              },
            },
            {
              name: "run_project_script",
              args: { command: "node", args: ["verify-doc.mjs"] },
            },
          ]);
        }
        return sseText("已完成限流阈值精确修改并核验通过。");
      }

      if (lastUserText.includes("WORKER_APPROVED_TASK")) {
        approvedWorkerPrompt = allText;
        return sseText("已按审批附加批注执行完毕。");
      }

      const currentTurnText = `${lastUserText}\n${currentTurnMsgs.map(wireText).join("\n")}`;
      if (currentTurnText.includes("WORKER_SOFT_STEER_BG")) {
        if (toolResultCount === 0) {
          request.signal.addEventListener("abort", () => {
            softSteerAborted = true;
          });
          softBgEntered.release();
          await softBgRelease.ready;
          return sseTools([
            {
              name: "write_project_file",
              args: { path: "notes/soft-steered.md", content: "ok\n" },
            },
          ]);
        }
        if (currentTurnText.includes("中途提醒：顺带核对P99预算")) {
          softSteerSeenInRun = true;
        }
        return sseText("软纠偏后台任务完成。");
      }

      if (lastUserText.includes("WORKER_PHASE_ZOMBIE_FENCE")) {
        if (toolResultCount === 0) {
          return sseTools([
            {
              name: "run_project_script",
              args: { command: "node", args: ["wait.mjs"] },
            },
            {
              name: "write_project_file",
              args: {
                path: "notes/zombie-after-stop.md",
                content: "ZOMBIE_WRITE_MUST_BE_BLOCKED",
              },
            },
          ]);
        }
        return sseText("不应到达第二轮");
      }

      if (lastUserText.includes("WORKER_PHASE_WEB_CHECK")) {
        observedWorkerToolNames.push({ phase: "web_check", tools: toolNames });
        return sseText("已核对网络能力包工具列表。");
      }

      if (lastUserText.includes("WORKER_PHASE_CAP_CHECK")) {
        observedWorkerToolNames.push({ phase: "cap_check", tools: toolNames });
        return sseText("已核对精简能力包工具列表。");
      }

      if (lastUserText.includes("HUMAN_FG_TASK")) {
        if (toolResultCount === 0) {
          humanEntered.release();
          await humanRelease.ready;
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "notes/human-fg.md",
                content: "# Human Foreground Edit\ncreated via unified pipeline\n",
              },
            },
          ]);
        }
        return sseText("已完成前台消息任务并写入 notes/human-fg.md。");
      }

      if (currentTurnText.includes("WORKER_PHASE_STEER_TARGET")) {
        if (toolResultCount === 0) {
          initialPrefix = JSON.stringify([body.tools, msgs.slice(0, 3)]);
          workerEntered.release();
          await workerRelease.ready;
          return sseTools([
            {
              name: "write_project_file",
              args: {
                path: "notes/steered.md",
                content: "# Steered Output\nSLA target included\n",
              },
            },
          ]);
        }
        if (currentTurnText.includes("STEER_NOTE: 请补充 SLA 指标")) {
          steerSeenInWorkerRun = true;
          steeredPrefix = JSON.stringify([body.tools, msgs.slice(0, 3)]);
          steeredReminder = wireText(
            msgs.find((m) => m.role === "user" && wireText(m).includes("<steer>")),
          );
        }
        return sseText("已吸收中场纠偏指令并完成输出。");
      }

      return sseText("Worker OK");
    },
  );
  const stopped = gate();
  const fx = await createTurnProject(llmFetch, {
    files,
    topicTitle: "Kernel Steer & Handoff",
    onTrace: ({ meta, recordedOutcome }) => {
      if (
        meta.threadId === targetWorkerId &&
        meta.inputText.includes("WORKER_PHASE_ZOMBIE_FENCE") &&
        recordedOutcome.status === "aborted"
      )
        stopped.release();
    },
  });
  const { desk, topic: createdTopic, workspace: ws } = fx;
  expect(createdTopic.autoDispatch).toBe(true);
  topicId = createdTopic.id;

  const manualTopic = desk.createTopic({
    title: "审批受控项目",
    workspacePath: ws,
    autoDispatch: false,
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
  });
  manualTopicId = manualTopic.id;

  // Scenario A (#21): surgical find/grep/read(offset,limit)/edit preserving CRLF + structured receipt into <desk-updates>
  await fx.send("secretary", {
    text: "CASE_STRUCTURED_SURGICAL",
  });
  await fx.wait(
    () => scenarioADeskUpdates.length > 0 && desk.store.getActiveRunId("secretary") === null,
  );
  const surgicalTools = observedWorkerToolNames.find((x) => x.phase === "surgical")?.tools ?? [];
  expect(surgicalTools).toEqual(
    expect.arrayContaining(["edit_project_file", "grep_project_files", "find_project_files"]),
  );
  expect(observedReadToolProps.has("offset")).toBe(true);
  expect(observedReadToolProps.has("limit")).toBe(true);
  const editedDoc = readFileSync(path.join(ws, "docs", "design.md"), "utf8");
  expect(editedDoc).toContain("TARGET_RATE_LIMIT = 250");
  expect(editedDoc).toContain("LINE_001: architecture note 1");
  expect(editedDoc).toContain("\r\n");
  const workerAfterA = desk.getDeskSnapshot().topics.find((t) => t.id === topicId)?.workers[0];
  expect(workerAfterA?.lastReceipt?.changedFiles).toContain("docs/design.md");
  expect((workerAfterA?.lastReceipt?.verification ?? "").length).toBeGreaterThan(0);
  expect(scenarioADeskUpdates).toContain("docs/design.md");
  targetWorkerId = workerAfterA?.id ?? "";
  expect(targetWorkerId.length).toBeGreaterThan(0);

  // Scenario B1 (#21): autoDispatch:false requires approval + Edit-and-Approve note preserved in dispatched worker prompt
  await fx.send("secretary", {
    text: "CASE_MANUAL_APPROVE_NOTE",
  });
  await fx.wait(
    () =>
      dispatchToolResults.some((r) => r.code === "approval_required") &&
      desk.store.getActiveRunId("secretary") === null,
  );
  const approvalCard = desk
    .getDeskSnapshot()
    .attentionItems.find(
      (i) => i.topicId === manualTopicId && i.type === "APPROVAL_DISPATCH" && i.status === "open",
    );
  expect(approvalCard).toBeDefined();
  const approveRes = desk.resolveAttentionItem({
    attentionId: approvalCard?.id ?? "",
    decision: "approve",
    note: "必须附带回滚步骤与P99压测指标",
  });
  expect(approveRes.status).toBe(200);
  await fx.wait(() => approvedWorkerPrompt.length > 0);
  expect(approvedWorkerPrompt).toContain("必须附带回滚步骤与P99压测指标");
  await fx.wait(
    () =>
      desk
        .getDeskSnapshot()
        .topics.find((t) => t.id === manualTopicId)
        ?.workers.every((w) => w.workerState === "done") ?? false,
  );

  // a1) Secretary steer_worker redirects running Worker mid-flight without aborting
  await fx.send("secretary", {
    text: "CASE_DISPATCH_STEER_TARGET",
  });
  await workerEntered.ready;
  await fx.wait(() => desk.store.getActiveRunId("secretary") === null);

  const source = desk.store.appendUserMessage("secretary", "SLA 使用毫秒计时");
  desk.store.workingState.applyDelta({
    threadId: "secretary",
    batchId: "steer-rule",
    coveredMessageIds: [source],
    operations: [
      { op: "add", kind: "constraint", text: "SLA 使用毫秒计时", sourceMessageId: source },
      {
        op: "add",
        kind: "context_gap",
        scope: `topic:${topicId}`,
        text: "不要传给运行中的同事",
        sourceMessageId: source,
      },
    ],
  });
  await fx.send("secretary", {
    text: "CASE_STEER_RUNNING",
  });
  await fx.wait(
    () => steerToolResults.length >= 1 && desk.store.getActiveRunId("secretary") === null,
  );
  expect(steerToolResults[0]).toMatchObject({
    ok: true,
    accepted: true,
    delivered: "steered",
    workerState: "running",
  });

  workerRelease.release();
  await fx.wait(
    () =>
      desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
      desk.store.getActiveRunId("secretary") === null,
  );
  expect(steerSeenInWorkerRun).toBe(true);
  expect(steeredPrefix).toBe(initialPrefix);
  expect(steeredReminder).toContain(
    "<global-constraints>\n- SLA 使用毫秒计时\n</global-constraints>",
  );
  expect(steeredReminder).not.toContain("不要传给运行中的同事");
  expect(
    desk.store.listMessages(targetWorkerId).some((m) => m.text.includes("<global-constraints>")),
  ).toBe(false);

  // a2) Secretary steer_worker rejects idle/done Worker with worker_not_running
  await fx.send("secretary", {
    text: "CASE_STEER_IDLE",
  });
  await fx.wait(
    () => steerToolResults.length >= 2 && desk.store.getActiveRunId("secretary") === null,
  );
  expect(steerToolResults[1]).toMatchObject({
    ok: false,
    code: "worker_not_running",
  });

  // Scenario B2 (#21): Soft Steer (mode: "steer") keeps workerState="running" without aborting
  await fx.send("secretary", {
    text: "CASE_SOFT_STEER_BG",
  });
  await softBgEntered.ready;
  const runningBg = desk
    .getDeskSnapshot()
    .topics.find((t) => t.id === topicId)
    ?.workers.find((w) => w.workerState === "running");
  expect(runningBg).toBeDefined();
  const softSteerRes = await fx.send(runningBg?.id ?? "", {
    text: "中途提醒：顺带核对P99预算",
    mode: "steer",
  });
  expect(softSteerRes.status).toBe(200);
  if (softSteerRes.status === 200) {
    expect(
      httpEndpoints.deskSendMessage.json[200].parse(await softSteerRes.json()).workerSession
        ?.workerState,
    ).toBe("running");
  }
  softBgRelease.release();
  await fx.wait(
    () =>
      desk.store.getWorkerSession(runningBg?.id ?? "")?.workerState === "done" &&
      desk.store.getActiveRunId("secretary") === null,
  );
  expect(softSteerAborted).toBe(false);
  expect(softSteerSeenInRun).toBe(true);

  // b) Human foreground turn rejects secretary steer_worker with worker_human_busy, creates Checkpoint, and settles to done
  const cpsBefore = desk.listCheckpoints(topicId);
  const cpsBeforeCount = cpsBefore.status === 200 ? cpsBefore.data.checkpoints.length : 0;

  expect(
    (
      await fx.send(targetWorkerId, {
        text: "HUMAN_FG_TASK",
      })
    ).status,
  ).toBe(200);
  await humanEntered.ready;

  await fx.send("secretary", {
    text: "CASE_STEER_HUMAN_ACTIVE",
  });
  await fx.wait(
    () => steerToolResults.length >= 3 && desk.store.getActiveRunId("secretary") === null,
  );
  expect(steerToolResults[2]).toMatchObject({
    ok: false,
    code: "worker_human_busy",
  });

  // Sibling dispatch (#21 B3): while targetWorkerId is busy with human turn, Secretary can dispatch a brand-new sibling worker!
  await fx.send("secretary", {
    text: "CASE_SIBLING_DISPATCH",
  });
  await fx.wait(
    () => siblingDispatchResult !== null && desk.store.getActiveRunId("secretary") === null,
  );
  const capturedSiblingDispatch = siblingDispatchResult as Record<string, unknown> | null;
  expect(capturedSiblingDispatch?.accepted).toBe(true);
  expect(capturedSiblingDispatch?.workerSessionId).not.toBe(targetWorkerId);

  humanRelease.release();
  await fx.wait(
    () =>
      desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
      desk.store.getWorkerSession(String(capturedSiblingDispatch?.workerSessionId ?? ""))
        ?.workerState === "done" &&
      desk.store.getActiveRunId("secretary") === null,
  );

  const cpsAfter = desk.listCheckpoints(topicId);
  expect(cpsAfter.status).toBe(200);
  if (cpsAfter.status === 200) {
    expect(cpsAfter.data.checkpoints.length).toBeGreaterThanOrEqual(cpsBeforeCount + 1);
    expect(cpsAfter.data.checkpoints[0]?.files.some((f) => f.path === "notes/human-fg.md")).toBe(
      true,
    );
  }

  // d) Hot-toggle autoDispatch & capabilityPackIds
  const patchManual = desk.updateTopic({
    topicId,
    patch: {
      autoDispatch: false,
      capabilityPackIds: ["project_fs"],
    },
  });
  expect(patchManual.status).toBe(200);
  if (patchManual.status === 200) {
    expect(patchManual.data.autoDispatch).toBe(false);
    expect(patchManual.data.capabilityPackIds).toEqual(["project_fs"]);
  }

  const prevDispatchLen = dispatchToolResults.length;
  await fx.send("secretary", {
    text: "CASE_DISPATCH_OMIT_APPROVAL",
  });
  await fx.wait(
    () =>
      dispatchToolResults.length > prevDispatchLen &&
      desk.store.getActiveRunId("secretary") === null,
  );
  const manualOut = dispatchToolResults.at(-1);
  expect(manualOut).toMatchObject({
    accepted: false,
    code: "approval_required",
  });
  expect(
    desk.resolveAttentionItem({
      attentionId: String(manualOut?.attentionItemId ?? ""),
      decision: "cancel",
    }).status,
  ).toBe(200);

  const patchAuto = desk.updateTopic({
    topicId,
    patch: { autoDispatch: true },
  });
  expect(patchAuto.status).toBe(200);
  await fx.send("secretary", {
    text: "CASE_DISPATCH_OMIT_APPROVAL",
  });
  await fx.wait(
    () =>
      observedWorkerToolNames.some((e) => e.phase === "cap_check") &&
      desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
      desk.store.getActiveRunId("secretary") === null,
  );
  const capCheckTools = observedWorkerToolNames.find((e) => e.phase === "cap_check")?.tools ?? [];
  expect(capCheckTools).not.toContain("web_search");
  expect(capCheckTools).not.toContain("memory_search");

  const patchWeb = desk.updateTopic({
    topicId,
    patch: {
      capabilityPackIds: ["project_fs", "project_exec", "web_search_fetch"],
    },
  });
  expect(patchWeb.status).toBe(200);
  await fx.send("secretary", {
    text: "CASE_DISPATCH_WEB_CHECK",
  });
  await fx.wait(
    () =>
      observedWorkerToolNames.some((e) => e.phase === "web_check") &&
      desk.store.getWorkerSession(targetWorkerId)?.workerState === "done" &&
      desk.store.getActiveRunId("secretary") === null,
  );
  const webCheckTools = observedWorkerToolNames.find((e) => e.phase === "web_check")?.tools ?? [];
  expect(webCheckTools).toContain("web_search");

  // d2) Mid-turn stop_worker bumps epoch and prevents queued write_project_file from touching disk
  await fx.send("secretary", {
    text: "CASE_DISPATCH_ZOMBIE_FENCE",
  });
  await expect
    .poll(() => existsSync(path.join(ws, "fence-started.txt")), { timeout: 5000 })
    .toBe(true);
  const stopMid = await fx.action({ action: "stop_worker", workerId: targetWorkerId });
  expect(stopMid.status).toBe(200);
  expect(await stopMid.json()).toMatchObject({ workerSession: { workerState: "paused" } });
  // stop_worker clears the run row before the interrupted child releases its working directory.
  await stopped.ready;
  expect(desk.store.getActiveRunId(targetWorkerId)).toBeNull();
  expect(existsSync(path.join(ws, "notes", "zombie-after-stop.md"))).toBe(false);
});

it("rejects an invalid cadence, rolls back schedule events and fences a late delete", async () => {
  let topicId = "";
  const ready = gate(),
    resume = gate();
  const updates: string[] = [];
  const responses: unknown[] = [];
  const fx = createTurnService(
    modelTransport(async ({ results }) => {
      if (results.length) responses.push(JSON.parse(wireText(results.at(-1))));
      if (results.length < 2)
        return sseToolCall("manage_schedule", {
          action: "create",
          topicId,
          kind: "recurring",
          taskPrompt: "inspect",
          cronExpr: results.length ? "every:1h" : "nonsense",
        });
      ready.release();
      await resume.ready;
      return sseToolCall("manage_schedule", {
        action: "delete",
        scheduleId: schedules.list()[0]?.id,
      });
    }),
  );
  topicId = fx.desk.createTopic({ title: "schedule" }).id;
  const schedules = getScheduleStore(fx.store);
  fx.events.subscribe(({ event, data }) => {
    if (event === "desk.updated" && data.reason === "schedule_updated") updates.push(data.reason);
  });
  expect(() =>
    fx.store.transaction(() => {
      schedules.change(
        { store: fx.store, emitUpdate: fx.events.emitUpdate },
        {
          action: "create",
          topicId,
          kind: "recurring",
          taskPrompt: "inspect",
          cronExpr: "every:1h",
        },
      );
      expect(schedules.list()).toHaveLength(1);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(schedules.list()).toHaveLength(0);
  expect(updates).toHaveLength(0);
  await fx.send("secretary", { text: "schedule a patrol" });
  await ready.ready;
  expect(responses).toMatchObject([
    { ok: false, code: "invalid_schedule_cadence" },
    { ok: true, schedule: { topicId, status: "active" } },
  ]);
  const before = schedules.list();
  expect(before).toHaveLength(1);
  fx.store.mailbox.bumpThreadEpoch("secretary");
  resume.release();
  await nextTurn();
  expect(schedules.list()).toEqual(before);
  expect(updates).toHaveLength(1);
});

it("the periodic watchdog recovers orphaned work and undelivered notices exactly once, preserving live and human turns", async () => {
  const clock = createDeterministicVirtualClock(0, Date.now());
  const finish = gate();
  const fx = createTurnService(
    modelTransport(async ({ secretary }) => {
      if (!secretary) await finish.ready;
      return sseText("ok");
    }),
    {
      clock,
      env: {
        DESK_DISABLE_WATCHDOG: "0",
        DESK_TASK_STALL_MS: "10000",
        DESK_WATCHDOG_POLL_MS: "15000",
      },
    },
  );
  const { store } = fx;
  const topicId = fx.desk.createTopic({ title: "Watchdog" }).id;
  const worker = (name: string, workerState: "running" | "done" = "running") => {
    const { id } = store.createWorkerSession({
      topicId,
      name,
      workerState,
      parentThreadId: "secretary",
    });
    store.tasks.ensure({ taskId: id, originSessionId: "secretary", originText: name });
    return id;
  };
  const stale = worker("stale"),
    live = worker("live"),
    human = worker("human"),
    done = worker("undelivered", "done");
  store.startRun({ threadId: human, submissionId: "user", userText: "human", ownerKind: "human" });
  store.saveWorkerReceipt(done, { status: "done", summary: "ready" }, "done");
  store.tasks.setUndeliveredCompletion(done, true);
  const active = fx.desk.spawnDelegatedTurn(live, "live", "secretary");
  clock.advanceByMs(30_000);
  expect(store.getWorkerSession(stale)).toMatchObject({
    workerState: "stalled",
    lastReceipt: { status: "stalled", blocker: "heartbeat_stalled" },
  });
  expect(store.listAttentionItems({ status: "open" })).toMatchObject([
    { workerSessionId: stale, type: "STALLED_OR_ERROR" },
  ]);
  for (const id of [done, stale])
    expect(store.mailbox.getParentNoticeMeta("secretary", `worker:${id}`)).not.toBeNull();
  expect(store.tasks.listUndeliveredCompleted()).toEqual([]);
  for (const id of [live, human]) expect(store.getWorkerSession(id)?.workerState).toBe("running");
  finish.release();
  await active;
});

it("records a real file edit and redacts credentials before writing trace JSON", async () => {
  const traceDir = createTurnTempDir();
  const key = "secret-model-credential",
    token = "turn-test";
  const fx = await createTurnProject(
    modelTransport(({ results }) =>
      results.length
        ? sseText(`Updated. ${key} ${token} Bearer tok_secret_12345678 sk-liveSecretKey123456`)
        : sseToolCall("write_project_file", { path: "hello.txt", content: "updated\n" }),
    ),
    {
      topicTitle: "Trace",
      capabilityPackIds: ["project_fs"],
      traceDir,
      env: { OPENAI_API_KEY: key },
    },
  );
  const { workspace: ws } = fx;
  const worker = await fx.createWorker({ topicId: fx.topicId, name: "TraceWorker" });
  await fx.sendAndWait(worker.id, "Update hello.txt");
  const recent = path.join(traceDir, "recent");
  const files = readdirSync(recent).filter((name) => name.endsWith(".trace.json"));
  expect(files).toHaveLength(1);
  const raw = readFileSync(path.join(recent, files[0] ?? ""), "utf8");
  for (const secret of [key, token, "tok_secret_12345678", "sk-liveSecretKey123456"])
    expect(raw).not.toContain(secret);
  expect(raw).toContain("[REDACTED]");
  const bundle = JSON.parse(raw);
  expect(bundle.meta).toMatchObject({ traceVersion: 1, threadId: worker.id });
  expect(bundle.recordedOutcome).toMatchObject({ status: "done", changedFiles: ["hello.txt"] });
  expect(bundle.llmFrames).toHaveLength(2);
  expect(bundle.llmFrames[0].systemPromptHash).toEqual(bundle.llmFrames[1].systemPromptHash);
  expect(readFileSync(path.join(ws, "hello.txt"), "utf8")).toBe("updated\n");
});

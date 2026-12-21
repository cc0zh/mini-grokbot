import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { type DeskActionOf, httpEndpoints } from "../../shared/http.js";
import type {
  WorkflowBlueprint,
  WorkflowEdge,
  WorkflowNode,
  WorkflowTaskNode,
  WorkflowVerifyGateNode,
  WorkflowVerifyGatePredicate,
} from "../../shared/workflow-protocol.js";
import {
  extractLastUserDecoded,
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  sseTools,
} from "../http/openai-stream-fixture.js";
import {
  captureDatabase,
  createTurnProject,
  createTurnService,
} from "../http/turn-service-fixture.js";
import { LiveHandleRegistry } from "../infra/live-handles.js";
import { dropSnapshotSubtreeOp } from "../session/session-snapshots.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import { createWorkflowRunner } from "./workflow-runner.js";
import { getWorkflowStore } from "./workflow-store.js";

const write = (path: string, content: string) => ({
  name: "write_project_file",
  args: { path, content },
});
const read = (path: string, snapshotId?: string) => ({
  name: "read_project_file",
  args: { path, snapshotId },
});
const run = (command: string) => ({ name: "run_project_script", args: { command } });
const inspect = (receipt_id: string) => ({ name: "inspect_receipt", args: { receipt_id } });
const task = (
  nodeId: string,
  agentType: WorkflowTaskNode["agentType"] = "worker",
  custom: Partial<WorkflowTaskNode> = {},
): WorkflowTaskNode => ({
  kind: "task",
  nodeId,
  title: nodeId,
  agentType,
  sandboxMode: agentType === "scout" ? "readonly_shared" : "cow_isolated",
  promptTemplate: `TASK_${nodeId}`,
  ...custom,
});
const gate = (nodeId: string, gate: WorkflowVerifyGatePredicate): WorkflowVerifyGateNode => ({
  kind: "verify_gate",
  nodeId,
  title: nodeId,
  gate,
  onFail: "escalate",
});
const files = (...paths: string[]): WorkflowVerifyGatePredicate => ({ kind: "files_exist", paths });
const script = (file: string): WorkflowVerifyGatePredicate => ({
  kind: "script_exit_zero",
  command: "node",
  args: [file],
});
const next = (fromNodeId: string, toNodeId: string): WorkflowEdge => ({
  kind: "next",
  edgeId: `edge_${fromNodeId}`,
  fromNodeId,
  toNodeId,
});
function linear(...nodes: [WorkflowNode, ...WorkflowNode[]]): WorkflowBlueprint {
  return {
    title: "单路工作流",
    entryNodeId: nodes[0].nodeId,
    autoPromoteOnVerify: false,
    nodes,
    edges: nodes.flatMap((n, i) => {
      const after = nodes[i + 1];
      return after ? [next(n.nodeId, after.nodeId)] : [];
    }),
  };
}

function put(root: string, file: string, content: string) {
  const dest = path.join(root, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, content);
}
async function project(
  reply: Parameters<typeof modelTransport>[0],
  options: Parameters<typeof createTurnProject>[1] = {},
) {
  const fx = await createTurnProject(modelTransport(reply), options);
  const { store, topicId, workspace: ws } = fx;
  const snapshots = getSnapshotStore(store),
    workflows = getWorkflowStore(store);
  const dispatch = async (input: Omit<DeskActionOf<"dispatch_workflow">, "action" | "topicId">) =>
    (await fx.perform("dispatch_workflow", { topicId, ...input })).workflowRun.id;
  const promote = (workflowRunId: string, branchKey = "main") =>
    fx.perform("promote_workflow_branch", { workflowRunId, branchKey });
  const settled = async (id: string, status: string) => {
    await fx.wait(() => {
      const run = workflows.getById(id);
      if (!run || run.status === "running") return false;
      return Object.values(run.nodeStates).every((node) => {
        if (!node.workerSessionId) return node.status !== "running";
        return store.getWorkerSession(node.workerSessionId)?.workerState !== "running";
      });
    });
    await nextImmediate();
    const summary = workflows.getSummaryById(id);
    if (!summary) throw new Error("Missing workflow");
    expect(summary.status, JSON.stringify(summary.nodeStates)).toBe(status);
    return summary;
  };
  const content = (file: string) => readFileSync(path.join(ws, file), "utf8");
  const exists = (file: string) => existsSync(path.join(ws, file));
  const rewind = async (checkpointId: string) => {
    expect((await fx.action({ action: "rewind_checkpoint", checkpointId })).status).toBe(200);
  };
  return {
    ...fx,
    ws,
    snapshots,
    workflows,
    dispatch,
    promote,
    settled,
    content,
    exists,
    rewind,
  };
}

it.for(["queued", "waiting", "secondMount", "closed", "rolledBack"])(
  "fences queued workflow calls when cancellation is %s",
  async (phase) => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    const fx = await project(
      async ({ secretary }) => {
        if (!secretary) {
          count++;
          await blocked;
        }
        return sseText("ok");
      },
      { env: { DESK_MAX_CONCURRENT_WORKFLOW_TURNS: "1" } },
    );
    const { store, workflows, snapshots, env, desk, events, dispatch, settled, perform } = fx;
    const first = await dispatch({ blueprint: linear(task("first", "scout")) });
    const second = await dispatch({ blueprint: linear(task("second", "scout")) });
    try {
      if (phase !== "queued") {
        await nextImmediate();
        expect(count).toBe(1);
      }
      if (phase === "closed") fx.close();
      else if (phase === "secondMount" || phase === "rolledBack") {
        // A second mount shares the SQLite transaction and the queue, even across rollback.
        const mounted = createWorkflowRunner({
          store,
          workflows,
          snapshots,
          env,
          liveHandles: new LiveHandleRegistry(),
          emitUpdate: events.emitUpdate,
          isClosed: desk.isClosed,
          drainMailbox: desk.drainMailbox,
          runGuarded: desk.runGuarded,
          spawnDelegatedTurn: desk.spawnDelegatedTurn,
        });
        const cancel = () => expect(mounted.cancel({ workflowRunId: second }).status).toBe(200);
        if (phase === "rolledBack")
          expect(() =>
            store.transaction(() => {
              cancel();
              throw new Error("rollback");
            }),
          ).toThrow("rollback");
        else cancel();
      } else await perform("cancel_workflow", { workflowRunId: second });
    } finally {
      release();
    }
    if (phase !== "closed") {
      await settled(first, "completed");
      await settled(second, phase === "rolledBack" ? "completed" : "cancelled");
    }
    await nextImmediate();
    expect(count).toBe(phase === "rolledBack" ? 2 : 1);
  },
);

it("does not broadcast workflow_updated when a workflow transition or cancellation transaction rolls back", async () => {
  const fx = await project(() => sseText("ok"));
  const { store, workflows, snapshots, env, desk, events, topicId, wait } = fx;
  let resolveFirstSpawn!: (workerId: string) => void;
  const firstSpawned = new Promise<string>((resolve) => {
    resolveFirstSpawn = resolve;
  });
  let spawnedFirst = false;
  const mounted = createWorkflowRunner({
    store,
    workflows,
    snapshots,
    env,
    liveHandles: new LiveHandleRegistry(),
    emitUpdate: events.emitUpdate,
    isClosed: desk.isClosed,
    drainMailbox: desk.drainMailbox,
    runGuarded: desk.runGuarded,
    spawnDelegatedTurn: async (workerId) => {
      if (!spawnedFirst) {
        spawnedFirst = true;
        resolveFirstSpawn(workerId);
      }
    },
  });

  const dispatched1 = mounted.dispatch({
    topicId,
    blueprint: linear(task("step", "scout")),
  });
  expect(dispatched1.status).toBe(200);
  if (dispatched1.status !== 200) return;
  const run1Id = dispatched1.data.workflowRun.id;

  const workerId = await firstSpawned;
  expect(workflows.getById(run1Id)?.nodeStates.step?.workerSessionId).toBe(workerId);
  await nextImmediate();

  let workflowUpdatedCount = 0;
  const unsub = events.subscribe(({ event, data }) => {
    if (event === "desk.updated" && data.reason === "workflow_updated") {
      workflowUpdatedCount += 1;
    }
  });
  try {
    // 1. Transition transaction rollback inside advanceRun must leave DB unchanged and emit 0 workflow_updated events
    store.executor.db.exec(`
      CREATE TEMP TRIGGER fail_wf_transition_update
      BEFORE UPDATE ON workflow_runs
      BEGIN
        SELECT RAISE(ABORT, 'injected_workflow_transition_rollback');
      END;
    `);
    await expect(mounted.handleWorkerTurnSettled(workerId, "completed")).rejects.toThrow(
      "injected_workflow_transition_rollback",
    );
    expect(workflows.getById(run1Id)?.status).toBe("running");
    expect(workflows.getById(run1Id)?.nodeStates.step?.status).toBe("running");
    expect(workflowUpdatedCount).toBe(0);

    // Positive control: once the trigger is removed, committing the transition persists and broadcasts workflow_updated
    store.executor.db.exec("DROP TRIGGER fail_wf_transition_update;");
    await mounted.handleWorkerTurnSettled(workerId, "completed");
    expect(workflows.getById(run1Id)?.status).toBe("completed");
    expect(workflows.getById(run1Id)?.nodeStates.step?.status).toBe("passed");
    expect(workflowUpdatedCount).toBeGreaterThan(0);

    // 2. Outer transaction rollback around cancel must not commit or broadcast workflow_updated
    const dispatched2 = mounted.dispatch({
      topicId,
      blueprint: linear(task("step2", "scout")),
    });
    expect(dispatched2.status).toBe(200);
    if (dispatched2.status !== 200) return;
    const run2Id = dispatched2.data.workflowRun.id;
    await wait(() => Boolean(workflows.getById(run2Id)?.nodeStates.step2?.workerSessionId));
    await nextImmediate();

    workflowUpdatedCount = 0;
    expect(() =>
      store.transaction(() => {
        expect(mounted.cancel({ workflowRunId: run2Id }).status).toBe(200);
        throw new Error("abort_cancel_workflow_tx");
      }),
    ).toThrow("abort_cancel_workflow_tx");
    expect(workflows.getById(run2Id)?.status).toBe("running");
    expect(workflows.getById(run2Id)?.stoppedByUser).toBe(false);
    expect(workflowUpdatedCount).toBe(0);

    // Positive control: committed cancel persists and broadcasts workflow_updated
    expect(mounted.cancel({ workflowRunId: run2Id }).status).toBe(200);
    expect(workflows.getById(run2Id)?.status).toBe("cancelled");
    expect(workflows.getById(run2Id)?.stoppedByUser).toBe(true);
    expect(workflowUpdatedCount).toBe(1);
  } finally {
    unsub();
    mounted.close();
  }
});

it.concurrent("seeds parallel branches from a scout, limits receipt access and promotes only the chosen branch", async () => {
  const requests: Array<{ user: string; system: string; tools: string }> = [];
  const inspected: unknown[] = [];
  let foreign = "",
    situation = "",
    listed: unknown;
  const {
    desk,
    root,
    ws,
    store,
    workflows,
    topicId,
    createWorker,
    sendAndWait,
    wait,
    cards,
    content,
    exists,
    snapshots,
    promote,
  } = await project(({ body, secretary, messages, results, user: raw }) => {
    const user = extractLastUserDecoded(messages);
    if (secretary) {
      if (user.includes("START_ARENA") && !results.length)
        return sseToolCall("dispatch_workflow", {
          topicId,
          presetId: "arena-compare",
          title: "双方案赛马验证",
          prompt: "QUOTA_ARENA",
          verifyCommand: "node verify.mjs",
          branches: ["方案Alpha", "方案Beta"],
        });
      if (user.includes("INSPECT_TOPICS")) {
        situation = raw;
        if (!results.length) return sseToolCall("list_topics", {});
        listed = JSON.parse(readWireMsgText(results[0]));
      }
      return sseText("已核对工作流。");
    }
    if (!results.length)
      requests.push({
        user,
        system: readWireMsgText(messages.find((m) => m.role === "system")),
        tools: JSON.stringify(body.tools),
      });
    if (user.includes("REFERENCE"))
      return results.length ? sseText("已读取。") : sseTools([read("ref.mjs")]);
    if (user.includes("只读审阅当前工作区"))
      return results.length
        ? sseText("已完成配额接口与策略常量探查。")
        : sseTools([
            read("src/quota.mjs"),
            { name: "grep_project_files", args: { pattern: "POLICY_MARKER" } },
          ]);
    const alpha = user.includes("方案Alpha");
    const receipt = /#r_[a-zA-Z0-9_]+/.exec(user)?.[0] ?? "";
    if (!results.length)
      return sseTools(alpha ? [inspect(receipt)] : [inspect(receipt), inspect(foreign)]);
    if (results.length === (alpha ? 1 : 2)) {
      inspected[alpha ? 0 : 1] = JSON.parse(readWireMsgText(results[0]));
      if (!alpha) inspected[2] = JSON.parse(readWireMsgText(results[1]));
      return sseTools([
        write("src/quota.mjs", `export const quota = ${alpha ? 101 : 202};\n`),
        write(alpha ? "alpha.txt" : "beta.txt", "winner\n"),
        run("node verify.mjs"),
      ]);
    }
    return sseText("已完成实现并通过验证。");
  });
  const outside = path.join(root, "other");
  put(outside, "ref.mjs", "export const outside=1;");
  const other = desk.createTopic({
    title: "Other",
    workspacePath: outside,
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
  });
  const { id: ref } = await createWorker({ topicId: other.id, name: "工作区同事" });
  await sendAndWait(ref, "REFERENCE");
  foreign = store.receipts.listReplayReceipts(ref)[0]?.receiptId ?? "";
  expect(foreign).toBeTruthy();
  const initial = "export const quota = 0; // QUOTA_ANCHOR_V1\n";
  put(ws, "src/quota.mjs", initial);
  put(ws, "src/policy.mjs", "export const POLICY_MARKER = 'policy_grep_slice_v1';\n");
  put(
    ws,
    "verify.mjs",
    'import {quota} from "./src/quota.mjs"; if(![101,202].includes(quota))process.exit(1);',
  );
  await sendAndWait("secretary", "START_ARENA");
  await wait(
    () =>
      workflows.listByTopic(topicId)[0]?.status === "waiting_human" &&
      !store.getActiveRunId("secretary"),
  );
  const arena = workflows.getSummaryById(workflows.listByTopic(topicId)[0]?.id ?? "");
  if (!arena) throw new Error("Missing arena");
  expect(arena.branches.map((b) => b.verifyStatus)).toEqual(["passed", "passed"]);
  const branches = requests.filter(
    (r) => r.user.includes("方案Alpha") || r.user.includes("方案Beta"),
  );
  expect(branches).toHaveLength(2);
  for (const request of branches) {
    for (const part of [
      '<upstream-node id="prepare"',
      'role="scout"',
      "已完成配额接口与策略常量探查。",
      "<inherited-file-reads",
      'path="src/quota.mjs"',
      "QUOTA_ANCHOR_V1",
      'path="src/policy.mjs"',
      "policy_grep_slice_v1",
    ])
      expect(request.user).toContain(part);
    expect(request.system).toBe(requests[0]?.system);
    expect(request.tools).toBe(branches[0]?.tools);
  }
  expect(inspected).toMatchObject([
    { ok: true, content: expect.stringContaining("quota") },
    { ok: true },
    { ok: false, code: "forbidden" },
  ]);
  await sendAndWait("secretary", "INSPECT_TOPICS");
  for (const part of [
    'coworkers="0/5"',
    `<workflow id="${arena.id}"`,
    'preset="arena-compare"',
    'status="waiting_human"',
    'stoppedByUser="false"',
  ])
    expect(situation).toContain(part);
  expect(listed).toContainEqual(
    expect.objectContaining({
      id: topicId,
      activeCoworkerCount: 0,
      maxActiveCoworkers: 5,
      workflows: expect.arrayContaining([
        expect.objectContaining({ workflowRunId: arena.id, status: "waiting_human" }),
      ]),
    }),
  );
  expect(
    store
      .listMessages(arena.nodeStates.prepare?.workerSessionId ?? "")
      .find((m) => m.author === "user")?.senderKind,
  ).toBe("workflow");
  expect(cards()).toMatchObject([
    { type: "NEED_DECISION", payload: { workflowRunId: arena.id, joinNodeId: "join_arena" } },
  ]);
  expect(content("src/quota.mjs")).toBe(initial);
  for (const name of ["alpha.txt", "beta.txt"]) expect(exists(name)).toBe(false);
  const dirs = snapshots
    .listByTopic(topicId, { workflowRunId: arena.id })
    .flatMap((s) => (s.sandboxRelDir ? [s.sandboxRelDir] : []));
  expect(dirs).toHaveLength(2);
  expect(dirs.every((d) => existsSync(d))).toBe(true);
  expect(await promote(arena.id, "branch_1")).toMatchObject({
    workflowRun: { status: "completed" },
    checkpointId: expect.any(String),
  });
  expect(content("src/quota.mjs")).toContain("101");
  expect(content("alpha.txt")).toBe("winner\n");
  expect(exists("beta.txt")).toBe(false);
  expect(dirs.some((d) => existsSync(d))).toBe(false);
  expect(cards()).toHaveLength(0);
});

it.concurrent("reuses the critic thread without duplicating its own handoff and fails closed on missing verdicts", async () => {
  const bounces: string[] = [],
    reviews: string[] = [];
  let tools = new Set<string | undefined>(),
    history = 0;
  const { ws, workflows, store, content, exists, dispatch, settled, promote } = await project(
    ({ messages, body, results, secretary }) => {
      const user = extractLastUserDecoded(messages);
      if (secretary || results.length) return sseText("已完成。");
      if (user.includes("先编写覆盖目标需求"))
        return sseTools([
          write("src/hijack.mjs", "illegal"),
          write("tests/calc.spec.txt", "compute() must return 77\n"),
        ]);
      if (user.includes("根据已建立的测试")) {
        if (user.includes("[门禁/复核打回反馈")) {
          bounces.push(user);
          return sseTools([
            write("src/calc.mjs", "export const compute = () => 77;\n"),
            run("node verify.mjs"),
          ]);
        }
        return sseTools([write("src/calc.mjs", "export const compute = () => 13;\n")]);
      }
      reviews.push(user);
      tools = new Set(body.tools?.map((t) => t.function?.name ?? t.name));
      history = messages.length;
      return sseText(reviews.length === 1 ? "遗漏结构化裁决" : "复核通过。<verdict>PASS</verdict>");
    },
  );
  const initial = "export const compute = () => 0;\n";
  put(ws, "src/calc.mjs", initial);
  put(
    ws,
    "verify.mjs",
    'import {compute} from "./src/calc.mjs";if(compute()!==77){console.error("EXPECTED_77_GOT_"+compute());process.exit(1)}',
  );
  const id = await dispatch({
    presetId: "tdd-critic-loop",
    title: "TDD 挑刺闭环",
    prompt: "实现 compute() 返回 77",
    verifyCommand: "node verify.mjs",
    maxBounces: 2,
  });
  await settled(id, "waiting_human");
  const state = workflows.getById(id);
  if (!state) throw new Error("Missing TDD workflow");
  expect(state.edgeBounces).toMatchObject({ edge_verify_bounce: 1, edge_review_bounce: 1 });
  expect(bounces).toHaveLength(2);
  expect(bounces[0]).toContain("EXPECTED_77_GOT_13");
  expect(reviews).toHaveLength(2);
  expect(reviews[0]).toContain('<upstream-node id="implement"');
  expect(reviews[0]).not.toContain('<upstream-node id="write_tests"');
  const inputs = store
    .listMessages(state.nodeStates.implement?.workerSessionId ?? "")
    .filter((m) => m.author === "user");
  expect(inputs).toHaveLength(3);
  expect(inputs.every((m) => m.senderKind === "workflow")).toBe(true);
  expect(state.slotThreads.critic).toBeTruthy();
  for (const node of ["write_tests", "critic_review"])
    expect(state.nodeStates[node]?.workerSessionId).toBe(state.slotThreads.critic);
  expect(tools.has("read_project_file")).toBe(true);
  for (const name of ["write_project_file", "edit_project_file", "run_project_script"])
    expect(tools.has(name)).toBe(false);
  expect(history).toBeGreaterThanOrEqual(3);
  expect(content("src/calc.mjs")).toBe(initial);
  await promote(id);
  expect(content("src/calc.mjs")).toContain("77");
  expect(exists("src/hijack.mjs")).toBe(false);
  expect(content("tests/calc.spec.txt")).toBe("compute() must return 77\n");
});

it.concurrent("passes a new tester file and its receipt through a gate to a separate implementation session", async () => {
  const spec =
    'import assert from "node:assert/strict";\nimport {balance} from "../src/ledger.mjs";\nassert.equal(balance([15,-5,32]),42);\n';
  let handoff = "",
    receipt: unknown;
  const { ws, dispatch, settled, content } = await project(({ messages, results, secretary }) => {
    const user = extractLastUserDecoded(messages);
    if (secretary) return sseText("ok");
    if (user.includes("TASK_write_spec"))
      return results.length
        ? sseText("已新增账本结算验收测试。")
        : sseTools([write("tests/ledger.test.mjs", spec)]);
    if (!results.length) {
      handoff = user;
      return sseTools([inspect(/#(r_[a-zA-Z0-9_]+)/.exec(user)?.[1] ?? "")]);
    }
    if (results.length === 1) {
      receipt = JSON.parse(readWireMsgText(results[0]));
      return sseTools([
        write("src/ledger.mjs", "export const balance = xs => xs.reduce((a,b)=>a+b,0);\n"),
        run("node tests/ledger.test.mjs"),
      ]);
    }
    return sseText("账本求和实现已通过测试。");
  });
  put(ws, "src/ledger.mjs", "export const balance = () => 0;\n");
  const blueprint = linear(
    task("write_spec", "tester"),
    gate("check_spec", files("tests/ledger.test.mjs")),
    task("impl"),
    gate("verify", script("tests/ledger.test.mjs")),
  );
  const id = await dispatch({ blueprint: { ...blueprint, autoPromoteOnVerify: true } });
  await settled(id, "completed");
  expect(receipt).toMatchObject({
    ok: true,
    content: expect.stringContaining("tests/ledger.test.mjs"),
  });
  for (const part of [
    '<upstream-node id="write_spec"',
    'role="tester"',
    "已新增账本结算验收测试。",
    "变更文件：tests/ledger.test.mjs",
    "<inherited-file-reads",
    'path="tests/ledger.test.mjs"',
    "balance([15,-5,32]),42",
  ])
    expect(handoff).toContain(part);
  expect(content("tests/ledger.test.mjs")).toBe(spec);
});

it.concurrent("resolves scheduled YAML and isolates per-node global skills", async () => {
  const prompts: string[] = [];
  const { root, ws, topicId, dispatch, settled, post, workflows } = await project(
    ({ messages, secretary }) => {
      if (!secretary) prompts.push(messages.map(readWireMsgText).join("\n"));
      return sseText("只读检查完成。");
    },
  );
  const yaml = (title: string) =>
    [
      `title: "${title}"`,
      "entryNodeId: inspect",
      "nodes:",
      "  - kind: task",
      "    nodeId: inspect",
      "    title: 只读巡检",
      "    agentType: scout",
      "    sandboxMode: readonly_shared",
      `    promptTemplate: "${title}"`,
      "edges: []",
    ].join("\n");
  put(root, "workflows/global-env-preset.yaml", yaml("Env Global Preset"));
  put(ws, ".grokbot/workflows/nightly-audit.yaml", yaml("夜间巡检 {{target}}"));
  for (const name of ["global-dag-a", "global-noise", "repo-only"]) {
    const dir = name === "repo-only" ? path.join(ws, ".agents") : root;
    put(
      dir,
      `skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: ${name} skill\n---\nSkill body\n`,
    );
  }
  const globalId = await dispatch({ presetId: "global-env-preset" });
  expect(await settled(globalId, "completed")).toMatchObject({
    presetSource: "global",
    title: "Env Global Preset",
  });
  const ep = httpEndpoints.deskMutateSchedule;
  const created = await post(ep.path, {
    action: "create",
    topicId,
    kind: "once",
    runAt: new Date().toISOString(),
    workflowPresetId: "nightly-audit",
    workflowArgs: { target: "auth-gateway" },
  });
  expect(created.status).toBe(201);
  const { id: scheduleId } = ep.actions.create.responseSchema.parse(await created.json());
  const tick = await post(ep.path, { action: "run", scheduleId });
  expect(await tick.json()).toMatchObject({ executed: true });
  const scheduled = workflows.listByTopic(topicId).find((w) => w.scheduleId === scheduleId);
  if (!scheduled) throw new Error("Missing scheduled workflow");
  expect(await settled(scheduled.id, "completed")).toMatchObject({
    triggerSource: "schedule",
    presetSource: "project",
    title: "夜间巡检 auth-gateway",
  });
  expect(prompts.at(-1)).toContain("夜间巡检 auth-gateway");

  const id = await dispatch({
    blueprint: linear(
      task("node_a", "scout", { skills: ["global-dag-a"] }),
      task("node_b", "scout"),
    ),
  });
  await settled(id, "completed");
  const [first, second] = prompts.slice(-2);
  for (const prompt of [first, second]) {
    expect(prompt).toContain('name="repo-only"');
    expect(prompt).not.toContain('name="global-noise"');
  }
  expect(first).toContain('name="global-dag-a"');
  expect(second).not.toContain('name="global-dag-a"');
});

it.concurrent("commits verified single paths to a checkpoint and retains unverified drafts for manual promotion", async () => {
  const { dispatch, settled, promote, content, exists } = await project(
    ({ messages, results, secretary }) => {
      if (secretary || results.length) return sseText("完成。");
      if (extractLastUserDecoded(messages).includes("TASK_draft"))
        return sseTools([write("src/draft.mjs", "export const draft = true;\n")]);
      return sseTools([
        write("src/feature.mjs", "export const migrated = () => 42;\n"),
        write(
          "test/feature.test.mjs",
          'import {migrated} from "../src/feature.mjs"; if(migrated()!==42) process.exit(1);\n',
        ),
      ]);
    },
  );
  const verified = await dispatch({
    blueprint: linear(
      task("impl", "general", { writeScope: ["src/", "test"] }),
      gate("verify", script("test/feature.test.mjs")),
    ),
  });
  expect((await settled(verified, "completed")).mergedCheckpointId).toBeTruthy();
  expect(content("src/feature.mjs")).toContain("migrated");
  const draft = await dispatch({
    blueprint: linear(task("draft", "general", { writeScope: ["src"] })),
  });
  await settled(draft, "waiting_human");
  expect(exists("src/draft.mjs")).toBe(false);
  await promote(draft);
  expect(content("src/draft.mjs")).toContain("draft = true");
});

function forkJoin(
  a: WorkflowVerifyGatePredicate,
  b: WorkflowVerifyGatePredicate,
  combined?: WorkflowVerifyGatePredicate,
): WorkflowBlueprint {
  const nodes: WorkflowNode[] = [
    task("entry", "scout"),
    task("impl_a", "general"),
    gate("verify_a", a),
    task("impl_b", "general"),
    gate("verify_b", b),
    {
      kind: "join",
      nodeId: "join_all",
      title: "合流",
      joinMode: "auto_disjoint_merge",
      waitPolicy: "all_settled",
    },
  ];
  const edges: WorkflowEdge[] = [
    {
      kind: "fork",
      edgeId: "fork",
      fromNodeId: "entry",
      branches: [
        { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
        { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
      ],
    },
    next("impl_a", "verify_a"),
    next("verify_a", "join_all"),
    next("impl_b", "verify_b"),
    next("verify_b", "join_all"),
  ];
  if (combined) {
    nodes.push(gate("verify_merged", combined));
    edges.push(next("join_all", "verify_merged"));
  }
  return { title: "分支集成验证", entryNodeId: "entry", nodes, edges, autoPromoteOnVerify: false };
}

it.concurrent.for(["integration", "grep", "cross-read", "partial"])(
  "verifies merge behavior for %s",
  async (mode) => {
    const integration = mode === "integration",
      cross = mode === "cross-read",
      partial = mode === "partial";
    const { ws, dispatch, settled, cards, content, exists } = await project(
      ({ messages, secretary, results }) => {
        const user = extractLastUserDecoded(messages);
        if (secretary || results.length || user.includes("TASK_entry")) return sseText("完成。");
        const a = user.includes("TASK_impl_a");
        const name = a ? "a" : "b";
        const dest = partial && !a ? "broken" : name;
        const value = integration ? 2 : cross ? (a ? 30 : 40) : a ? 10 : 20;
        const change = write(`src/${dest}.mjs`, `export const value = ${value};\n`);
        if (integration) return sseTools([change, run(`node verify-${name}.mjs`)]);
        if (cross) return sseTools([read(a ? "src/b.mjs" : "src/a.mjs"), change]);
        if (mode === "grep" && !a)
          return sseTools([
            { name: "grep_project_files", args: { pattern: "SHARED_GREP_ANCHOR" } },
            change,
          ]);
        return sseTools([change]);
      },
    );
    const initial = "export const value = 1; // SHARED_GREP_ANCHOR\n";
    for (const name of ["a", "b"]) {
      if (!partial) put(ws, `src/${name}.mjs`, initial);
      if (integration)
        put(
          ws,
          `verify-${name}.mjs`,
          `import {value} from "./src/${name}.mjs"; if(value!==2) process.exit(1);`,
        );
    }
    if (integration || cross)
      put(
        ws,
        "verify.mjs",
        'import {value as a} from "./src/a.mjs";import {value as b} from "./src/b.mjs";if(a+b!==' +
          (cross ? 70 : 3) +
          '){console.error("INTEGRATION_CONFLICT_SUM_"+(a+b));process.exit(1)}',
      );
    const branch = (name: string) =>
      integration ? script(`verify-${name}.mjs`) : files(`src/${name}.mjs`);
    const blueprint = forkJoin(
      branch("a"),
      branch("b"),
      integration || cross ? script("verify.mjs") : undefined,
    );
    const id = await dispatch({ blueprint: { ...blueprint, autoPromoteOnVerify: cross } });
    const result = await settled(
      id,
      integration ? "failed" : partial ? "waiting_human" : "completed",
    );
    if (integration) {
      expect(result.nodeStates).toMatchObject({
        "branch_a:verify_a": { status: "passed" },
        "branch_b:verify_b": { status: "passed" },
        join_all: { status: "passed" },
        verify_merged: {
          status: "failed",
          errorMessage: expect.stringContaining("INTEGRATION_CONFLICT_SUM_4"),
        },
      });
      for (const file of ["src/a.mjs", "src/b.mjs"]) expect(content(file)).toBe(initial);
    } else if (partial) {
      expect(result.mergedCheckpointId).toBeNull();
      for (const file of ["src/a.mjs", "src/broken.mjs"]) expect(exists(file)).toBe(false);
      expect(cards()).toMatchObject([
        {
          type: "NEED_DECISION",
          payload: {
            workflowRunId: id,
            candidateBranchCount: 2,
            options: expect.arrayContaining(["branch_a", "branch_b"]),
            summary: expect.stringContaining("1/2 branch(es) verified"),
          },
        },
      ]);
    } else {
      expect(result.mergedCheckpointId).toBeTruthy();
      expect(content("src/a.mjs")).toContain(cross ? "30" : "10");
      expect(content("src/b.mjs")).toContain(cross ? "40" : "20");
    }
  },
);

const shadow = {
  presetId: "shadow-self-heal",
  title: "影子修复",
  verifyCommand: "node verify-heal.mjs",
};
it.concurrent("drops failed shadow fixes quietly and brings verified fixes to human review", async () => {
  const { ws, topicId, dispatch, settled, snapshots, cards, content } = await project(
    ({ secretary, messages, results }) => {
      if (secretary || results.length) return sseText("完成修复。");
      const pass = extractLastUserDecoded(messages).includes("HEAL_PASS");
      const change = write("src/target.mjs", `export const ok = ${pass}; // attempted\n`);
      return sseTools(pass ? [change, run(shadow.verifyCommand)] : [change]);
    },
  );
  const initial = "export const ok = false;\n";
  put(ws, "src/target.mjs", initial);
  put(ws, "verify-heal.mjs", 'import {ok} from "./src/target.mjs"; if(!ok)process.exit(1);');
  const failed = await dispatch({ ...shadow, prompt: "HEAL_FAIL" });
  await settled(failed, "dropped");
  expect(cards()).toEqual([]);
  expect(content("src/target.mjs")).toBe(initial);
  for (const s of snapshots.listByTopic(topicId, { workflowRunId: failed })) {
    if (s.sandboxRelDir) expect(existsSync(s.sandboxRelDir)).toBe(false);
  }
  const success = await dispatch({ ...shadow, prompt: "HEAL_PASS" });
  await settled(success, "waiting_human");
  expect(cards()).toMatchObject([
    { type: "READY_FOR_REVIEW", payload: { workflowRunId: success } },
  ]);
  expect(content("src/target.mjs")).toBe(initial);
});

it.concurrent("resumes only the failed step with the prior sandbox before automatic promotion", async () => {
  let first = 0,
    second = 0,
    readBack = "";
  const { dispatch, settled, perform, content, exists, action, topicId } = await project(
    ({ messages, results, secretary }) => {
      if (secretary) return sseText("ok");
      if (extractLastUserDecoded(messages).includes("TASK_step1")) {
        if (results.length) return sseText("首步完成。");
        first++;
        return sseTools([write("src/step1.txt", "STEP1_SAVED\n")]);
      }
      if (!results.length) {
        if (++second === 1)
          return Response.json(
            { error: { message: "STEP2_CRASH" } },
            { status: 500, headers: { "x-should-retry": "false" } },
          );
        return sseTools([read("src/step1.txt"), write("src/step2.txt", "STEP2_RESUMED\n")]);
      }
      readBack = readWireMsgText(results[0]);
      return sseText("续跑成功。");
    },
  );
  const blueprint = linear(task("step1"), task("step2"), gate("verify", files("src/step2.txt")));
  const invalid = await action({
    action: "dispatch_workflow",
    topicId,
    blueprint: { ...blueprint, entryNodeId: "missing" },
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: { code: "invalid_request" } });
  const id = await dispatch({ blueprint: { ...blueprint, autoPromoteOnVerify: true } });
  await settled(id, "failed");
  expect([first, second]).toEqual([1, 1]);
  expect(exists("src/step1.txt")).toBe(false);
  await perform("resume_workflow", { workflowRunId: id });
  await settled(id, "completed");
  expect([first, second]).toEqual([1, 2]);
  expect(readBack).toContain("STEP1_SAVED");
  expect(content("src/step1.txt")).toBe("STEP1_SAVED\n");
  expect(content("src/step2.txt")).toBe("STEP2_RESUMED\n");
  const repeated = await action({ action: "resume_workflow", workflowRunId: id });
  expect(repeated.status).toBe(409);
  expect(await repeated.json()).toEqual({ error: { code: "workflow_not_failed" } });
});

it.concurrent.for(["cancel", "restart"])(
  "cleans up an in-flight shadow sandbox on %s",
  async (mode) => {
    let reached!: () => void;
    const pending = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const recovery = captureDatabase();
    const fx = await project(
      ({ request, secretary }) => {
        if (secretary) return sseText("ok");
        reached();
        const { signal } = request;
        signal.throwIfAborted();
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
      mode === "restart" ? { onSeedDatabase: recovery.record } : {},
    );
    const { topicId, dispatch, snapshots, perform, env, workflows } = fx;
    const id = await dispatch({ ...shadow, prompt: "等待处理" });
    await pending;
    const sandbox = snapshots
      .listByTopic(topicId, { workflowRunId: id })
      .find((s) => s.sandboxRelDir)?.sandboxRelDir;
    if (!sandbox) throw new Error("Missing sandbox");
    expect(existsSync(sandbox)).toBe(true);
    expect(workflows.getById(id)?.status).toBe("running");
    if (mode === "cancel") {
      const cancelled = await perform("cancel_workflow", { workflowRunId: id });
      expect(cancelled.workflowRun).toMatchObject({ status: "cancelled", stoppedByUser: true });
    } else {
      // Capture the committed database state before shutdown, including the unfinished run.
      const restore = recovery.checkpoint();
      fx.close();
      const restarted = createTurnService(
        modelTransport(() => sseText("ok")),
        {
          env,
          onSeedDatabase: (db) => {
            restore(db);
            expect(getWorkflowStore(db).getById(id)?.status).toBe("running");
          },
        },
      );
      expect(getWorkflowStore(restarted.store).getById(id)).toMatchObject({
        status: "failed",
        nodeStates: { shadow_fix: { status: "failed", errorMessage: "service_restarted" } },
      });
      expect(
        getSnapshotStore(restarted.store)
          .listByTopic(topicId, { workflowRunId: id })
          .filter((s) => s.status === "active"),
      ).toEqual([]);
    }
    expect(existsSync(sandbox)).toBe(false);
  },
);

const compare = {
  presetId: "arena-compare",
  title: "并行候选",
  prompt: "写简历",
  verifyCommand: "node -e 0",
  branches: ["方案A", "方案B"],
};
function candidates() {
  return project(
    ({ messages, results, secretary }) => {
      const user = extractLastUserDecoded(messages);
      if (secretary || results.length || user.includes("只读审阅当前工作区"))
        return sseText("完成。");
      if (user.includes("MAIN_"))
        return sseTools([write("resume.md", user.includes("MAIN_V1") ? "first\n" : "second\n")]);
      if (user.includes("方案A")) return sseTools([write("resume.md", "branch-1\n")]);
      return sseTools([
        write("resume.md", "branch-2-winner\n"),
        write("highlights.md", "extra-impl_branch_2\n"),
      ]);
    },
    { files: { "resume.md": "line-0\n" } },
  );
}

it.concurrent("keeps live candidates across a mainline rewind and retires a waiting workflow when all are dropped", async () => {
  const {
    ws,
    topicId,
    desk,
    store,
    snapshots,
    workflows,
    cards,
    sendAndWait,
    coworker,
    dispatch,
    settled,
    rewind,
    exists,
    content,
  } = await candidates();
  const worker = await coworker();
  for (const text of ["MAIN_V1", "MAIN_V2"]) await sendAndWait(worker, text);
  const cps = desk.listCheckpoints(topicId);
  if (cps.status !== 200) throw new Error("Missing checkpoints");
  const [second, first] = cps.data.checkpoints;
  if (!first || !second) throw new Error("Missing mainline history");
  const id = await dispatch(compare);
  const { branches } = await settled(id, "waiting_human");
  expect(branches).toHaveLength(2);
  put(ws, "fusion.md", "# Bad fusion\n");
  await rewind(second.id);
  expect(exists("fusion.md")).toBe(false);
  expect(content("resume.md")).toBe("second\n");
  expect(workflows.getSummaryById(id)?.status).toBe("waiting_human");
  const decisions = () =>
    cards().filter((c) => "workflowRunId" in c.payload && c.payload.workflowRunId === id);
  expect(decisions()).toHaveLength(1);
  for (const branch of branches) {
    const dir = snapshots.getById(branch.snapshotId)?.sandboxRelDir;
    expect(dir && existsSync(dir)).toBe(true);
    dropSnapshotSubtreeOp({ store, snapshots }, branch.snapshotId);
  }
  await rewind(first.id);
  expect(content("resume.md")).toBe("first\n");
  expect(workflows.getSummaryById(id)?.status).toBe("cancelled");
  expect(decisions()).toEqual([]);
});

it.concurrent("rejects dropped and drifted snapshots, then restores a human promotion from its backup", async () => {
  const {
    ws,
    store,
    dispatch,
    settled,
    action,
    snapshots,
    workflows,
    promote,
    rewind,
    exists,
    content,
  } = await candidates();
  const id = await dispatch(compare);
  const { branches } = await settled(id, "waiting_human");
  const dropped = branches.find((b) => b.branchKey === "branch_1");
  if (!dropped) throw new Error("Missing first branch");
  expect(
    exists(`.desk/blobs/${createHash("sha256").update("branch-2-winner\n").digest("hex")}`),
  ).toBe(true);
  dropSnapshotSubtreeOp({ store, snapshots }, dropped.snapshotId);
  put(ws, "resume.md", "main-drifted-edit\n");
  put(ws, "unrelated-notes.md", "keep-me\n");
  const strict = (branchKey: string) =>
    action({
      action: "promote_workflow_branch",
      workflowRunId: id,
      branchKey,
      strategy: "strict_patch",
    });
  expect((await strict("branch_1")).status).toBe(409);
  expect(
    snapshots.getById(dropped.snapshotId)?.writeSet.some((w) => w.path === "unrelated-notes.md"),
  ).toBe(false);
  expect(
    workflows.getSummaryById(id)?.branches.find((b) => b.branchKey === "branch_1")?.verifyStatus,
  ).toBe("failed");
  const conflict = await strict("branch_2");
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: "workflow_conflict" } });
  const { backupCheckpointId } = await promote(id, "branch_2");
  if (!backupCheckpointId) throw new Error("Missing backup");
  expect(content("resume.md")).toBe("branch-2-winner\n");
  expect(content("highlights.md")).toBe("extra-impl_branch_2\n");
  expect(content("unrelated-notes.md")).toBe("keep-me\n");
  await rewind(backupCheckpointId);
  expect(content("resume.md")).toBe("main-drifted-edit\n");
  expect(exists("highlights.md")).toBe(false);
  expect(content("unrelated-notes.md")).toBe("keep-me\n");
});

it.concurrent("reads another branch without corrupting mainline freshness, then derives and promotes two generations of changes", async () => {
  let snapshotId = "",
    situation = "";
  const cross: unknown[] = [],
    inherited: string[] = [];
  const {
    ws,
    topicId,
    desk,
    workflows,
    snapshots,
    dispatch,
    settled,
    promote,
    sendAndWait,
    coworker,
    content,
    exists,
    cards,
  } = await project(({ messages, results, secretary, user: raw }) => {
    const user = extractLastUserDecoded(messages);
    if (secretary) {
      if (user.includes("INSPECT_CANDIDATE")) situation = raw;
      return sseText("收到。");
    }
    if (user.includes("FUSE_MAIN")) {
      if (!results.length) return sseTools([read("doc.md")]);
      if (results.length === 1) {
        cross.push(JSON.parse(readWireMsgText(results[0])));
        return sseTools([
          { name: "list_project_files", args: { snapshotId } },
          read("b-only.md", snapshotId),
          read("doc.md", snapshotId),
        ]);
      }
      if (results.length === 4)
        return sseToolCall("edit_project_file", {
          path: "doc.md",
          oldText: "base-v0",
          newText: "base-v0-checked",
        });
      if (results.length === 5) {
        cross.push(...results.slice(1).map((r) => JSON.parse(readWireMsgText(r))));
        return sseTools([write("doc.md", "base-v0\n")]);
      }
      return sseText("审阅完成。");
    }
    if (user.includes("只读审阅当前工作区")) return sseText("契约确认。");
    if (user.includes("GEN2_DERIVE")) {
      if (!results.length) return sseTools([read("doc.md"), read("b-only.md")]);
      if (results.length === 2) {
        inherited.push(results.map(readWireMsgText).join("\n"));
        return sseTools(
          user.includes("B1子方案")
            ? [write("doc.md", "gen2-B1\n")]
            : [write("doc.md", "gen2-B2-final\n"), write("b2-extra.md", "added-in-B2\n")],
        );
      }
    } else if (!results.length) {
      return sseTools(
        user.includes("方案A")
          ? [write("doc.md", "gen1-A\n")]
          : [write("doc.md", "gen1-B\n"), write("b-only.md", "created-in-B\n")],
      );
    }
    return sseText("处理完成。");
  });
  put(ws, "doc.md", "base-v0\n");
  const first = await dispatch({ ...compare, prompt: "GEN1" });
  const branch = (await settled(first, "waiting_human")).branches.find(
    (b) => b.branchKey === "branch_2",
  );
  if (!branch) throw new Error("Missing B");
  snapshotId = branch.snapshotId;
  await sendAndWait("secretary", "INSPECT_CANDIDATE");
  expect(situation).toContain(`snapshotId="${snapshotId}"`);
  expect(situation).toContain("b-only.md");
  await sendAndWait(await coworker(), "FUSE_MAIN");
  expect(cross).toMatchObject([
    { ok: true, preview: { path: "doc.md", content: "base-v0\n" } },
    { ok: true, snapshotId },
    { ok: true, snapshotId, path: "b-only.md", content: "created-in-B\n" },
    { ok: true, snapshotId, content: "gen1-B\n" },
    { ok: true, replacements: 1 },
  ]);
  expect(content("doc.md")).toBe("base-v0\n");
  expect(exists("b-only.md")).toBe(false);
  const second = await dispatch({
    ...compare,
    baseSnapshotId: snapshotId,
    prompt: "GEN2_DERIVE",
    branches: ["B1子方案", "B2子方案"],
  });
  const derived = await settled(second, "waiting_human");
  expect(inherited).toHaveLength(2);
  for (const prompt of inherited) {
    expect(prompt).toContain("gen1-B");
    expect(prompt).toContain("created-in-B");
  }
  expect(derived.derivedFrom).toEqual({ snapshotId, branchKey: "branch_2", workflowRunId: first });
  const winner = derived.branches.find((b) => b.branchKey === "branch_2");
  if (!winner) throw new Error("Missing B2");
  expect(winner.writeSet.map((w) => w.path).sort()).toEqual(["b-only.md", "b2-extra.md", "doc.md"]);
  const diff = desk.getSnapshotFileDiff({
    topicId,
    snapshotId: winner.snapshotId,
    path: "doc.md",
    against: "base",
  });
  expect(diff).toMatchObject({
    ok: true,
    diff: {
      baseText: "base-v0\n",
      branchText: "gen2-B2-final\n",
      unifiedDiff: expect.stringContaining("+gen2-B2-final"),
    },
  });
  await promote(second, "branch_2");
  expect(content("doc.md")).toBe("gen2-B2-final\n");
  expect(content("b-only.md")).toBe("created-in-B\n");
  expect(content("b2-extra.md")).toBe("added-in-B2\n");
  for (const id of [first, second]) expect(workflows.getSummaryById(id)?.status).toBe("completed");
  expect(snapshots.getById(snapshotId)?.status).toBe("promoted");
  expect(
    cards().filter(
      (c) =>
        "workflowRunId" in c.payload && [first, second].includes(String(c.payload.workflowRunId)),
    ),
  ).toEqual([]);
});

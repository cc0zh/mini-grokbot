import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const HTTP_UA =
  "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)";

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function rawMsgText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return String(msg.content ?? "");
}

function listToolResultsInCurrentTurn(messages) {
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

async function pollUntil(label, fn, timeoutMs = 25_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

function makeApiClient(service, token) {
  return async (path, init = {}) => {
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
}

export default async function verifyWorkflowPredecessorSeeding() {
  const root = await mkdtemp(join(tmpdir(), "mgb-wf-pred-seed-e2e-"));
  const sandboxRoot = join(root, "sandboxes");
  const globalMemoryDir = join(root, "global-memory");
  const dbPath = join(root, "desk.sqlite");
  const token = `wf-seed-${randomUUID()}`;

  const wsRef = join(root, "ws-ref");
  const wsArena = join(root, "ws-arena");
  const wsTester = join(root, "ws-tester");
  const wsSlot = join(root, "ws-slot");

  await Promise.all([
    mkdir(join(wsRef, "src"), { recursive: true }),
    mkdir(join(wsArena, "src"), { recursive: true }),
    mkdir(join(wsTester, "src"), { recursive: true }),
    mkdir(join(wsTester, "tests"), { recursive: true }),
    mkdir(join(wsSlot, "src"), { recursive: true }),
    mkdir(join(wsSlot, "tests"), { recursive: true }),
    mkdir(globalMemoryDir, { recursive: true }),
  ]);

  await writeFile(join(wsRef, "src", "ref.mjs"), 'export const REF_ONLY = "other_topic_secret";\n');

  await writeFile(
    join(wsArena, "src", "quota.mjs"),
    "export const computeQuota = () => 10; // QUOTA_ANCHOR_V1\n",
    "utf8",
  );
  await writeFile(
    join(wsArena, "src", "policy.mjs"),
    'export const POLICY_MARKER = "policy_grep_slice_v1";\n',
    "utf8",
  );
  await writeFile(
    join(wsArena, "verify-arena.mjs"),
    [
      'import { computeQuota } from "./src/quota.mjs";',
      "const q = computeQuota();",
      'if (q !== 110 && q !== 220) { console.error("BAD_QUOTA_" + q); process.exit(1); }',
    ].join("\n"),
    "utf8",
  );

  await writeFile(
    join(wsTester, "src", "ledger.mjs"),
    "export const computeLedgerBalance = (items) => 0;\n",
    "utf8",
  );
  await writeFile(
    join(wsTester, "package.json"),
    JSON.stringify({ name: "ledger-pkg", type: "module" }),
    "utf8",
  );

  await writeFile(join(wsSlot, "src", "adder.mjs"), "export const addTwo = (n) => n;\n", "utf8");
  await writeFile(
    join(wsSlot, "verify-slot.mjs"),
    'import { addTwo } from "./src/adder.mjs"; if (addTwo(5) !== 7) process.exit(1);\n',
    "utf8",
  );

  let otherTopicReceiptId = "";
  const inspectObservations = {
    arenaBranch1Inspect: null,
    arenaBranch2CrossTopicInspect: null,
    arenaBranch2UpstreamInspect: null,
    testerDownstreamInspect: null,
  };

  const fixture = await startOpenAiFixture(async ({ res, body, model }) => {
    if (isSecretaryRequest(body)) {
      await handleDirectiveChatCompletion({ res, body, model });
      return;
    }

    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const toolResults = listToolResultsInCurrentTurn(messages);

    // 0. Baseline non-workflow coworker on separate topic (produces a cross-topic receipt)
    if (lastUser.includes("TAG_REF_COWORKER_BASELINE")) {
      if (toolResults.length === 0) {
        await sseToolCalls(
          res,
          [{ name: "read_project_file", arguments: { path: "src/ref.mjs" } }],
          { model },
        );
        return;
      }
      await sseText(res, "已完成基线主题只读读取。", { model });
      return;
    }

    // 1. Arena prepare/scout -> ForkEdge -> parallel cow_isolated workers
    if (lastUser.includes("TAG_SEED_ARENA")) {
      if (lastUser.includes("只读审阅当前工作区")) {
        if (toolResults.length === 0) {
          await sseToolCalls(
            res,
            [
              { name: "read_project_file", arguments: { path: "src/quota.mjs" } },
              { name: "grep_project_files", arguments: { pattern: "POLICY_MARKER" } },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "已完成配额接口与策略常量探查。", { model });
        return;
      }

      const anchorMatch = /#(r_[A-Za-z0-9_]+)/.exec(lastUser);
      const upstreamAnchor = anchorMatch ? anchorMatch[1] : "r_missing_0";

      if (lastUser.includes("方案一") || lastUser.includes("分支A")) {
        if (toolResults.length === 0) {
          await sseToolCalls(
            res,
            [{ name: "inspect_receipt", arguments: { receipt_id: `#${upstreamAnchor}` } }],
            { model },
          );
          return;
        }
        if (toolResults.length === 1) {
          inspectObservations.arenaBranch1Inspect = JSON.parse(rawMsgText(toolResults[0]));
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: {
                  path: "src/quota.mjs",
                  content: "export const computeQuota = () => 110;\n",
                },
              },
              { name: "run_project_script", arguments: { command: "node verify-arena.mjs" } },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "分支A已复用上游切片与存根完成实现。", { model });
        return;
      }

      if (lastUser.includes("方案二") || lastUser.includes("分支B")) {
        if (toolResults.length === 0) {
          await sseToolCalls(
            res,
            [
              {
                name: "inspect_receipt",
                arguments: { receipt_id: otherTopicReceiptId || "r_none_1" },
              },
              { name: "inspect_receipt", arguments: { receipt_id: upstreamAnchor } },
            ],
            { model },
          );
          return;
        }
        if (toolResults.length === 2) {
          inspectObservations.arenaBranch2CrossTopicInspect = JSON.parse(
            rawMsgText(toolResults[0]),
          );
          inspectObservations.arenaBranch2UpstreamInspect = JSON.parse(rawMsgText(toolResults[1]));
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: {
                  path: "src/quota.mjs",
                  content: "export const computeQuota = () => 220;\n",
                },
              },
              { name: "run_project_script", arguments: { command: "node verify-arena.mjs" } },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "分支B已校验跨主题隔离并完成实现。", { model });
        return;
      }
    }

    // 2. Tester (writes new test file ONLY) -> VerifyGate -> Worker (no shared sessionSlot)
    if (lastUser.includes("TAG_TESTER_WRITE_NEW_SPEC")) {
      if (toolResults.length === 0) {
        const specBody = [
          'import test from "node:test";',
          'import assert from "node:assert/strict";',
          'import { computeLedgerBalance } from "../src/ledger.mjs";',
          'test("ledger sum", () => {',
          "  assert.equal(computeLedgerBalance([15, -5, 32]), 42);",
          "});",
          "",
        ].join("\n");
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "tests/ledger.test.mjs", content: specBody },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已新增账本结算验收测试文件 tests/ledger.test.mjs。", { model });
      return;
    }

    if (lastUser.includes("TAG_WORKER_IMPL_FROM_TESTER")) {
      const anchorMatch = /#(r_[A-Za-z0-9_]+)/.exec(lastUser);
      const upstreamReceiptId = anchorMatch ? anchorMatch[1] : "r_missing_0";
      if (toolResults.length === 0) {
        await sseToolCalls(
          res,
          [{ name: "inspect_receipt", arguments: { receipt_id: upstreamReceiptId } }],
          { model },
        );
        return;
      }
      if (toolResults.length === 1) {
        inspectObservations.testerDownstreamInspect = JSON.parse(rawMsgText(toolResults[0]));
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: {
                path: "src/ledger.mjs",
                content:
                  "export const computeLedgerBalance = (items) => items.reduce((a, b) => a + b, 0);\n",
              },
            },
            {
              name: "run_project_script",
              arguments: { command: "node", args: ["--test", "tests/ledger.test.mjs"] },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已直接依据继承的测试切片完成账本求和实现并通过测试。", { model });
      return;
    }

    // 3. tdd-critic-loop shared sessionSlot deduplication check
    if (lastUser.includes("TAG_SLOT_DEDUP_TDD")) {
      if (lastUser.includes("先编写覆盖目标需求")) {
        if (toolResults.length === 0) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "tests/adder.spec.txt", content: "addTwo(5) === 7\n" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "测试槽位已写入规范。", { model });
        return;
      }
      if (lastUser.includes("根据已建立的测试")) {
        if (toolResults.length === 0) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: {
                  path: "src/adder.mjs",
                  content: "export const addTwo = (n) => n + 2;\n",
                },
              },
              { name: "run_project_script", arguments: { command: "node verify-slot.mjs" } },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "独立实现线程已完成 addTwo 修复。", { model });
        return;
      }
      if (lastUser.includes("以同一审查上下文只读复核")) {
        await sseText(res, "同槽位只读复核通过。\n<verdict>PASS</verdict>", { model });
        return;
      }
    }

    await handleDirectiveChatCompletion({ res, body, model });
  });

  const env = {
    ...process.env,
    ...fixture.env,
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_OPEN_DRY_RUN: "1",
  };

  let service = null;
  try {
    service = createService({ dbPath, accessToken: token, env });
    const api = makeApiClient(service, token);

    const createTopic = async (title, workspacePath) => {
      const res = await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title,
          workspacePath,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      });
      assert.equal(res.status, 201);
      return res.body;
    };

    const topicRef = await createTopic("Baseline Reference Topic", wsRef);
    const topicArena = await createTopic("Arena Predecessor Seeding Topic", wsArena);
    const topicTester = await createTopic("Tester To Worker Seeding Topic", wsTester);
    const topicSlot = await createTopic("Slot Dedup TDD Topic", wsSlot);

    // Step 0: Run a normal coworker session on topicRef to capture baseline system prompt hash & cross-topic receiptId
    const createWorkerRes = await api("/api/v1/desk/sessions", {
      method: "POST",
      body: { topicId: topicRef.id, name: "BaselineCoworker" },
    });
    assert.equal(createWorkerRes.status, 201);
    const refWorkerId = createWorkerRes.body.id;

    const sendRef = await api(`/api/v1/desk/sessions/${encodeURIComponent(refWorkerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "TAG_REF_COWORKER_BASELINE" },
    });
    assert.equal(sendRef.status, 200);

    await pollUntil("baseline coworker done", async () => {
      const snap = await api("/api/v1/desk");
      const topic = snap.body.topics?.find((t) => t.id === topicRef.id);
      const worker = topic?.workers?.find((w) => w.id === refWorkerId);
      return worker?.workerState === "done" ? worker : null;
    });

    const refReceipts = service.desk.store.receipts.listReplayReceipts(refWorkerId);
    otherTopicReceiptId = refReceipts[0]?.receiptId ?? "";
    assert(
      otherTopicReceiptId.startsWith("r_"),
      `expected r_... receipt, got ${otherTopicReceiptId}`,
    );

    // Step 1: Run arena-compare (prepare/scout -> ForkEdge -> parallel cow_isolated workers)
    const arenaDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicArena.id,
        presetId: "arena-compare",
        title: "前置探查分叉播种验证",
        prompt: "TAG_SEED_ARENA 统一实现配额计算契约",
        verifyCommand: "node verify-arena.mjs",
        branches: ["分支A", "分支B"],
      },
    });
    assert.equal(arenaDispatch.status, 200);
    const arenaRunId = arenaDispatch.body.workflowRun.id;

    await pollUntil("arena-compare waiting_human", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicArena.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === arenaRunId);
      return run?.status === "waiting_human" ? run : null;
    });

    // Step 2: Run tester (writes new test file) -> VerifyGate -> worker (without shared sessionSlot)
    const testerBlueprint = {
      id: "tester-to-worker-unshared",
      title: "测试先行跨线程播种验证",
      entryNodeId: "write_spec",
      autoPromoteOnVerify: true,
      nodes: [
        {
          kind: "task",
          nodeId: "write_spec",
          title: "编写新测试",
          agentType: "tester",
          sandboxMode: "cow_isolated",
          promptTemplate: "TAG_TESTER_WRITE_NEW_SPEC",
        },
        {
          kind: "verify_gate",
          nodeId: "gate_spec_file",
          title: "校验测试存在",
          gate: { kind: "files_exist", paths: ["tests/ledger.test.mjs"] },
          onFail: "escalate",
        },
        {
          kind: "task",
          nodeId: "impl_ledger",
          title: "实现账本逻辑",
          agentType: "worker",
          sandboxMode: "cow_isolated",
          promptTemplate: "TAG_WORKER_IMPL_FROM_TESTER",
        },
        {
          kind: "verify_gate",
          nodeId: "gate_ledger_pass",
          title: "运行验收测试",
          gate: {
            kind: "script_exit_zero",
            command: "node",
            args: ["--test", "tests/ledger.test.mjs"],
          },
          onFail: "escalate",
        },
      ],
      edges: [
        { kind: "next", edgeId: "e1", fromNodeId: "write_spec", toNodeId: "gate_spec_file" },
        { kind: "next", edgeId: "e2", fromNodeId: "gate_spec_file", toNodeId: "impl_ledger" },
        { kind: "next", edgeId: "e3", fromNodeId: "impl_ledger", toNodeId: "gate_ledger_pass" },
      ],
    };

    const testerDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicTester.id,
        blueprint: testerBlueprint,
      },
    });
    assert.equal(testerDispatch.status, 200);
    const testerRunId = testerDispatch.body.workflowRun.id;

    await pollUntil("tester-to-worker completed", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicTester.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === testerRunId);
      return run?.status === "completed" ? run : null;
    });

    // Step 3: Run tdd-critic-loop to verify shared sessionSlot ("critic") deduplication on wire
    const slotDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicSlot.id,
        presetId: "tdd-critic-loop",
        title: "同槽位去重验证",
        prompt: "TAG_SLOT_DEDUP_TDD 实现 addTwo(n) 返回 n+2",
        verifyCommand: "node verify-slot.mjs",
      },
    });
    assert.equal(slotDispatch.status, 200);
    const slotRunId = slotDispatch.body.workflowRun.id;

    await pollUntil("slot dedup tdd waiting_human", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicSlot.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === slotRunId);
      return run?.status === "waiting_human" ? run : null;
    });

    // =========================================================================
    // Inspect actual wire requests via GET /__requests on openai-fixture
    // =========================================================================
    const wireRes = await fetch(`${fixture.origin}/__requests`, {
      headers: { "User-Agent": HTTP_UA },
    });
    assert.equal(wireRes.status, 200);
    const wirePayload = await wireRes.json();
    assert(Array.isArray(wirePayload.requests) && wirePayload.requests.length > 0);

    const findInitialTurnReq = (predicate) =>
      wirePayload.requests.find((entry) => {
        const msgs = entry.body?.messages ?? [];
        if (listToolResultsInCurrentTurn(msgs).length > 0) return false;
        const rawUser = rawMsgText([...msgs].reverse().find((m) => m?.role === "user"));
        return predicate(rawUser, entry);
      });

    const baselineCoworkerReq = findInitialTurnReq((u) => u.includes("TAG_REF_COWORKER_BASELINE"));
    const arenaBranchAReq = findInitialTurnReq(
      (u) => u.includes("TAG_SEED_ARENA") && u.includes("分支A"),
    );
    const arenaBranchBReq = findInitialTurnReq(
      (u) => u.includes("TAG_SEED_ARENA") && u.includes("分支B"),
    );
    const implLedgerReq = findInitialTurnReq((u) => u.includes("TAG_WORKER_IMPL_FROM_TESTER"));
    const slotImplReq = findInitialTurnReq(
      (u) => u.includes("TAG_SLOT_DEDUP_TDD") && u.includes("根据已建立的测试"),
    );
    const slotCriticReviewReq = findInitialTurnReq(
      (u) => u.includes("TAG_SLOT_DEDUP_TDD") && u.includes("以同一审查上下文只读复核"),
    );

    assert(baselineCoworkerReq, "baseline coworker wire request must exist");
    assert(arenaBranchAReq, "arena branch A wire request must exist");
    assert(arenaBranchBReq, "arena branch B wire request must exist");
    assert(implLedgerReq, "tester -> worker downstream wire request must exist");
    assert(slotImplReq, "tdd implement wire request must exist");
    assert(slotCriticReviewReq, "tdd critic_review wire request must exist");

    // A. Prove ForkEdge parallel cow_isolated workers received upstream summary, #r_... anchors, and <inherited-file-reads>
    for (const [label, reqEntry] of [
      ["branch_1", arenaBranchAReq],
      ["branch_2", arenaBranchBReq],
    ]) {
      const decodedUser = extractLastUserText(reqEntry.body);
      assert(
        decodedUser.includes('<upstream-node id="prepare"') && decodedUser.includes('role="scout"'),
        `${label} wire prompt must contain upstream prepare scout handoff header`,
      );
      assert(
        decodedUser.includes("已完成配额接口与策略常量探查。"),
        `${label} wire prompt must contain upstream prepare WorkerReceipt summary`,
      );
      assert(
        /#r_[A-Za-z0-9_]+/.test(decodedUser),
        `${label} wire prompt must contain upstream #r_... receipt anchors`,
      );
      assert(
        decodedUser.includes("<inherited-file-reads") &&
          decodedUser.includes('path="src/quota.mjs"') &&
          decodedUser.includes("QUOTA_ANCHOR_V1") &&
          decodedUser.includes('path="src/policy.mjs"') &&
          decodedUser.includes("policy_grep_slice_v1"),
        `${label} wire prompt must seed SHA-verified read & grep slices in <inherited-file-reads>`,
      );
    }

    // B. Prove tester (writes new test file) -> worker received summary, changedFiles, #r_... anchor, and <inherited-file-reads>
    const ledgerUser = extractLastUserText(implLedgerReq.body);
    assert(
      ledgerUser.includes('<upstream-node id="write_spec"') && ledgerUser.includes('role="tester"'),
      "downstream worker must receive upstream tester node handoff block",
    );
    assert(
      ledgerUser.includes("已新增账本结算验收测试文件 tests/ledger.test.mjs。"),
      "downstream worker must receive upstream tester summary",
    );
    assert(
      ledgerUser.includes("变更文件：tests/ledger.test.mjs"),
      "downstream worker must receive upstream tester changedFiles",
    );
    assert(
      /#r_[A-Za-z0-9_]+/.test(ledgerUser),
      "downstream worker must receive upstream tester #r_... receipt anchor",
    );
    assert(
      ledgerUser.includes("<inherited-file-reads") &&
        ledgerUser.includes('path="tests/ledger.test.mjs"') &&
        ledgerUser.includes("computeLedgerBalance([15, -5, 32]), 42"),
      "downstream worker must receive newly written test file inside <inherited-file-reads>",
    );

    // C. Prove inspect_receipt works across same-workflow upstream nodes and rejects cross-topic receipts
    assert.equal(inspectObservations.arenaBranch1Inspect?.ok, true);
    assert(
      String(inspectObservations.arenaBranch1Inspect?.content ?? "").includes("computeQuota"),
      "downstream ForkEdge worker must inspect upstream prepare #r_... receipt",
    );
    assert.equal(inspectObservations.arenaBranch2UpstreamInspect?.ok, true);
    assert.equal(
      inspectObservations.arenaBranch2CrossTopicInspect?.ok,
      false,
      "cross-topic inspect_receipt must be rejected",
    );
    assert.equal(inspectObservations.arenaBranch2CrossTopicInspect?.code, "forbidden");
    assert.equal(inspectObservations.testerDownstreamInspect?.ok, true);
    assert(
      String(inspectObservations.testerDownstreamInspect?.content ?? "").includes(
        "tests/ledger.test.mjs",
      ),
      "downstream worker must inspect upstream tester #r_... receipt",
    );

    // D. Prove shared sessionSlot ("critic") skips duplicating write_tests while handing off unshared implement
    const criticReviewUser = extractLastUserText(slotCriticReviewReq.body);
    assert(
      criticReviewUser.includes('<upstream-node id="implement"'),
      "critic_review must receive unshared implement handoff",
    );
    assert(
      !criticReviewUser.includes('<upstream-node id="write_tests"'),
      "critic_review sharing sessionSlot 'critic' with write_tests must not duplicate write_tests handoff",
    );

    // E. Prove Position 1 static system prompt & Position 0 sorted tool schemas have 0% byte drift
    const workflowWorkerReqs = [arenaBranchAReq, arenaBranchBReq, implLedgerReq, slotImplReq];
    const baselineSystemSha = baselineCoworkerReq.systemSha256;
    assert(baselineSystemSha, "baseline systemSha256 must be recorded");
    const firstWfToolsSha = sha256Hex(JSON.stringify(arenaBranchAReq.body.tools));
    for (const wfReq of workflowWorkerReqs) {
      assert.equal(
        wfReq.systemSha256,
        baselineSystemSha,
        "Position 1 static WORKER_SYSTEM_PROMPT bytes must remain 100% identical across all workers",
      );
      assert.equal(
        sha256Hex(JSON.stringify(wfReq.body.tools)),
        firstWfToolsSha,
        "Position 0 sorted tool schema bytes must remain 100% identical across all workflow workers",
      );
    }
  } finally {
    service?.close();
    await fixture.close();
    await rm(root, RM_OPTS);
  }
}

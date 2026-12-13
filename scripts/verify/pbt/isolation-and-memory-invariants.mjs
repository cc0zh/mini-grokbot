import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_TOOL_IDS,
  CAPABILITY_PACK_IDS,
  MEMORY_FILE_SOFT_DIRTY_NOTICE,
  SECRETARY_TOOL_IDS,
  TOOL_CATALOG,
} from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { MemoryPolicy } from "../../../dist/governance/memory-policy.js";
import { createToolGate, RoleToolPolicy } from "../../../dist/governance/tool-gate.js";
import {
  readAgentMemoryOp,
  resolveWorkerL1MemoryInTx,
  searchAgentMemoryOp,
} from "../../../dist/orchestration/memory-operations.js";
import { buildWorkerUserPrompt, WORKER_SYSTEM_PROMPT } from "../../../dist/runtime/desk-context.js";
import {
  bindSecretaryTools,
  bindToolsForRole,
  bindWorkerToolsForTopic,
  toolRisk,
} from "../../../dist/runtime/tools.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  createOwnerMemoryItem,
  deleteOwnerMemoryItem,
  getMemoryItemById,
  listActiveRulesForPrompt,
  MemoryRecordOps,
  readMemoryItemForActor,
  recordCommittedExperienceItem,
  searchMemoryItems,
} from "../../../dist/state/memory.js";
import {
  getMemoryFunnelStats,
  inspectWorkspaceMemoryFileState,
  isMemoryTombstoned,
} from "../../../dist/state/memory-ledger.js";
import { decodeText, encodeText } from "../../../dist/state/sql-primitives.js";
import { runProperty } from "../pbt-harness.mjs";

function sha256Text(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function verifyBoundStandaloneAndRoleIsolation() {
  const forbiddenWhenBound = [
    "dispatch_worker",
    "steer_worker",
    "stop_worker",
    "get_worker_receipt",
    "manage_schedule",
    "create_topic",
  ];
  const forbiddenForSecretary = [
    "memory_read",
    "web_search",
    "web_fetch",
    "read_project_file",
    "write_project_file",
    "run_project_script",
  ];
  const fullRegistry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);

  assert.equal(ALL_TOOL_IDS.includes("memory_upsert"), false, "V0 removes online memory_upsert");
  assert.equal("memory_upsert" in TOOL_CATALOG, false, "TOOL_CATALOG must not list memory_upsert");

  runProperty(
    "role-tool-policy-enforces-control-vs-data-plane-isolation",
    24,
    (rng, idx) => ({
      actorTopicId: `topic-a-${idx}`,
      otherTopicId: `topic-b-${idx}-${Math.floor(rng() * 99)}`,
      ctrlTool: forbiddenWhenBound[idx % forbiddenWhenBound.length],
      dataTool: forbiddenForSecretary[idx % forbiddenForSecretary.length],
    }),
    (s) => {
      for (const roAgent of ["scout", "reviewer"]) {
        const roWrite = RoleToolPolicy.evaluate({
          sessionKind: "subagent",
          agentType: roAgent,
          toolName: "write_project_file",
          args: { path: "src/index.ts", content: "x" },
          actorTopicId: s.actorTopicId,
        });
        assert.equal(roWrite.allowed, false, `${roAgent} must deny write_project_file`);
        assert.equal(roWrite.code, "agent_type_tool_forbidden");

        const roSpawn = RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          agentType: roAgent,
          toolName: "spawn_subagent",
          args: { brief: "b", prompt: "p" },
          actorTopicId: s.actorTopicId,
        });
        assert.equal(roSpawn.allowed, false, `${roAgent} must deny spawn_subagent`);
        assert.equal(roSpawn.code, "agent_type_tool_forbidden");

        const roMemRead = RoleToolPolicy.evaluate({
          sessionKind: "subagent",
          agentType: roAgent,
          toolName: "memory_read",
          args: { id: "m-1" },
          actorTopicId: s.actorTopicId,
          capabilityRegistry: fullRegistry,
        });
        assert.equal(roMemRead.allowed, true, `${roAgent} retains read-only memory_read`);
      }

      const testerAllowed = RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        agentType: "tester",
        toolName: "write_project_file",
        args: { path: "tests/unit/feature.test.ts", content: "ok" },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(testerAllowed.allowed, true, "tester allows test file write");

      const testerBlocked = RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        agentType: "tester",
        toolName: "edit_project_file",
        args: { path: "src/service.ts", oldText: "a", newText: "b" },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(testerBlocked.allowed, false, "tester blocks business source edit");
      assert.equal(testerBlocked.code, "write_scope_forbidden");

      const wfSpawnBlocked = RoleToolPolicy.evaluate({
        sessionKind: "subagent",
        agentType: "worker",
        workflowRunId: `wf-${s.actorTopicId}`,
        toolName: "spawn_subagent",
        args: { brief: "b", prompt: "p" },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(wfSpawnBlocked.allowed, false);
      assert.equal(wfSpawnBlocked.code, "workflow_nested_spawn_forbidden");

      // Coworker topic-scoped read-only memory isolation + retired online memory_upsert rejection
      assert.throws(() => bindToolsForRole("coworker", ["memory_upsert"], {}));
      const crossSearch = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        toolName: "memory_search",
        args: { scope: "topic", topicId: s.otherTopicId, query: "x" },
        actorTopicId: s.actorTopicId,
        capabilityRegistry: fullRegistry,
      });
      assert.equal(crossSearch.allowed, false);
      assert.equal(crossSearch.code, "cross_topic_denied");

      const ownSearch = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        toolName: "memory_search",
        args: { scope: "topic", topicId: s.actorTopicId, query: "ok" },
        actorTopicId: s.actorTopicId,
        capabilityRegistry: fullRegistry,
      });
      assert.equal(ownSearch.allowed, true);

      const workerCtrl = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        toolName: s.ctrlTool,
        args: { topicId: s.actorTopicId },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(workerCtrl.allowed, false);
      assert.equal(workerCtrl.code, "worker_control_tool_forbidden");

      const secGate = createToolGate({
        runId: `run-${s.actorTopicId}`,
        threadId: "secretary",
        trustLevel: "human",
        sessionKind: "secretary",
      });
      const secDataAttempt = secGate.evaluate(s.dataTool, "read", { id: "x" });
      assert.equal(secDataAttempt.allowed, false);
      assert.equal(secDataAttempt.code, "secretary_tool_forbidden");
      assert.throws(() => bindToolsForRole("secretary", [s.dataTool], {}));
      assert.throws(() => bindToolsForRole("coworker", [s.ctrlTool], {}));
      assert.throws(() => bindToolsForRole("subagent", [s.ctrlTool], {}));
    },
  );

  // Position-0 deterministic alphabetical tool sorting for Prefix Cache byte stability
  const secTools = bindSecretaryTools({
    createTopic: () => ({}),
    dispatchWorker: () => ({ accepted: false, code: "topic_not_found" }),
    steerWorker: () => ({}),
    stopWorker: () => ({}),
    getWorkerReceipt: () => ({}),
    manageSchedule: () => ({}),
    listTopics: () => [],
    memorySearch: () => ({}),
  });
  const secNames = secTools.map((t) => t.name);
  assert.deepEqual(secNames, [...secNames].sort(), "control-plane Position-0 tools must be sorted");
  assert.equal(secNames.length, SECRETARY_TOOL_IDS.length);
  assert.equal(secNames.includes("memory_upsert"), false);

  const workerTools = bindWorkerToolsForTopic("t1", fullRegistry, {});
  const workerNames = workerTools.map((t) => t.name);
  assert.deepEqual(
    workerNames,
    [...workerNames].sort(),
    "data-plane Position-0 tools must be sorted",
  );
  assert.equal(workerNames.includes("memory_upsert"), false);
  assert.equal(toolRisk("dispatch_worker"), "control");

  runProperty(
    "tool-catalog-single-source-of-truth-drives-gate-packs-and-risk",
    32,
    (rng, idx) => ({
      toolId: ALL_TOOL_IDS[idx % ALL_TOOL_IDS.length],
      mountedPackIdx: Math.floor(rng() * CAPABILITY_PACK_IDS.length),
      topicId: `topic-cat-${idx}`,
    }),
    (s) => {
      const entry = TOOL_CATALOG[s.toolId];
      assert.equal(toolRisk(s.toolId), entry.risk);
      const mountedPack = CAPABILITY_PACK_IDS[s.mountedPackIdx];
      const partialReg = createTopicCapabilityRegistry(() => [mountedPack]);

      const secDecision = RoleToolPolicy.evaluate({
        sessionKind: "secretary",
        toolName: s.toolId,
        args: { action: "list" },
        trustLevel: "human",
      });
      assert.equal(secDecision.allowed, entry.controlPlaneGroup !== undefined);

      const wrkDecision = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "general",
        toolName: s.toolId,
        args: { topicId: s.topicId, path: "tests/sample.test.ts" },
        actorTopicId: s.topicId,
        capabilityRegistry: partialReg,
        trustLevel: "human",
      });
      const expectedWorkerAllowed =
        entry.controlPlaneGroup !== "control" &&
        (entry.capabilityPack === undefined || entry.capabilityPack === mountedPack);
      assert.equal(wrkDecision.allowed, expectedWorkerAllowed);

      if (entry.delegatedPolicy === "forbid" && entry.controlPlaneGroup !== undefined) {
        const delegated = RoleToolPolicy.evaluate({
          sessionKind: "secretary",
          toolName: s.toolId,
          args: {},
          trustLevel: "delegated",
        });
        assert.equal(delegated.allowed, false);
        assert.equal(delegated.code, "delegated_trust_forbidden");
      }
    },
  );
}

function verifyMemoryV0TokenizerLivenessAndFrozenL1Invariants() {
  // 1. Single zero-dependency pre-tokenizer: Intl.Segmenter Chinese words + camelCase/snake_case/path
  const resumeTokens = MemoryPolicy.tokenize("简历项目必须量化 QPS");
  assert(resumeTokens.includes("简历"), `expected 2-char word 简历 in ${resumeTokens.join(",")}`);
  assert(resumeTokens.includes("qps"), `expected qps in ${resumeTokens.join(",")}`);

  const discountTokens = MemoryPolicy.tokenize("上次给大客户做定制报价定的折扣底线是多少");
  for (const expectedWord of ["客户", "定制", "报价", "折扣", "底线"]) {
    assert(
      discountTokens.some((t) => t.includes(expectedWord) || expectedWord.includes(t)),
      `expected content token for ${expectedWord} in [${discountTokens.join(", ")}]`,
    );
  }
  assert.equal(discountTokens.includes("的"), false, "grammatical particle 的 must be filtered");
  assert.equal(discountTokens.includes("是"), false, "grammatical particle 是 must be filtered");

  const codeTokens = MemoryPolicy.tokenize(
    "src/governance/workflow-kernel.ts evaluateDisjointMerge file_sha256",
  );
  assert(codeTokens.includes("evaluatedisjointmerge"));
  assert(codeTokens.includes("disjoint"));
  assert(codeTokens.includes("file_sha256"));
  assert(codeTokens.includes("sha256"));
  assert(codeTokens.includes("workflow"));

  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-mem-v0-"));
  try {
    const wsA = join(dir, "ws-alpha");
    const outsideDir = join(dir, "outside-secret");
    mkdirSync(join(wsA, "src"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "escaped.txt"), "secret-outside", "utf8");

    const db = openDatabase(join(dir, "memory.sqlite"));
    const store = new DeskStore(db);
    store.ensureSecretarySession();
    const topicA = store.createTopic({ title: "Topic Alpha", workspacePath: wsA });
    const topicB = store.createTopic({ title: "Topic Beta" });

    for (let i = 0; i < 20; i += 1) {
      recordCommittedExperienceItem(db, {
        topicId: topicB.id,
        summary: `SharedKeyword beta noise ${i}`,
        detail: `SharedKeyword detail beta ${i}`,
      });
    }

    runProperty(
      "encode-decode-text-roundtrip",
      24,
      (rng, idx) =>
        ["", 'quote"here', "line1\nline2", "中文🚀", `val-${idx}-${Math.floor(rng() * 9999)}`][
          idx % 5
        ],
      (text) => {
        assert.equal(decodeText(encodeText(text)), text);
      },
    );

    // 2. FTS5 recall, BM25 noise threshold, owner rule immutability & tombstone block/clear
    runProperty(
      "fts-recall-bm25-threshold-tombstone-and-owner-rule-protection",
      12,
      (rng, idx) => ({
        tag: `AlphaTag${idx}${Math.floor(rng() * 1000)}`,
      }),
      (s) => {
        const committed = recordCommittedExperienceItem(db, {
          topicId: topicA.id,
          summary: `大客户定制报价折扣底线 ${s.tag}`,
          detail: `年度框架协议最低八五折审批基线 ${s.tag}`,
          keywords: `报价 折扣 审批 ${s.tag}`,
        });
        assert.equal(committed.ok, true);
        const exp = committed.item;
        assert.equal(exp.snapshotId, null);
        assert.equal(exp.checkpointId, null);

        const createdRule = createOwnerMemoryItem(db, {
          scope: "topic",
          topicId: topicA.id,
          kind: "rule",
          summary: `OwnerRule ${s.tag}`,
          detail: `must keep ${s.tag}`,
        });
        assert.equal(createdRule.ok, true);
        const rule = createdRule.item;

        const overwriteRule = recordCommittedExperienceItem(db, {
          topicId: topicA.id,
          summary: "attempt overwrite",
          detail: "denied",
          supersedesId: rule.id,
        });
        assert.deepEqual(overwriteRule, {
          ok: false,
          code: "owner_rule_immutable",
        });

        const hits = searchMemoryItems(db, {
          actorRole: "coworker",
          actorTopicId: topicA.id,
          query: `折扣底线 ${s.tag}`,
        });
        assert.equal(hits.ok, true);
        assert(hits.items.some((m) => m.id === exp.id));
        assert.equal("detail" in hits.items[0], false, "memory_search returns summary-only index");

        const crossSearch = searchMemoryItems(db, {
          actorRole: "coworker",
          actorTopicId: topicA.id,
          topicId: topicB.id,
          query: "SharedKeyword",
        });
        assert.deepEqual(crossSearch, {
          ok: false,
          code: "cross_topic_denied",
        });

        const ownRead = readMemoryItemForActor(db, {
          id: exp.id,
          actorTopicId: topicA.id,
        });
        assert.equal(ownRead.ok, true);
        const crossRead = readMemoryItemForActor(db, {
          id: exp.id,
          actorTopicId: topicB.id,
        });
        assert.deepEqual(crossRead, { ok: false, code: "cross_topic_denied" });

        const rules = listActiveRulesForPrompt(db, topicA.id);
        assert(rules.topicRules.some((m) => m.id === rule.id));

        // Human delete writes tombstone -> blocks background compaction re-insertion -> owner recreate clears tombstone
        const deletedExp = deleteOwnerMemoryItem(db, exp.id);
        assert.equal(deletedExp.ok, true);
        assert.equal(
          isMemoryTombstoned(db, {
            scope: "topic",
            topicId: topicA.id,
            summary: exp.summary,
            detail: exp.detail,
          }),
          true,
        );
        const reinsertBlocked = recordCommittedExperienceItem(db, {
          topicId: topicA.id,
          summary: exp.summary,
          detail: exp.detail,
        });
        assert.deepEqual(reinsertBlocked, { ok: false, code: "tombstone_blocked" });

        const ownerUndo = createOwnerMemoryItem(db, {
          scope: "topic",
          topicId: topicA.id,
          kind: "experience",
          summary: exp.summary,
          detail: exp.detail,
        });
        assert.equal(ownerUndo.ok, true);
        assert.equal(
          isMemoryTombstoned(db, {
            scope: "topic",
            topicId: topicA.id,
            summary: exp.summary,
            detail: exp.detail,
          }),
          false,
        );
        deleteOwnerMemoryItem(db, ownerUndo.item.id);

        const ownerDeleteRule = deleteOwnerMemoryItem(db, rule.id);
        assert.equal(ownerDeleteRule.ok, true);
        assert.equal(getMemoryItemById(db, rule.id), null);
      },
    );

    // 3. 0-Token 2-tier file liveness + unsafe/secret path interception + Position-2 session freeze
    const runtimeCtx = {
      store,
      globalMemoryDir: join(dir, "global-mem"),
      emitUpdate: () => {},
    };

    for (const unsafeRel of [
      "../outside-secret/escaped.txt",
      "/etc/passwd",
      ".env",
      ".env.production",
      "certs/server.pem",
      "keys/prod.key",
      "ssh/id_rsa",
    ]) {
      const dec = MemoryPolicy.evaluateFileLiveness({
        relPath: unsafeRel,
        recordedSha256: "a".repeat(64),
        fileState: inspectWorkspaceMemoryFileState(wsA, unsafeRel),
      });
      assert.equal(dec.action, "hard_skip", `unsafe/secret path must hard_skip: ${unsafeRel}`);
      assert.equal(dec.funnelCounter, "file_hard_skips");
    }

    if (process.platform !== "win32") {
      const symRel = "src/escape-link.txt";
      symlinkSync(join(outsideDir, "escaped.txt"), join(wsA, symRel));
      const symState = inspectWorkspaceMemoryFileState(wsA, symRel);
      assert.equal(symState.state, "unsafe", "symlink escaping workspace must be marked unsafe");
      unlinkSync(join(wsA, symRel));
    }

    const liveFileRel = "src/pricing.ts";
    const v1Content = "export const MIN_DISCOUNT = 0.85;\n";
    writeFileSync(join(wsA, liveFileRel), v1Content, "utf8");
    const v1Sha = sha256Text(v1Content);

    const fileMem = recordCommittedExperienceItem(db, {
      topicId: topicA.id,
      summary: "大客户报价模块采用 0.85 最低折扣常量",
      detail: "见 src/pricing.ts 中 MIN_DISCOUNT 校验逻辑。",
      keywords: "MIN_DISCOUNT pricing 报价 折扣",
      relPath: liveFileRel,
      fileSha256: v1Sha,
    });
    assert.equal(fileMem.ok, true);

    // Modify file -> soft_dirty notice + file_soft_marks increment
    writeFileSync(join(wsA, liveFileRel), "export const MIN_DISCOUNT = 0.88;\n", "utf8");
    const softSearch = searchAgentMemoryOp(runtimeCtx, {
      query: "MIN_DISCOUNT 折扣",
      actorRole: "coworker",
      actorTopicId: topicA.id,
    });
    assert.equal(softSearch.ok, true);
    const softHit = softSearch.items.find((it) => it.id === fileMem.item.id);
    assert(softHit, "modified existing file must still surface in search with soft notice");
    assert.equal(softHit.livenessNotice, MEMORY_FILE_SOFT_DIRTY_NOTICE);
    const softRead = readAgentMemoryOp(runtimeCtx, {
      id: fileMem.item.id,
      actorTopicId: topicA.id,
    });
    assert.equal(softRead.ok, true);
    assert(softRead.item.detail.includes(MEMORY_FILE_SOFT_DIRTY_NOTICE));
    assert.equal(MemoryRecordOps.getRecordById(db, fileMem.item.id)?.dirtyReason, "file_modified");
    assert.equal(MemoryRecordOps.getRecordById(db, fileMem.item.id)?.hitCount, 1);

    // Delete file -> hard_skip without injection + file_hard_skips increment
    unlinkSync(join(wsA, liveFileRel));
    const hardSkipSearch = searchAgentMemoryOp(runtimeCtx, {
      query: "MIN_DISCOUNT 折扣",
      actorRole: "coworker",
      actorTopicId: topicA.id,
    });
    assert.equal(hardSkipSearch.ok, true);
    assert.equal(
      hardSkipSearch.items.some((it) => it.id === fileMem.item.id),
      false,
      "deleted file memory must be hard-skipped without injection",
    );
    const hardSkipRead = readAgentMemoryOp(runtimeCtx, {
      id: fileMem.item.id,
      actorTopicId: topicA.id,
    });
    assert.equal(hardSkipRead.ok, false);
    assert.equal(MemoryRecordOps.getRecordById(db, fileMem.item.id)?.dirtyReason, "file_missing");

    // Seed 65 active experiences to overflow 7KB L1 budget -> verify L1 byte cap + <l2-stock> + Position 2 freeze
    for (let i = 0; i < 65; i += 1) {
      recordCommittedExperienceItem(db, {
        topicId: topicA.id,
        summary: `架构缓存压测基线条目 #${i}：固定字节预算与分段淘汰策略说明样本`,
        detail: `详细压测记录 #${i}`,
        keywords: `缓存 压测 基线 entry_${i}`,
      });
    }

    const worker = store.createWorkerSession({ topicId: topicA.id, name: "Worker-Freeze" });
    const turn1L1 = store.transaction(() =>
      resolveWorkerL1MemoryInTx(store, {
        threadId: worker.id,
        topicId: topicA.id,
        workspacePath: wsA,
        taskText: "检查架构缓存压测基线",
        freeze: true,
      }),
    );
    assert(turn1L1.memoryIndex.length > 0 && turn1L1.memoryIndex.length < 65);
    assert(
      turn1L1.l2RemainingCount > 0,
      "overflowing corpus must report positive l2RemainingCount",
    );

    const funnelAfterTurn1 = getMemoryFunnelStats(db, { scope: "topic", topicId: topicA.id });
    assert(funnelAfterTurn1.l1Exposures >= turn1L1.memoryIndex.length);
    assert(funnelAfterTurn1.fileSoftMarks >= 1);
    assert(funnelAfterTurn1.fileHardSkips >= 1);
    assert(funnelAfterTurn1.readHits >= 1);

    // Mutate memory table between Turn 1 and Turn 2 -> frozen Position 2 prefix must stay 0-byte identical
    recordCommittedExperienceItem(db, {
      topicId: topicA.id,
      summary: "次轮新增经验不得破坏已冻结会话的 Position 2 前缀稳定性",
      detail: "新会话才重新选页。",
      keywords: "缓存 压测 新经验",
    });

    const turn2L1 = store.transaction(() =>
      resolveWorkerL1MemoryInTx(store, {
        threadId: worker.id,
        topicId: topicA.id,
        workspacePath: wsA,
        taskText: "完全不同的次轮追问文本",
        freeze: true,
      }),
    );
    assert.deepEqual(turn2L1.memoryIndex, turn1L1.memoryIndex);
    assert.equal(turn2L1.l2RemainingCount, turn1L1.l2RemainingCount);

    const prompt1 = buildWorkerUserPrompt({
      history: [],
      hardRules: turn1L1.hardRules,
      memoryIndex: turn1L1.memoryIndex,
      l2RemainingCount: turn1L1.l2RemainingCount,
      currentTask: "第一轮任务",
      systemPrompt: WORKER_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });
    const prompt2 = buildWorkerUserPrompt({
      history: [
        {
          id: "m1",
          threadId: worker.id,
          author: "user",
          text: "第一轮任务",
          createdAt: new Date().toISOString(),
        },
        {
          id: "m2",
          threadId: worker.id,
          author: "assistant",
          text: "第一轮完成",
          createdAt: new Date().toISOString(),
        },
      ],
      hardRules: turn2L1.hardRules,
      memoryIndex: turn2L1.memoryIndex,
      l2RemainingCount: turn2L1.l2RemainingCount,
      currentTask: "第二轮任务",
      systemPrompt: WORKER_SYSTEM_PROMPT,
      tools: [],
      contextWindow: 128_000,
    });
    const pos2Turn1 = prompt1.historyMessages[0]?.content?.[0]?.text ?? "";
    const pos2Turn2 = prompt2.historyMessages[0]?.content?.[0]?.text ?? "";
    assert(
      pos2Turn1.includes("<memory-index"),
      "Position 2 leading block must mount <memory-index>",
    );
    assert(
      pos2Turn1.includes("<l2-stock remaining="),
      "Position 2 must include 1-line <l2-stock> hint",
    );
    assert.equal(
      Buffer.byteLength(pos2Turn1, "utf8") <= MemoryPolicy.MAX_L1_MEMORY_BUDGET_BYTES + 1024,
      true,
    );
    assert.equal(
      pos2Turn2,
      pos2Turn1,
      "Position 2 frozen prefix must have 0-byte drift across turns",
    );
    assert.equal(prompt2.promptMessage.includes("<memory-index"), false);

    db.close();
  } finally {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    } catch {}
  }
}

export default async function verifyIsolationAndMemoryInvariants() {
  verifyBoundStandaloneAndRoleIsolation();
  verifyMemoryV0TokenizerLivenessAndFrozenL1Invariants();
}

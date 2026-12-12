import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALL_TOOL_IDS,
  CAPABILITY_PACK_IDS,
  SECRETARY_TOOL_IDS,
  TOOL_CATALOG,
} from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { createToolGate, RoleToolPolicy } from "../../../dist/governance/tool-gate.js";
import {
  bindSecretaryTools,
  bindToolsForRole,
  bindWorkerToolsForTopic,
  toolRisk,
} from "../../../dist/runtime/tools.js";
import { openDatabase } from "../../../dist/state/db.js";
import {
  createOwnerMemoryItem,
  deleteOwnerMemoryItem,
  getMemoryItemById,
  listActiveRulesForPrompt,
  readMemoryItemForActor,
  revertAgentMemoryItem,
  searchMemoryItems,
  upsertAgentMemoryItem,
} from "../../../dist/state/memory.js";
import { SessionStore } from "../../../dist/state/session-store.js";
import { decodeText, encodeText } from "../../../dist/state/sql-primitives.js";
import { runProperty } from "../pbt-harness.mjs";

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
      // Scout & Reviewer are strictly read-only at ToolGate (forbid file write, exec, spawn_subagent)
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
      }

      // Tester enforces writeScope allowlist (**/*.test.*, **/*.spec.*, test/**, tests/**)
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

      // Workflow node session (workflowRunId != null) hard-blocks spawn_subagent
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

      // Coworker topic-scoped memory isolation
      const globalWrite = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        toolName: "memory_upsert",
        args: { scope: "global", summary: "x" },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(globalWrite.allowed, false);
      assert.equal(globalWrite.code, "scope_forbidden");

      const crossWrite = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        toolName: "memory_upsert",
        args: { scope: "topic", topicId: s.otherTopicId, summary: "x" },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(crossWrite.allowed, false);
      assert.equal(crossWrite.code, "scope_forbidden");

      const ownWrite = RoleToolPolicy.evaluate({
        sessionKind: "coworker",
        agentType: "worker",
        toolName: "memory_upsert",
        args: { scope: "topic", topicId: s.actorTopicId, summary: "ok" },
        actorTopicId: s.actorTopicId,
      });
      assert.equal(ownWrite.allowed, true);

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
    memoryUpsert: () => ({}),
  });
  const secNames = secTools.map((t) => t.name);
  assert.deepEqual(secNames, [...secNames].sort(), "control-plane Position-0 tools must be sorted");
  assert.equal(secNames.length, SECRETARY_TOOL_IDS.length);

  const registry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);
  const workerTools = bindWorkerToolsForTopic("t1", registry, {});
  const workerNames = workerTools.map((t) => t.name);
  assert.deepEqual(
    workerNames,
    [...workerNames].sort(),
    "data-plane Position-0 tools must be sorted",
  );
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

function verifyMemoryFtsRecallAndRevertInvariants() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-mem-"));
  try {
    const db = openDatabase(join(dir, "memory.sqlite"));
    const store = new SessionStore(db);
    const topicA = store.createTopic({ title: "Topic Alpha" });
    const topicB = store.createTopic({ title: "Topic Beta" });

    for (let i = 0; i < 25; i += 1) {
      upsertAgentMemoryItem(db, {
        scope: "topic",
        topicId: topicB.id,
        actorRole: "coworker",
        actorTopicId: topicB.id,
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

    runProperty(
      "fts-recall-filters-active-topic-before-limit-and-revert-protects-rules",
      12,
      (rng, idx) => ({
        tag: `AlphaTag${idx}${Math.floor(rng() * 1000)}`,
      }),
      (s) => {
        const upserted = upsertAgentMemoryItem(db, {
          scope: "topic",
          topicId: topicA.id,
          actorRole: "coworker",
          actorTopicId: topicA.id,
          summary: `SharedKeyword ${s.tag}`,
          detail: `detail ${s.tag}`,
        });
        assert.equal(upserted.ok, true);
        const exp = upserted.item;

        const createdRule = createOwnerMemoryItem(db, {
          scope: "topic",
          topicId: topicA.id,
          kind: "rule",
          summary: `OwnerRule ${s.tag}`,
          detail: `must keep ${s.tag}`,
        });
        assert.equal(createdRule.ok, true);
        const rule = createdRule.item;

        const overwriteRule = upsertAgentMemoryItem(db, {
          scope: "topic",
          topicId: topicA.id,
          actorRole: "coworker",
          actorTopicId: topicA.id,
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
          query: `SharedKeyword ${s.tag}`,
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

        const ownerRevert = revertAgentMemoryItem(db, rule.id);
        assert.equal(ownerRevert.ok, false, "owner rule must never be reverted by agent rewind");

        const ownerDelete = deleteOwnerMemoryItem(db, rule.id);
        assert.equal(ownerDelete.ok, true, "human owner can explicitly delete owner rule");
        assert.equal(getMemoryItemById(db, rule.id), null);

        const reverted = revertAgentMemoryItem(db, exp.id);
        assert.equal(reverted.ok, true);
        assert.equal(getMemoryItemById(db, exp.id)?.status, "superseded");
      },
    );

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
  verifyMemoryFtsRecallAndRevertInvariants();
}

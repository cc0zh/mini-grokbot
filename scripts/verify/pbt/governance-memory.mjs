import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { createToolGate, wrapToolsWithGate } from "../../../dist/governance/tool-gate.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import {
  createOwnerMemoryItem,
  deleteOwnerMemoryItem,
  listMemoryItems,
  searchMemoryItems,
  updateOwnerMemoryItem,
  upsertAgentMemoryItem,
} from "../../../dist/state/memory.js";
import { syncTopicMemoryMirrors } from "../../../dist/state/memory-mirror.js";
import { runProperty } from "../pbt-harness.mjs";

async function verifyToolGateReadableReason() {
  const capReg = createTopicCapabilityRegistry((id) => (id === "t1" ? ["topic_memory"] : []));
  const cases = [
    {
      sessionKind: "secretary",
      toolName: "write_project_file",
      risk: "write",
      args: { path: "a.md" },
      expected: "secretary_tool_forbidden",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "dispatch_worker",
      risk: "control",
      args: {},
      expected: "worker_control_tool_forbidden",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "web_search",
      risk: "read",
      args: { query: "hi" },
      expected: "capability_not_mounted",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "memory_search",
      risk: "read",
      args: { topicId: "t2", query: "x" },
      expected: "cross_topic_denied",
    },
    {
      sessionKind: "worker",
      topicId: "t1",
      toolName: "memory_upsert",
      risk: "write",
      args: { scope: "global", summary: "a", detail: "b" },
      expected: "scope_forbidden",
    },
  ];
  for (const tc of cases) {
    const gate = createToolGate({
      runId: "r1",
      threadId: "th1",
      botId: "b1",
      hop: 0,
      sessionKind: tc.sessionKind,
      topicId: tc.topicId,
      capabilityRegistry: capReg,
    });
    const decision = gate.evaluate(tc.toolName, tc.risk, tc.args);
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, tc.expected);
    assert(
      typeof decision.reason === "string" && decision.reason.length >= 12,
      "reason must be readable",
    );
    const wrapped = wrapToolsWithGate(
      [
        {
          name: tc.toolName,
          label: tc.toolName,
          description: "",
          parameters: {},
          execute: async () => ({ content: [], details: {} }),
        },
      ],
      gate,
      () => tc.risk,
    );
    const out = await wrapped[0].execute("call-1", tc.args, new AbortController().signal);
    assert.equal(out.isError, true);
    const parsed = JSON.parse(out.content[0].text);
    assert.equal(parsed.code, tc.expected);
    assert.equal(parsed.reason, decision.reason, "wrapToolsWithGate must not swallow reason");
  }
}

function verifyMemoryThreeWayConsistency() {
  runProperty(
    "memory-three-way-consistency",
    6,
    (rng, idx) => ({
      extraRules: Math.floor(rng() * 3),
      seed: idx,
    }),
    ({ extraRules, seed }) => {
      const ws = mkdtempSync(path.join(tmpdir(), "pbt-mem-"));
      const db = openDatabase(":memory:");
      try {
        const store = new CommandDeskStore(db);
        const topic = store.createTopic({ title: `MemConsistency-${seed}`, workspacePath: ws });
        const extraSummaries = [];
        for (let i = 0; i < extraRules; i += 1) {
          const summary = `ExtraRule_${seed}_${i}`;
          const created = createOwnerMemoryItem(db, {
            scope: "topic",
            topicId: topic.id,
            kind: "rule",
            summary,
            detail: `ExtraDetail_${seed}_${i}`,
          });
          assert.equal(created.ok, true);
          extraSummaries.push(summary);
        }
        const r1 = createOwnerMemoryItem(db, {
          scope: "topic",
          topicId: topic.id,
          kind: "rule",
          summary: "RuleAlpha",
          detail: "DetailAlpha",
        });
        assert.equal(r1.ok, true);
        const e1 = upsertAgentMemoryItem(db, {
          actorRole: "worker",
          actorTopicId: topic.id,
          summary: "ExpOne",
          detail: "UniqueTokenOne",
        });
        assert.equal(e1.ok, true);
        const e2 = upsertAgentMemoryItem(db, {
          actorRole: "worker",
          actorTopicId: topic.id,
          summary: "ExpTwo",
          detail: "UniqueTokenTwo",
          supersedesId: e1.item.id,
        });
        assert.equal(e2.ok, true);
        updateOwnerMemoryItem(db, r1.item.id, {
          summary: "RuleAlphaUpdated",
          detail: "DetailAlphaUpdated",
        });
        syncTopicMemoryMirrors(db, topic.id, topic.title, ws);

        const ftsHit = searchMemoryItems(db, {
          query: "DetailAlphaUpdated",
          actorRole: "secretary",
          topicId: topic.id,
        });
        assert.equal(ftsHit.ok, true);
        assert(
          ftsHit.items.some((x) => x.id === r1.item.id),
          "FTS5 must match updated main table",
        );
        const rulesMd = readFileSync(path.join(ws, ".desk", "memory", "RULES.md"), "utf8");
        assert(rulesMd.includes("RuleAlphaUpdated"), "RULES.md mirror must match main table");
        for (const summary of extraSummaries) {
          assert(rulesMd.includes(summary), `RULES.md mirror must include ${summary}`);
        }

        deleteOwnerMemoryItem(db, e2.item.id);
        syncTopicMemoryMirrors(db, topic.id, topic.title, ws);
        const ftsGone = searchMemoryItems(db, {
          query: "UniqueTokenTwo",
          actorRole: "secretary",
          topicId: topic.id,
        });
        assert.equal(ftsGone.items.length, 0, "deleted item must be removed from FTS5");
        const active = listMemoryItems(db, { topicId: topic.id, status: "active" });
        assert(
          active.some((x) => x.id === e1.item.id),
          "superseded item restored on delete",
        );
      } finally {
        db.close();
        rmSync(ws, { recursive: true, force: true });
      }
    },
    (s) => (s.extraRules > 0 ? [{ ...s, extraRules: 0 }] : []),
  );
}

export default async function verifyGovernanceMemoryPbt() {
  await verifyToolGateReadableReason();
  verifyMemoryThreeWayConsistency();
}

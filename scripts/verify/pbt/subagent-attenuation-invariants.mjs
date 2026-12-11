import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CAPABILITY_PACK_IDS,
  isToolAllowedAtDepth,
  MAX_CALLER_DEPTH,
  TOOL_CATALOG,
  WORKER_TOOL_IDS,
} from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { SnapshotMergePolicy } from "../../../dist/governance/snapshot-policy.js";
import { createToolGate, RoleToolPolicy } from "../../../dist/governance/tool-gate.js";
import { inspectReceiptForActor } from "../../../dist/orchestration/receipt-and-ask-ops.js";
import { collectCascadingRewindSubtreeInTx } from "../../../dist/orchestration/subagent-operations.js";
import { bindWorkerToolsForTopic, toolRisk } from "../../../dist/runtime/tools.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import { getMemoryItemById, upsertAgentMemoryItem } from "../../../dist/state/memory.js";
import { SnapshotStore } from "../../../dist/state/snapshot-store.js";
import { scanWorkspaceManifest } from "../../../dist/state/workspace-fs.js";
import { materializeCowSandbox, teardownSandboxDir } from "../../../dist/state/workspace-stage.js";
import { runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };
const WRITE_TOOL_IDS = [
  "write_project_file",
  "edit_project_file",
  "run_project_script",
  "memory_upsert",
];
const DEPTH_LIMITED_TOOL_IDS = ["spawn_subagent", "ask"];

function pickSubset(rng, items) {
  return items.filter(() => rng() > 0.45);
}

function verifyDepth2ToolStrippingAndDirectDenial() {
  runProperty(
    "s4-depth2-omits-spawn-and-ask-with-caller-depth-forbidden",
    32,
    (rng, idx) => ({
      idx,
      packs: pickSubset(rng, [...CAPABILITY_PACK_IDS]),
      sandboxMode: rng() < 0.5 ? "readonly_shared" : "cow_isolated",
      trustLevel: rng() < 0.5 ? "delegated" : "human",
    }),
    (s) => {
      assert.equal(isToolAllowedAtDepth("spawn_subagent", 1), true);
      assert.equal(isToolAllowedAtDepth("ask", 1), true);
      assert.equal(isToolAllowedAtDepth("spawn_subagent", 2), false);
      assert.equal(isToolAllowedAtDepth("ask", 2), false);

      const topicId = `topic-depth-${s.idx}`;
      const registry = createTopicCapabilityRegistry(() => s.packs);

      // Contrast: depth = 1 Co-Worker retains both spawn_subagent and ask
      const depth1Opts = {
        callerDepth: 1,
        allowedPacks: s.packs,
        sandboxMode: s.sandboxMode,
      };
      const depth1Resolved = registry.resolveAllowedWorkerTools(topicId, depth1Opts);
      const depth1Bound = bindWorkerToolsForTopic(topicId, registry, {}, depth1Opts).map(
        (t) => t.name,
      );
      for (const toolId of DEPTH_LIMITED_TOOL_IDS) {
        assert.equal(depth1Resolved.includes(toolId), true, `depth=1 must resolve ${toolId}`);
        assert.equal(depth1Bound.includes(toolId), true, `depth=1 must bind ${toolId}`);
      }

      // Invariant: depth = 2 subagent physically omits BOTH spawn_subagent and ask
      const depth2Opts = {
        callerDepth: 2,
        allowedPacks: s.packs,
        sandboxMode: s.sandboxMode,
      };
      const depth2Resolved = registry.resolveAllowedWorkerTools(topicId, depth2Opts);
      const depth2Bound = bindWorkerToolsForTopic(topicId, registry, {}, depth2Opts).map(
        (t) => t.name,
      );
      assert.deepEqual(
        depth2Bound,
        [...depth2Bound].sort(),
        "depth=2 Position-0 tools must remain alphabetically sorted",
      );
      assert.deepEqual(new Set(depth2Bound), new Set(depth2Resolved));

      const gate = createToolGate({
        runId: `run-d2-${s.idx}`,
        threadId: `subagent-d2-${s.idx}`,
        sessionKind: "coworker",
        trustLevel: s.trustLevel,
        actorTopicId: topicId,
        capabilityRegistry: registry,
        sandboxMode: s.sandboxMode,
        callerDepth: 2,
        allowedPacks: s.packs,
      });

      for (const toolId of DEPTH_LIMITED_TOOL_IDS) {
        assert.equal(
          depth2Resolved.includes(toolId),
          false,
          `depth=2 resolved tools must omit ${toolId}`,
        );
        assert.equal(
          depth2Bound.includes(toolId),
          false,
          `depth=2 bound tools must omit ${toolId}`,
        );

        const policyRes = RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          toolName: toolId,
          args: { topicId },
          trustLevel: s.trustLevel,
          actorTopicId: topicId,
          capabilityRegistry: registry,
          sandboxMode: s.sandboxMode,
          callerDepth: 2,
          allowedPacks: s.packs,
        });
        assert.equal(policyRes.allowed, false);
        assert.equal(policyRes.code, "caller_depth_forbidden");

        const gateRes = gate.evaluate(toolId, toolRisk(toolId), { topicId });
        assert.equal(gateRes.allowed, false);
        assert.equal(gateRes.code, "caller_depth_forbidden");
      }
    },
  );
}

function verifyPackAttenuationAndScoutReadonlyWriteBlocking() {
  runProperty(
    "s4-pack-attenuation-and-scout-readonly-write-blocking",
    32,
    (rng, idx) => ({
      idx,
      parentPacks: pickSubset(rng, [...CAPABILITY_PACK_IDS]),
      requestedPacks: rng() < 0.15 ? null : pickSubset(rng, [...CAPABILITY_PACK_IDS]),
      parentDepth: idx % 3, // 0, 1, 2
    }),
    (s) => {
      const childDepth = s.parentDepth + 1;
      const capCheck = SnapshotMergePolicy.validateChildCapabilities({
        parentDepth: s.parentDepth,
        childDepth,
        parentPacks: s.parentPacks,
        requestedPacks: s.requestedPacks,
      });

      const parentSet = new Set(s.parentPacks);
      const hasEscalation =
        Array.isArray(s.requestedPacks) && s.requestedPacks.some((p) => !parentSet.has(p));

      if (childDepth > MAX_CALLER_DEPTH) {
        assert.equal(capCheck.ok, false);
        assert.equal(capCheck.code, "depth_limit_exceeded");
      } else if (hasEscalation) {
        assert.equal(capCheck.ok, false);
        assert.equal(capCheck.code, "capability_pack_escalation");
      } else {
        assert.equal(capCheck.ok, true);
        const expectedPacks = s.requestedPacks === null ? s.parentPacks : s.requestedPacks;
        assert.deepEqual(new Set(capCheck.allowedPacks), new Set(expectedPacks));
        for (const pack of capCheck.allowedPacks) {
          assert.equal(parentSet.has(pack), true, "child pack must be subset of parent packs");
        }
      }

      // Verify scout (readonly_shared) blocks 100% of risk === "write" tools across all mounted packs
      const topicId = `topic-scout-${s.idx}`;
      const fullRegistry = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);
      const effectiveChildPacks = capCheck.ok ? capCheck.allowedPacks : s.parentPacks;
      const effectiveSet = new Set(effectiveChildPacks);

      const scoutOpts = {
        callerDepth: 2,
        allowedPacks: effectiveChildPacks,
        sandboxMode: "readonly_shared",
      };
      const scoutBound = bindWorkerToolsForTopic(topicId, fullRegistry, {}, scoutOpts).map(
        (t) => t.name,
      );
      const scoutGate = createToolGate({
        runId: `run-scout-${s.idx}`,
        threadId: `scout-${s.idx}`,
        sessionKind: "coworker",
        trustLevel: "delegated",
        actorTopicId: topicId,
        capabilityRegistry: fullRegistry,
        sandboxMode: "readonly_shared",
        callerDepth: 2,
        allowedPacks: effectiveChildPacks,
      });

      // Confirm every risk === "write" tool in WORKER_TOOL_IDS is covered
      const catalogWriteTools = WORKER_TOOL_IDS.filter((id) => TOOL_CATALOG[id].risk === "write");
      for (const expectedWrite of WRITE_TOOL_IDS) {
        assert.equal(
          catalogWriteTools.includes(expectedWrite),
          true,
          `${expectedWrite} must have risk === "write"`,
        );
      }

      for (const toolId of catalogWriteTools) {
        assert.equal(
          scoutBound.includes(toolId),
          false,
          `scout must never advertise write tool ${toolId}`,
        );
        const pack = TOOL_CATALOG[toolId].capabilityPack;
        const packMounted = pack === undefined || effectiveSet.has(pack);
        const policyRes = RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          toolName: toolId,
          args: { topicId },
          trustLevel: "delegated",
          actorTopicId: topicId,
          capabilityRegistry: fullRegistry,
          sandboxMode: "readonly_shared",
          callerDepth: 2,
          allowedPacks: effectiveChildPacks,
        });
        assert.equal(policyRes.allowed, false);
        assert.equal(
          policyRes.code,
          packMounted ? "readonly_sandbox_write_forbidden" : "capability_not_mounted",
        );

        const gateRes = scoutGate.evaluate(toolId, toolRisk(toolId), { topicId });
        assert.equal(gateRes.allowed, false);
        assert.equal(
          gateRes.code,
          packMounted ? "readonly_sandbox_write_forbidden" : "capability_not_mounted",
        );
      }

      // Also verify with ALL packs mounted on scout so all 4 write tools specifically hit readonly_sandbox_write_forbidden
      const allPackScoutGate = createToolGate({
        runId: `run-scout-all-${s.idx}`,
        threadId: `scout-all-${s.idx}`,
        sessionKind: "coworker",
        trustLevel: "delegated",
        actorTopicId: topicId,
        capabilityRegistry: fullRegistry,
        sandboxMode: "readonly_shared",
        callerDepth: 2,
        allowedPacks: [...CAPABILITY_PACK_IDS],
      });
      for (const toolId of WRITE_TOOL_IDS) {
        const policyRes = RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          toolName: toolId,
          args: { topicId },
          trustLevel: "delegated",
          actorTopicId: topicId,
          capabilityRegistry: fullRegistry,
          sandboxMode: "readonly_shared",
          callerDepth: 2,
          allowedPacks: [...CAPABILITY_PACK_IDS],
        });
        assert.equal(policyRes.allowed, false);
        assert.equal(policyRes.code, "readonly_sandbox_write_forbidden");

        const gateRes = allPackScoutGate.evaluate(toolId, toolRisk(toolId), { topicId });
        assert.equal(gateRes.allowed, false);
        assert.equal(gateRes.code, "readonly_sandbox_write_forbidden");
      }

      // Verify packs dropped from parent -> child are denied with capability_not_mounted even in cow_isolated
      for (const toolId of WORKER_TOOL_IDS) {
        const pack = TOOL_CATALOG[toolId].capabilityPack;
        if (!pack || effectiveSet.has(pack)) continue;
        const policyRes = RoleToolPolicy.evaluate({
          sessionKind: "coworker",
          toolName: toolId,
          args: { topicId },
          trustLevel: "delegated",
          actorTopicId: topicId,
          capabilityRegistry: fullRegistry,
          sandboxMode: "cow_isolated",
          callerDepth: 2,
          allowedPacks: effectiveChildPacks,
        });
        assert.equal(policyRes.allowed, false);
        assert.equal(policyRes.code, "capability_not_mounted");
      }
    },
  );
}

function isStrictAncestorInSameTopic(nodesById, ancestorId, descendantId) {
  const ancestor = nodesById.get(ancestorId);
  let cur = nodesById.get(descendantId);
  if (!ancestor || !cur || ancestor.topicId !== cur.topicId) return false;
  for (let hop = 0; hop <= 4 && cur; hop += 1) {
    if (cur.topicId !== ancestor.topicId) return false;
    if (cur.parentId === ancestorId) return true;
    cur = cur.parentId ? nodesById.get(cur.parentId) : undefined;
  }
  return false;
}

function verifyInspectReceiptLineageIsolation() {
  runProperty(
    "s4-inspect-receipt-strict-same-topic-ancestor-lineage",
    24,
    (rng, idx) => ({
      idx,
      a1ChildCount: 2 + Math.floor(rng() * 2), // 2..3 siblings under parent A1
      a1GrandchildCount: 1 + Math.floor(rng() * 2), // 1..2 grandchildren
      a2ChildCount: 1 + Math.floor(rng() * 2), // 1..2 children under sibling parent A2
      useNullActorTopic: rng() < 0.3,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-lineage-${s.idx}-`));
      const wsA = join(root, "ws-a");
      const wsB = join(root, "ws-b");
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });
      writeFileSync(join(wsA, "info.txt"), `topicA-seed-${s.idx}\n`, "utf8");
      writeFileSync(join(wsB, "info.txt"), `topicB-seed-${s.idx}\n`, "utf8");

      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db);
      try {
        const topicA = store.createTopic({ title: `LineageA-${s.idx}`, workspacePath: wsA });
        const topicB = store.createTopic({ title: `LineageB-${s.idx}`, workspacePath: wsB });

        const nodes = [];
        const addWorker = ({ topicId, ws, name, parentId, depth }) => {
          const w = store.createWorkerSession({
            topicId,
            name,
            parentThreadId: parentId,
            depth,
            workerState: "done",
          });
          const { runId } = store.startRun({
            threadId: w.id,
            submissionId: randomUUID(),
            userText: `read info for ${name}`,
            ownerKind: "system",
          });
          store.completeRun({ threadId: w.id, runId, replyText: `done ${name}` });
          const marker = `MARKER_${name}_${s.idx}`;
          const recorded = store.receipts.recordTurnExecutions({
            threadId: w.id,
            runId,
            workspacePath: ws,
            executions: [
              {
                seq: 1,
                toolCallId: `tc_${randomUUID().slice(0, 8)}`,
                toolName: "read_project_file",
                args: { path: "info.txt" },
                ok: true,
                durationMs: 5,
                rawOutput: JSON.stringify({ ok: true, content: `${marker}\nline2` }),
              },
            ],
          });
          assert.equal(recorded.length, 1);
          const node = {
            id: w.id,
            topicId,
            parentId,
            depth,
            receiptId: recorded[0].receiptId,
            marker,
          };
          nodes.push(node);
          return node;
        };

        const parentA1 = addWorker({
          topicId: topicA.id,
          ws: wsA,
          name: "parentA1",
          parentId: null,
          depth: 0,
        });
        const parentA2 = addWorker({
          topicId: topicA.id,
          ws: wsA,
          name: "parentA2",
          parentId: null,
          depth: 1,
        });
        const a1Children = [];
        for (let i = 0; i < s.a1ChildCount; i += 1) {
          a1Children.push(
            addWorker({
              topicId: topicA.id,
              ws: wsA,
              name: `a1_child_${i}`,
              parentId: parentA1.id,
              depth: 1,
            }),
          );
        }
        for (let i = 0; i < s.a1GrandchildCount; i += 1) {
          addWorker({
            topicId: topicA.id,
            ws: wsA,
            name: `a1_grandchild_${i}`,
            parentId: a1Children[i % a1Children.length].id,
            depth: 2,
          });
        }
        for (let i = 0; i < s.a2ChildCount; i += 1) {
          addWorker({
            topicId: topicA.id,
            ws: wsA,
            name: `a2_child_${i}`,
            parentId: parentA2.id,
            depth: 2,
          });
        }

        const parentB1 = addWorker({
          topicId: topicB.id,
          ws: wsB,
          name: "parentB1",
          parentId: null,
          depth: 1,
        });
        addWorker({
          topicId: topicB.id,
          ws: wsB,
          name: "b1_child_0",
          parentId: parentB1.id,
          depth: 2,
        });

        const nodesById = new Map(nodes.map((n) => [n.id, n]));
        const stats = {
          selfAllowed: 0,
          ancestorAllowed: 0,
          childToParentDenied: 0,
          siblingDenied: 0,
          crossTopicDenied: 0,
        };

        for (const actor of nodes) {
          for (const owner of nodes) {
            const isSelf = actor.id === owner.id;
            const isAncestor =
              !isSelf && isStrictAncestorInSameTopic(nodesById, actor.id, owner.id);
            const expectedAllowed = isSelf || isAncestor;

            const res = inspectReceiptForActor(
              { store },
              {
                actorRole: "coworker",
                actorThreadId: actor.id,
                actorTopicId: s.useNullActorTopic ? null : actor.topicId,
                input: { receiptId: owner.receiptId },
              },
            );

            if (expectedAllowed) {
              assert.equal(
                res.ok,
                true,
                `expected ALLOW for actor=${actor.id}(d=${actor.depth}) -> owner=${owner.id}(d=${owner.depth}), got ${JSON.stringify(res)}`,
              );
              assert(
                String(res.content).includes(owner.marker),
                "inspected receipt content must match owner marker",
              );
              if (isSelf) stats.selfAllowed += 1;
              else stats.ancestorAllowed += 1;
            } else {
              assert.equal(
                res.ok,
                false,
                `expected FORBIDDEN for actor=${actor.id} -> owner=${owner.id}`,
              );
              assert.equal(res.code, "forbidden");
              if (actor.topicId !== owner.topicId) stats.crossTopicDenied += 1;
              else if (actor.parentId && actor.parentId === owner.parentId)
                stats.siblingDenied += 1;
              else if (isStrictAncestorInSameTopic(nodesById, owner.id, actor.id)) {
                stats.childToParentDenied += 1;
              }
            }
          }
        }

        assert(stats.selfAllowed >= 6, "must verify self receipt access");
        assert(stats.ancestorAllowed >= 3, "must verify ancestor->descendant access");
        assert(stats.childToParentDenied >= 3, "must verify child->parent denial");
        assert(stats.siblingDenied >= 2, "must verify sibling->sibling denial");
        assert(stats.crossTopicDenied >= 10, "must verify cross-topic denial");
      } finally {
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

function verifyCascadingRewindSubtreeAndZeroLeakedSandboxes() {
  runProperty(
    "s4-cascading-rewind-drops-descendants-memories-and-sandboxes",
    16,
    (rng, idx) => ({
      idx,
      parentCount: 1 + Math.floor(rng() * 3), // 1..3 Co-Worker branches
      childrenPerParent: [
        1 + Math.floor(rng() * 3),
        1 + Math.floor(rng() * 3),
        1 + Math.floor(rng() * 3),
      ],
      memsPerSnap: 1 + Math.floor(rng() * 2), // 1..2 staged memories per snapshot
      cowRatio: 0.35 + rng() * 0.45,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-pbt-rewind-${s.idx}-`));
      const sandboxParent = join(root, "sandboxes");
      const ws = join(root, "workspace");
      mkdirSync(ws, { recursive: true });
      mkdirSync(sandboxParent, { recursive: true });
      writeFileSync(join(ws, "main.txt"), `base-${s.idx}\n`, "utf8");

      const db = openDatabase(join(root, "desk.sqlite"));
      const store = new DeskStore(db);
      const createdSandboxes = [];
      try {
        const topic = store.createTopic({ title: `Rewind-${s.idx}`, workspacePath: ws });
        const baseManifest = scanWorkspaceManifest(ws);
        const rootSnap = SnapshotStore.ensureRootSnapshot(db, {
          topicId: topic.id,
          baseManifest,
        });

        // Mainline active memory must survive cascading snapshot rewind
        const mainlineMem = upsertAgentMemoryItem(db, {
          summary: `Mainline active memory ${s.idx}`,
          detail: "Belongs to mainline, not staged in a branch snapshot.",
          scope: "topic",
          topicId: topic.id,
          actorRole: "coworker",
          actorTopicId: topic.id,
        });
        assert.equal(mainlineMem.ok, true);

        const checkpointCreatedAt = new Date(Date.now() - 60_000).toISOString();
        const parentWorkers = [];
        const allSubagentIds = [];
        const allBranchSnapIds = [];
        const allStagedMemIds = [];

        for (let p = 0; p < s.parentCount; p += 1) {
          const parentSnapId = randomUUID();
          const parentMat = materializeCowSandbox({
            workspacePath: ws,
            snapshotId: parentSnapId,
            baseManifest,
            env: { DESK_SANDBOX_ROOT: sandboxParent },
          });
          createdSandboxes.push(parentMat.sandboxDir);
          const parentWorker = store.createWorkerSession({
            topicId: topic.id,
            name: `coworker-${p}`,
            depth: 1,
            activeSnapshotId: null,
            workerState: "done",
          });
          const parentSnap = SnapshotStore.forkSnapshot(db, {
            id: parentSnapId,
            topicId: topic.id,
            parentSnapshotId: rootSnap.id,
            ownerThreadId: parentWorker.id,
            branchKey: `coworker-${p}`,
            sandboxMode: "cow_isolated",
            sandboxRelDir: parentMat.sandboxDir,
            baseManifest,
          });
          store.updateWorkerSnapshotBinding(parentWorker.id, { activeSnapshotId: parentSnap.id });
          parentWorkers.push(parentWorker);
          allBranchSnapIds.push(parentSnap.id);

          for (let m = 0; m < s.memsPerSnap; m += 1) {
            const mem = upsertAgentMemoryItem(db, {
              summary: `Parent ${p} staged ${m}`,
              detail: `staged-parent-${s.idx}-${p}-${m}`,
              scope: "topic",
              topicId: topic.id,
              actorRole: "coworker",
              actorTopicId: topic.id,
              snapshotId: parentSnap.id,
            });
            assert.equal(mem.ok, true);
            allStagedMemIds.push(mem.item.id);
          }

          const childCount = s.childrenPerParent[p] ?? 1;
          for (let c = 0; c < childCount; c += 1) {
            const isSubworker = (p + c) % 2 === 0 || c / Math.max(1, childCount) < s.cowRatio;
            const childSnapId = randomUUID();
            let childSandboxDir = null;
            if (isSubworker) {
              childSandboxDir = materializeCowSandbox({
                workspacePath: ws,
                snapshotId: childSnapId,
                baseManifest,
                env: { DESK_SANDBOX_ROOT: sandboxParent },
              }).sandboxDir;
              createdSandboxes.push(childSandboxDir);
            }
            const childWorker = store.createWorkerSession({
              topicId: topic.id,
              name: `sub-${p}-${c}`,
              parentThreadId: parentWorker.id,
              depth: 2,
              activeSnapshotId: null,
              workerState: "running",
            });
            const childSnap = SnapshotStore.forkSnapshot(db, {
              id: childSnapId,
              topicId: topic.id,
              parentSnapshotId: parentSnap.id,
              ownerThreadId: childWorker.id,
              branchKey: `sub-${p}-${c}`,
              sandboxMode: isSubworker ? "cow_isolated" : "readonly_shared",
              sandboxRelDir: childSandboxDir,
              baseManifest,
            });
            store.updateWorkerSnapshotBinding(childWorker.id, { activeSnapshotId: childSnap.id });
            allSubagentIds.push(childWorker.id);
            allBranchSnapIds.push(childSnap.id);

            for (let m = 0; m < s.memsPerSnap; m += 1) {
              const mem = upsertAgentMemoryItem(db, {
                summary: `Sub ${p}-${c} staged ${m}`,
                detail: `staged-sub-${s.idx}-${p}-${c}-${m}`,
                scope: "topic",
                topicId: topic.id,
                actorRole: "coworker",
                actorTopicId: topic.id,
                snapshotId: childSnap.id,
              });
              assert.equal(mem.ok, true);
              allStagedMemIds.push(mem.item.id);
            }
          }
        }

        assert(createdSandboxes.length >= 2, "must create multiple real sandboxes before rewind");
        for (const dir of createdSandboxes) {
          assert.equal(existsSync(dir), true, `sandbox dir must exist prior to rewind: ${dir}`);
        }

        const result = store.transaction(() =>
          collectCascadingRewindSubtreeInTx(store, {
            topicId: topic.id,
            checkpointCreatedAt,
            rewoundThreadIds: parentWorkers.map((w) => w.id),
          }),
        );

        for (const dir of result.sandboxDirs) {
          teardownSandboxDir(dir);
        }

        // Assert every descendant subagent is paused and active_snapshot_id cleared
        for (const subId of allSubagentIds) {
          const sub = store.getWorkerSession(subId);
          assert.equal(sub?.workerState, "paused", `subagent ${subId} must be paused`);
          assert.equal(
            sub?.activeSnapshotId,
            null,
            `subagent ${subId} must have active_snapshot_id cleared`,
          );
        }
        // Assert every branch snapshot is dropped and sandboxRelDir cleared
        for (const snapId of allBranchSnapIds) {
          const snap = SnapshotStore.getById(db, snapId);
          assert.equal(snap?.status, "dropped", `snapshot ${snapId} must be dropped`);
          assert.equal(snap?.sandboxRelDir, null, `snapshot ${snapId} sandboxRelDir must be null`);
        }
        // Assert every staged memory is dropped while mainline memory stays active
        assert.equal(result.droppedMemories, allStagedMemIds.length);
        for (const memId of allStagedMemIds) {
          const mem = getMemoryItemById(db, memId);
          assert.equal(mem?.status, "dropped", `staged memory ${memId} must be dropped`);
          assert.equal(mem?.snapshotId, null, `staged memory ${memId} snapshotId must be null`);
        }
        const mainNow = getMemoryItemById(db, mainlineMem.item.id);
        assert.equal(mainNow?.status, "active", "mainline active memory must survive rewind");

        // Assert ZERO leaked sandbox directories on disk
        for (const dir of createdSandboxes) {
          assert.equal(existsSync(dir), false, `leaked sandbox dir after rewind: ${dir}`);
        }
        const wsSandboxBucket = dirname(createdSandboxes[0]);
        assert.deepEqual(
          existsSync(wsSandboxBucket) ? readdirSync(wsSandboxBucket) : [],
          [],
          "workspace sandbox bucket must contain 0 leaked directories after cascading rewind",
        );
      } finally {
        for (const dir of createdSandboxes) teardownSandboxDir(dir);
        db.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

export default async function verifySubagentAttenuationInvariants() {
  verifyDepth2ToolStrippingAndDirectDenial();
  verifyPackAttenuationAndScoutReadonlyWriteBlocking();
  verifyInspectReceiptLineageIsolation();
  verifyCascadingRewindSubtreeAndZeroLeakedSandboxes();
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "vitest";
import {
  CAPABILITY_PACK_IDS,
  type CapabilityPackId,
  type SnapshotSandboxMode,
} from "../../shared/agent-primitives.js";
import { MAX_CALLER_DEPTH } from "../infra/agent-catalog.js";
import { type PbtRng, runProperty } from "../infra/pbt-test-fixture.js";
import {
  diffManifests,
  type WorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../infra/workspace-manifest.js";
import { createTopicCapabilityRegistry } from "../tools/capabilities.js";
import { createToolGate, RoleToolPolicy } from "../tools/tool-gate.js";
import { createToolPolicyRegistryView } from "../tools/tool-spec.js";
import { SnapshotMergePolicy } from "./snapshot-policy.js";
import type { SnapshotMergeBranchInput } from "./snapshot-types.js";

const SYNTHETIC_POLICY_VIEW = createToolPolicyRegistryView([
  {
    id: "read_project_file",
    label: "read",
    progressPhrase: "read",
    risk: "read",
    capabilityPack: "project_fs",
    fileAccess: "read",
  },
  {
    id: "write_project_file",
    label: "write",
    progressPhrase: "write",
    risk: "write",
    capabilityPack: "project_fs",
    fileAccess: "write",
  },
  {
    id: "run_project_script",
    label: "exec",
    progressPhrase: "exec",
    risk: "write",
    capabilityPack: "project_exec",
    scriptExecution: true,
  },
  {
    id: "memory_read",
    label: "mem_read",
    progressPhrase: "mem_read",
    risk: "read",
    capabilityPack: "topic_memory",
  },
  {
    id: "memory_rule_write",
    label: "mem_write",
    progressPhrase: "mem_write",
    risk: "write",
    capabilityPack: "topic_memory",
  },
  {
    id: "web_search",
    label: "web",
    progressPhrase: "web",
    risk: "read",
    capabilityPack: "web_search_fetch",
  },
  {
    id: "ask",
    label: "ask",
    progressPhrase: "ask",
    risk: "control",
    workerBuiltIn: true,
    maxCallerDepth: 1,
  },
  {
    id: "spawn_subagent",
    label: "spawn",
    progressPhrase: "spawn",
    risk: "control",
    workerBuiltIn: true,
    maxCallerDepth: 1,
  },
  {
    id: "activate_skill",
    label: "skill",
    progressPhrase: "skill",
    risk: "read",
    workerBuiltIn: true,
  },
]);

const IS_FORMAL_FULL =
  process.env.FORMAL_FULL === "1" ||
  Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

function makeManifestEntry(content: string, mtimeMs = 1_700_000_000_000): WorkspaceManifestEntry {
  const bytes = new TextEncoder().encode(content);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.byteLength,
    mtimeMs,
  };
}

function referenceTreeSha256(manifest: Readonly<WorkspaceManifest>): string {
  const hash = createHash("sha256");
  for (const relPath of Object.keys(manifest).sort()) {
    const entry = manifest[relPath];
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.sha256}\0${entry.size}\n`);
  }
  return hash.digest("hex");
}

function pickRandomSubset<T>(rng: PbtRng, items: readonly T[]): T[] {
  return items.filter(() => rng() > 0.5);
}

interface DisjointMergeSample {
  readonly idx: number;
  readonly baseManifest: WorkspaceManifest;
  readonly liveManifest: WorkspaceManifest;
  readonly branches: SnapshotMergeBranchInput[];
}

function* shrinkDisjointMergeSample(s: DisjointMergeSample): Iterable<DisjointMergeSample> {
  if (s.branches.length > 2) {
    for (let i = 0; i < s.branches.length; i += 1) {
      yield { ...s, branches: [...s.branches.slice(0, i), ...s.branches.slice(i + 1)] };
    }
  }
  const allPaths = new Set([
    ...Object.keys(s.baseManifest),
    ...Object.keys(s.liveManifest),
    ...s.branches.flatMap((b) => [...Object.keys(b.headManifest), ...Object.keys(b.readSet)]),
  ]);
  if (allPaths.size > 1) {
    for (const dropPath of allPaths) {
      const omit = <V>(obj: Readonly<Record<string, V>>): Record<string, V> => {
        const next = { ...obj };
        delete next[dropPath];
        return next;
      };
      yield {
        ...s,
        baseManifest: omit(s.baseManifest),
        liveManifest: omit(s.liveManifest),
        branches: s.branches.map((b) => ({
          ...b,
          headManifest: omit(b.headManifest),
          readSet: omit(b.readSet),
        })),
      };
    }
  }
}

interface AttenuationSample {
  readonly idx: number;
  readonly parentDepth: number;
  readonly childDepth: number;
  readonly parentPacks: CapabilityPackId[];
  readonly requestedPacks: CapabilityPackId[] | undefined;
  readonly sandboxMode: SnapshotSandboxMode;
  readonly evalDepth: number;
  readonly parentIndices: number[];
  readonly dropIdx: number;
}

function* shrinkAttenuationSample(s: AttenuationSample): Iterable<AttenuationSample> {
  if (s.parentPacks.length > 0) {
    for (let i = 0; i < s.parentPacks.length; i += 1) {
      yield {
        ...s,
        parentPacks: [...s.parentPacks.slice(0, i), ...s.parentPacks.slice(i + 1)],
      };
    }
  }
  if (Array.isArray(s.requestedPacks) && s.requestedPacks.length > 0) {
    for (let i = 0; i < s.requestedPacks.length; i += 1) {
      yield {
        ...s,
        requestedPacks: [...s.requestedPacks.slice(0, i), ...s.requestedPacks.slice(i + 1)],
      };
    }
  }
  if (s.parentIndices.length > 2) {
    const nextLen = s.parentIndices.length - 1;
    yield {
      ...s,
      parentIndices: s.parentIndices.slice(0, nextLen),
      dropIdx: Math.min(s.dropIdx, nextLen - 1),
    };
  }
}

interface ManifestDiffSample {
  readonly before: WorkspaceManifest;
  readonly after: WorkspaceManifest;
}

function* shrinkManifestDiffSample(s: ManifestDiffSample): Iterable<ManifestDiffSample> {
  const keys = [...new Set([...Object.keys(s.before), ...Object.keys(s.after)])];
  if (keys.length <= 1) return;
  for (const k of keys) {
    const nextBefore = { ...s.before };
    const nextAfter = { ...s.after };
    delete nextBefore[k];
    delete nextAfter[k];
    yield { before: nextBefore, after: nextAfter };
  }
}

describe("SnapshotMergePolicy & Capability Attenuation property-based verification", () => {
  it("i3-disjoint-merge-policy-exact-iff", async () => {
    const universe = [
      "a.txt",
      "b.txt",
      "c.txt",
      "d.txt",
      "dir/e.txt",
      "dir/f.txt",
      "dir/g.txt",
      "h.txt",
    ];
    await runProperty(
      "i3-disjoint-merge-policy-exact-iff",
      IS_FORMAL_FULL ? 48 : 16,
      (rng, idx) => {
        const branchCount = 2 + Math.floor(rng() * 3);
        const forceClean = idx % 3 === 0;
        const baseManifest: WorkspaceManifest = {};
        for (const rel of universe) {
          if (rng() > 0.2) {
            baseManifest[rel] = makeManifestEntry(`base-${idx}-${rel}`);
          }
        }
        const liveManifest: WorkspaceManifest = { ...baseManifest };
        for (const rel of universe) {
          const shouldDrift = forceClean ? false : rng() < 0.18;
          if (shouldDrift) {
            if (liveManifest[rel] && rng() < 0.35) {
              delete liveManifest[rel];
            } else {
              liveManifest[rel] = makeManifestEntry(`live-drift-${idx}-${rel}`);
            }
          }
        }

        const branches: SnapshotMergeBranchInput[] = [];
        const claimedCleanWrites = new Set<string>();
        const claimedCleanReads = new Set<string>();

        for (let b = 0; b < branchCount; b += 1) {
          const headManifest: WorkspaceManifest = { ...baseManifest };
          const readSet: Record<string, string> = {};
          const writeTargets = forceClean
            ? universe.filter((rel) => {
                if (claimedCleanWrites.has(rel) || claimedCleanReads.has(rel)) return false;
                if (rng() < 0.25) {
                  claimedCleanWrites.add(rel);
                  return true;
                }
                return false;
              })
            : universe.filter(() => rng() < 0.28);

          for (const rel of writeTargets) {
            if (headManifest[rel] && rng() < 0.3) {
              delete headManifest[rel];
            } else {
              headManifest[rel] = makeManifestEntry(`branch-${b}-${idx}-${rel}`);
            }
          }

          const readTargets = forceClean
            ? universe.filter((rel) => {
                if (claimedCleanWrites.has(rel) && !writeTargets.includes(rel)) return false;
                if (rng() < 0.25) {
                  claimedCleanReads.add(rel);
                  return true;
                }
                return false;
              })
            : universe.filter(() => rng() < 0.28);

          for (const rel of readTargets) {
            readSet[rel] = baseManifest[rel]?.sha256 ?? "absent";
          }
          branches.push({
            snapshotId: `snap-${b}`,
            headManifest,
            readSet,
          });
        }
        return { idx, baseManifest, liveManifest, branches };
      },
      (s) => {
        const writersByPath = new Map<string, Set<number>>();
        const readersByPath = new Map<string, Set<number>>();
        for (let b = 0; b < s.branches.length; b += 1) {
          const br = s.branches[b];
          if (!br) continue;
          const wSet = SnapshotMergePolicy.diffManifests(s.baseManifest, br.headManifest);
          for (const change of wSet) {
            let ws = writersByPath.get(change.path);
            if (!ws) {
              ws = new Set();
              writersByPath.set(change.path, ws);
            }
            ws.add(b);
          }
          for (const rPath of Object.keys(br.readSet)) {
            let rs = readersByPath.get(rPath);
            if (!rs) {
              rs = new Set();
              readersByPath.set(rPath, rs);
            }
            rs.add(b);
          }
        }

        const ww = new Set<string>();
        const rw = new Set<string>();
        const drift = new Set<string>();
        const touched = new Set([...writersByPath.keys(), ...readersByPath.keys()]);
        for (const rel of touched) {
          const writers = writersByPath.get(rel) ?? new Set<number>();
          const readers = readersByPath.get(rel) ?? new Set<number>();
          if (writers.size > 1) ww.add(rel);
          for (const rIdx of readers) {
            for (const wIdx of writers) {
              if (rIdx !== wIdx) rw.add(rel);
            }
          }
          if (s.liveManifest[rel]?.sha256 !== s.baseManifest[rel]?.sha256) {
            drift.add(rel);
          }
        }

        const expectedClean = ww.size === 0 && rw.size === 0 && drift.size === 0;
        const res = SnapshotMergePolicy.evaluateDisjointMerge({
          baseManifest: s.baseManifest,
          liveManifest: s.liveManifest,
          branches: s.branches,
        });

        assert.equal(res.conflictFree, expectedClean, "evaluateDisjointMerge iff violation");

        const expectedAllowRwClean = ww.size === 0 && drift.size === 0;
        const resAllowRw = SnapshotMergePolicy.evaluateDisjointMerge({
          baseManifest: s.baseManifest,
          liveManifest: s.liveManifest,
          branches: s.branches,
          allowReadWriteOverlap: true,
        });
        assert.equal(
          resAllowRw.conflictFree,
          expectedAllowRwClean,
          "evaluateDisjointMerge(allowReadWriteOverlap=true) iff violation",
        );
        if (!resAllowRw.conflictFree) {
          const expectedStrictPaths = [...new Set([...ww, ...drift])].sort();
          assert.deepEqual(resAllowRw.conflictingPaths, expectedStrictPaths);
          assert.equal(
            resAllowRw.reason,
            ww.size > 0 ? "write_write_conflict" : "live_workspace_drift",
          );
        } else {
          for (const br of s.branches) {
            for (const ch of SnapshotMergePolicy.diffManifests(s.baseManifest, br.headManifest)) {
              if (ch.change === "deleted") {
                assert.equal(Object.hasOwn(resAllowRw.mergedManifest, ch.path), false);
              } else {
                assert.equal(resAllowRw.mergedManifest[ch.path]?.sha256, ch.afterHash);
              }
            }
          }
        }

        if (!res.conflictFree) {
          const expectedPaths = [...new Set([...ww, ...rw, ...drift])].sort();
          assert.deepEqual(res.conflictingPaths, expectedPaths);
          const expectedPrimary =
            ww.size > 0
              ? "write_write_conflict"
              : rw.size > 0
                ? "read_write_conflict"
                : "live_workspace_drift";
          assert.equal(res.reason, expectedPrimary);
        } else {
          assert.equal(
            SnapshotMergePolicy.computeTreeSha256(res.mergedManifest),
            referenceTreeSha256(res.mergedManifest),
          );
          for (const [rel, entry] of Object.entries(s.liveManifest)) {
            if (!writersByPath.has(rel)) {
              assert.deepEqual(res.mergedManifest[rel], entry);
            }
          }
          for (const br of s.branches) {
            for (const ch of SnapshotMergePolicy.diffManifests(s.baseManifest, br.headManifest)) {
              if (ch.change === "deleted") {
                assert.equal(Object.hasOwn(res.mergedManifest, ch.path), false);
              } else {
                assert.equal(res.mergedManifest[ch.path]?.sha256, ch.afterHash);
              }
            }
          }
        }
      },
      shrinkDisjointMergeSample,
    );
  });

  it("i4-monotonic-attenuation-and-readonly-blocking", async () => {
    await runProperty(
      "i4-monotonic-attenuation-and-readonly-blocking",
      IS_FORMAL_FULL ? 48 : 16,
      (rng, idx) => {
        const parentDepth = idx % 4;
        const childDepth = Math.floor(rng() * 4);
        const parentPacks = pickRandomSubset(rng, [...CAPABILITY_PACK_IDS]);
        const requestedPacks =
          rng() < 0.2 ? undefined : pickRandomSubset(rng, [...CAPABILITY_PACK_IDS]);
        const sandboxMode: SnapshotSandboxMode = rng() < 0.5 ? "readonly_shared" : "cow_isolated";
        const evalDepth = idx % 3;
        const nodeCount = 5 + Math.floor(rng() * 6);
        const parentIndices: number[] = [];
        for (let i = 0; i < nodeCount; i += 1) {
          parentIndices.push(i === 0 ? -1 : Math.floor(rng() * (i + 1)) - 1);
        }
        const dropIdx = Math.floor(rng() * nodeCount);
        return {
          idx,
          parentDepth,
          childDepth,
          parentPacks,
          requestedPacks,
          sandboxMode,
          evalDepth,
          parentIndices,
          dropIdx,
        };
      },
      (s) => {
        const capCheck = SnapshotMergePolicy.validateChildCapabilities({
          parentDepth: s.parentDepth,
          childDepth: s.childDepth,
          parentPacks: s.parentPacks,
          ...(s.requestedPacks !== undefined ? { requestedPacks: s.requestedPacks } : {}),
        });

        const depthValid =
          s.parentDepth >= 0 &&
          s.parentDepth <= MAX_CALLER_DEPTH &&
          s.childDepth > s.parentDepth &&
          s.childDepth <= MAX_CALLER_DEPTH;
        const parentSet = new Set(s.parentPacks);
        const packsValid =
          s.requestedPacks === undefined || s.requestedPacks.every((p) => parentSet.has(p));

        if (!depthValid) {
          assert.equal(capCheck.ok, false);
          assert.equal(capCheck.code, "depth_limit_exceeded");
        } else if (!packsValid) {
          assert.equal(capCheck.ok, false);
          assert.equal(capCheck.code, "capability_pack_escalation");
        } else {
          assert.equal(capCheck.ok, true);
          for (const p of capCheck.allowedPacks) {
            assert.equal(parentSet.has(p), true);
          }
        }

        const topicId = `topic-i4-${s.idx}`;
        const registry = createTopicCapabilityRegistry(
          () => [...CAPABILITY_PACK_IDS],
          SYNTHETIC_POLICY_VIEW,
        );
        const allowedPackList = s.parentPacks;
        const allowedPackSet = new Set(allowedPackList);
        const opts = {
          callerDepth: s.evalDepth,
          allowedPacks: allowedPackList,
          sandboxMode: s.sandboxMode,
        };

        const resolvedTools = registry.resolveAllowedWorkerTools(topicId, opts);
        const resolvedSet = new Set(resolvedTools);
        assert.equal(resolvedSet.size, resolvedTools.length);

        const gate = createToolGate({
          runId: `run-i4-${s.idx}`,
          threadId: `worker-i4-${s.idx}`,
          sessionKind: "coworker",
          topicId,
          capabilityRegistry: registry,
          sandboxMode: s.sandboxMode,
          callerDepth: s.evalDepth,
          allowedPacks: allowedPackList,
        });

        for (const toolId of SYNTHETIC_POLICY_VIEW.workerToolIds) {
          const meta = SYNTHETIC_POLICY_VIEW.get(toolId);
          assert(meta);
          const depthOk = SYNTHETIC_POLICY_VIEW.isAllowedAtDepth(toolId, s.evalDepth);
          const packOk =
            meta.capabilityPack === undefined || allowedPackSet.has(meta.capabilityPack);
          const writeBlocked = s.sandboxMode === "readonly_shared" && meta.risk === "write";
          const expectedAllowed = depthOk && packOk && !writeBlocked;

          assert.equal(
            resolvedSet.has(toolId),
            expectedAllowed,
            `tool ${toolId} advertising mismatch at depth=${s.evalDepth} mode=${s.sandboxMode}`,
          );

          const policyRes = RoleToolPolicy.evaluate({
            sessionKind: "coworker",
            toolName: toolId,
            args: { topicId },
            actorTopicId: topicId,
            capabilityRegistry: registry,
            sandboxMode: s.sandboxMode,
            callerDepth: s.evalDepth,
            allowedPacks: allowedPackList,
          });
          assert.equal(policyRes.allowed, expectedAllowed);
          if (!policyRes.allowed) {
            if (!packOk) {
              assert.equal(policyRes.code, "capability_not_mounted");
            } else if (!depthOk) {
              assert.equal(policyRes.code, "caller_depth_forbidden");
            } else if (writeBlocked) {
              assert.equal(policyRes.code, "readonly_sandbox_write_forbidden");
            }
          }

          const gateRes = gate.evaluate(toolId, meta.risk, { topicId });
          assert.equal(gateRes.allowed, expectedAllowed);
        }

        if (s.evalDepth === 2) {
          for (const toolId of SYNTHETIC_POLICY_VIEW.workerToolIds) {
            const entry = SYNTHETIC_POLICY_VIEW.get(toolId);
            if (entry?.maxCallerDepth !== undefined && entry.maxCallerDepth < 2) {
              assert.equal(resolvedSet.has(toolId), false);
            }
          }
        }

        // Verify computeCascadingDropIds exact descendant closure
        const snaps = [
          { id: "root", parentSnapshotId: null },
          ...s.parentIndices.map((pIdx, i) => ({
            id: `node-${i}`,
            parentSnapshotId: pIdx === -1 ? "root" : `node-${pIdx}`,
          })),
        ];
        const targetId = `node-${s.dropIdx}`;
        const expectedDrop = new Set<string>([targetId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const item of snaps) {
            if (
              item.parentSnapshotId &&
              expectedDrop.has(item.parentSnapshotId) &&
              !expectedDrop.has(item.id)
            ) {
              expectedDrop.add(item.id);
              changed = true;
            }
          }
        }
        const actualDrop = SnapshotMergePolicy.computeCascadingDropIds(targetId, snaps);
        assert.deepEqual([...actualDrop].sort(), [...expectedDrop].sort());
      },
      shrinkAttenuationSample,
    );
  });

  it("i6-manifest-diff-canonical-semantics", async () => {
    const universe = ["z/tail.txt", "a/empty.txt", "a/head.txt", "m/mid.txt", "del.txt"];
    await runProperty(
      "i6-manifest-diff-canonical-semantics",
      IS_FORMAL_FULL ? 24 : 12,
      (rng, idx) => {
        const before: WorkspaceManifest = {};
        const after: WorkspaceManifest = {};
        for (const rel of universe) {
          const inBefore = rng() > 0.3;
          const inAfter = rng() > 0.3;
          const isEmpty = rel === "a/empty.txt" || rng() < 0.2;
          const contentA = isEmpty ? "" : `before-${idx}-${rel}-${Math.floor(rng() * 10)}`;
          const sameContent = rng() < 0.35;
          const contentB = sameContent
            ? contentA
            : isEmpty && !inBefore
              ? ""
              : `after-${idx}-${rel}-${Math.floor(rng() * 10)}`;
          if (inBefore) {
            before[rel] = makeManifestEntry(contentA, 1_700_000_000_000 + idx);
          }
          if (inAfter) {
            after[rel] = makeManifestEntry(
              inBefore && sameContent ? contentA : contentB,
              1_800_000_000_000 + Math.floor(rng() * 50_000),
            );
          }
        }
        return { before, after };
      },
      ({ before, after }) => {
        assert.deepEqual(diffManifests(before, before), []);
        const changes = diffManifests(before, after);
        for (let i = 1; i < changes.length; i += 1) {
          const prevChange = changes[i - 1];
          const curChange = changes[i];
          assert(
            prevChange && curChange && prevChange.path < curChange.path,
            `diffManifests output must be strictly sorted`,
          );
        }

        const applied = new Map(
          Object.entries(before).map(([p, e]) => [p, { sha256: e.sha256, size: e.size }]),
        );
        for (const ch of changes) {
          const prev = before[ch.path];
          const next = after[ch.path];
          if (ch.change === "added") {
            assert(!prev && next);
            assert.equal(ch.beforeHash, null);
            assert.equal(ch.afterHash, next.sha256);
            assert.equal(ch.sizeBytes, next.size);
            applied.set(ch.path, { sha256: ch.afterHash, size: ch.sizeBytes });
          } else if (ch.change === "deleted") {
            assert(prev && !next);
            assert.equal(ch.beforeHash, prev.sha256);
            assert.equal(ch.afterHash, null);
            assert.equal(ch.sizeBytes, 0);
            applied.delete(ch.path);
          } else {
            assert(prev && next && prev.sha256 !== next.sha256);
            assert.equal(ch.beforeHash, prev.sha256);
            assert.equal(ch.afterHash, next.sha256);
            assert.equal(ch.sizeBytes, next.size);
            applied.set(ch.path, { sha256: ch.afterHash, size: ch.sizeBytes });
          }
        }

        const expectedAfter = new Map(
          Object.entries(after).map(([p, e]) => [p, { sha256: e.sha256, size: e.size }]),
        );
        assert.deepEqual(applied, expectedAfter);
      },
      shrinkManifestDiffSample,
    );
  });
});

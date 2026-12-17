import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryKind, MemoryScope } from "../../shared/memory-protocol.js";
import { decodeText, encodeText } from "../infra/sql-primitives.js";
import { openDatabase, SqliteExecutor } from "../infra/sqlite-executor.js";
import { formatMemoryIndexXml } from "../session/desk-prompt-parts.js";
import type { DeskRuntimeContext } from "../session/desk-types.js";
import { createSessionStore } from "../session/session-store.js";
import { getMemoryStore, MemoryStore } from "./memory.js";
import {
  readAgentMemoryOp,
  resolveWorkerL1MemoryInTx,
  searchAgentMemoryOp,
} from "./memory-operations.js";
import { MAX_L1_MEMORY_BUDGET_BYTES, MEMORY_FILE_SOFT_DIRTY_NOTICE } from "./memory-types.js";

interface BenchmarkCorpusEntry {
  readonly key: string;
  readonly source: "owner" | "agent_inferred";
  readonly scope: MemoryScope;
  readonly kind: MemoryKind;
  readonly summary: string;
  readonly detail: string;
  readonly keywords?: string;
  readonly relPath?: string | null;
  readonly supersedesKey?: string | null;
}

interface BenchmarkQueryCase {
  readonly id: string;
  readonly query: string;
  readonly includeSuperseded?: boolean;
  readonly expectEmpty?: boolean;
  readonly expectTopKey?: string;
  readonly expectMustInclude?: readonly string[];
  readonly expectMustExclude?: readonly string[];
  readonly expectLivenessNotice?: string | null;
}

interface MemoryV0BenchmarkSpec {
  readonly corpus: readonly BenchmarkCorpusEntry[];
  readonly otherTopicCorpus: ReadonlyArray<{
    readonly key: string;
    readonly summary: string;
    readonly detail: string;
    readonly keywords?: string;
  }>;
  readonly queryCases: readonly BenchmarkQueryCase[];
  readonly structuralChecks: readonly unknown[];
}

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

describe("state/memory SQLite FTS, ROM rule protection, tombstones, cross-topic isolation & batch rollback", () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bootstraps local 7-table memory STRICT + FTS5 DDL on a bare SqliteExecutor without DeskStore/openDatabase and enforces zero retired columns", () => {
    const rawDb = new DatabaseSync(":memory:");
    try {
      rawDb.exec("CREATE TABLE topics (id TEXT PRIMARY KEY NOT NULL) STRICT;");
      rawDb.prepare("INSERT INTO topics (id) VALUES ('t-bare')").run();
      const executor = new SqliteExecutor(rawDb);
      const mem = new MemoryStore(executor);
      const seeded = mem.seedInitialTopicMemory({
        topicId: "t-bare",
        memoryDoc: "裸 SqliteExecutor 记忆表自引导测试",
      });
      expect(seeded?.summary).toBe("裸 SqliteExecutor 记忆表自引导测试");
      const hits = mem.list({ topicId: "t-bare", q: "SqliteExecutor" });
      expect(hits).toHaveLength(1);
      const cols = rawDb
        .prepare("PRAGMA table_info(memory_items)")
        .all()
        .map((r) => String(r.name));
      expect(cols).not.toContain("snapshot_id");
      expect(cols).not.toContain("checkpoint_id");
      expect(cols).not.toContain("supersedes_target_id");
    } finally {
      rawDb.close();
    }
  });

  it("roundtrips arbitrary Unicode/NUL/lone-surrogate strings losslessly through encodeText/decodeText", () => {
    const trickyStrings = [
      "普通中文与 Emoji 🚀",
      "embedded\0nul\0bytes",
      "lone-high-\uD800-and-low-\uDC00-surrogates",
      '{"nested":"json\\nwith"quotes""}',
      "",
    ];
    for (const s of trickyStrings) {
      expect(decodeText(encodeText(s))).toBe(s);
    }
  });

  it("enforces cross-topic search/read denial, ROM owner_rule_immutable guard, and tombstone block + owner clear", () => {
    const db = openDatabase(":memory:");
    try {
      const store = createSessionStore(db);
      const topicA = store.createTopic({
        title: "Topic A",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: true,
      });
      const topicB = store.createTopic({
        title: "Topic B",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: true,
      });

      const ruleRes = getMemoryStore(store).createOwner({
        scope: "topic",
        topicId: topicA.id,
        kind: "rule",
        summary: "所有时间字段统一用 ISO-8601 UTC",
        detail: "禁止落盘本地时区无偏移字符串。",
      });
      expect(ruleRes.ok).toBe(true);
      if (!ruleRes.ok) return;

      // Inferred experience attempting to supersede an owner ROM rule MUST fail with owner_rule_immutable
      const overwriteRule = getMemoryStore(store).recordExperience({
        topicId: topicA.id,
        summary: "试图覆盖规则",
        detail: "试图覆盖 owner rule",
        supersedesId: ruleRes.item.id,
      });
      expect(overwriteRule).toEqual({
        ok: false,
        code: "owner_rule_immutable",
      });

      const expA = getMemoryStore(store).recordExperience({
        topicId: topicA.id,
        summary: "TopicA 专属缓存失效策略必须带版本号",
        detail: "版本号递增防止并发旧缓存回填。",
        keywords: "缓存 版本号 失效",
      });
      expect(expA.ok).toBe(true);
      if (!expA.ok) return;

      // Coworker in topicB cannot search or read topicA memories
      const narrowCtx = { store, memory: getMemoryStore(db) } as unknown as DeskRuntimeContext;
      expect(
        searchAgentMemoryOp(narrowCtx, {
          query: "缓存",
          topicId: topicA.id,
          actorRole: "coworker",
          actorTopicId: topicB.id,
        }),
      ).toEqual({ ok: false, code: "cross_topic_denied" });

      const scopedSearchB = searchAgentMemoryOp(narrowCtx, {
        query: "缓存",
        actorRole: "coworker",
        actorTopicId: topicB.id,
      });
      expect(scopedSearchB.ok).toBe(true);
      if (scopedSearchB.ok) {
        expect(scopedSearchB.items).toHaveLength(0);
      }

      expect(
        getMemoryStore(store).readForActor({
          id: expA.item.id,
          actorTopicId: topicB.id,
        }),
      ).toEqual({ ok: false, code: "cross_topic_denied" });

      // Deleting an item records a tombstone that blocks agent re-learning, until owner explicitly recreates it
      const del = getMemoryStore(store).deleteOwner(expA.item.id);
      expect(del.ok).toBe(true);

      const relearn = getMemoryStore(store).recordExperience({
        topicId: topicA.id,
        summary: "TopicA 专属缓存失效策略必须带版本号",
        detail: "版本号递增防止并发旧缓存回填。",
      });
      expect(relearn).toEqual({ ok: false, code: "tombstone_blocked" });
      expect(
        getMemoryStore(store).getFunnelStats({ scope: "topic", topicId: topicA.id })
          .tombstoneBlocks,
      ).toBe(1);

      const ownerRecreate = getMemoryStore(store).createOwner({
        scope: "topic",
        topicId: topicA.id,
        kind: "experience",
        summary: "TopicA 专属缓存失效策略必须带版本号",
        detail: "版本号递增防止并发旧缓存回填。",
      });
      expect(ownerRecreate.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it("applies and rolls back compaction batch mutations as an exact state inverse (including FTS & dirty reasons)", () => {
    const db = openDatabase(":memory:");
    try {
      const store = createSessionStore(db);
      const topic = store.createTopic({
        title: "Batch Rollback",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: true,
      });

      const old1 = getMemoryStore(store).recordExperience({
        topicId: topic.id,
        summary: "旧连接池上限固定为 4",
        detail: "初始单机连接池配置。",
        keywords: "连接池 上限 配置",
        relPath: "src/db.ts",
        fileSha256: "1".repeat(64),
      });
      const old2 = getMemoryStore(store).recordExperience({
        topicId: topic.id,
        summary: "旧重试退避间隔固定为 200ms",
        detail: "初始退避配置。",
        keywords: "重试 退避 间隔",
        relPath: "src/gone.ts",
        fileSha256: "2".repeat(64),
      });
      expect(old1.ok && old2.ok).toBe(true);
      if (!old1.ok || !old2.ok) return;

      getMemoryStore(store).setDirtyReason(old1.item.id, "file_modified");
      getMemoryStore(store).setDirtyReason(old2.item.id, "file_missing");

      const before1 = getMemoryStore(store).getRecordById(old1.item.id);
      const before2 = getMemoryStore(store).getRecordById(old2.item.id);

      const applied = getMemoryStore(store).applyCompactionBatchMutations({
        topicId: topic.id,
        accepted: [
          {
            summary: "新连接池上限动态按 CPU 核数缩放",
            detail: "替换固定 4 连接上限。",
            keywords: "连接池 动态 缩放",
            relPath: "src/db.ts",
            fileSha256: "3".repeat(64),
            supersedesIds: [old1.item.id],
            redactedSecretsCount: 0,
            originMessageId: null,
          },
        ],
        dirtyActions: [{ id: old2.item.id, action: "archive_missing", nextSha256: null }],
      });
      expect(applied.createdItems).toHaveLength(1);
      expect(getMemoryStore(store).getById(old1.item.id)?.status).toBe("superseded");
      expect(getMemoryStore(store).getById(old2.item.id)?.status).toBe("superseded");

      // Rollback restores exact prior status, supersededBy, fileSha256, dirtyReason, and deletes created items
      const rb = getMemoryStore(store).rollbackCompactionBatchMutations({
        createdIds: applied.createdItems.map((i) => i.id),
        priorRecords: applied.priorRecords,
      });
      expect(rb.deletedCount).toBe(1);
      expect(rb.restoredIds.sort()).toEqual([old1.item.id, old2.item.id].sort());
      expect(getMemoryStore(store).getById(applied.createdItems[0]?.id ?? "")).toBeNull();
      expect(getMemoryStore(store).getRecordById(old1.item.id)).toEqual(before1);
      expect(getMemoryStore(store).getRecordById(old2.item.id)).toEqual(before2);
    } finally {
      db.close();
    }
  });

  it("passes all 23 C01..C23 FTS5 retrieval & 2-tier file-liveness benchmark cases, 65-item L1 budget truncation (<l2-stock>), and tombstone recreate unblocking (C26)", () => {
    const fixtureJsonPath = path.resolve(
      import.meta.dirname,
      "../../../scripts/verify/fixtures/memory-v0-benchmark.json",
    );
    const spec = JSON.parse(readFileSync(fixtureJsonPath, "utf8")) as MemoryV0BenchmarkSpec;
    expect(spec.queryCases).toHaveLength(23);
    expect(spec.structuralChecks).toHaveLength(3);

    const root = makeTempDir("mgb-mem-v0-bench-");
    const wsAlpha = path.join(root, "ws-alpha");
    const wsOverflow = path.join(root, "ws-overflow");
    for (const sub of [
      "src/governance",
      "src/state",
      "src/contracts",
      "src/pricing",
      "src/router",
      "src/legacy",
      "certs",
    ]) {
      mkdirSync(path.join(wsAlpha, sub), { recursive: true });
    }
    mkdirSync(path.join(root, "outside"), { recursive: true });
    mkdirSync(wsOverflow, { recursive: true });

    writeFileSync(path.join(root, "outside", "secret.txt"), "OUTSIDE_SECRET\n", "utf8");
    writeFileSync(path.join(wsAlpha, ".env.production"), "API_SECRET=never-expose\n", "utf8");
    writeFileSync(path.join(wsAlpha, "certs", "prod.key"), "PRIVATE_KEY_MATERIAL\n", "utf8");

    const initialFiles: Record<string, string> = {
      "src/governance/workflow-kernel.ts": "export function evaluateDisjointMerge() {}\n",
      "src/state/receipt-store.ts": "export const RECEIPT_COL = 'file_sha256';\n",
      "src/contracts/memory-schemas.ts": "export const ROUTE = '/api/v1/desk/memory';\n",
      "src/pricing/discount.ts": "export const MIN_DISCOUNT = 0.85;\n",
      "src/router/cache.ts": "export const DEFAULT_ROUTE_TTL_MS = 1500;\n",
      "src/legacy/xml-adapter.ts": "export class LegacyXmlAdapter {}\n",
    };
    const initialHashes: Record<string, string> = {};
    for (const [rel, body] of Object.entries(initialFiles)) {
      writeFileSync(path.join(wsAlpha, rel), body, "utf8");
      initialHashes[rel] = sha256Text(body);
    }

    const db = openDatabase(":memory:");
    try {
      const store = createSessionStore(db);
      const narrowCtx = { store, memory: getMemoryStore(db) } as unknown as DeskRuntimeContext;
      store.ensureSecretarySession();

      const topicAlpha = store.createTopic({
        title: "Benchmark Alpha",
        workspacePath: wsAlpha,
        capabilityPackIds: ["topic_memory", "project_fs"],
        autoDispatch: true,
      });
      const topicBeta = store.createTopic({
        title: "Benchmark Beta",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: true,
      });

      const idByKey = new Map<string, string>();
      const keyById = new Map<string, string>();

      store.transaction(() => {
        for (const entry of spec.corpus) {
          const relPath = entry.relPath ?? null;
          const fileSha256 =
            relPath && initialHashes[relPath] ? initialHashes[relPath] : "f".repeat(64);
          if (entry.source === "owner") {
            const created = getMemoryStore(store).createOwner({
              scope: entry.scope,
              topicId: entry.scope === "topic" ? topicAlpha.id : null,
              kind: entry.kind,
              summary: entry.summary,
              detail: entry.detail,
              keywords: entry.keywords ?? "",
            });
            expect(created.ok).toBe(true);
            if (!created.ok) continue;
            idByKey.set(entry.key, created.item.id);
            keyById.set(created.item.id, entry.key);
          } else {
            const supersedesId = entry.supersedesKey ? idByKey.get(entry.supersedesKey) : null;
            const recorded = getMemoryStore(store).recordExperience({
              topicId: topicAlpha.id,
              summary: entry.summary,
              detail: entry.detail,
              keywords: entry.keywords ?? "",
              ...(relPath ? { relPath, fileSha256 } : {}),
              ...(supersedesId ? { supersedesId } : {}),
            });
            expect(recorded.ok, `failed seeding ${entry.key}`).toBe(true);
            if (!recorded.ok) continue;
            idByKey.set(entry.key, recorded.item.id);
            keyById.set(recorded.item.id, entry.key);
          }
        }

        for (const entry of spec.otherTopicCorpus) {
          const recorded = getMemoryStore(store).recordExperience({
            topicId: topicBeta.id,
            summary: entry.summary,
            detail: entry.detail,
            keywords: entry.keywords ?? "",
          });
          expect(recorded.ok).toBe(true);
        }
      });

      // Apply filesystem mutations after seeding to trigger 2-tier 0-Token file liveness
      writeFileSync(
        path.join(wsAlpha, "src", "router", "cache.ts"),
        "export const DEFAULT_ROUTE_TTL_MS = 3000; // modified\n",
        "utf8",
      );
      unlinkSync(path.join(wsAlpha, "src", "legacy", "xml-adapter.ts"));

      // Execute all 23 query & file-liveness benchmark cases (C01..C23)
      for (const tc of spec.queryCases) {
        const out = searchAgentMemoryOp(narrowCtx, {
          query: tc.query,
          actorRole: "coworker",
          actorTopicId: topicAlpha.id,
          ...(tc.includeSuperseded ? { includeSuperseded: true } : {}),
        });
        expect(out.ok, `[${tc.id}] memory_search must succeed`).toBe(true);
        if (!out.ok) continue;
        const hitKeys = out.items.map((it) => keyById.get(it.id) ?? `unknown:${it.id}`);

        if (tc.expectEmpty) {
          expect(hitKeys, `[${tc.id}] query="${tc.query}" expected empty`).toEqual([]);
          continue;
        }

        expect(hitKeys.length, `[${tc.id}] query="${tc.query}" returned 0 hits`).toBeGreaterThan(0);
        expect(hitKeys[0], `[${tc.id}] top1 mismatch for "${tc.query}"`).toBe(tc.expectTopKey);
        for (const mustKey of tc.expectMustInclude ?? []) {
          expect(hitKeys, `[${tc.id}] missing ${mustKey}`).toContain(mustKey);
        }
        for (const excludedKey of tc.expectMustExclude ?? []) {
          expect(hitKeys, `[${tc.id}] must exclude ${excludedKey}`).not.toContain(excludedKey);
        }
        if ("expectLivenessNotice" in tc) {
          expect(out.items[0]?.livenessNotice ?? null, `[${tc.id}] livenessNotice`).toBe(
            tc.expectLivenessNotice ?? null,
          );
        }
      }

      // Modified file read prepends soft dirty notice & increments hitCount; deleted file read hard-fails
      const modId = idByKey.get("exp_modified_file") ?? "";
      const modRead = readAgentMemoryOp(narrowCtx, {
        id: modId,
        actorTopicId: topicAlpha.id,
      });
      expect(modRead.ok).toBe(true);
      if (modRead.ok) {
        expect(modRead.item.detail.startsWith(MEMORY_FILE_SOFT_DIRTY_NOTICE)).toBe(true);
      }

      const delId = idByKey.get("exp_deleted_file") ?? "";
      const delRead = readAgentMemoryOp(narrowCtx, {
        id: delId,
        actorTopicId: topicAlpha.id,
      });
      expect(delRead.ok).toBe(false);
      if (!delRead.ok) {
        expect(delRead.code).toBe("memory_not_found");
      }

      // Also resolve L1 once on Alpha worker so L1 fileHardSkips contributes just like coworker Turn-1
      const alphaWorker = store.createWorkerSession({
        topicId: topicAlpha.id,
        name: "BenchWorker",
      });
      store.transaction(() =>
        resolveWorkerL1MemoryInTx(store, getMemoryStore(store), {
          threadId: alphaWorker.id,
          topicId: topicAlpha.id,
          workspacePath: wsAlpha,
          freeze: true,
        }),
      );

      const alphaFunnel = getMemoryStore(store).getFunnelStats({
        scope: "topic",
        topicId: topicAlpha.id,
      });
      expect(alphaFunnel.fileHardSkips).toBeGreaterThanOrEqual(4);
      expect(alphaFunnel.fileSoftMarks).toBeGreaterThanOrEqual(1);
      expect(alphaFunnel.searchExposures).toBeGreaterThanOrEqual(15);
      expect(alphaFunnel.readHits).toBe(1);

      // C24 & C25: 65-item L1 fixed byte budget truncation + <l2-stock> hint + Turn-1 freeze zero-byte drift
      const topicOverflow = store.createTopic({
        title: "Benchmark L1 Budget & Freeze",
        workspacePath: wsOverflow,
        capabilityPackIds: ["topic_memory"],
        autoDispatch: true,
      });
      store.transaction(() => {
        for (let i = 0; i < 65; i += 1) {
          const r = getMemoryStore(store).recordExperience({
            topicId: topicOverflow.id,
            summary: `容量基准样本 #${String(i).padStart(2, "0")}：LSM 派生经验目录页在固定字节预算内的截断与留存验证`,
            detail: `容量基准详情 #${i}`,
            keywords: `容量 基准 预算 sample_${i}`,
          });
          expect(r.ok).toBe(true);
        }
      });
      const overflowWorker = store.createWorkerSession({
        topicId: topicOverflow.id,
        name: "OverflowWorker",
      });

      const resolvedTurn1 = store.transaction(() =>
        resolveWorkerL1MemoryInTx(store, getMemoryStore(store), {
          threadId: overflowWorker.id,
          topicId: topicOverflow.id,
          workspacePath: wsOverflow,
          taskText: "BENCH_OVERFLOW_TURN_1 容量基准",
          freeze: true,
        }),
      );
      const pos2Turn1 = formatMemoryIndexXml(
        resolvedTurn1.memoryIndex,
        resolvedTurn1.l2RemainingCount,
      );
      expect(pos2Turn1).toContain("<memory-index");
      expect(pos2Turn1).toContain('<l2-stock remaining="');
      expect(resolvedTurn1.l2RemainingCount).toBeGreaterThan(0);
      expect(Buffer.byteLength(pos2Turn1, "utf8")).toBeLessThanOrEqual(
        MAX_L1_MEMORY_BUDGET_BYTES + 1024,
      );

      // Mid-session insertion must NOT alter already-frozen Position 2 L1 block on Turn 2
      store.transaction(() => {
        const added = getMemoryStore(store).recordExperience({
          topicId: topicOverflow.id,
          summary: "会话中途新写入的经验条目绝不能改变当前会话已冻结的 Position 2 字节前缀",
          detail: "保障多轮 KV Prefix Cache 100% 稳定。",
          keywords: "容量 基准 新写入",
        });
        expect(added.ok).toBe(true);
      });
      const resolvedTurn2 = store.transaction(() =>
        resolveWorkerL1MemoryInTx(store, getMemoryStore(store), {
          threadId: overflowWorker.id,
          topicId: topicOverflow.id,
          workspacePath: wsOverflow,
          taskText: "BENCH_OVERFLOW_TURN_2 次轮零漂移",
          freeze: true,
        }),
      );
      const pos2Turn2 = formatMemoryIndexXml(
        resolvedTurn2.memoryIndex,
        resolvedTurn2.l2RemainingCount,
      );
      expect(pos2Turn2).toBe(pos2Turn1);

      // C26: Human delete writes tombstone blocking compaction re-insertion; owner recreate clears tombstone
      const resumeId = idByKey.get("exp_resume_qps") ?? "";
      const resumeBefore = getMemoryStore(store).getById(resumeId);
      expect(resumeBefore).not.toBeNull();
      if (!resumeBefore) return;

      const delRes = getMemoryStore(store).deleteOwner(resumeId);
      expect(delRes.ok).toBe(true);

      const blockedReinsert = store.transaction(() =>
        getMemoryStore(store).recordExperience({
          topicId: topicAlpha.id,
          summary: resumeBefore.summary,
          detail: resumeBefore.detail,
        }),
      );
      expect(blockedReinsert).toEqual({ ok: false, code: "tombstone_blocked" });

      const undoRes = store.transaction(() =>
        getMemoryStore(store).createOwner({
          scope: "topic",
          topicId: topicAlpha.id,
          kind: "experience",
          summary: resumeBefore.summary,
          detail: resumeBefore.detail,
        }),
      );
      expect(undoRes.ok).toBe(true);
      expect(
        getMemoryStore(store).isTombstoned({
          scope: "topic",
          topicId: topicAlpha.id,
          summary: resumeBefore.summary,
          detail: resumeBefore.detail,
        }),
      ).toBe(false);

      // Verify MEMORY_SCHEMA_DDL STRICT tables, FTS5, retired column absence, and CHECK constraints
      expect(
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_items_fts'")
          .get(),
      ).toBeTruthy();
      expect(
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'memory_items_by_scope_topic_status'",
          )
          .get(),
      ).toBeTruthy();
      const memoryCols = db
        .prepare("PRAGMA table_info(memory_items)")
        .all()
        .map((r) => String(r.name));
      for (const retiredCol of ["snapshot_id", "checkpoint_id", "supersedes_target_id"]) {
        expect(memoryCols).not.toContain(retiredCol);
      }
      const ts = "2026-01-01T00:00:00.000Z";
      const insertMem = db.prepare(
        `INSERT INTO memory_items (
           id, scope, topic_id, kind, summary, detail, keywords, dirty_reason,
           appearances, hit_count, source, status, superseded_by, created_at, updated_at
         ) VALUES (?, 'topic', ?, 'experience', '"摘要"', '"详情"', '""', ?, ?, ?, 'agent_inferred', ?, ?, ?, ?)`,
      );
      insertMem.run("m-chk-active", topicAlpha.id, null, 0, 0, "active", null, ts, ts);
      expect(() =>
        insertMem.run("m-chk-staged", topicAlpha.id, null, 0, 0, "staged", null, ts, ts),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        insertMem.run("m-chk-sup", topicAlpha.id, null, 0, 0, "active", "m-chk-active", ts, ts),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        insertMem.run("m-chk-dirty", topicAlpha.id, "bogus_reason", 0, 0, "active", null, ts, ts),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        insertMem.run("m-chk-neg", topicAlpha.id, null, -1, 0, "active", null, ts, ts),
      ).toThrow(/CHECK constraint failed/);
    } finally {
      db.close();
    }
  });
});

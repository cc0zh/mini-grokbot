import { describe, expect, it } from "vitest";
import { openDatabase } from "./db.js";
import { DeskStore } from "./desk-store.js";
import { decodeText, encodeText } from "./sql-primitives.js";

describe("state/memory SQLite FTS, ROM rule protection, tombstones, cross-topic isolation & batch rollback", () => {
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
      const store = new DeskStore(db);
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

      const ruleRes = store.memory.createOwner({
        scope: "topic",
        topicId: topicA.id,
        kind: "rule",
        summary: "所有时间字段统一用 ISO-8601 UTC",
        detail: "禁止落盘本地时区无偏移字符串。",
      });
      expect(ruleRes.ok).toBe(true);
      if (!ruleRes.ok) return;

      // Inferred experience attempting to supersede an owner ROM rule MUST fail with owner_rule_immutable
      const overwriteRule = store.memory.recordExperience({
        topicId: topicA.id,
        summary: "试图覆盖规则",
        detail: "试图覆盖 owner rule",
        supersedesId: ruleRes.item.id,
      });
      expect(overwriteRule).toEqual({
        ok: false,
        code: "owner_rule_immutable",
      });

      const expA = store.memory.recordExperience({
        topicId: topicA.id,
        summary: "TopicA 专属缓存失效策略必须带版本号",
        detail: "版本号递增防止并发旧缓存回填。",
        keywords: "缓存 版本号 失效",
      });
      expect(expA.ok).toBe(true);
      if (!expA.ok) return;

      // Coworker in topicB cannot search or read topicA memories
      expect(
        store.memory.search({
          query: "缓存",
          topicId: topicA.id,
          actorRole: "coworker",
          actorTopicId: topicB.id,
        }),
      ).toEqual({ ok: false, code: "cross_topic_denied" });

      const scopedSearchB = store.memory.search({
        query: "缓存",
        actorRole: "coworker",
        actorTopicId: topicB.id,
      });
      expect(scopedSearchB.ok).toBe(true);
      if (scopedSearchB.ok) {
        expect(scopedSearchB.items).toHaveLength(0);
      }

      expect(
        store.memory.readForActor({
          id: expA.item.id,
          actorTopicId: topicB.id,
        }),
      ).toEqual({ ok: false, code: "cross_topic_denied" });

      // Deleting an item records a tombstone that blocks agent re-learning, until owner explicitly recreates it
      const del = store.memory.deleteOwner(expA.item.id);
      expect(del.ok).toBe(true);

      const relearn = store.memory.recordExperience({
        topicId: topicA.id,
        summary: "TopicA 专属缓存失效策略必须带版本号",
        detail: "版本号递增防止并发旧缓存回填。",
      });
      expect(relearn).toEqual({ ok: false, code: "tombstone_blocked" });
      expect(
        store.memory.getFunnelStats({ scope: "topic", topicId: topicA.id }).tombstoneBlocks,
      ).toBe(1);

      const ownerRecreate = store.memory.createOwner({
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
      const store = new DeskStore(db);
      const topic = store.createTopic({
        title: "Batch Rollback",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: true,
      });

      const old1 = store.memory.recordExperience({
        topicId: topic.id,
        summary: "旧连接池上限固定为 4",
        detail: "初始单机连接池配置。",
        keywords: "连接池 上限 配置",
        relPath: "src/db.ts",
        fileSha256: "1".repeat(64),
      });
      const old2 = store.memory.recordExperience({
        topicId: topic.id,
        summary: "旧重试退避间隔固定为 200ms",
        detail: "初始退避配置。",
        keywords: "重试 退避 间隔",
        relPath: "src/gone.ts",
        fileSha256: "2".repeat(64),
      });
      expect(old1.ok && old2.ok).toBe(true);
      if (!old1.ok || !old2.ok) return;

      store.memory.setDirtyReason(old1.item.id, "file_modified");
      store.memory.setDirtyReason(old2.item.id, "file_missing");

      const before1 = store.memory.getRecordById(old1.item.id);
      const before2 = store.memory.getRecordById(old2.item.id);

      const applied = store.memory.applyCompactionBatchMutations({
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
      expect(store.memory.getById(old1.item.id)?.status).toBe("superseded");
      expect(store.memory.getById(old2.item.id)?.status).toBe("superseded");

      // Rollback restores exact prior status, supersededBy, fileSha256, dirtyReason, and deletes created items
      const rb = store.memory.rollbackCompactionBatchMutations({
        createdIds: applied.createdItems.map((i) => i.id),
        priorRecords: applied.priorRecords,
      });
      expect(rb.deletedCount).toBe(1);
      expect(rb.restoredIds.sort()).toEqual([old1.item.id, old2.item.id].sort());
      expect(store.memory.getById(applied.createdItems[0]?.id ?? "")).toBeNull();
      expect(store.memory.getRecordById(old1.item.id)).toEqual(before1);
      expect(store.memory.getRecordById(old2.item.id)).toEqual(before2);
    } finally {
      db.close();
    }
  });
});

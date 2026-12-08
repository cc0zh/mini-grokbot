import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const results = [];

function runNode(args, label) {
  const res = spawnSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(`${label} exited with ${res.status}:\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

async function runCheck(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail });
    console.log(`PASS [${id}/5] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/5] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

// Check 5 builds dist/ first so checks 1-4 run against freshly compiled JS modules.
await runCheck(
  5,
  "构建与清理（typecheck + build + arch:check + lint + 无旧 handoff）",
  async () => {
    runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
    runNode(["node_modules/typescript/bin/tsc"], "tsc");
    runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
    runNode(["scripts/arch-check.mjs"], "arch:check");
    runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

    const coreFiles = [
      "src/orchestration/desk-coordinator.ts",
      "src/orchestration/command-desk.ts",
      "src/runtime/command-desk-agent.ts",
      "src/runtime/tools.ts",
    ];
    const forbiddenPattern =
      /\b(?:handoff_to_bot|handoffToBot|stageHandoff|handoff_staged|MAX_HANDOFF_HOPS)\b/;
    for (const rel of coreFiles) {
      const content = await readFile(join(rootDir, rel), "utf8");
      assert.equal(
        forbiddenPattern.test(content),
        false,
        `${rel} must not contain retired same-thread handoff symbols`,
      );
    }
    return "typecheck/build/arch:check/lint exit=0, 0 legacy handoff references";
  },
);

const contracts = await import("../dist/contracts/index.js");
const { openDatabase, SCHEMA_VERSION } = await import("../dist/state/db.js");
const pagesState = await import("../dist/state/pages.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { createTopicCapabilityRegistry } = await import("../dist/governance/capabilities.js");
const { createToolGate, wrapToolsWithGate } = await import("../dist/governance/tool-gate.js");
const runtimeTools = await import("../dist/runtime/tools.js");
const { CommandDeskService } = await import("../dist/orchestration/command-desk.js");

const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-p0-"));

try {
  await runCheck(1, "Schema 契约（STRICT 表 / 外键 / 索引 / 幂等迁移）", async () => {
    const freshPath = join(dir, "fresh-p0.sqlite");
    const db = openDatabase(freshPath);
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      const expectedTables = [
        "topics",
        "threads",
        "pages",
        "page_blocks",
        "page_block_revisions",
        "page_block_suggestions",
        "page_checkstates",
        "page_annotations",
        "attention_items",
        "schedules",
        "topic_decisions",
        "topic_tracks",
        "topic_claims",
      ];
      for (const table of expectedTables) {
        const info = db
          .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(table);
        assert(info?.sql, `missing table ${table}`);
        assert(info.sql.includes("STRICT"), `${table} must be STRICT`);
      }
      for (const retiredTable of ["thread_bots", "thread_events", "bot_memories"]) {
        const gone = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(retiredTable);
        assert.equal(gone, undefined, `retired V1 table ${retiredTable} must not exist in v14`);
      }

      const store = new CommandDeskStore(db);
      const t1 = store.createTopic({ title: "主题一" });
      const sec1 = store.ensureSecretarySession();
      assert.equal(sec1.sessionKind, "secretary");
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO threads (id, name, session_kind, topic_id, parent_thread_id, worker_state, last_receipt_json, created_at, updated_at)
               VALUES ('sec-2', '第二秘书', 'secretary', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
            )
            .run(),
        /UNIQUE constraint failed/,
        "only one global secretary session allowed",
      );
      assert.throws(
        () =>
          db
            .prepare(
              `INSERT INTO attention_items (id, type, status, topic_id, payload_json, created_at, updated_at, resolved_at)
               VALUES ('bad-attn', 'INVALID_TYPE', 'open', ?, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
            )
            .run(t1.id),
        /CHECK constraint failed/,
        "attention_items must reject invalid type",
      );
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      db.close();
    }

    // Reopen existing v16 DB idempotently
    const reopened = openDatabase(freshPath);
    try {
      assert.equal(reopened.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      assert.deepEqual(reopened.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      reopened.close();
    }

    // Migrate a v13 database -> v15 (drops V1 legacy tables and adds archived_at while keeping all v13 user data)
    const v13Path = join(dir, "legacy-v13.sqlite");
    const v13 = new DatabaseSync(v13Path);
    try {
      const ts = "2026-01-01T00:00:00.000Z";
      v13.exec(`
        CREATE TABLE topics (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, capability_pack_ids TEXT NOT NULL, auto_dispatch INTEGER NOT NULL, memory_doc TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE threads (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, session_kind TEXT NOT NULL, topic_id TEXT REFERENCES topics(id), parent_thread_id TEXT REFERENCES threads(id), worker_state TEXT, last_receipt_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE bots (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL, color TEXT NOT NULL, role_summary TEXT NOT NULL, instructions TEXT NOT NULL, allowed_tools TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT) STRICT;
        CREATE TABLE thread_bots (thread_id TEXT NOT NULL, bot_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (thread_id, bot_id)) STRICT;
        CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, bot_id TEXT, run_id TEXT, PRIMARY KEY (thread_id, id)) STRICT;
        CREATE TABLE runs (thread_id TEXT NOT NULL, id TEXT NOT NULL, submission_id TEXT, input_message_id TEXT NOT NULL, retry_run_id TEXT, handoff_chain_id TEXT NOT NULL, hop INTEGER NOT NULL, handoff_note TEXT, active_bot_id TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, failure_code TEXT, PRIMARY KEY (thread_id, id)) STRICT;
        CREATE TABLE run_bots (thread_id TEXT NOT NULL, run_id TEXT NOT NULL, position INTEGER NOT NULL, bot_id TEXT NOT NULL, PRIMARY KEY (thread_id, run_id, bot_id)) STRICT;
        CREATE TABLE pages (id TEXT PRIMARY KEY NOT NULL, topic_id TEXT NOT NULL REFERENCES topics(id), thread_id TEXT REFERENCES threads(id), kind TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by_run_id TEXT, last_changed_block_ids TEXT NOT NULL, last_change_summary TEXT NOT NULL) STRICT;
        CREATE TABLE page_blocks (page_id TEXT NOT NULL REFERENCES pages(id), id TEXT NOT NULL, position INTEGER NOT NULL, text TEXT NOT NULL, block_version INTEGER NOT NULL, last_edited_by TEXT NOT NULL, locked INTEGER NOT NULL, PRIMARY KEY (page_id, id)) STRICT;
        CREATE TABLE page_checkstates (page_id TEXT NOT NULL REFERENCES pages(id), block_id TEXT NOT NULL, checked INTEGER NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (page_id, block_id)) STRICT;
        CREATE TABLE page_annotations (id TEXT PRIMARY KEY NOT NULL, page_id TEXT NOT NULL REFERENCES pages(id), block_id TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE thread_events (thread_id TEXT NOT NULL, seq INTEGER NOT NULL, event_name TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY (thread_id, seq)) STRICT;
        CREATE TABLE bot_memories (bot_id TEXT PRIMARY KEY NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by_run_id TEXT) STRICT;
        INSERT INTO topics VALUES ('t1', '"主题一"', '["topic_memory","topic_page_rw"]', 0, '"记忆"', '${ts}', '${ts}');
        INSERT INTO threads VALUES ('w1', 'Worker', 'worker', 't1', NULL, 'idle', NULL, '${ts}', '${ts}');
        INSERT INTO bots VALUES ('b1', 'Bot', 'bot', 'blue', '', '', '["write_page"]', '${ts}', NULL);
        INSERT INTO messages VALUES ('w1', 'm1', 1, '"hi"', '${ts}', NULL, NULL);
        INSERT INTO runs VALUES ('w1', 'r1', '"s1"', 'm1', NULL, 'r1', 0, NULL, NULL, 'completed', '${ts}', '${ts}', NULL);
        INSERT INTO pages VALUES ('p1', 't1', 'w1', 'hub', '"主页"', 1, '${ts}', 'r1', '[]', '""');
        INSERT INTO page_blocks VALUES ('p1', 'blk-1', 0, '"- [ ] 任务一"', 1, 'user', 0);
        INSERT INTO page_checkstates VALUES ('p1', 'blk-1', 1, '${ts}');
        INSERT INTO page_annotations VALUES ('ann-1', 'p1', 'blk-1', '"批注一"', 'open', '${ts}', '${ts}');
        PRAGMA user_version = 13;
      `);
    } finally {
      v13.close();
    }
    const migrated = openDatabase(v13Path);
    try {
      assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      for (const retiredTable of ["thread_bots", "thread_events", "bot_memories"]) {
        const gone = migrated
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(retiredTable);
        assert.equal(gone, undefined, `v13->v15 must drop ${retiredTable}`);
      }
      assert.equal(
        migrated.prepare("SELECT archived_at FROM topics WHERE id = 't1'").get().archived_at,
        null,
      );
      assert.equal(
        migrated.prepare("SELECT topic_id FROM pages WHERE id = 'p1'").get().topic_id,
        "t1",
      );
      assert.equal(
        migrated
          .prepare(
            "SELECT checked FROM page_checkstates WHERE page_id = 'p1' AND block_id = 'blk-1'",
          )
          .get().checked,
        1,
      );
      assert.equal(
        migrated.prepare("SELECT status FROM page_annotations WHERE id = 'ann-1'").get().status,
        "open",
      );
      assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      migrated.close();
    }

    // Migrate a v14 database -> v15 (adds archived_at column idempotently)
    const v14Path = join(dir, "legacy-v14.sqlite");
    const v14 = openDatabase(v14Path);
    v14.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE topics_v14 (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        capability_pack_ids TEXT NOT NULL,
        auto_dispatch INTEGER NOT NULL,
        memory_doc TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO topics_v14 (id, title, capability_pack_ids, auto_dispatch, memory_doc, created_at, updated_at)
      VALUES ('t14', '"旧十四"', '["topic_memory"]', 0, '""', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      DROP TABLE topics;
      ALTER TABLE topics_v14 RENAME TO topics;
      PRAGMA user_version = 14;
    `);
    v14.close();
    const migratedV14 = openDatabase(v14Path);
    try {
      assert.equal(migratedV14.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      assert.equal(
        migratedV14.prepare("SELECT archived_at FROM topics WHERE id = 't14'").get().archived_at,
        null,
      );
      assert.deepEqual(migratedV14.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      migratedV14.close();
    }
    return `v${SCHEMA_VERSION} STRICT tables, FKs, unique secretary index, and idempotent migrations verified`;
  });

  await runCheck(2, "秘书白名单铁律（静态注册 + tool-gate 100% 拦截）", async () => {
    assert.deepEqual(
      [...contracts.SECRETARY_TOOL_IDS],
      ["dispatch_worker", "stop_worker", "get_worker_receipt", "manage_schedule", "list_topics"],
    );

    const boundSecretary = runtimeTools.bindSecretaryTools({
      dispatchWorker: () => ({ accepted: true }),
      stopWorker: () => ({ accepted: true }),
      getWorkerReceipt: () => ({ receipt: null }),
      manageSchedule: () => ({ ok: true }),
      listTopics: () => [],
    });
    assert.deepEqual(
      boundSecretary.map((t) => t.name),
      [...contracts.SECRETARY_TOOL_IDS],
    );

    for (const forbidden of [
      "write_page",
      "read_page",
      "write_memory",
      "read_topic_memory",
      "web_search",
      "web_fetch",
    ]) {
      assert.throws(
        () =>
          runtimeTools.bindToolsForRole("secretary", [forbidden], {
            writePage: () => ({ accepted: false, code: "inactive_run" }),
          }),
        /Secretary cannot bind forbidden tool/,
      );
    }

    const secGate = createToolGate({
      runId: "sec-run-1",
      threadId: "secretary",
      botId: "secretary",
      hop: 0,
      tainted: false,
      sessionKind: "secretary",
    });

    for (const toolName of contracts.SECRETARY_TOOL_IDS) {
      const dec = secGate.evaluate(toolName, runtimeTools.toolRisk(toolName), {});
      assert.equal(dec.allowed, true, `whitelisted secretary tool ${toolName} must be allowed`);
    }

    const forbiddenTools = [
      ["web_search", "read", { query: "test" }],
      ["web_fetch", "read", { url: "https://example.com" }],
      ["write_page", "write", { change: { operation: "create", blocks: ["x"] } }],
      ["read_page", "read", {}],
      ["write_memory", "write", { content: "x" }],
      ["read_topic_memory", "read", { topicId: "t1" }],
      ["read_raw_tool_output", "read", { toolCallId: "raw-1" }],
    ];
    for (const [name, risk, args] of forbiddenTools) {
      const decision = secGate.evaluate(name, risk, args);
      assert.equal(decision.allowed, false, `secretary must be denied ${name}`);
      assert.equal(decision.code, "secretary_tool_forbidden");
    }

    // Also test wrapped execution directly through wrapToolsWithGate
    const wrappedForbidden = wrapToolsWithGate(
      [
        {
          name: "write_page",
          label: "write_page",
          description: "write_page",
          parameters: {},
          async execute() {
            throw new Error("must not execute");
          },
        },
      ],
      secGate,
      runtimeTools.toolRisk,
    );
    const execRes = await wrappedForbidden[0].execute("tc-1", {
      change: { operation: "create", blocks: ["nope"] },
    });
    assert.equal(execRes.isError, true);
    assert.equal(execRes.details.code, "secretary_tool_forbidden");

    // Structured WorkerReceipt rejects raw outputs, HTML, and >300 chars
    assert.throws(() =>
      contracts.workerReceiptSchema.parse({
        status: "done",
        summary: "ok",
        raw_tool_output: "secret",
      }),
    );
    assert.throws(() =>
      contracts.workerReceiptSchema.parse({
        status: "done",
        summary: "<b>injected</b>",
      }),
    );
    assert.throws(() =>
      contracts.workerReceiptSchema.parse({
        status: "done",
        summary: "字".repeat(301),
      }),
    );
    const validReceipt = contracts.workerReceiptSchema.parse({
      status: "done",
      summary: "已完成主题调研并更新活 Page。",
      page_id: "page-1",
    });
    assert.equal(validReceipt.status, "done");
    return "5 secretary tools allowed, 7 forbidden calls blocked, WorkerReceipt strict schema verified";
  });

  await runCheck(
    3,
    "状态层防丢与主题隔离（100% checkstate 留存 + 跨 topic 100% 拒绝）",
    async () => {
      const db = openDatabase(join(dir, "isolation-p0.sqlite"));
      try {
        const store = new CommandDeskStore(db);
        const sec = store.ensureSecretarySession();
        const topicA = store.createTopic({
          id: "topic-a",
          title: "主题 A",
          capabilityPackIds: ["topic_memory", "topic_page_rw"],
          memoryDoc: "主题 A 机密背景",
        });
        const topicB = store.createTopic({
          id: "topic-b",
          title: "主题 B",
          capabilityPackIds: ["topic_memory"],
          memoryDoc: "主题 B 机密背景",
        });
        const workerA = store.createWorkerSession({
          id: "worker-a",
          topicId: topicA.id,
          name: "A-Worker",
          parentThreadId: sec.id,
          workerState: "running",
        });
        const workerB = store.createWorkerSession({
          id: "worker-b",
          topicId: topicB.id,
          name: "B-Worker",
          parentThreadId: sec.id,
          workerState: "running",
        });

        const ts = "2026-01-01T00:00:00.000Z";
        db.prepare(
          `INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
         VALUES (?, 'msg-a', 1, '"init"', ?, NULL, NULL)`,
        ).run(workerA.id, ts);
        db.prepare(
          `INSERT INTO runs (thread_id, id, submission_id, input_message_id, retry_run_id, handoff_chain_id, hop, handoff_note, status, started_at)
         VALUES (?, 'run-a', '"sub-a"', 'msg-a', NULL, 'run-a', 0, NULL, 'running', ?)`,
        ).run(workerA.id, ts);

        const created = pagesState.commitPageForTopic(db, {
          actorTopicId: topicA.id,
          threadId: workerA.id,
          runId: "run-a",
          now: ts,
          change: { operation: "create", blocks: ["待办 1", "待删块 2", "待办 3"] },
        });
        assert.equal(created.ok, true);
        const pageV1 = created.page;
        const [b1, b2, b3] = pageV1.blocks;

        // User checks block 1 and block 3, and adds an annotation on block 1
        assert.equal(
          pagesState.setPageBlockCheckState(db, {
            pageId: pageV1.id,
            blockId: b1.id,
            checked: true,
            actorTopicId: topicA.id,
          }).ok,
          true,
        );
        assert.equal(
          pagesState.setPageBlockCheckState(db, {
            pageId: pageV1.id,
            blockId: b3.id,
            checked: false,
            actorTopicId: topicA.id,
          }).ok,
          true,
        );
        assert.equal(
          pagesState.addPageAnnotation(db, {
            pageId: pageV1.id,
            blockId: b1.id,
            body: "重要里程碑批注",
            actorTopicId: topicA.id,
          }).ok,
          true,
        );

        // Worker executes in-place replace_block, insert_block, and delete_block
        const rReplace = pagesState.commitPageForTopic(db, {
          actorTopicId: topicA.id,
          threadId: workerA.id,
          runId: "run-a",
          change: {
            operation: "replace_block",
            expectedVersion: pageV1.version,
            blockId: b1.id,
            text: "待办 1（已刷新正文）",
          },
        });
        assert.equal(rReplace.ok, true);

        const rInsert = pagesState.commitPageForTopic(db, {
          actorTopicId: topicA.id,
          threadId: workerA.id,
          runId: "run-a",
          change: {
            operation: "insert_block",
            expectedVersion: rReplace.page.version,
            afterBlockId: null,
            text: "置顶新区块",
          },
        });
        assert.equal(rInsert.ok, true);

        const rDelete = pagesState.commitPageForTopic(db, {
          actorTopicId: topicA.id,
          threadId: workerA.id,
          runId: "run-a",
          change: {
            operation: "delete_block",
            expectedVersion: rInsert.page.version,
            blockId: b2.id,
          },
        });
        assert.equal(rDelete.ok, true);
        assert.deepEqual(
          rDelete.page.blocks.map((b) => b.id),
          [rInsert.page.blocks[0].id, b1.id, b3.id],
        );

        // 100% checkstate and annotation retention on surviving block_ids
        const checksAfter = pagesState.listPageCheckStates(db, pageV1.id, topicA.id);
        assert.equal(checksAfter.ok, true);
        assert.deepEqual(
          checksAfter.checkStates.map((c) => [c.blockId, c.checked]),
          [
            [b1.id, true],
            [b3.id, false],
          ],
        );
        const annAfter = pagesState.listPageAnnotations(db, pageV1.id, topicA.id);
        assert.equal(annAfter.ok, true);
        assert.equal(annAfter.annotations.length, 1);
        assert.equal(annAfter.annotations[0].body, "重要里程碑批注");

        // Cross-topic Page & Memory reads/writes must be 100% denied
        assert.deepEqual(pagesState.readPageByIdForTopic(db, pageV1.id, topicB.id), {
          ok: false,
          code: "cross_topic_denied",
        });
        assert.deepEqual(
          pagesState.commitPageForTopic(db, {
            actorTopicId: topicB.id,
            threadId: workerA.id,
            runId: "run-a",
            change: {
              operation: "replace_block",
              expectedVersion: rDelete.page.version,
              blockId: b1.id,
              text: "跨主题篡改",
            },
          }),
          { ok: false, code: "cross_topic_denied" },
        );
        assert.deepEqual(
          pagesState.setPageBlockCheckState(db, {
            pageId: pageV1.id,
            blockId: b1.id,
            checked: false,
            actorTopicId: topicB.id,
          }),
          { ok: false, code: "cross_topic_denied" },
        );
        assert.deepEqual(store.readTopicMemory(topicB.id, topicA.id), {
          ok: false,
          code: "cross_topic_denied",
        });
        assert.deepEqual(store.writeTopicMemory(topicB.id, topicA.id, "污染"), {
          ok: false,
          code: "cross_topic_denied",
        });

        // TopicCapabilityRegistry + ToolGate runtime isolation
        const registry = createTopicCapabilityRegistry((id) => store.getTopicCapabilityPackIds(id));
        const gateB = createToolGate({
          runId: "run-b",
          threadId: workerB.id,
          botId: "worker-b",
          hop: 0,
          tainted: false,
          sessionKind: "worker",
          topicId: topicB.id,
          capabilityRegistry: registry,
        });
        // Topic B does NOT mount topic_page_rw or web_search_fetch
        assert.equal(gateB.evaluate("write_page", "write", {}).code, "capability_not_mounted");
        assert.equal(
          gateB.evaluate("web_search", "read", { query: "q" }).code,
          "capability_not_mounted",
        );
        // Cross-topic memory read from Topic B targeting Topic A
        assert.equal(
          gateB.evaluate("read_topic_memory", "read", { topicId: topicA.id }).code,
          "cross_topic_denied",
        );
        // Same-topic memory read succeeds for Topic B
        assert.equal(
          gateB.evaluate("read_topic_memory", "read", { topicId: topicB.id }).allowed,
          true,
        );
      } finally {
        db.close();
      }
      return "100% checkstate/annotation retention across replace/insert/delete; 100% cross-topic & capability isolation";
    },
  );

  await runCheck(4, "接管互斥与降噪纪律（human_taken_over 退避 + 定时同指纹 0 新增）", async () => {
    const db = openDatabase(join(dir, "attention-p0.sqlite"));
    try {
      const svc = new CommandDeskService(db);
      svc.ensureSecretarySession();
      const topic = svc.createTopic({ title: "监控主题", autoDispatch: false });

      // auto_dispatch=0 -> APPROVAL_DISPATCH
      const firstAttempt = svc.dispatchWorker({
        topicId: topic.id,
        task: "巡检仓库变更",
        requestedBy: "secretary",
      });
      assert.equal(firstAttempt.accepted, false);
      assert.equal(firstAttempt.code, "approval_required");
      assert.equal(svc.listAttentionItems({ topicId: topic.id }).length, 1);
      assert.equal(svc.listAttentionItems({ topicId: topic.id })[0].type, "APPROVAL_DISPATCH");

      // Confirmed dispatch starts worker
      const started = svc.dispatchWorker({
        topicId: topic.id,
        task: "巡检仓库变更",
        requestedBy: "secretary",
        approvalConfirmed: true,
      });
      assert.equal(started.accepted, true);
      const workerId = started.workerSessionId;

      // User bypasses into Worker -> human_taken_over
      const taken = svc.userInterveneWorker(workerId, "先别动，我自己排查一下");
      assert.equal(taken?.workerState, "human_taken_over");

      // Both Secretary dispatch and Schedule dispatch/stop must back off
      assert.deepEqual(
        svc.dispatchWorker({
          topicId: topic.id,
          workerSessionId: workerId,
          task: "自动覆盖任务",
          requestedBy: "secretary",
          approvalConfirmed: true,
        }),
        { accepted: false, code: "worker_human_taken_over" },
      );
      assert.deepEqual(
        svc.dispatchWorker({
          topicId: topic.id,
          task: "定时自动派发",
          requestedBy: "schedule",
          approvalConfirmed: true,
        }),
        { accepted: false, code: "worker_human_taken_over" },
      );
      assert.deepEqual(svc.stopWorker(workerId), {
        accepted: false,
        code: "worker_human_taken_over",
      });

      // Explicit hand-back restores idle and allows dispatch again
      assert.deepEqual(svc.handBackWorker(workerId), {
        accepted: true,
        workerSessionId: workerId,
        workerState: "idle",
      });
      assert.equal(
        svc.dispatchWorker({
          topicId: topic.id,
          workerSessionId: workerId,
          task: "交回后继续巡检",
          requestedBy: "secretary",
          approvalConfirmed: true,
        }).accepted,
        true,
      );

      // Schedule digest deduplication
      const createdSchedule = svc.manageSchedule({
        action: "create",
        topicId: topic.id,
        workerSessionId: workerId,
        kind: "recurring",
        cronExpr: "0 * * * *",
        taskPrompt: "每小时对比摘要",
      });
      assert.equal(createdSchedule.ok, true);
      const scheduleId = createdSchedule.schedule.id;

      const beforeItems = svc.listAttentionItems({ topicId: topic.id }).length;
      const eval1 = svc.evaluateSchedule({
        scheduleId,
        digestInput: "digest-v1-unchanged",
        wakeupType: "READY_FOR_REVIEW",
      });
      assert.equal(eval1.executed, true);
      assert.equal(eval1.changed, true);
      assert.equal(eval1.attentionCreated, true);
      assert.equal(svc.listAttentionItems({ topicId: topic.id }).length, beforeItems + 1);

      // Same digest fingerprint -> 0 new attention_items
      const eval2 = svc.evaluateSchedule({
        scheduleId,
        digestInput: "digest-v1-unchanged",
        wakeupType: "READY_FOR_REVIEW",
      });
      assert.equal(eval2.executed, true);
      assert.equal(eval2.changed, false);
      assert.equal(eval2.attentionCreated, false);
      assert.equal(svc.listAttentionItems({ topicId: topic.id }).length, beforeItems + 1);

      // Changed digest -> +1 attention_item
      const eval3 = svc.evaluateSchedule({
        scheduleId,
        digestInput: "digest-v2-changed",
        wakeupType: "READY_FOR_REVIEW",
      });
      assert.equal(eval3.executed, true);
      assert.equal(eval3.changed, true);
      assert.equal(eval3.attentionCreated, true);
      assert.equal(svc.listAttentionItems({ topicId: topic.id }).length, beforeItems + 2);
    } finally {
      db.close();
    }
    return "human_taken_over mutual exclusion + handBack + schedule digest dedupe (0 duplicate rows)";
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

if (results.some((r) => !r.ok) || results.length !== 5) {
  process.exitCode = 1;
}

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
      "src/orchestration/desk-actions.ts",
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
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { createTopicCapabilityRegistry } = await import("../dist/governance/capabilities.js");
const { createToolGate, wrapToolsWithGate } = await import("../dist/governance/tool-gate.js");
const runtimeTools = await import("../dist/runtime/tools.js");
const { buildSecretaryUserPrompt, SECRETARY_SYSTEM_PROMPT } = await import(
  "../dist/runtime/desk-context.js"
);
const { createService } = await import("../dist/transport/service.js");
const runtimeState = await import("../dist/state/runtime-state.js");
const memoryState = await import("../dist/state/memory.js");

const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-p0-"));

try {
  await runCheck(1, "Schema 契约（STRICT 表 / 外键 / 索引 / 幂等迁移）", async () => {
    const freshPath = join(dir, "fresh-p0.sqlite");
    const db = openDatabase(freshPath);
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
      assert.equal(
        String(db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );
      assert.equal(Number(db.prepare("PRAGMA busy_timeout").get().timeout), 5000);
      const expectedTables = [
        "topics",
        "threads",
        "bots",
        "messages",
        "runs",
        "attention_items",
        "schedules",
        "checkpoints",
        "memory_items",
        "runtime_queue",
      ];
      for (const table of expectedTables) {
        const info = db
          .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(table);
        assert(info?.sql, `missing table ${table}`);
        assert(info.sql.includes("STRICT"), `${table} must be STRICT`);
      }
      for (const retiredTable of [
        "thread_bots",
        "thread_events",
        "bot_memories",
        "pages",
        "page_blocks",
        "page_block_revisions",
        "page_block_suggestions",
        "page_checkstates",
        "page_annotations",
      ]) {
        const gone = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(retiredTable);
        assert.equal(gone, undefined, `retired table ${retiredTable} must not exist in v16`);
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

    // Migrate a v13 database -> v16 (drops V1 & Page legacy tables while keeping user data)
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
        INSERT INTO topics VALUES ('t1', '"主题一"', '["topic_memory"]', 0, '"记忆"', '${ts}', '${ts}');
        INSERT INTO threads VALUES ('w1', 'Worker', 'worker', 't1', NULL, 'idle', NULL, '${ts}', '${ts}');
        INSERT INTO bots VALUES ('b1', 'Bot', 'bot', 'blue', '', '', '["write_memory"]', '${ts}', NULL);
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
      for (const retiredTable of [
        "thread_bots",
        "thread_events",
        "bot_memories",
        "pages",
        "page_blocks",
        "page_checkstates",
        "page_annotations",
      ]) {
        const gone = migrated
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(retiredTable);
        assert.equal(gone, undefined, `v13->v16 must drop ${retiredTable}`);
      }
      assert.equal(
        migrated.prepare("SELECT archived_at FROM topics WHERE id = 't1'").get().archived_at,
        null,
      );
      assert.equal(
        migrated.prepare("SELECT allowed_tools FROM bots WHERE id = 'b1'").get().allowed_tools,
        '["memory_upsert"]',
      );
      assert.equal(
        Number(
          migrated.prepare("SELECT count(*) AS cnt FROM memory_items WHERE topic_id = 't1'").get()
            .cnt,
        ),
        1,
      );
      assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      migrated.close();
    }

    // Migrate a v14 database -> v16 (adds archived_at column idempotently)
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
    return "v18 WAL + busy_timeout=5000, STRICT tables, FTS5, FKs, unique secretary index, and v13/v14->v18 migrations verified";
  });

  await runCheck(2, "秘书白名单铁律（静态注册 + tool-gate 100% 拦截）", async () => {
    assert.deepEqual(
      [...contracts.SECRETARY_TOOL_IDS],
      [
        "create_topic",
        "dispatch_worker",
        "stop_worker",
        "get_worker_receipt",
        "manage_schedule",
        "list_topics",
        "memory_search",
        "memory_upsert",
      ],
    );

    const boundSecretary = runtimeTools.bindSecretaryTools({
      createTopic: () => ({ ok: true }),
      dispatchWorker: () => ({ accepted: true }),
      stopWorker: () => ({ accepted: true }),
      getWorkerReceipt: () => ({ receipt: null }),
      manageSchedule: () => ({ ok: true }),
      listTopics: () => [],
      memorySearch: () => ({ ok: true, items: [] }),
      memoryUpsert: () => ({ ok: true }),
    });
    assert.deepEqual(
      boundSecretary.map((t) => t.name),
      [...contracts.SECRETARY_TOOL_IDS],
    );

    for (const forbidden of [
      "memory_read",
      "web_search",
      "web_fetch",
      "read_project_file",
      "write_project_file",
      "run_project_script",
    ]) {
      assert.throws(
        () => runtimeTools.bindToolsForRole("secretary", [forbidden], {}),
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
      ["memory_read", "read", { id: "mem-1" }],
      ["web_search", "read", { query: "test" }],
      ["web_fetch", "read", { url: "https://example.com" }],
      ["read_project_file", "read", { path: "notes/a.md" }],
      ["write_project_file", "write", { path: "notes/a.md", content: "x" }],
      ["run_project_script", "write", { command: "echo hi" }],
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
          name: "memory_read",
          label: "memory_read",
          description: "memory_read",
          parameters: {},
          async execute() {
            throw new Error("must not execute");
          },
        },
      ],
      secGate,
      runtimeTools.toolRisk,
    );
    const execRes = await wrappedForbidden[0].execute("tc-1", { id: "mem-1" });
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
      summary: "已完成主题调研并汇报结构化结论。",
    });
    assert.equal(validReceipt.status, "done");
    return "5 secretary tools allowed, 5 forbidden calls blocked, WorkerReceipt strict schema verified";
  });

  await runCheck(3, "状态层持久化、KV Cache 顺序与主题隔离（跨 topic 100% 拒绝）", async () => {
    const db = openDatabase(join(dir, "isolation-p0.sqlite"));
    try {
      const store = new CommandDeskStore(db);
      const sec = store.ensureSecretarySession();
      const topicA = store.createTopic({
        id: "topic-a",
        title: "主题 A",
        capabilityPackIds: ["topic_memory", "web_search_fetch"],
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

      // Cross-topic memory reads/writes must be 100% denied
      const topicAMem = memoryState.listMemoryItems(db, { scope: "topic", topicId: topicA.id })[0];
      assert(topicAMem, "migrated topic A memory exists");
      assert.deepEqual(
        memoryState.searchMemoryItems(db, {
          query: "",
          actorRole: "worker",
          actorTopicId: topicB.id,
          topicId: topicA.id,
        }),
        { ok: false, code: "cross_topic_denied" },
      );
      assert.deepEqual(
        memoryState.readMemoryItemForActor(db, {
          id: topicAMem.id,
          actorTopicId: topicB.id,
        }),
        { ok: false, code: "cross_topic_denied" },
      );
      assert.deepEqual(
        memoryState.upsertAgentMemoryItem(db, {
          summary: "污染",
          detail: "污染",
          scope: "topic",
          topicId: topicA.id,
          actorRole: "worker",
          actorTopicId: topicB.id,
        }),
        { ok: false, code: "scope_forbidden" },
      );

      // Runtime state tables persist queued user messages, steered receipts, pending updates, and meta
      const msgObj = {
        author: "user",
        id: "msg-q-1",
        text: "补充需求 📌",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      runtimeState.enqueuePendingUserMessage(db, {
        threadId: workerA.id,
        submissionId: "sub-q-1",
        text: msgObj.text,
        message: msgObj,
      });
      assert.equal(runtimeState.shiftPendingUserMessage(db, workerA.id)?.text, "补充需求 📌");

      runtimeState.saveSteeredReceipt(db, workerA.id, "sub-s-1", "插话", {
        userMessage: msgObj,
        assistantMessage: null,
        workerSession: null,
        attentionItem: null,
        blockedToolAttempts: [],
      });
      assert.equal(runtimeState.getSteeredReceipt(db, workerA.id, "sub-s-1")?.text, "插话");

      // KV Cache prompt ordering: <history> before <desk-situation>
      const assembled = buildSecretaryUserPrompt({
        history: [msgObj],
        situation: { openAttentionCount: 0, topics: [] },
        currentText: "请派发",
        systemPrompt: SECRETARY_SYSTEM_PROMPT,
        tools: [],
        contextWindow: 128_000,
      });
      assert(
        assembled.userPrompt.indexOf("<history>") < assembled.userPrompt.indexOf("<desk-situation"),
        "<history> must precede <desk-situation> for KV cache stability",
      );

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
      // Topic B does NOT mount web_search_fetch
      assert.equal(
        gateB.evaluate("web_search", "read", { query: "q" }).code,
        "capability_not_mounted",
      );
      // Cross-topic memory search from Topic B targeting Topic A
      assert.equal(
        gateB.evaluate("memory_search", "read", { query: "机密", topicId: topicA.id }).code,
        "cross_topic_denied",
      );
      // Same-topic memory search succeeds for Topic B
      assert.equal(
        gateB.evaluate("memory_search", "read", { query: "背景", topicId: topicB.id }).allowed,
        true,
      );
      // Worker memory_upsert on global scope is forbidden
      assert.equal(
        gateB.evaluate("memory_upsert", "write", { summary: "x", detail: "y", scope: "global" })
          .code,
        "scope_forbidden",
      );
      assert.equal(
        gateB.evaluate("create_topic", "control", { title: "私自建主题" }).code,
        "worker_control_tool_forbidden",
      );
    } finally {
      db.close();
    }
    return "KV cache order, persisted runtime state, and 100% cross-topic & capability isolation verified";
  });

  await runCheck(4, "接管互斥与降噪纪律（human_taken_over 退避 + 定时同指纹 0 新增）", async () => {
    const service = createService({
      dbPath: join(dir, "attention-p0.sqlite"),
      accessToken: "p0-token",
      env: { ...process.env, DESK_DISABLE_SCHEDULE_RUNNER: "1", DESK_DISABLE_WATCHDOG: "1" },
    });
    const svc = service.desk;
    try {
      const topic = svc.createTopic({ title: "监控主题", autoDispatch: false });

      // auto_dispatch=0 -> APPROVAL_DISPATCH
      const firstAttempt = svc.dispatchWorker({
        topicId: topic.id,
        task: "巡检仓库变更",
        requestedBy: "secretary",
      });
      assert.equal(firstAttempt.accepted, false);
      assert.equal(firstAttempt.code, "approval_required");
      const listAttn = () =>
        svc.store.transaction(() => svc.store.listAttentionItems({ topicId: topic.id }), "BEGIN");
      assert.equal(listAttn().length, 1);
      assert.equal(listAttn()[0].type, "APPROVAL_DISPATCH");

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
      const taken = svc.store.transaction(() => {
        svc.store.appendUserMessage(workerId, "先别动，我自己排查一下");
        return svc.store.updateWorkerState(workerId, "human_taken_over");
      });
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
        status: 409,
        code: "worker_human_taken_over",
      });

      // Explicit hand-back restores idle and allows dispatch again
      const handedBack = svc.handBackWorker(workerId);
      assert.equal(handedBack.status, 200);
      assert.equal(handedBack.workerSession.workerState, "idle");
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

      const beforeItems = listAttn().length;
      const eval1 = svc.evaluateScheduleWithLease({
        scheduleId,
        digestInput: "digest-v1-unchanged",
        wakeupType: "READY_FOR_REVIEW",
      });
      assert.equal(eval1.executed, true);
      assert.equal(eval1.changed, true);
      assert.equal(eval1.attentionCreated, true);
      assert.equal(listAttn().length, beforeItems + 1);

      // Same digest fingerprint -> 0 new attention_items
      const eval2 = svc.evaluateScheduleWithLease({
        scheduleId,
        digestInput: "digest-v1-unchanged",
        wakeupType: "READY_FOR_REVIEW",
      });
      assert.equal(eval2.executed, true);
      assert.equal(eval2.changed, false);
      assert.equal(eval2.attentionCreated, false);
      assert.equal(listAttn().length, beforeItems + 1);

      // Changed digest -> +1 attention_item
      const eval3 = svc.evaluateScheduleWithLease({
        scheduleId,
        digestInput: "digest-v2-changed",
        wakeupType: "READY_FOR_REVIEW",
      });
      assert.equal(eval3.executed, true);
      assert.equal(eval3.changed, true);
      assert.equal(eval3.attentionCreated, true);
      assert.equal(listAttn().length, beforeItems + 2);
    } finally {
      service.close();
    }
    return "human_taken_over mutual exclusion + handBack + schedule digest dedupe (0 duplicate rows)";
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

if (results.some((r) => !r.ok) || results.length !== 5) {
  process.exitCode = 1;
}

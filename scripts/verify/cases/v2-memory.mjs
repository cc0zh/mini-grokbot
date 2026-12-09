import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { V1_CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { createToolGate } from "../../../dist/governance/tool-gate.js";
import {
  buildSecretaryUserPrompt,
  buildWorkerUserPrompt,
  SECRETARY_SYSTEM_PROMPT,
} from "../../../dist/runtime/desk-context.js";
import { bindToolsForRole, toolRisk } from "../../../dist/runtime/tools.js";
import { openDatabase, SCHEMA_VERSION } from "../../../dist/state/db.js";
import {
  bindMemoriesToCheckpoint,
  listActiveExperienceIndexForPrompt,
  listActiveRulesForPrompt,
  listMemoryItems,
  readMemoryItemForActor,
  searchMemoryItems,
  upsertAgentMemoryItem,
} from "../../../dist/state/memory.js";
import { READONLY_MIRROR_BANNER } from "../../../dist/state/memory-mirror.js";
import { encodeText } from "../../../dist/state/storage-text.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-memory-model";
const KEY = "mem-test-key";

async function closeHttpServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

export default async function verifyV2Memory() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-v2-memory-"));
  const workspaceDir = join(dir, "interview-project");
  const globalMemoryDir = join(dir, "global-memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(globalMemoryDir, { recursive: true });

  try {
    // 1) Smooth v17 -> v18 migration preserves legacy topics.memory_doc and updates bots.allowed_tools
    {
      const v17Path = join(dir, "legacy-v17.sqlite");
      const baseDb = openDatabase(v17Path);
      const ts = "2026-02-01T00:00:00.000Z";
      baseDb
        .prepare(
          `INSERT INTO topics (id, title, capability_pack_ids, auto_dispatch, memory_doc, workspace_path, stages_json, created_at, updated_at, archived_at)
           VALUES (?, ?, ?, 1, ?, NULL, '[]', ?, ?, NULL)`,
        )
        .run(
          "t-legacy",
          encodeText("旧项目"),
          '["topic_memory"]',
          encodeText("旧项目重要背景：限流使用令牌桶"),
          ts,
          ts,
        );
      baseDb
        .prepare(
          `INSERT INTO bots (id, name, name_key, color, role_summary, instructions, allowed_tools, created_at, deleted_at)
           VALUES ('b-legacy', 'DeskWorker', 'deskworker', 'teal', 'worker', 'work', '["write_memory"]', ?, NULL)`,
        )
        .run(ts);
      baseDb.exec(`
        PRAGMA foreign_keys = OFF;
        DROP TABLE memory_items_fts;
        DROP TABLE memory_items;
        PRAGMA user_version = 17;
      `);
      baseDb.close();

      const upgraded = openDatabase(v17Path);
      try {
        assert.equal(upgraded.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
        assert.equal(
          upgraded.prepare("SELECT allowed_tools FROM bots WHERE id = 'b-legacy'").get()
            .allowed_tools,
          '["memory_upsert"]',
        );
        const migrated = listMemoryItems(upgraded, { topicId: "t-legacy", scope: "topic" });
        assert.equal(migrated.length, 1);
        assert.equal(migrated[0].kind, "experience");
        assert.equal(migrated[0].source, "owner");
        assert.equal(migrated[0].status, "active");
        assert(migrated[0].detail.includes("令牌桶"));

        const ftsHit = listMemoryItems(upgraded, { topicId: "t-legacy", q: "令牌桶" });
        assert.equal(ftsHit.length, 1);
      } finally {
        upgraded.close();
      }
    }

    // 2) Setup live service + HTTP API + OpenAI loopback fixture
    const dbPath = join(dir, "memory-live.sqlite");
    const token = `mem-${randomUUID()}`;
    let fixtureError = null;
    let workerTurnCount = 0;

    const upstream = createServer(async (req, res) => {
      try {
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/chat/completions");
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        const toolNames = new Set(
          (body.tools ?? []).map((t) => (t.type === "function" ? t.function?.name : "")),
        );
        const msgs = body.messages ?? [];
        const lastMsg = msgs.at(-1);
        const readContent = (msg) =>
          typeof msg?.content === "string"
            ? msg.content
            : Array.isArray(msg?.content)
              ? msg.content.map((part) => part?.text ?? "").join("")
              : "";
        const lastUserText = readContent([...msgs].reverse().find((m) => m.role === "user"));

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta, finish_reason = null) => {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-${randomUUID().slice(0, 8)}`,
              object: "chat.completion.chunk",
              created: 1,
              model: MODEL,
              choices: [{ index: 0, delta, finish_reason }],
            })}\n\n`,
          );
        };
        const sendToolCall = (name, argsObj) => {
          chunk({
            tool_calls: [
              {
                index: 0,
                id: `call_${randomUUID().slice(0, 8)}`,
                type: "function",
                function: { name, arguments: JSON.stringify(argsObj) },
              },
            ],
          });
          chunk({}, "tool_calls");
        };

        chunk({ role: "assistant" });
        if (toolNames.has("dispatch_worker") || toolNames.has("list_topics")) {
          assert(!toolNames.has("memory_read"), "secretary must never receive memory_read");
          assert(toolNames.has("memory_search"), "secretary must have memory_search");
          assert(toolNames.has("memory_upsert"), "secretary must have memory_upsert");
          if (lastMsg?.role === "tool") {
            chunk({ content: "已派发面试总结任务，正在后台执行。" });
            chunk({}, "stop");
          } else if (lastUserText.includes("<desk-updates")) {
            chunk({ content: "面试复盘任务已完成，两条经验已绑定 Checkpoint。" });
            chunk({}, "stop");
          } else if (lastUserText.includes("复盘今天一面")) {
            const topicMatch = /topic id="([^"]+)"/.exec(lastUserText);
            sendToolCall("dispatch_worker", {
              topicId: topicMatch?.[1] ?? "topic-interview",
              brief: "整理一面复盘并沉淀经验",
              prompt: "分析用户的一面问题并沉淀最多两条结构化经验。",
              requiresApproval: false,
            });
          } else {
            chunk({ content: "已收到占位消息。" });
            chunk({}, "stop");
          }
        } else {
          if (lastMsg?.role !== "tool") {
            workerTurnCount += 1;
            const userMsgs = msgs.filter((m) => m.role === "user").map((m) => readContent(m));
            const hardRulesIdx = userMsgs.findIndex((t) =>
              t.includes('<hard-rules priority="must-follow">'),
            );
            assert.equal(
              hardRulesIdx,
              0,
              "worker leading user message must contain high-priority hard rules in stable prefix",
            );
            assert(
              lastUserText.includes("<task>"),
              "worker final user message must contain current <task>",
            );
            assert(
              userMsgs.length >= 2 && !lastUserText.includes("<hard-rules"),
              "<hard-rules> must sit in stable leading prefix separate from final dynamic turn",
            );
            sendToolCall("memory_upsert", {
              summary: "高并发题目需量化 QPS 与 P99",
              detail: "回答 Kubernetes 与限流方案时必须附上压测 QPS 与 P99 延迟数据。",
            });
          } else {
            const countTools = msgs.filter((m) => m.role === "tool").length;
            const parsedTool = JSON.parse(readContent(lastMsg));
            if (countTools === 1) {
              assert.equal(parsedTool.ok, true);
              sendToolCall("memory_upsert", {
                summary: "简历描述禁用空洞形容词",
                detail: "所有简历项目统一采用 STAR 结构，严禁出现“精通/熟练”等空话。",
              });
            } else if (countTools === 2) {
              assert.equal(parsedTool.ok, true);
              // 3rd upsert in same run must hit memory_upsert_limit_reached
              sendToolCall("memory_upsert", {
                summary: "第三条超出配额经验",
                detail: "验证每轮最多 2 条限制。",
              });
            } else {
              assert.equal(parsedTool.ok, false);
              assert.equal(parsedTool.code, "memory_upsert_limit_reached");
              chunk({ content: "已沉淀两条关键面试经验，第三条按每轮配额上限拦截。" });
              chunk({}, "stop");
            }
          }
        }
        res.end("data: [DONE]\n\n");
      } catch (error) {
        fixtureError ??= error;
        if (!res.headersSent) res.writeHead(400);
        res.end();
      }
    });

    await once(upstream.listen(0, "127.0.0.1"), "listening");
    const addr = upstream.address();
    assert(addr && typeof addr === "object");

    const env = {
      ...process.env,
      AI_MODE: "live",
      OPENAI_API_KEY: KEY,
      OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}`,
      OPENAI_MODEL: MODEL,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_OPEN_DRY_RUN: "1",
    };

    const service = createService({ dbPath, accessToken: token, env });
    const api = async (path, init = {}) => {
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

    try {
      const topicA = (
        await api("/api/v1/desk/topics", {
          method: "POST",
          body: {
            title: "面试准备",
            workspacePath: workspaceDir,
            stages: ["JD", "简历", "一面", "Offer"],
            capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
            autoDispatch: true,
          },
        })
      ).body;
      const topicB = (
        await api("/api/v1/desk/topics", {
          method: "POST",
          body: {
            title: "小红书调研",
            capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
            autoDispatch: true,
          },
        })
      ).body;

      // Create global hard rule + topic hard rule via owner HTTP API
      const globalRuleRes = await api("/api/v1/desk/memory", {
        method: "POST",
        body: {
          action: "create",
          scope: "global",
          kind: "rule",
          summary: "所有结论必须给可验证出处",
          detail: "禁止编造数据或未查看文件就给出结论。",
        },
      });
      assert.equal(globalRuleRes.status, 201);
      const globalRule = globalRuleRes.body;

      const topicRuleRes = await api("/api/v1/desk/memory", {
        method: "POST",
        body: {
          action: "create",
          scope: "topic",
          topicId: topicA.id,
          kind: "rule",
          summary: "简历只保留后端与 AI Agent 项目",
          detail: "简历聚焦 Kubernetes 调度与 Agent 工作流，JD 对齐后再投递。",
        },
      });
      assert.equal(topicRuleRes.status, 201);
      const topicRule = topicRuleRes.body;

      const topicBRule = (
        await api("/api/v1/desk/memory", {
          method: "POST",
          body: {
            action: "create",
            scope: "topic",
            topicId: topicB.id,
            kind: "rule",
            summary: "爆款笔记首行控制在 18 字内",
            detail: "小红书标题与首行需要情绪钩子。",
          },
        })
      ).body;

      // Read-only Markdown mirror verification
      const globalRulesMd = await readFile(join(globalMemoryDir, "RULES.md"), "utf8");
      assert(globalRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(globalRulesMd.includes("所有结论必须给可验证出处"));

      const topicRulesMd = await readFile(
        join(workspaceDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      assert(topicRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(topicRulesMd.includes("简历只保留后端与 AI Agent 项目"));

      // Dry-run open-mirror endpoint
      const openGlobalRes = await api("/api/v1/desk/actions", {
        method: "POST",
        body: { action: "open_memory_mirror", scope: "global", file: "RULES.md" },
      });
      assert.equal(openGlobalRes.status, 200);
      assert.equal(openGlobalRes.body.opened, true);
      assert(openGlobalRes.body.path.endsWith("RULES.md"));

      const openTopicRes = await api("/api/v1/desk/actions", {
        method: "POST",
        body: {
          action: "open_memory_mirror",
          scope: "topic",
          topicId: topicA.id,
          file: "MEMORY.md",
        },
      });
      assert.equal(openTopicRes.status, 200);
      assert.equal(openTopicRes.body.opened, true);

      // FTS5 search (>=3 char English + 2-char Chinese LIKE fallback) via HTTP & state layer
      assert.equal((await api("/api/v1/desk/memory?q=Kubernetes")).body.items.length, 1);
      assert.equal((await api("/api/v1/desk/memory?q=简历")).body.items.length, 1);
      assert.equal((await api("/api/v1/desk/memory?q=JD")).body.items.length, 1);

      const inspectDb = new DatabaseSync(dbPath);
      try {
        // Summary-only check on searchMemoryItems
        const summarySearch = searchMemoryItems(inspectDb, {
          query: "Kubernetes",
          actorRole: "worker",
          actorTopicId: topicA.id,
        });
        assert.equal(summarySearch.ok, true);
        assert.equal(summarySearch.items.length, 1);
        assert.equal("detail" in summarySearch.items[0], false);

        // Full read on allowed topic/global
        const readOwn = readMemoryItemForActor(inspectDb, {
          id: topicRule.id,
          actorTopicId: topicA.id,
        });
        assert.equal(readOwn.ok, true);
        assert(readOwn.item.detail.includes("Kubernetes"));

        // Cross-topic denial on worker search & read
        assert.deepEqual(
          searchMemoryItems(inspectDb, {
            query: "小红书",
            actorRole: "worker",
            actorTopicId: topicA.id,
            topicId: topicB.id,
          }),
          { ok: false, code: "cross_topic_denied" },
        );
        assert.deepEqual(
          readMemoryItemForActor(inspectDb, {
            id: topicBRule.id,
            actorTopicId: topicA.id,
          }),
          { ok: false, code: "cross_topic_denied" },
        );

        // Worker ToolGate checks (scope_forbidden, cross_topic_denied, global read allowed)
        const registry = createTopicCapabilityRegistry((id) =>
          service.desk.store.getTopicCapabilityPackIds(id),
        );
        const workerGate = createToolGate({
          runId: "mem-gate-run",
          threadId: "mem-worker",
          botId: "desk-worker",
          hop: 0,
          tainted: false,
          sessionKind: "worker",
          topicId: topicA.id,
          capabilityRegistry: registry,
          resolveTargetTopicId: (toolName, args) => {
            if (toolName === "memory_read" && typeof args?.id === "string") {
              const target = listMemoryItems(inspectDb, { status: "all", limit: 200 }).find(
                (m) => m.id === args.id,
              );
              return target?.scope === "topic" ? (target.topicId ?? undefined) : undefined;
            }
            return typeof args?.topicId === "string" ? args.topicId : undefined;
          },
        });
        assert.equal(
          workerGate.evaluate("memory_upsert", toolRisk("memory_upsert"), {
            summary: "全局覆盖",
            detail: "不该成功",
            scope: "global",
          }).code,
          "scope_forbidden",
        );
        assert.equal(
          workerGate.evaluate("memory_upsert", toolRisk("memory_upsert"), {
            summary: "跨项目写入",
            detail: "不该成功",
            scope: "topic",
            topicId: topicB.id,
          }).code,
          "scope_forbidden",
        );
        assert.equal(
          workerGate.evaluate("memory_read", toolRisk("memory_read"), { id: topicBRule.id }).code,
          "cross_topic_denied",
        );
        assert.equal(
          workerGate.evaluate("memory_read", toolRisk("memory_read"), { id: globalRule.id })
            .allowed,
          true,
        );

        // Secretary ToolGate + bindToolsForRole check
        const secGate = createToolGate({
          runId: "mem-sec-run",
          threadId: "secretary",
          botId: "desk-secretary",
          hop: 0,
          tainted: false,
          sessionKind: "secretary",
        });
        assert.equal(secGate.evaluate("memory_search", "read", { query: "小红书" }).allowed, true);
        assert.equal(
          secGate.evaluate("memory_upsert", "write", {
            summary: "全局经验",
            detail: "详情",
            scope: "global",
          }).allowed,
          true,
        );
        assert.equal(
          secGate.evaluate("memory_read", "read", { id: globalRule.id }).code,
          "secretary_tool_forbidden",
        );
        assert.throws(
          () => bindToolsForRole("secretary", ["memory_read"], {}),
          /Secretary cannot bind forbidden tool/,
        );

        // Shared red line: owner_rule_immutable
        assert.deepEqual(
          upsertAgentMemoryItem(inspectDb, {
            summary: "试图推翻硬规矩",
            detail: "x",
            actorRole: "secretary",
            scope: "global",
            supersedesId: globalRule.id,
          }),
          { ok: false, code: "owner_rule_immutable" },
        );
        assert.deepEqual(
          upsertAgentMemoryItem(inspectDb, {
            summary: "Worker 试图推翻硬规矩",
            detail: "x",
            actorRole: "worker",
            actorTopicId: topicA.id,
            supersedesId: topicRule.id,
          }),
          { ok: false, code: "owner_rule_immutable" },
        );

        // Supersede + transactional DELETE rollback
        const exp1 = upsertAgentMemoryItem(inspectDb, {
          summary: "算法刷题优先 Medium 高频题",
          detail: "先刷滑动窗口与二叉树高频题目。",
          actorRole: "worker",
          actorTopicId: topicA.id,
        });
        assert.equal(exp1.ok, true);

        const exp2 = upsertAgentMemoryItem(inspectDb, {
          summary: "算法改用按公司高频真题冲刺",
          detail: "最新决定：只刷目标公司近 3 月真题高频词条_ROLLBACK_TEST。",
          actorRole: "worker",
          actorTopicId: topicA.id,
          supersedesId: exp1.item.id,
        });
        assert.equal(exp2.ok, true);
        assert.equal(exp2.supersededItem.status, "superseded");
        assert.equal(exp2.supersededItem.supersededBy, exp2.item.id);

        const delRes = await api("/api/v1/desk/memory", {
          method: "POST",
          body: { action: "delete", memoryId: exp2.item.id },
        });
        assert.equal(delRes.status, 200);
        assert.equal(delRes.body.deleted, true);
        assert.deepEqual(delRes.body.restoredIds, [exp1.item.id]);

        const restoredExp1 = readMemoryItemForActor(inspectDb, {
          id: exp1.item.id,
          actorTopicId: topicA.id,
        });
        assert.equal(restoredExp1.ok, true);
        assert.equal(restoredExp1.item.status, "active");
        assert.equal(restoredExp1.item.supersededBy, null);
        assert.equal(
          listMemoryItems(inspectDb, { q: "_ROLLBACK_TEST", status: "all" }).length,
          0,
          "deleted memory must be purged from memory_items_fts",
        );

        // Clean up exp1 before live turn check
        await api("/api/v1/desk/memory", {
          method: "POST",
          body: { action: "delete", memoryId: exp1.item.id },
        });

        // KV Cache static hash & <hard-rules> ordering + handoff anchor check
        const hash1 = createHash("sha256").update(SECRETARY_SYSTEM_PROMPT).digest("hex");
        const rulesPrompt = listActiveRulesForPrompt(inspectDb, topicA.id);
        const secPrompt = buildSecretaryUserPrompt({
          history: [
            {
              id: "m1",
              author: "user",
              text: "之前聊过简历模板",
              createdAt: "2026-02-01T00:00:00.000Z",
            },
          ],
          situation: { openAttentionCount: 0, topics: [] },
          hardRules: { global: rulesPrompt.globalRules, topic: rulesPrompt.topicRules },
          currentText: "请继续优化简历",
          systemPrompt: SECRETARY_SYSTEM_PROMPT,
          tools: [],
          contextWindow: 128_000,
        });
        assert.equal(
          createHash("sha256").update(SECRETARY_SYSTEM_PROMPT).digest("hex"),
          hash1,
          "SECRETARY_SYSTEM_PROMPT must remain 100% static",
        );
        assert(
          secPrompt.userPrompt.indexOf('<hard-rules priority="must-follow">') <
            secPrompt.userPrompt.indexOf("<history>"),
          "secretary <hard-rules> must sit in stable prefix before <history>",
        );

        const workerPrompt = buildWorkerUserPrompt({
          history: [
            { id: "m2", author: "user", text: "历史轮次", createdAt: "2026-02-01T00:00:00.000Z" },
          ],
          hardRules: { global: rulesPrompt.globalRules, topic: rulesPrompt.topicRules },
          memoryIndex: listActiveExperienceIndexForPrompt(inspectDb, topicA.id, 12),
          currentTask: "梳理项目经验",
          systemPrompt: "worker",
          tools: [],
          contextWindow: 128_000,
        });
        assert(
          workerPrompt.userPrompt.indexOf('<hard-rules priority="must-follow">') <
            workerPrompt.userPrompt.indexOf("<history>"),
          "worker <hard-rules> must sit in stable prefix before <history>",
        );

        // Handoff anchors open attention items & retains hard rules after rolling
      } finally {
        inspectDb.close();
      }

      const secThreadMsg = await api("/api/v1/desk/sessions/secretary/messages", {
        method: "POST",
        body: { submissionId: randomUUID(), text: "先聊一条占位消息" },
      });
      assert.equal(secThreadMsg.status, 200);
      while ((await api("/api/v1/desk/sessions/secretary")).body.latestRun?.status === "running") {
        await new Promise((r) => setTimeout(r, 50));
      }
      service.desk.store.transaction(() => {
        service.desk.store.createAttentionItem({
          type: "NEED_DECISION",
          topicId: topicA.id,
          payload: { summary: "终面时间是否选周四上午" },
        });
      });
      const handoffRes = await api("/api/v1/desk/actions", {
        method: "POST",
        body: { action: "handoff_session", threadId: "secretary", reason: "阈值触发交接" },
      });
      assert.equal(handoffRes.status, 200);
      assert.equal(handoffRes.body.rolled, true);
      assert(handoffRes.body.handoffSummary?.includes("【未决事项（优先跟进）】"));
      assert(handoffRes.body.handoffSummary?.includes("终面时间是否选周四上午"));

      // Clear synthetic attention item before live callback turn
      service.desk.store.transaction(() => {
        for (const item of service.desk.store.listAttentionItems({ status: "open" })) {
          service.desk.store.resolveAttentionItem(item.id, "dismissed", "cleanup");
        }
      });

      // Live Worker execution with up to 2 upserts + checkpoint binding + callback checkpointId
      const sendRes = await api("/api/v1/desk/sessions/secretary/messages", {
        method: "POST",
        body: {
          submissionId: randomUUID(),
          text: "请帮我复盘今天一面并沉淀经验",
          topicId: topicA.id,
        },
      });
      assert.equal(sendRes.status, 200);

      let completedUpdateMsg = null;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (fixtureError) throw fixtureError;
        const sec = await api("/api/v1/desk/sessions/secretary");
        const updateMsg = sec.body.messages.find(
          (m) => m.text.includes("<desk-updates") && m.text.includes('kind="worker_done"'),
        );
        const last = sec.body.messages.at(-1);
        if (updateMsg && last?.author === "bot") {
          completedUpdateMsg = updateMsg;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      assert(completedUpdateMsg, "secretary must receive worker_done callback");
      assert.match(completedUpdateMsg.text, /checkpointId="[^"]+"/);
      assert(workerTurnCount >= 1);

      const memList = await api(`/api/v1/desk/memory?topicId=${encodeURIComponent(topicA.id)}`);
      const inferred = memList.body.items.filter((item) => item.source === "agent_inferred");
      assert.equal(inferred.length, 2, "worker run caps memory_upsert at 2 and binds checkpointId");
      assert(inferred.every((item) => Boolean(item.checkpointId)));
      const boundMemoryId = inferred[0].id;
      const boundCpId = inferred[0].checkpointId;

      const topicMemoryMd = await readFile(
        join(workspaceDir, ".desk", "memory", "MEMORY.md"),
        "utf8",
      );
      assert(topicMemoryMd.startsWith(READONLY_MIRROR_BANNER));
      assert(topicMemoryMd.includes("高并发题目需量化 QPS 与 P99"));
      assert(topicMemoryMd.includes("CP:"));

      assert.equal(fixtureError, null);
      service.close();

      // Verify checkpoint FK ON DELETE SET NULL preserves memory row after checkpoint removal
      const postDb = openDatabase(dbPath);
      try {
        bindMemoriesToCheckpoint(postDb, [boundMemoryId], boundCpId);
        postDb.prepare("DELETE FROM checkpoints WHERE id = ?").run(boundCpId);
        const afterCpDelete = readMemoryItemForActor(postDb, { id: boundMemoryId });
        assert.equal(afterCpDelete.ok, true);
        assert.equal(afterCpDelete.item.checkpointId, null);
      } finally {
        postDb.close();
      }

      console.log(
        "v2-memory: migration + FTS5/2char + role/scope isolation + rollback + mirrors + KV cache + checkpoint bind verified",
      );
    } finally {
      service.close();
      await closeHttpServer(upstream);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

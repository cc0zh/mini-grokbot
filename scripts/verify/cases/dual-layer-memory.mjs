import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-memory-model";
const KEY = "mem-test-key";

async function closeHttpServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

export default async function verifyDualLayerMemory() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-dual-memory-"));
  const workspaceDir = join(dir, "interview-project");
  const globalMemoryDir = join(dir, "global-memory");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(globalMemoryDir, { recursive: true });

  try {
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
            chunk({
              content: "面试复盘任务已完成，两条经验已绑定 Checkpoint。",
            });
            chunk({}, "stop");
          } else if (lastUserText.includes("复盘今天一面")) {
            const topicMatch = /<topic id="([^"]+)"[^>]*title="面试准备"/.exec(lastUserText);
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
              sendToolCall("memory_upsert", {
                summary: "第三条超出配额经验",
                detail: "验证每轮最多 2 条限制。",
              });
            } else {
              assert.equal(parsedTool.ok, false);
              assert.equal(parsedTool.code, "memory_upsert_limit_reached");
              chunk({
                content: "已沉淀两条关键面试经验，第三条按每轮配额上限拦截。",
              });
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
      const seededTopic = (
        await api("/api/v1/desk/topics", {
          method: "POST",
          body: {
            title: "初始资料种子项目",
            memoryDoc: "限流采用令牌桶算法并结合滑动窗口计数",
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
            autoDispatch: true,
          },
        })
      ).body;
      const seededHits = (
        await api(`/api/v1/desk/memory?topicId=${encodeURIComponent(seededTopic.id)}&q=令牌桶`)
      ).body.items;
      assert.equal(seededHits.length, 1);
      assert.equal(seededHits[0].kind, "experience");
      assert.equal(seededHits[0].source, "owner");

      const topicA = (
        await api("/api/v1/desk/topics", {
          method: "POST",
          body: {
            title: "面试准备",
            workspacePath: workspaceDir,
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
            autoDispatch: true,
          },
        })
      ).body;
      const topicB = (
        await api("/api/v1/desk/topics", {
          method: "POST",
          body: {
            title: "小红书调研",
            capabilityPackIds: [...CAPABILITY_PACK_IDS],
            autoDispatch: true,
          },
        })
      ).body;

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

      const topicBRuleRes = await api("/api/v1/desk/memory", {
        method: "POST",
        body: {
          action: "create",
          scope: "topic",
          topicId: topicB.id,
          kind: "rule",
          summary: "爆款笔记首行控制在 18 字内",
          detail: "小红书标题与首行需要情绪钩子。",
        },
      });
      assert.equal(topicBRuleRes.status, 201);

      const globalRulesMd = await readFile(join(globalMemoryDir, "RULES.md"), "utf8");
      assert(globalRulesMd.includes("自动生成的只读镜像"));
      assert(globalRulesMd.includes("所有结论必须给可验证出处"));

      const topicRulesMd = await readFile(
        join(workspaceDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      assert(topicRulesMd.includes("自动生成的只读镜像"));
      assert(topicRulesMd.includes("简历只保留后端与 AI Agent 项目"));

      const openGlobalRes = await api("/api/v1/desk/actions", {
        method: "POST",
        body: {
          action: "open_memory_mirror",
          scope: "global",
          file: "RULES.md",
        },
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

      assert.equal((await api("/api/v1/desk/memory?q=Kubernetes")).body.items.length, 1);
      assert.equal((await api("/api/v1/desk/memory?q=简历")).body.items.length, 1);
      assert.equal((await api("/api/v1/desk/memory?q=JD")).body.items.length, 1);

      const expCreate = await api("/api/v1/desk/memory", {
        method: "POST",
        body: {
          action: "create",
          scope: "topic",
          topicId: topicA.id,
          kind: "experience",
          summary: "算法刷题优先 Medium 高频题",
          detail: "先刷滑动窗口与二叉树高频题目_TEMP_DEL。",
        },
      });
      assert.equal(expCreate.status, 201);
      const patchedExp = await api("/api/v1/desk/memory", {
        method: "POST",
        body: {
          action: "update",
          memoryId: expCreate.body.id,
          summary: "算法按目标公司高频真题冲刺",
        },
      });
      assert.equal(patchedExp.status, 200);
      assert.equal(patchedExp.body.summary, "算法按目标公司高频真题冲刺");
      const archivedOwnerExp = await api("/api/v1/desk/memory", {
        method: "POST",
        body: {
          action: "update",
          memoryId: expCreate.body.id,
          status: "superseded",
        },
      });
      assert.equal(archivedOwnerExp.status, 200);
      assert.equal(archivedOwnerExp.body.status, "superseded");
      const ownerDeleted = await api("/api/v1/desk/memory", {
        method: "POST",
        body: { action: "delete", memoryId: expCreate.body.id },
      });
      assert.equal(ownerDeleted.status, 200);
      assert.equal(ownerDeleted.body.deleted, true);
      const ownerDeleteAgain = await api("/api/v1/desk/memory", {
        method: "POST",
        body: { action: "delete", memoryId: expCreate.body.id },
      });
      assert.equal(ownerDeleteAgain.status, 404);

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
        body: {
          action: "handoff_session",
          threadId: "secretary",
          reason: "阈值触发交接",
        },
      });
      assert.equal(handoffRes.status, 200);
      assert.equal(handoffRes.body.rolled, true);
      assert(handoffRes.body.handoffSummary?.includes("【未决事项（优先跟进）】"));
      assert(handoffRes.body.handoffSummary?.includes("终面时间是否选周四上午"));

      service.desk.store.transaction(() => {
        for (const item of service.desk.store.listAttentionItems({
          status: "open",
        })) {
          service.desk.store.resolveAttentionItem(item.id, "dismissed");
        }
      });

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
        if (updateMsg && last?.author === "assistant") {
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
      assert(topicMemoryMd.includes("自动生成的只读镜像"));
      assert(topicMemoryMd.includes("高并发题目需量化 QPS 与 P99"));
      assert(topicMemoryMd.includes("CP:"));

      const delInferred = await api("/api/v1/desk/memory", {
        method: "POST",
        body: { action: "delete", memoryId: inferred[1].id },
      });
      assert.equal(delInferred.status, 200);
      assert.equal(delInferred.body.deleted, true);

      assert.equal(fixtureError, null);
      service.close();

      const postDb = new DatabaseSync(dbPath);
      try {
        postDb.exec("PRAGMA foreign_keys = ON;");
        postDb.prepare("DELETE FROM checkpoints WHERE id = ?").run(boundCpId);
        const row = postDb
          .prepare("SELECT checkpoint_id FROM memory_items WHERE id = ?")
          .get(boundMemoryId);
        assert(row, "memory row must survive checkpoint deletion");
        assert.equal(row.checkpoint_id, null);
      } finally {
        postDb.close();
      }

      console.log(
        "dual-layer-memory: FTS5/2char + role/scope isolation + mirrors + prefix ordering + checkpoint bind verified",
      );
    } finally {
      service.close();
      await closeHttpServer(upstream);
    }
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 100,
    });
  }
}

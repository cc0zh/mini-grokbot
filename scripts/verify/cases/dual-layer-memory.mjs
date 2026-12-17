import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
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
    const capturedWorkerPosition2Blocks = [];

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
          assert(!toolNames.has("memory_upsert"), "V0 removes online memory_upsert from secretary");
          assert(toolNames.has("memory_search"), "secretary must have memory_search");
          if (lastMsg?.role === "tool") {
            chunk({ content: "已派发面试总结任务，正在后台执行。" });
            chunk({}, "stop");
          } else if (lastUserText.includes("<desk-updates")) {
            chunk({
              content: "面试复盘任务已完成，已按需调页核对结构化经验。",
            });
            chunk({}, "stop");
          } else if (lastUserText.includes("复盘今天一面")) {
            const topicMatch = /<topic id="([^"]+)"[^>]*title="面试准备"/.exec(lastUserText);
            sendToolCall("dispatch_worker", {
              topicId: topicMatch?.[1] ?? "topic-interview",
              brief: "整理一面复盘并核对历史经验",
              prompt: "检索并精读历史压测经验后给出复盘结论。",
              requiresApproval: false,
            });
          } else {
            chunk({ content: "已收到占位消息。" });
            chunk({}, "stop");
          }
        } else {
          assert(!toolNames.has("memory_upsert"), "V0 removes online memory_upsert from worker");
          assert(toolNames.has("memory_search"), "worker must retain read-only memory_search");
          assert(toolNames.has("memory_read"), "worker must retain read-only memory_read");

          const userMsgs = msgs.filter((m) => m.role === "user").map((m) => readContent(m));
          const leadingPos2 = userMsgs[0] ?? "";
          assert(
            leadingPos2.includes('<hard-rules priority="must-follow">'),
            "worker Position 2 leading prefix must contain <hard-rules>",
          );
          assert(
            leadingPos2.includes("<memory-index"),
            "worker Position 2 leading prefix must mount session-frozen <memory-index>",
          );
          assert(
            lastUserText.includes("<task>"),
            "worker Position 4 final user message must contain current <task>",
          );
          assert(
            userMsgs.length >= 2 &&
              !lastUserText.includes("<hard-rules") &&
              !lastUserText.includes("<memory-index"),
            "Position 2 <hard-rules> and <memory-index> must stay separate from dynamic Position 4 turn",
          );

          assert(
            toolNames.has("memory_rule_write"),
            "coworker with topic_memory pack must receive memory_rule_write",
          );
          if (lastMsg?.role !== "tool") {
            workerTurnCount += 1;
            capturedWorkerPosition2Blocks.push(leadingPos2);
            if (lastUserText.includes("次轮追问前缀零漂移验证")) {
              chunk({ content: "次轮复盘确认：Position 2 前缀字节零漂移。" });
              chunk({}, "stop");
            } else if (lastUserText.includes("写入项目硬规矩并校验根目录拦截")) {
              sendToolCall("write_project_file", {
                path: "RULES.md",
                content: "# 试图直接写根目录 RULES.md",
              });
            } else {
              sendToolCall("memory_search", { query: "QPS P99" });
            }
          } else {
            const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
            const turnTools = (lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs).filter(
              (m) => m.role === "tool",
            );
            const parsedTool = JSON.parse(readContent(lastMsg));
            if (lastUserText.includes("写入项目硬规矩并校验根目录拦截")) {
              if (turnTools.length === 1) {
                assert.equal(parsedTool.ok, false);
                assert.equal(parsedTool.code, "managed_memory_mirror");
                sendToolCall("memory_rule_write", {
                  summary: "严禁在生产配置硬编码密钥",
                  detail: "示例 token: sk-prodSecretKey1234567890123456",
                });
              } else if (turnTools.length === 2) {
                assert.equal(parsedTool.ok, true);
                assert.equal(parsedTool.action, "created");
                assert.equal(parsedTool.mirrorPath, ".desk/memory/RULES.md");
                sendToolCall("memory_rule_write", {
                  summary: "  严禁在生产配置硬编码密钥  ",
                  detail: "统一通过环境变量或密钥托管注入。",
                });
              } else {
                assert.equal(parsedTool.ok, true);
                assert.equal(parsedTool.action, "updated");
                chunk({ content: "已通过受控工具写入并幂等更新项目硬规矩。" });
                chunk({}, "stop");
              }
            } else if (turnTools.length === 1) {
              assert.equal(parsedTool.ok, true);
              assert(parsedTool.items.length >= 1, "memory_search must hit seeded experience");
              sendToolCall("memory_read", { id: parsedTool.items[0].id });
            } else {
              assert.equal(parsedTool.ok, true);
              assert(
                parsedTool.item?.detail?.includes("P99"),
                "memory_read must return full L2 detail",
              );
              chunk({
                content: "已检索并精读两条关键面试经验，完成一面复盘。",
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
      assert(
        typeof openGlobalRes.body.content === "string" &&
          openGlobalRes.body.content.includes("所有结论必须给可验证出处"),
        "open_memory_mirror must return inline Markdown content for global RULES.md",
      );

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
      assert.equal(typeof openTopicRes.body.content, "string");
      assert(openTopicRes.body.content.includes("自动生成的只读镜像"));

      const openTopicRulesRes = await api("/api/v1/desk/actions", {
        method: "POST",
        body: {
          action: "open_memory_mirror",
          scope: "topic",
          topicId: topicA.id,
          file: "RULES.md",
        },
      });
      assert.equal(openTopicRulesRes.status, 200);
      assert(openTopicRulesRes.body.content.includes("简历只保留后端与 AI Agent 项目"));

      assert(
        openTopicRulesRes.body.content.includes("简历只保留后端与 AI Agent 项目"),
        "topic RULES.md mirror preview must carry active rule text",
      );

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
      assert.equal(expCreate.body.snapshotId, null);
      assert.equal(expCreate.body.checkpointId, null);
      assert.equal(expCreate.body.supersedesTargetId, null);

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

      // Tombstone blocks agent re-insertion until owner recreates (undo delete)
      const blockedByTombstone = service.desk.store.transaction(() =>
        service.desk.store.memory.recordExperience({
          topicId: topicA.id,
          summary: "算法按目标公司高频真题冲刺",
          detail: "先刷滑动窗口与二叉树高频题目_TEMP_DEL。",
        }),
      );
      assert.equal(blockedByTombstone.ok, false);
      assert.equal(blockedByTombstone.code, "tombstone_blocked");

      const ownerDeleteAgain = await api("/api/v1/desk/memory", {
        method: "POST",
        body: { action: "delete", memoryId: expCreate.body.id },
      });
      assert.equal(ownerDeleteAgain.status, 404);

      // Seed V0 LSM committed experiences prior to Worker session start so Position 2 freezes them on Turn 1
      service.desk.store.transaction(() => {
        const r1 = service.desk.store.memory.recordExperience({
          topicId: topicA.id,
          summary: "高并发题目需量化 QPS 与 P99",
          detail: "回答 Kubernetes 与限流方案时必须附上压测 QPS 与 P99 延迟数据。",
          keywords: "高并发 QPS P99 限流",
        });
        const r2 = service.desk.store.memory.recordExperience({
          topicId: topicA.id,
          summary: "简历描述禁用空洞形容词",
          detail: "所有简历项目统一采用 STAR 结构，严禁出现精通或熟练等空话。",
          keywords: "简历 STAR",
        });
        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
      });
      service.desk.store.memory.syncTopicMirrors(topicA.id, topicA.title, workspaceDir);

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
        if (updateMsg && last?.author === "assistant" && sec.body.latestRun?.status !== "running") {
          completedUpdateMsg = updateMsg;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      assert(completedUpdateMsg, "secretary must receive worker_done callback");
      assert(workerTurnCount >= 1);

      // Insert a new LSM experience mid-session and run Turn 2 on the same Worker -> verify Position 2 0-byte drift
      const workerThread = service.desk.store.listWorkerSessions(topicA.id)[0];
      assert(workerThread, "worker session must exist");
      service.desk.store.transaction(() => {
        const r3 = service.desk.store.memory.recordExperience({
          topicId: topicA.id,
          summary: "中途新增经验不应污染当前已冻结会话前缀",
          detail: "仅新会话挂载更新后的 L1 目录。",
        });
        assert.equal(r3.ok, true);
      });
      const turn2Res = await api(
        `/api/v1/desk/sessions/${encodeURIComponent(workerThread.id)}/messages`,
        {
          method: "POST",
          body: { submissionId: randomUUID(), text: "次轮追问前缀零漂移验证" },
        },
      );
      assert.equal(turn2Res.status, 200);
      while (
        (await api(`/api/v1/desk/sessions/${encodeURIComponent(workerThread.id)}`)).body.latestRun
          ?.status === "running"
      ) {
        if (fixtureError) throw fixtureError;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert(capturedWorkerPosition2Blocks.length >= 2);
      assert.equal(
        capturedWorkerPosition2Blocks[1],
        capturedWorkerPosition2Blocks[0],
        "Position 2 leading prefix must remain byte-for-byte frozen across turns",
      );

      // Turn 3 on coworker: verify root RULES.md write interception + memory_rule_write create & idempotent update + mirror sync
      const turn3Res = await api(
        `/api/v1/desk/sessions/${encodeURIComponent(workerThread.id)}/messages`,
        {
          method: "POST",
          body: { submissionId: randomUUID(), text: "写入项目硬规矩并校验根目录拦截" },
        },
      );
      assert.equal(turn3Res.status, 200);
      while (
        (await api(`/api/v1/desk/sessions/${encodeURIComponent(workerThread.id)}`)).body.latestRun
          ?.status === "running"
      ) {
        if (fixtureError) throw fixtureError;
        await new Promise((r) => setTimeout(r, 50));
      }
      const postRuleMirror = await api("/api/v1/desk/actions", {
        method: "POST",
        body: {
          action: "open_memory_mirror",
          scope: "topic",
          topicId: topicA.id,
          file: "RULES.md",
        },
      });
      assert.equal(postRuleMirror.status, 200);
      assert(postRuleMirror.body.content.includes("严禁在生产配置硬编码密钥"));
      assert(postRuleMirror.body.content.includes("统一通过环境变量或密钥托管注入。"));
      assert.equal(postRuleMirror.body.content.includes("sk-prodSecretKey1234567890123456"), false);

      const funnelStats = service.desk.store.memory.getFunnelStats({
        scope: "topic",
        topicId: topicA.id,
      });
      assert.equal(
        funnelStats.l1Exposures,
        2,
        "L1 exposures counted once at session Turn-1 freeze",
      );
      assert(funnelStats.searchExposures >= 1, "memory_search must increment searchExposures");
      assert(funnelStats.readHits >= 1, "memory_read must increment readHits");
      assert(funnelStats.tombstoneBlocks >= 1, "tombstone block must increment tombstoneBlocks");

      const memList = await api(`/api/v1/desk/memory?topicId=${encodeURIComponent(topicA.id)}`);
      const inferred = memList.body.items.filter((item) => item.source === "agent_inferred");
      assert.equal(inferred.length, 3);
      assert(inferred.every((item) => item.checkpointId === null && item.snapshotId === null));

      const topicMemoryMd = await readFile(
        join(workspaceDir, ".desk", "memory", "MEMORY.md"),
        "utf8",
      );
      assert(topicMemoryMd.includes("自动生成的只读镜像"));
      assert(topicMemoryMd.includes("高并发题目需量化 QPS 与 P99"));

      const delInferred = await api("/api/v1/desk/memory", {
        method: "POST",
        body: { action: "delete", memoryId: inferred[1].id },
      });
      assert.equal(delInferred.status, 200);
      assert.equal(delInferred.body.deleted, true);

      assert.equal(fixtureError, null);
      service.close();

      const postDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const tombstoneCnt = Number(
          postDb.prepare("SELECT count(*) AS cnt FROM memory_tombstones").get()?.cnt ?? 0,
        );
        assert(tombstoneCnt >= 2, "human deletes must persist tombstone fingerprints");
      } finally {
        postDb.close();
      }

      console.log(
        "dual-layer-memory: V0 ROM/LSM Position-2 freeze + 4-stage funnel + tombstones + mirrors verified",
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

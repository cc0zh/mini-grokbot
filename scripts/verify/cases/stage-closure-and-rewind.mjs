import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";

const MODEL = "fixture-closure-model";
const KEY = "closure-test-key";

export default async function verifyStageClosureAndRewind() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-closure-"));
  const ws1 = join(dir, "proj-a");
  const ws2 = join(dir, "proj-b");
  const dbPath = join(dir, "closure.sqlite");
  const token = `closure-${randomUUID()}`;

  await mkdir(ws1, { recursive: true });
  await mkdir(ws2, { recursive: true });
  await writeFile(join(ws1, "doc.md"), "# Draft v0\n", "utf8");
  await writeFile(join(ws2, "notes.md"), "# Notes\n", "utf8");

  let workerRuns = 0;
  let fixtureError = null;

  const upstream = createServer(async (req, res) => {
    try {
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
            ? msg.content.map((p) => p?.text ?? "").join("")
            : "";
      const lastUser = readContent([...msgs].reverse().find((m) => m.role === "user"));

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
      if (toolNames.has("dispatch_worker")) {
        if (lastMsg?.role === "tool") {
          chunk({ content: "已派发任务。" });
          chunk({}, "stop");
        } else if (lastUser.includes("<desk-updates") && !lastUser.includes("crash-recovery-v2")) {
          chunk({ content: "任务已交回，待你验收。" });
          chunk({}, "stop");
        } else if (lastUser.includes("请整理项目B调研要点")) {
          sendToolCall("dispatch_worker", {
            topicId: "proj-b",
            brief: "整理项目B要点",
            prompt: "整理项目B要点（无需改文件）",
            requiresApproval: false,
          });
        } else if (lastUser.includes("crash-recovery-v2") && lastMsg?.role !== "tool") {
          sendToolCall("dispatch_worker", {
            topicId: "proj-crash",
            brief: "写入崩溃测试 v2",
            prompt: "写入崩溃测试 v2 并新增 extra.txt",
            requiresApproval: false,
          });
        } else if (lastUser.includes("crash-recovery-v1") && lastMsg?.role !== "tool") {
          sendToolCall("dispatch_worker", {
            topicId: "proj-crash",
            brief: "写入崩溃测试 v1",
            prompt: "写入崩溃测试 v1 doc.md",
            requiresApproval: false,
          });
        } else {
          sendToolCall("dispatch_worker", {
            topicId: "proj-a",
            brief: "起草方案文档",
            prompt: "更新 doc.md 产出第一版方案",
            requiresApproval: false,
          });
        }
      } else if (toolNames.has("write_project_file")) {
        const lastUserIdx = msgs.findLastIndex((m) => m.role === "user");
        const toolCount = (lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs).filter(
          (m) => m.role === "tool",
        ).length;
        if (lastUser.includes("整理项目B要点")) {
          chunk({ content: "已完成项目B口头调研结论。" });
          chunk({}, "stop");
        } else if (lastUser.includes("写入崩溃测试 v2")) {
          if (toolCount === 0) {
            sendToolCall("write_project_file", {
              path: "doc.md",
              content: "# Crash Test v2\n",
            });
          } else if (toolCount === 1) {
            sendToolCall("write_project_file", {
              path: "extra.txt",
              content: "extra-ephemeral\n",
            });
          } else {
            chunk({ content: "已写入崩溃测试 v2 与 extra.txt。" });
            chunk({}, "stop");
          }
        } else if (lastUser.includes("写入崩溃测试 v1")) {
          if (toolCount === 0) {
            sendToolCall("write_project_file", {
              path: "doc.md",
              content: "# Crash Test v1\n",
            });
          } else {
            chunk({ content: "已写入崩溃测试 v1。" });
            chunk({}, "stop");
          }
        } else if (lastUser.includes("【用户打回重做】")) {
          if (toolCount === 0) {
            workerRuns += 1;
            sendToolCall("write_project_file", {
              path: "doc.md",
              content: "# Draft v2\n已补齐压测指标 P99 < 15ms\n",
            });
          } else {
            chunk({ content: "已按打回意见补齐压测指标并产出 v2。" });
            chunk({}, "stop");
          }
        } else {
          if (toolCount === 0) {
            workerRuns += 1;
            sendToolCall("write_project_file", {
              path: "doc.md",
              content: "# Draft v1\n初版方案\n",
            });
          } else {
            chunk({ content: "已完成初版方案 doc.md。" });
            chunk({}, "stop");
          }
        }
      } else {
        chunk({ content: "OK" });
        chunk({}, "stop");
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

  const service = createService({
    dbPath,
    accessToken: token,
    env: {
      ...process.env,
      AI_MODE: "live",
      OPENAI_API_KEY: KEY,
      OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}`,
      OPENAI_MODEL: MODEL,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });

  const api = async (method, path, body) => {
    const res = await service.app.request(`http://desk.local${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    const t1 = await api("POST", "/api/v1/desk/topics", {
      title: "项目A",
      workspacePath: ws1,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });
    assert.equal(t1.status, 201);
    const topicAId = t1.json.id;

    // Seed fixed IDs for deterministic fixture routing
    service.desk.store.transaction(() => {
      service.desk.store.createTopic({
        id: "proj-a",
        title: "核心方案项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: ws1,
      });
      service.desk.store.createTopic({
        id: "proj-b",
        title: "项目B调研",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: ws2,
      });
    });
    assert(topicAId);

    // 1. Dispatch task in proj-a -> completes -> enters pending_review gate
    const s1 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: "proj-a",
      text: "帮我起草项目A的方案文档",
    });
    assert.equal(s1.status, 200);

    let loop1 = null;
    const dl1 = Date.now() + 15_000;
    while (Date.now() < dl1) {
      if (fixtureError) throw fixtureError;
      const res = await api("GET", "/api/v1/desk/projects/proj-a?view=stage-loop");
      if (res.status === 200 && res.json.items[0]?.pendingReviewAttentionId) {
        loop1 = res.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(loop1, "task must surface pendingReviewAttentionId after worker done");
    assert.equal(loop1.counts.pendingReview, 1);
    assert.equal(loop1.items[0].reviewState, "pending_review");
    assert.equal(loop1.items[0].bounceCount, 0);
    const reviewId1 = loop1.items[0].pendingReviewAttentionId;

    // 2. Reject & Redo -> deterministically increments bounceCount + writes stage note + re-runs worker
    const rej = await api("POST", "/api/v1/desk/actions", {
      action: "resolve_attention",
      attentionId: reviewId1,
      decision: "reject",
      note: "缺少压测指标",
    });
    assert.equal(rej.status, 200);

    let loop2 = null;
    const dl2 = Date.now() + 15_000;
    while (Date.now() < dl2) {
      if (fixtureError) throw fixtureError;
      const res = await api("GET", "/api/v1/desk/projects/proj-a?view=stage-loop");
      const item = res.json.items[0];
      if (
        res.status === 200 &&
        workerRuns >= 2 &&
        item?.pendingReviewAttentionId &&
        item.pendingReviewAttentionId !== reviewId1
      ) {
        loop2 = res.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(loop2, "rejected task must re-run and enter second pending_review");
    assert.equal(
      loop2.items[0].bounceCount,
      1,
      "reject must deterministically increment bounceCount",
    );
    const stageNotes = loop2.items[0].nodes.flatMap((n) => n.notes.map((x) => x.note));
    assert(
      stageNotes.some((n) => n.includes("缺少压测指标")),
      "reject reason must be recorded in stage node notes",
    );

    // 3. Approve review -> reviewState becomes approved & pendingReview drops to 0
    const appr = await api("POST", "/api/v1/desk/actions", {
      action: "resolve_attention",
      attentionId: loop2.items[0].pendingReviewAttentionId,
      decision: "resolve",
    });
    assert.equal(appr.status, 200);
    const loop3 = await api("GET", "/api/v1/desk/projects/proj-a?view=stage-loop");
    assert.equal(loop3.json.counts.pendingReview, 0);
    assert.equal(loop3.json.items[0].reviewState, "approved");
    assert.equal(loop3.json.items[0].pendingReviewAttentionId, null);

    // 4. Dry-run preview & synchronized rewind (files_and_context) on earlier checkpoint
    const cps = [...loop3.json.items[0].checkpoints].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    assert(cps.length >= 2, `expected >= 2 checkpoints before rewind, got ${cps.length}`);
    const earlierCp = cps[0];

    // Owner-written rule created after earlierCp must NEVER be offered for revert
    const ownerRule = await api("POST", "/api/v1/desk/memory", {
      action: "create",
      scope: "topic",
      topicId: "proj-a",
      kind: "rule",
      summary: "禁止编造压测数据",
      detail: "所有指标必须有实测来源",
    });
    assert.equal(ownerRule.status, 201);

    const seededExp = service.desk.store.transaction(() =>
      service.desk.store.memory.recordExperience({
        topicId: "proj-a",
        summary: "压测指标必须标注 P99 基线",
        detail: "打回重做后补充的 P99 < 15ms 压测经验",
      }),
    );
    assert.equal(seededExp.ok, true);

    const preview = await api("POST", "/api/v1/desk/actions", {
      action: "rewind_checkpoint",
      checkpointId: earlierCp.id,
      dryRun: true,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.dryRun, true);
    assert(
      preview.json.fileChanges.some((f) => f.path === "doc.md"),
      "dryRun preview must report doc.md file impact",
    );
    assert(
      preview.json.excludedMessageCount > 0,
      `dryRun preview must count post-checkpoint messages to exclude, got ${preview.json.excludedMessageCount}`,
    );
    assert.deepEqual(
      preview.json.agentMemoriesToRevert,
      [],
      "V0 decouples checkpoint rewind from memory rollback (agentMemoriesToRevert always [])",
    );

    const rw = await api("POST", "/api/v1/desk/actions", {
      action: "rewind_checkpoint",
      checkpointId: earlierCp.id,
      mode: "files_and_context",
      revertMemoryIds: [seededExp.item.id],
      note: "回退对照初版",
    });
    assert.equal(rw.status, 200);
    assert.equal(rw.json.mode, "files_and_context");
    assert(
      rw.json.excludedMessageCount > 0,
      "files_and_context rewind must exclude post-checkpoint detour messages",
    );
    assert.deepEqual(rw.json.revertedMemoryIds, []);
    const loop4 = await api("GET", "/api/v1/desk/projects/proj-a?view=stage-loop");
    assert.equal(
      loop4.json.items[0].bounceCount,
      2,
      "rewind must deterministically increment bounceCount",
    );
    const memAfter = await api("GET", "/api/v1/desk/memory?scope=topic&topicId=proj-a&status=all");
    assert(
      memAfter.json.items.some((m) => m.id === ownerRule.json.id && m.status === "active"),
      "owner-written rule must survive rewind intact",
    );
    const keptExpRow = memAfter.json.items.find((m) => m.id === seededExp.item.id);
    assert(
      keptExpRow && keptExpRow.status === "active" && keptExpRow.checkpointId === null,
      "V0 LSM experience must stay active and decoupled across file/context checkpoint rewind",
    );

    // Undo rewind via backupCheckpoint must restore both files and excluded context messages
    const undoRw = await api("POST", "/api/v1/desk/actions", {
      action: "rewind_checkpoint",
      checkpointId: rw.json.backupCheckpoint.id,
      mode: "files_and_context",
      note: "撤销误回退",
    });
    assert.equal(undoRw.status, 200);
    const deskAfterUndo = await api("GET", "/api/v1/desk");
    const projAWorker = deskAfterUndo.json.topics
      .find((t) => t.id === "proj-a")
      ?.workers.find((w) => w.id === loop4.json.items[0].taskId);
    assert.equal(
      projAWorker?.taskMeta?.rewoundMessageGroups?.length ?? 0,
      0,
      "rewinding to backupCheckpoint must clear excluded message groups",
    );

    // 5. Dispatch read-only task in proj-b -> verify global __all__ stage-loop aggregates both topics
    const s2 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: "proj-b",
      text: "请整理项目B调研要点",
    });
    assert.equal(s2.status, 200);

    let globalView = null;
    const dl3 = Date.now() + 15_000;
    while (Date.now() < dl3) {
      if (fixtureError) throw fixtureError;
      const res = await api("GET", "/api/v1/desk/projects/__all__?view=stage-loop");
      if (res.status === 200 && res.json.items.length >= 2) {
        globalView = res.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(globalView, "global __all__ stage-loop must aggregate tasks across topics");
    assert.equal(globalView.projectId, "__all__");
    assert(globalView.items.some((i) => i.topicId === "proj-a" && i.topicTitle === "核心方案项目"));
    assert(globalView.items.some((i) => i.topicId === "proj-b" && i.topicTitle === "项目B调研"));

    // 6. Directory browsing action, root path rejection, & zero-config dynamic stage emergence
    const badRoot = await api("POST", "/api/v1/desk/topics", {
      title: "危险根目录",
      workspacePath: process.platform === "win32" ? "C:\\" : "/",
    });
    assert.equal(badRoot.status, 400);
    assert.equal(badRoot.json.error.code, "invalid_request");

    const probeDir = join(dir, "browse-probe");
    await mkdir(join(probeDir, "sub-alpha"), { recursive: true });
    await mkdir(join(probeDir, ".secret-hidden"), { recursive: true });
    const browseOk = await api("POST", "/api/v1/desk/actions", {
      action: "browse_directories",
      path: probeDir,
    });
    assert.equal(browseOk.status, 200);
    assert.equal(browseOk.json.currentPath, resolve(probeDir));
    assert(browseOk.json.roots.length > 0, "browse_directories must expose quick roots");
    assert(
      browseOk.json.entries.some((e) => e.name === "sub-alpha"),
      "browse_directories must list created child folder",
    );
    assert(
      !browseOk.json.entries.some((e) => e.name === ".secret-hidden"),
      "browse_directories must skip hidden dot-directories",
    );

    const browseMissing = await api("POST", "/api/v1/desk/actions", {
      action: "browse_directories",
      path: join(dir, "does-not-exist-xyz"),
    });
    assert.equal(browseMissing.status, 404);
    assert.equal(browseMissing.json.error.code, "file_not_found");

    const legacyStagesRejected = await api("POST", "/api/v1/desk/topics", {
      title: "旧阶段字段拒绝验证",
      stages: [],
    });
    assert.equal(legacyStagesRejected.status, 400);

    const zeroConfigTopic = await api("POST", "/api/v1/desk/topics", {
      title: "零配置项目",
    });
    assert.equal(zeroConfigTopic.status, 201);
    assert.equal("stages" in zeroConfigTopic.json, false);

    const projBItem = globalView.items.find((i) => i.topicId === "proj-b");
    assert(projBItem, "proj-b task must exist in global stage-loop view");
    const dynamicStageRes = await api("POST", "/api/v1/desk/actions", {
      action: "update_task_meta",
      taskId: projBItem.taskId,
      stage: "动态阶段",
    });
    assert.equal(dynamicStageRes.status, 200);
    const dynamicLoop = await api("GET", "/api/v1/desk/projects/proj-b?view=stage-loop");
    assert.equal(dynamicLoop.status, 200);
    assert(
      dynamicLoop.json.stages.includes("动态阶段"),
      "zero-config topic must surface emerged stages in stage-loop view",
    );
    assert.equal(dynamicLoop.json.stageCounts.动态阶段, 1);

    // 7. A06-03: Rewind crash recovery equivalence (file tree, rewind checkpoint, explainFile, timeline)
    const wsCrash = join(dir, "proj-crash");
    await mkdir(wsCrash, { recursive: true });
    await writeFile(join(wsCrash, "doc.md"), "# Crash Test v0\n", "utf8");
    service.desk.store.transaction(() => {
      service.desk.store.createTopic({
        id: "proj-crash",
        title: "崩溃恢复等价项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsCrash,
      });
    });

    const crashMsg1 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: "proj-crash",
      text: "crash-recovery-v1",
    });
    assert.equal(crashMsg1.status, 200);
    let crashLoop1 = null;
    const dlCrash1 = Date.now() + 15_000;
    while (Date.now() < dlCrash1) {
      if (fixtureError) throw fixtureError;
      const res = await api("GET", "/api/v1/desk/projects/proj-crash?view=stage-loop");
      if (res.status === 200 && res.json.items[0]?.pendingReviewAttentionId) {
        crashLoop1 = res.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(crashLoop1, "proj-crash v1 must reach pending_review");
    const crashCp1 = crashLoop1.items[0].checkpoints[0];
    assert(crashCp1, "proj-crash v1 checkpoint must exist");

    const crashAppr1 = await api("POST", "/api/v1/desk/actions", {
      action: "resolve_attention",
      attentionId: crashLoop1.items[0].pendingReviewAttentionId,
      decision: "resolve",
    });
    assert.equal(crashAppr1.status, 200);

    const crashMsg2 = await api("POST", "/api/v1/desk/sessions/secretary/messages", {
      submissionId: randomUUID(),
      topicId: "proj-crash",
      text: "crash-recovery-v2",
    });
    assert.equal(crashMsg2.status, 200);
    let crashLoop2 = null;
    const dlCrash2 = Date.now() + 15_000;
    while (Date.now() < dlCrash2) {
      if (fixtureError) throw fixtureError;
      const res = await api("GET", "/api/v1/desk/projects/proj-crash?view=stage-loop");
      if (res.status === 200 && res.json.items[0]?.pendingReviewAttentionId) {
        crashLoop2 = res.json;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(crashLoop2, "proj-crash v2 must reach pending_review");
    assert.equal(await readFile(join(wsCrash, "doc.md"), "utf8"), "# Crash Test v2\n");
    assert.equal(await readFile(join(wsCrash, "extra.txt"), "utf8"), "extra-ephemeral\n");

    // Inject real FS blocker on doc.md via an empty directory at doc.md:
    // scanWorkspaceManifest ignores empty dirs, so Phase 1+2 commit rewind_journal + backupCheckpoint,
    // and Phase 3 renameSync(file, existingDir) fails with EPERM/EISDIR.
    rmSync(join(wsCrash, "doc.md"), { force: true });
    mkdirSync(join(wsCrash, "doc.md"), { recursive: true });

    let phase3Failed = false;
    try {
      const failRw = await api("POST", "/api/v1/desk/actions", {
        action: "rewind_checkpoint",
        checkpointId: crashCp1.id,
        mode: "files_and_context",
        note: "崩溃恢复等价测试",
      });
      if (failRw.status >= 500) phase3Failed = true;
    } catch {
      phase3Failed = true;
    }
    assert.equal(phase3Failed, true, "Phase 3 rewind apply must fail under FS blocker");

    // Close first service, clear blocker, restart service to run startup recovery
    service.close();
    rmSync(join(wsCrash, "doc.md"), { recursive: true, force: true });

    const serviceRestarted = createService({
      dbPath,
      accessToken: token,
      env: {
        ...process.env,
        AI_MODE: "live",
        OPENAI_API_KEY: KEY,
        OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}`,
        OPENAI_MODEL: MODEL,
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
      },
    });
    try {
      const api2 = async (method, path, body) => {
        const res = await serviceRestarted.app.request(`http://desk.local${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, json: await res.json() };
      };

      assert.equal(readFileSync(join(wsCrash, "doc.md"), "utf8"), "# Crash Test v1\n");
      assert.equal(existsSync(join(wsCrash, "extra.txt")), false);

      const cpListRes = await api2("GET", "/api/v1/desk/projects/proj-crash?view=checkpoints");
      assert.equal(cpListRes.status, 200);
      const checkpoints = cpListRes.json.checkpoints;
      assert(
        checkpoints.some((c) => c.kind === "rewind_backup"),
        "crash-recovered rewind must retain rewind_backup checkpoint",
      );
      const rewindCp = checkpoints.find((c) => c.kind === "rewind");
      assert(rewindCp, "crash-recovered rewind MUST produce kind='rewind' checkpoint");
      assert.equal(rewindCp.decisionNotes, "崩溃恢复等价测试");
      assert(
        rewindCp.files.some((f) => f.path === "extra.txt" && f.change === "deleted"),
        "rewind checkpoint must record deleted extra.txt",
      );

      const explainRes = await api2(
        "GET",
        "/api/v1/desk/projects/proj-crash?view=explain&path=extra.txt",
      );
      assert.equal(explainRes.status, 200);
      assert(
        explainRes.json.history.some((h) => h.kind === "rewind" && h.checkpointId === rewindCp.id),
        "explainFile must surface crash-recovered rewind checkpoint",
      );

      const desk2 = await api2("GET", "/api/v1/desk");
      const crashWorker = desk2.json.topics
        .find((t) => t.id === "proj-crash")
        ?.workers.find((w) => w.id === crashLoop1.items[0].taskId);
      assert(
        (crashWorker?.taskMeta?.rewoundMessageGroups?.length ?? 0) >= 1,
        "timeline rewoundMessageGroups must be preserved after rewind crash recovery",
      );

      const checkDb = new DatabaseSync(dbPath);
      try {
        const jCnt = checkDb.prepare("SELECT count(*) AS cnt FROM rewind_journal").get();
        assert.equal(Number(jCnt.cnt), 0, "rewind_journal must be empty after recovery");
      } finally {
        checkDb.close();
      }
      const deskEntries = readdirSync(join(wsCrash, ".desk")).filter((n) =>
        n.startsWith(".rewind_stage_"),
      );
      assert.deepEqual(deskEntries, [], "no orphan .rewind_stage_* dirs after recovery");
    } finally {
      serviceRestarted.close();
    }

    console.log(
      "stage-closure-and-rewind: review gate (pending_review -> reject/redo -> approved), deterministic bounce on reject & rewind, stage notes, global __all__ stage-loop, and crash recovery equivalence PASS",
    );
  } finally {
    service.close();
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

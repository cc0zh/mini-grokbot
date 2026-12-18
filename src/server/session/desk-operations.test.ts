import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { mintEpochFenceToken } from "../infra/epoch-fence.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { runProjectScript } from "../tools/project-exec.js";
import { listProjectFilesTool, readProjectFileTool } from "../tools/project-file-tools.js";
import { listPendingRewindStageDirs } from "../workspace/checkpoints.js";
import {
  explainFileOp,
  getWorkspaceEngine,
  listCheckpointsOp,
  rewindCheckpointOp,
} from "../workspace/workspace-engine.js";
import {
  editWorkspaceFile,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../workspace/workspace-fs.js";
import { dispatchWorker } from "./desk-operations.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import {
  createNarrowRuntimeContextFixture as createBaseFixture,
  type NarrowRuntimeFixtureOptions,
} from "./narrow-runtime-fixture.js";
import { applySessionCompactionRoll, buildWorkerUserPrompt } from "./session-prompts.js";
import { handleWorkerAskOp, ReceiptSynthesisPolicy } from "./session-settlement.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type { AgentTurnDriver } from "./session-types.js";
import { reconcileOrphansOnStartupOp, recordWorkerReceipt } from "./worker-lifecycle.js";

function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  return createBaseFixture({
    ...options,
    db,
    ownsDb,
    workspace: options.workspace ?? getWorkspaceEngine(db),
  });
}

describe("desk-operations stage review closure, rewind dryRun/undo/A06-03 crash recovery, workspace provisioning, escalation, .desk script guard & ABA stale-read guard", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("covers pending_review -> reject (bounceCount=1, stage note, auto-redispatch) -> resolve, rewind dryRun & backupCheckpoint undo, global __all__ board, dynamic stages & >16-char stage rejection", async () => {
    const root = makeTempDir("mgb-stage-closure-");
    const ws1 = join(root, "proj-a");
    const ws2 = join(root, "proj-b");
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    writeFileSync(join(ws1, "doc.md"), "# Draft v0\n", "utf8");
    writeFileSync(join(ws2, "notes.md"), "# Notes\n", "utf8");

    const fx = createNarrowRuntimeContextFixture();
    cleanups.push(() => fx.close());

    fx.store.transaction(() => {
      fx.store.ensureSecretarySession();
      fx.store.createTopic({
        id: "proj-a",
        title: "核心方案项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: ws1,
      });
      fx.store.createTopic({
        id: "proj-b",
        title: "项目B调研",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: ws2,
      });
    });

    const wsEngine = getWorkspaceEngine(fx.db);

    const completeWorkerEditTurn = (
      topicId: string,
      workerId: string,
      userText: string,
      replyText: string,
      fileEdit?: { readonly relPath: string; readonly content: string },
    ) => {
      const topic = fx.store.getTopic(topicId);
      if (!topic) throw new Error(`Topic ${topicId} not found`);
      const baselineManifest = topic.workspacePath
        ? scanWorkspaceManifest(topic.workspacePath)
        : {};
      if (fileEdit && topic.workspacePath) {
        writeWorkspaceFile(topic.workspacePath, fileEdit.relPath, fileEdit.content);
      }
      fx.store.transaction(() => {
        const started = fx.store.startRun({
          threadId: workerId,
          submissionId: `sub_${randomUUID()}`,
          userText,
          ownerKind: "secretary",
        });
        fx.store.completeRun({
          runId: started.runId,
          threadId: workerId,
          replyText,
        });
      });
      const worker = fx.store.getWorkerSession(workerId);
      if (!worker) throw new Error("Worker missing");
      const meta = fx.store.tasks.get(workerId);
      const rawReceipt = {
        status: "done" as const,
        summary: replyText,
        ...(fileEdit ? { changedFiles: [fileEdit.relPath] } : {}),
      };
      const preparedCp = fileEdit
        ? wsEngine.prepareCheckpointDiffAssets({
            topicId: topic.id,
            workspacePath: topic.workspacePath,
            baselineManifest,
            currentManifest: topic.workspacePath ? scanWorkspaceManifest(topic.workspacePath) : {},
            taskId: workerId,
            parentSessionId: meta?.originSessionId ?? worker.parentThreadId,
            originMessageId: meta?.originMessageId ?? null,
            stage: meta?.stage ?? null,
            kind: "task_complete",
            intentSummary: replyText,
            decisionNotes: replyText,
            transcript: {
              task: userText,
              replyText,
              messages: fx.store.listMessages(workerId),
            },
          })
        : null;
      return fx.store.transaction(() => {
        const cp = preparedCp ? wsEngine.commitPreparedCheckpoint(preparedCp) : null;
        fx.store.tasks.update([], workerId, {
          ...(cp ? { checkpointId: cp.id } : {}),
          markDone: true,
          note: replyText,
        });
        const recorded = recordWorkerReceipt(fx.store, workerId, rawReceipt, {
          emitAttention: true,
        });
        return { checkpoint: cp, attentionItem: recorded?.attentionItem };
      });
    };

    const d1 = fx.store.transaction(() =>
      dispatchWorker(fx.store, {
        topicId: "proj-a",
        brief: "起草方案文档",
        prompt: "更新 doc.md 产出第一版方案",
        originText: "帮我起草项目A的方案文档",
        requestedBy: "secretary",
      }),
    );
    expect(d1.accepted).toBe(true);
    if (!d1.accepted) return;
    const workerAId = d1.workerSessionId;

    completeWorkerEditTurn(
      "proj-a",
      workerAId,
      "更新 doc.md 产出第一版方案",
      "已完成初版方案 doc.md。",
      { relPath: "doc.md", content: "# Draft v1\n初版方案\n" },
    );

    const loop1 = fx.deskOps.getStageLoopView("proj-a");
    expect(loop1.status).toBe(200);
    if (loop1.status !== 200) return;
    expect(loop1.data.counts.pendingReview).toBe(1);
    expect(loop1.data.items[0]?.reviewState).toBe("pending_review");
    expect(loop1.data.items[0]?.bounceCount).toBe(0);
    const reviewId1 = loop1.data.items[0]?.pendingReviewAttentionId ?? "";
    expect(reviewId1).toBeTruthy();

    const rej = fx.deskOps.resolveAttentionItem({
      attentionId: reviewId1,
      decision: "reject",
      note: "缺少压测指标",
    });
    expect(rej.status).toBe(200);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await fx.flushBackground();
    expect(fx.delegatedSpawns).toHaveLength(1);
    expect(fx.delegatedSpawns[0]?.workerSessionId).toBe(workerAId);
    expect(fx.delegatedSpawns[0]?.task).toContain("【用户打回重做】缺少压测指标");

    completeWorkerEditTurn(
      "proj-a",
      workerAId,
      "【用户打回重做】缺少压测指标",
      "已按打回意见补齐压测指标并产出 v2。",
      { relPath: "doc.md", content: "# Draft v2\n已补齐压测指标 P99 < 15ms\n" },
    );

    const loop2 = fx.deskOps.getStageLoopView("proj-a");
    expect(loop2.status).toBe(200);
    if (loop2.status !== 200) return;
    expect(loop2.data.items[0]?.bounceCount).toBe(1);
    const reviewId2 = loop2.data.items[0]?.pendingReviewAttentionId ?? "";
    expect(reviewId2).toBeTruthy();
    expect(reviewId2).not.toBe(reviewId1);
    const stageNotes = loop2.data.items[0]?.nodes.flatMap((n) => n.notes.map((x) => x.note)) ?? [];
    expect(stageNotes.some((n) => n.includes("缺少压测指标"))).toBe(true);

    const appr = fx.deskOps.resolveAttentionItem({
      attentionId: reviewId2,
      decision: "resolve",
    });
    expect(appr.status).toBe(200);
    const loop3 = fx.deskOps.getStageLoopView("proj-a");
    expect(loop3.status).toBe(200);
    if (loop3.status !== 200) return;
    expect(loop3.data.counts.pendingReview).toBe(0);
    expect(loop3.data.items[0]?.reviewState).toBe("approved");
    expect(loop3.data.items[0]?.pendingReviewAttentionId).toBeNull();

    const cps = [...(loop3.data.items[0]?.checkpoints ?? [])].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    expect(cps.length).toBeGreaterThanOrEqual(2);
    const earlierCp = cps[0];
    if (!earlierCp) return;

    const preview = rewindCheckpointOp(fx.ctx, earlierCp.id, { dryRun: true });
    expect(preview.status).toBe(200);
    if (preview.status === 200 && "dryRun" in preview.data) {
      expect(preview.data.dryRun).toBe(true);
      expect(preview.data.fileChanges.some((f) => f.path === "doc.md")).toBe(true);
      expect(preview.data.excludedMessageCount).toBeGreaterThan(0);
      expect(preview.data.agentMemoriesToRevert).toEqual([]);
    }

    const rw = rewindCheckpointOp(fx.ctx, earlierCp.id, {
      mode: "files_and_context",
      note: "回退对照初版",
    });
    expect(rw.status).toBe(200);
    if (rw.status !== 200 || "dryRun" in rw.data) return;
    expect(rw.data.mode).toBe("files_and_context");
    expect(rw.data.excludedMessageCount).toBeGreaterThan(0);
    expect(rw.data.revertedMemoryIds).toEqual([]);

    const loop4 = fx.deskOps.getStageLoopView("proj-a");
    expect(loop4.status).toBe(200);
    if (loop4.status === 200) {
      expect(loop4.data.items[0]?.bounceCount).toBe(2);
    }

    const undoRw = rewindCheckpointOp(fx.ctx, rw.data.backupCheckpoint.id, {
      mode: "files_and_context",
      note: "撤销误回退",
    });
    expect(undoRw.status).toBe(200);
    expect(fx.store.tasks.get(workerAId)?.rewoundMessageGroups ?? []).toHaveLength(0);

    const d2 = fx.store.transaction(() =>
      dispatchWorker(fx.store, {
        topicId: "proj-b",
        brief: "整理项目B要点",
        prompt: "整理项目B要点（无需改文件）",
        requestedBy: "secretary",
      }),
    );
    expect(d2.accepted).toBe(true);
    if (!d2.accepted) return;
    const workerBId = d2.workerSessionId;
    completeWorkerEditTurn("proj-b", workerBId, "整理项目B要点", "已完成项目B口头调研结论。");

    const globalView = fx.deskOps.getStageLoopView("__all__");
    expect(globalView.status).toBe(200);
    if (globalView.status === 200) {
      expect(globalView.data.projectId).toBe("__all__");
      expect(
        globalView.data.items.some(
          (i) => i.topicId === "proj-a" && i.topicTitle === "核心方案项目",
        ),
      ).toBe(true);
      expect(
        globalView.data.items.some((i) => i.topicId === "proj-b" && i.topicTitle === "项目B调研"),
      ).toBe(true);
    }

    expect(
      fx.deskOps.updateTaskMeta({
        taskId: workerBId,
        patch: { stage: "不存在的超长句子阶段名称：超出十六字限制" },
      }),
    ).toEqual({ status: 400, code: "invalid_request" });

    expect(
      fx.deskOps.updateTaskMeta({
        taskId: workerBId,
        patch: { stage: "动态阶段" },
      }).status,
    ).toBe(200);
    const dynamicLoop = fx.deskOps.getStageLoopView("proj-b");
    expect(dynamicLoop.status).toBe(200);
    if (dynamicLoop.status === 200) {
      expect(dynamicLoop.data.stages).toContain("动态阶段");
      expect(dynamicLoop.data.stageCounts.动态阶段).toBe(1);
    }
  });

  it("recovers A06-03 Phase-3 rewind FS crash via reconcileOrphansOnStartupOp with full file tree, kind='rewind' checkpoint, explainFile, and timeline equivalence", () => {
    const root = makeTempDir("mgb-rewind-crash-");
    const wsCrash = join(root, "proj-crash");
    const dbPath = join(root, "crash.sqlite");
    mkdirSync(wsCrash, { recursive: true });
    writeFileSync(join(wsCrash, "doc.md"), "# Crash Test v0\n", "utf8");

    const fx1 = createNarrowRuntimeContextFixture({ dbPath });
    let closed1 = false;
    cleanups.push(() => {
      if (!closed1) fx1.close();
    });

    fx1.store.transaction(() => {
      fx1.store.ensureSecretarySession();
      fx1.store.createTopic({
        id: "proj-crash",
        title: "崩溃恢复等价项目",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
        workspacePath: wsCrash,
      });
    });

    const workerRes = fx1.deskOps.createCoworkerSession({
      topicId: "proj-crash",
      name: "CrashWorker",
    });
    expect(workerRes.status).toBe(201);
    if (workerRes.status !== 201) return;
    const crashWorkerId = workerRes.data.id;
    const wsEngine1 = getWorkspaceEngine(fx1.db);

    const runCrashTurn = (userText: string, writes: Array<[string, string]>) => {
      const topic = fx1.store.getTopic("proj-crash");
      if (!topic) throw new Error("Topic missing");
      const baseManifest = scanWorkspaceManifest(wsCrash);
      for (const [rel, content] of writes) {
        writeWorkspaceFile(wsCrash, rel, content);
      }
      const replyText = `已完成 ${userText}`;
      fx1.store.transaction(() => {
        const r = fx1.store.startRun({
          threadId: crashWorkerId,
          submissionId: `sub_${randomUUID()}`,
          userText,
          ownerKind: "human",
        });
        fx1.store.completeRun({ runId: r.runId, threadId: crashWorkerId, replyText });
      });
      const worker = fx1.store.getWorkerSession(crashWorkerId);
      if (!worker) throw new Error("Worker missing");
      const prepared = wsEngine1.prepareCheckpointDiffAssets({
        topicId: topic.id,
        workspacePath: topic.workspacePath,
        baselineManifest: baseManifest,
        currentManifest: scanWorkspaceManifest(wsCrash),
        taskId: crashWorkerId,
        parentSessionId: worker.parentThreadId,
        originMessageId: null,
        stage: null,
        kind: "task_complete",
        intentSummary: replyText,
        decisionNotes: replyText,
        transcript: {
          task: userText,
          replyText,
          messages: fx1.store.listMessages(crashWorkerId),
        },
      });
      return fx1.store.transaction(() => {
        const cp = wsEngine1.commitPreparedCheckpoint(prepared);
        fx1.store.tasks.update([], crashWorkerId, {
          checkpointId: cp.id,
          markDone: true,
          note: replyText,
        });
        return cp;
      });
    };

    const crashCp1 = runCrashTurn("crash-recovery-v1", [["doc.md", "# Crash Test v1\n"]]);
    runCrashTurn("crash-recovery-v2", [
      ["doc.md", "# Crash Test v2\n"],
      ["extra.txt", "extra-ephemeral\n"],
    ]);
    expect(readFileSync(join(wsCrash, "doc.md"), "utf8")).toBe("# Crash Test v2\n");
    expect(readFileSync(join(wsCrash, "extra.txt"), "utf8")).toBe("extra-ephemeral\n");

    rmSync(join(wsCrash, "doc.md"), { force: true });
    mkdirSync(join(wsCrash, "doc.md"), { recursive: true });

    expect(() =>
      rewindCheckpointOp(fx1.ctx, crashCp1.id, {
        mode: "files_and_context",
        note: "崩溃恢复等价测试",
      }),
    ).toThrow();

    expect(listPendingRewindStageDirs(fx1.db).length).toBe(1);

    fx1.close();
    closed1 = true;

    rmSync(join(wsCrash, "doc.md"), { recursive: true, force: true });
    const fx2 = createNarrowRuntimeContextFixture({ dbPath });
    cleanups.push(() => fx2.close());
    reconcileOrphansOnStartupOp(fx2.ctx);

    expect(readFileSync(join(wsCrash, "doc.md"), "utf8")).toBe("# Crash Test v1\n");
    expect(existsSync(join(wsCrash, "extra.txt"))).toBe(false);

    const cpListRes = listCheckpointsOp(fx2.ctx, "proj-crash");
    expect(cpListRes.status).toBe(200);
    if (cpListRes.status === 200) {
      expect(cpListRes.data.checkpoints.some((c) => c.kind === "rewind_backup")).toBe(true);
      const rewindCp = cpListRes.data.checkpoints.find((c) => c.kind === "rewind");
      expect(rewindCp).toBeDefined();
      expect(rewindCp?.decisionNotes).toBe("崩溃恢复等价测试");
      expect(rewindCp?.files.some((f) => f.path === "extra.txt" && f.change === "deleted")).toBe(
        true,
      );

      const explainRes = explainFileOp(fx2.ctx, "proj-crash", "extra.txt");
      expect(explainRes.status).toBe(200);
      if (explainRes.status === 200) {
        expect(
          explainRes.data.history.some(
            (h) => h.kind === "rewind" && h.checkpointId === rewindCp?.id,
          ),
        ).toBe(true);
      }
    }

    expect((fx2.store.tasks.get(crashWorkerId)?.rewoundMessageGroups.length ?? 0) >= 1).toBe(true);
    expect(listPendingRewindStageDirs(fx2.db)).toEqual([]);
    const orphanStageDirs = readdirSync(join(wsCrash, ".desk")).filter((n) =>
      n.startsWith(".rewind_stage_"),
    );
    expect(orphanStageDirs).toEqual([]);
  });

  it("covers managed workspace auto-mkdir, intentSummary |---| filtering, verbal turn 0-checkpoint, workspace_not_bound NEED_DECISION escalation, .desk script block, explainFile causal chain & coworker rolling handoff", async () => {
    const root = makeTempDir("mgb-ws-workflow-");
    const managedDir = join(root, "managed-workspaces");
    const interviewDir = join(root, "interview");
    mkdirSync(join(interviewDir, "resume"), { recursive: true });
    writeFileSync(join(interviewDir, "resume", "main.md"), "# 初始简历 v0\n待精修", "utf8");
    writeFileSync(
      join(interviewDir, "tracker.csv"),
      "公司,阶段,状态\nAcmeAI,简历,进行中\n",
      "utf8",
    );
    writeFileSync(
      join(interviewDir, "normalize.mjs"),
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'const cur = readFileSync("tracker.csv", "utf8");',
        'writeFileSync("tracker.csv", cur + "BetaAI,一面,待复盘\\n", "utf8");',
        'console.log("normalized");',
      ].join("\n"),
      "utf8",
    );

    let autoWsPath: string | null = null;
    const markdownReply = [
      "| 维度 | 结论 |",
      "|---|---|",
      "| 选题 | 痛点前置 |",
      "",
      "**核心结论**：已完成小红书选题分析并写入 notes/xhs.md。",
    ].join("\n");

    const turnDriver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      executeTurn: async (req) => {
        const text = req.promptSpec.inputText;
        if (text === "新建小红书调研并写分析笔记" && autoWsPath) {
          const out = writeWorkspaceFile(
            autoWsPath,
            "notes/xhs.md",
            "# 小红书分析\n首行钩子对比。\n",
          );
          const cap = {
            seq: 1,
            toolCallId: "tc_xhs_write",
            toolName: "write_project_file",
            args: { path: "notes/xhs.md", content: "# 小红书分析\n首行钩子对比。\n" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify(out),
          };
          req.onToolExecution?.(cap);
          return {
            ...makeCompletedTurnResult(markdownReply, { changedFiles: ["notes/xhs.md"] }),
            toolExecutions: [cap],
          };
        }
        return makeCompletedTurnResult("本次仅完成口头方案对比，无需改动文件。");
      },
    };

    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const fx = createNarrowRuntimeContextFixture({
      driver: turnDriver,
      defaultWorkspacesDir: managedDir,
      env: { SESSION_ROLL_TOKENS: "260" },
      onDrainMailbox: (t) => engine.drainMailbox(t),
    });
    cleanups.push(() => fx.close());
    engine = createSessionTurnEngine(fx.ctx);

    const waitWorkerIdle = async (wid: string) => {
      const done = () =>
        fx.store.getActiveRunId(wid) === null &&
        fx.store.getWorkerSession(wid)?.workerState !== "running";
      if (done()) return;
      const ac = new AbortController();
      const cur = fx.events.cursor();
      try {
        for await (const _e of fx.events.follow(cur, ac.signal)) {
          if (done()) {
            ac.abort();
            return;
          }
        }
      } finally {
        ac.abort();
      }
    };

    // 1. createTopic auto-provisions managed directory when workspacePath is omitted
    const autoTopic = fx.ctx.createTopic({
      title: "小红书调研",
      autoDispatch: true,
    });
    autoWsPath = autoTopic.workspacePath;
    expect(autoTopic.workspacePath).toBeTruthy();
    expect(
      Boolean(
        autoTopic.workspacePath &&
          existsSync(autoTopic.workspacePath) &&
          statSync(autoTopic.workspacePath).isDirectory(),
      ),
    ).toBe(true);

    // 2. Real worker turn through SessionTurnEngine strips |---| from synthesized receipt & checkpoint intentSummary
    const autoWorkerRes = fx.deskOps.createCoworkerSession({
      topicId: autoTopic.id,
      name: "小红书同事",
    });
    expect(autoWorkerRes.status).toBe(201);
    if (!autoTopic.workspacePath || autoWorkerRes.status !== 201) return;
    const autoWorker = autoWorkerRes.data;

    expect(
      (
        await engine.sendMessage(autoWorker.id, {
          submissionId: randomUUID(),
          text: "新建小红书调研并写分析笔记",
        })
      ).status,
    ).toBe(200);
    await waitWorkerIdle(autoWorker.id);

    const cpsAfter1 = listCheckpointsOp(fx.ctx, autoTopic.id);
    expect(cpsAfter1.status).toBe(200);
    if (cpsAfter1.status === 200) {
      expect(cpsAfter1.data.checkpoints).toHaveLength(1);
      expect(cpsAfter1.data.checkpoints[0]?.intentSummary).not.toContain("|---|");
      expect(cpsAfter1.data.checkpoints[0]?.intentSummary).toContain("核心结论");
    }

    // 3. Verbal-only turn without file diffs creates 0 empty checkpoints
    expect(
      (
        await engine.sendMessage(autoWorker.id, {
          submissionId: randomUUID(),
          text: "请仅口头对比一下两套策略",
        })
      ).status,
    ).toBe(200);
    await waitWorkerIdle(autoWorker.id);
    const cpsAfterVerbal = listCheckpointsOp(fx.ctx, autoTopic.id);
    expect(cpsAfterVerbal.status).toBe(200);
    if (cpsAfterVerbal.status === 200) {
      expect(cpsAfterVerbal.data.checkpoints).toHaveLength(1);
    }

    // 4. Missing/unbound workspace returns workspace_not_bound & escalating must_ask_human emits NEED_DECISION (never READY_FOR_REVIEW) with 0 checkpoints & 0 undelivered_completion
    expect((await listProjectFilesTool.execute({}, {}))?.details).toEqual({
      ok: false,
      code: "workspace_not_bound",
    });
    expect((await readProjectFileTool.execute({}, { path: "any.md" }))?.details).toEqual({
      ok: false,
      code: "workspace_not_bound",
    });

    const brokenTopic = fx.ctx.createTopic({
      title: "目录失效项目",
      workspacePath: join(root, "deleted-workspace"),
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    });
    expect("stages" in brokenTopic).toBe(false);
    const brokenTopicRow = fx.store.getTopic(brokenTopic.id);
    const brokenWorkerRes = fx.deskOps.createCoworkerSession({
      topicId: brokenTopic.id,
      name: "BrokenDirWorker",
    });
    expect(brokenWorkerRes.status).toBe(201);
    if (!brokenTopicRow || brokenWorkerRes.status !== 201) return;
    const brokenWorker = brokenWorkerRes.data;
    const brokenEpoch = fx.store.transaction(() =>
      fx.store.mailbox.getThreadEpoch(brokenWorker.id),
    );
    const askOut = handleWorkerAskOp(fx.store, {
      worker: brokenWorker,
      topic: brokenTopicRow,
      parentThreadId: "secretary",
      fence: mintEpochFenceToken(brokenWorker.id, brokenEpoch),
      input: {
        question: "工作目录不存在导致无法读写文件，请重新绑定有效目录",
        mustAskHuman: true,
      },
    });
    expect(askOut.accepted).toBe(true);
    expect(askOut.route).toBe("human_attention");

    const escSynthesized = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
      status: "completed",
      topicTitle: brokenTopic.title,
      finalTurnText: "目录缺失已上浮，等待重新绑定。",
      lastAnyTurnText: "目录缺失已上浮，等待重新绑定。",
      errorMessage: null,
      evidence: {
        dispatchedWorkers: [],
        changedFiles: [],
        verificationNotes: [],
        askRequest: {
          question: "工作目录不存在导致无法读写文件，请重新绑定有效目录",
          options: [],
          receiptIds: [],
          mustAskHuman: true,
          route: "human_attention",
          askId: askOut.askId ?? "ask_1",
        },
      },
    });
    recordWorkerReceipt(fx.store, brokenWorker.id, escSynthesized.receipt, {
      emitAttention: true,
    });

    const brokenWorkerAfter = fx.store.getWorkerSession(brokenWorker.id);
    expect(brokenWorkerAfter?.workerState).toBe("waiting_user");
    expect(brokenWorkerAfter?.lastReceipt?.status).toBe("waiting_user");
    const openBrokenAttentions = fx.store
      .listAttentionItems({ status: "open" })
      .filter((i) => i.topicId === brokenTopic.id);
    expect(openBrokenAttentions.some((i) => i.type === "READY_FOR_REVIEW")).toBe(false);
    expect(openBrokenAttentions.filter((i) => i.type === "NEED_DECISION")).toHaveLength(1);
    expect(listCheckpointsOp(fx.ctx, brokenTopic.id)).toEqual({
      status: 200,
      data: { checkpoints: [] },
    });
    expect(fx.store.tasks.listUndeliveredCompleted()).toEqual([]);

    // 5. runProjectScript blocks .desk/blobs access with desk_meta_forbidden & executes normalize.mjs updating tracker.csv
    const blockedExec = await runProjectScript({
      rootDir: interviewDir,
      command: "node .desk/blobs/abc",
    });
    expect(blockedExec.ok).toBe(false);
    expect(blockedExec.code).toBe("desk_meta_forbidden");

    const normExec = await runProjectScript({
      rootDir: interviewDir,
      command: "normalize.mjs",
    });
    expect(normExec.ok).toBe(true);
    expect(readFileSync(join(interviewDir, "tracker.csv"), "utf8")).toContain("BetaAI");

    // 6. Interview long_running task direct follow-up + explainFile causal chain (v1 + v2 + originText) + token-threshold rolling handoff
    fx.store.transaction(() => {
      fx.store.createTopic({
        id: "proj-interview",
        title: "后端与 Agent 面试准备",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "聚焦限流、状态机与非代码工作台。",
        workspacePath: interviewDir,
      });
    });
    const interviewTopic = fx.store.getTopic("proj-interview");
    if (!interviewTopic) return;

    const dispInterview = fx.store.transaction(() =>
      dispatchWorker(fx.store, {
        topicId: "proj-interview",
        brief: "精修简历并清洗跟踪表",
        prompt: "更新 resume/main.md 并运行 normalize.mjs",
        originText: "请先精修简历并清洗 tracker.csv",
        lifecycleMode: "long_running",
        requestedBy: "secretary",
      }),
    );
    expect(dispInterview.accepted).toBe(true);
    if (!dispInterview.accepted) return;
    const interviewTaskId = dispInterview.workerSessionId;
    const wsEngine = getWorkspaceEngine(fx.db);

    for (const [ver, content, userMsg] of [
      [
        "v1",
        "# 精修简历 v1\n突出高并发限流与 Agent 调度骨架",
        "更新 resume/main.md 并运行 normalize.mjs",
      ],
      ["v2", "# 精修简历 v2\n新增 QPS 压测 3.2x 量化指标", "补齐项目量化指标并记录被打回原因"],
    ] as const) {
      const baseM = scanWorkspaceManifest(interviewDir);
      writeWorkspaceFile(interviewDir, "resume/main.md", content);
      fx.store.transaction(() => {
        const r = fx.store.startRun({
          threadId: interviewTaskId,
          submissionId: `sub_${randomUUID()}`,
          userText: userMsg,
          ownerKind: ver === "v1" ? "secretary" : "human",
        });
        fx.store.completeRun({
          runId: r.runId,
          threadId: interviewTaskId,
          replyText: `已完成 ${ver} 简历精修。`,
        });
      });
      const w = fx.store.getWorkerSession(interviewTaskId);
      const meta = fx.store.tasks.get(interviewTaskId);
      if (w) {
        const prep = wsEngine.prepareCheckpointDiffAssets({
          topicId: interviewTopic.id,
          workspacePath: interviewTopic.workspacePath,
          baselineManifest: baseM,
          currentManifest: scanWorkspaceManifest(interviewDir),
          taskId: interviewTaskId,
          parentSessionId: meta?.originSessionId ?? w.parentThreadId,
          originMessageId: meta?.originMessageId ?? null,
          stage: meta?.stage ?? null,
          kind: "task_complete",
          intentSummary: `已完成 ${ver}`,
          decisionNotes: `已完成 ${ver} 简历精修。`,
          transcript: {
            task: userMsg,
            replyText: `已完成 ${ver} 简历精修。`,
            messages: fx.store.listMessages(interviewTaskId),
          },
        });
        fx.store.transaction(() => {
          const cp = wsEngine.commitPreparedCheckpoint(prep);
          fx.store.tasks.update([], interviewTaskId, {
            checkpointId: cp.id,
            markDone: true,
            note: `已完成 ${ver}`,
          });
        });
      }
    }

    const explain = explainFileOp(fx.ctx, "proj-interview", "resume/main.md");
    expect(explain.status).toBe(200);
    if (explain.status === 200) {
      expect(explain.data.history).toHaveLength(2);
      expect(explain.data.history.some((h) => h.originText.includes("精修简历"))).toBe(true);
    }

    const rollWorkerRes = fx.deskOps.createCoworkerSession({
      topicId: "proj-interview",
      name: "面试主线同事",
    });
    expect(rollWorkerRes.status).toBe(201);
    if (rollWorkerRes.status === 201) {
      const rollWorkerId = rollWorkerRes.data.id;
      const longPrompt = `触发交接 ${"请总结所有历史要点并准备下一轮模拟面试。".repeat(24)}`;
      fx.store.transaction(() => {
        for (let i = 0; i < 3; i += 1) {
          const r = fx.store.startRun({
            threadId: rollWorkerId,
            submissionId: `sub_roll_${i}`,
            userText: longPrompt,
            ownerKind: "human",
          });
          fx.store.completeRun({
            runId: r.runId,
            threadId: rollWorkerId,
            replyText: `已记录第 ${i + 1} 轮模拟面试要点与总结上下文。`.repeat(12),
          });
        }
      });
      applySessionCompactionRoll(fx.ctx, rollWorkerId);
      const handoffCtx = fx.store.sessions.getHandoffContext(rollWorkerId);
      expect(handoffCtx.handoffSummary?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("preserves persisted messages on files_only rewind, injects <stale-reads>, blocks edit_project_file with stale_file_write_blocked until re-read, and resets baselines on files_and_context rewind", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), "mgb-aba-guard-"));
    tempDirs.push(wsDir);
    writeFileSync(join(wsDir, "aba.txt"), "version=0\n", "utf8");

    let abaStaleInjected = false;
    let abaStaleWriteBlocked = false;
    let abaCtxRewindClearedStale = false;

    const driver: AgentTurnDriver = {
      getPaidLlmCallCount: () => 0,
      executeTurn: async (req) => {
        if (req.promptSpec.plane !== "data" || req.toolSpec.plane !== "data") {
          return makeCompletedTurnResult("ok");
        }
        const promptEnvelope = buildWorkerUserPrompt({
          history: req.history,
          currentTask: req.promptSpec.inputText,
          systemPrompt: "worker-test",
          tools: [],
          contextWindow: 128_000,
          ...(req.promptSpec.staleReads ? { staleReads: req.promptSpec.staleReads } : {}),
        });
        const text = req.promptSpec.inputText;

        if (text === "ABA_STEP_1" || text === "ABA_STEP_2") {
          const nextContent = text === "ABA_STEP_1" ? "version=1\n" : "version=2\n";
          const writeOut = writeWorkspaceFile(wsDir, "aba.txt", nextContent);
          const cap = {
            seq: 1,
            toolCallId: `tc_${randomUUID().slice(0, 8)}`,
            toolName: "write_project_file",
            args: { path: "aba.txt", content: nextContent },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify(writeOut),
          };
          req.onToolExecution?.(cap);
          return {
            ...makeCompletedTurnResult(`${text} saved`, { changedFiles: ["aba.txt"] }),
            toolExecutions: [cap],
          };
        }

        if (text === "ABA_STEP_3") {
          if (
            promptEnvelope.promptMessage.includes("<stale-reads>") &&
            promptEnvelope.promptMessage.includes("aba.txt")
          ) {
            abaStaleInjected = true;
          }
          const preReadCheck = req.toolSpec.checkFileWriteFreshness?.("aba.txt");
          expect(preReadCheck).toMatchObject({ ok: false, code: "stale_file_write_blocked" });
          if (
            preReadCheck &&
            !preReadCheck.ok &&
            preReadCheck.code === "stale_file_write_blocked"
          ) {
            abaStaleWriteBlocked = true;
          }

          const readOut = readWorkspaceFileRange(wsDir, "aba.txt");
          const readCap = {
            seq: 1,
            toolCallId: `tc_read_${randomUUID().slice(0, 8)}`,
            toolName: "read_project_file",
            args: { path: "aba.txt" },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify(readOut),
          };
          req.onToolExecution?.(readCap);

          const postReadCheck = req.toolSpec.checkFileWriteFreshness?.("aba.txt");
          expect(postReadCheck).toEqual({ ok: true });

          const editOut = editWorkspaceFile(wsDir, "aba.txt", {
            oldText: "version=1",
            newText: "version=3",
          });
          expect(editOut.ok).toBe(true);
          const editCap = {
            seq: 2,
            toolCallId: `tc_edit_${randomUUID().slice(0, 8)}`,
            toolName: "edit_project_file",
            args: { path: "aba.txt", oldText: "version=1", newText: "version=3" },
            ok: true,
            durationMs: 1,
            rawOutput: JSON.stringify(editOut),
          };
          req.onToolExecution?.(editCap);
          return {
            ...makeCompletedTurnResult("重读后已安全更新至 version=3。", {
              changedFiles: ["aba.txt"],
            }),
            toolExecutions: [readCap, editCap],
          };
        }

        if (text === "ABA_STEP_4_CTX") {
          abaCtxRewindClearedStale = !promptEnvelope.promptMessage.includes("<stale-reads>");
          return makeCompletedTurnResult("files_and_context 回滚后基线已清空。");
        }

        return makeCompletedTurnResult("ok");
      },
    };

    let engine!: ReturnType<typeof createSessionTurnEngine>;
    const fx = createNarrowRuntimeContextFixture({
      driver,
      onDrainMailbox: (t) => engine.drainMailbox(t),
    });
    cleanups.push(() => fx.close());
    engine = createSessionTurnEngine(fx.ctx);

    const topic = fx.ctx.createTopic({
      title: "ABA Stale Guard Topic",
      workspacePath: wsDir,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    const wRes = fx.deskOps.createCoworkerSession({ topicId: topic.id, name: "aba-worker" });
    expect(wRes.status).toBe(201);
    if (wRes.status !== 201) return;
    const workerId = wRes.data.id;

    const sendAndWait = async (stepText: string) => {
      const prevId = fx.store.getLatestRun(workerId)?.id ?? null;
      expect(
        (await engine.sendMessage(workerId, { submissionId: randomUUID(), text: stepText })).status,
      ).toBe(200);
      const isDone = () => {
        const r = fx.store.getLatestRun(workerId);
        return Boolean(r && r.id !== prevId && r.status !== "running");
      };
      if (isDone()) return;
      const ac = new AbortController();
      const cur = fx.events.cursor();
      try {
        for await (const _e of fx.events.follow(cur, ac.signal)) {
          if (isDone()) {
            ac.abort();
            return;
          }
        }
      } finally {
        ac.abort();
      }
    };

    await sendAndWait("ABA_STEP_1");
    const cpsRes = listCheckpointsOp(fx.ctx, topic.id);
    expect(cpsRes.status).toBe(200);
    if (cpsRes.status !== 200) return;
    const cpV1 = cpsRes.data.checkpoints.find((c) => c.taskId === workerId);
    expect(cpV1).toBeDefined();
    if (!cpV1) return;

    await sendAndWait("ABA_STEP_2");
    expect(readFileSync(join(wsDir, "aba.txt"), "utf8")).toBe("version=2\n");
    const msgLenBeforeRewind = fx.store.listMessages(workerId).length;

    const rwFilesOnly = rewindCheckpointOp(fx.ctx, cpV1.id, { mode: "files_only" });
    expect(rwFilesOnly.status).toBe(200);
    expect(readFileSync(join(wsDir, "aba.txt"), "utf8")).toBe("version=1\n");
    expect(fx.store.listMessages(workerId).length).toBe(msgLenBeforeRewind);

    await sendAndWait("ABA_STEP_3");
    expect(abaStaleInjected).toBe(true);
    expect(abaStaleWriteBlocked).toBe(true);
    expect(readFileSync(join(wsDir, "aba.txt"), "utf8")).toBe("version=3\n");

    const rwCtx = rewindCheckpointOp(fx.ctx, cpV1.id, { mode: "files_and_context" });
    expect(rwCtx.status).toBe(200);
    await sendAndWait("ABA_STEP_4_CTX");
    expect(abaCtxRewindClearedStale).toBe(true);
  });
});

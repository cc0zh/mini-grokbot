import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { insertCheckpoint, prepareCheckpointDiffAssets } from "../workspace/checkpoints.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import {
  editWorkspaceFile,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../workspace/workspace-fs.js";
import { makeCompletedTurnResult } from "./driver-test-fixture.js";
import {
  createNarrowRuntimeContextFixture as createBaseFixture,
  type NarrowRuntimeFixtureOptions,
} from "./narrow-runtime-fixture.js";
import { settleForkedCoworkerTurnOp } from "./session-checkpoints.js";
import { buildWorkerUserPrompt } from "./session-prompts.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import type { AgentTurnDriver } from "./session-types.js";
import { reconcileOrphansOnStartupOp } from "./worker-lifecycle.js";

function createNarrowRuntimeContextFixture(options: NarrowRuntimeFixtureOptions = {}) {
  const ownsDb = options.ownsDb ?? !options.db;
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  return createBaseFixture({
    ...options,
    db,
    ownsDb,
    snapshots: options.snapshots ?? getSnapshotStore(db),
  });
}

describe("session-checkpoints A06-03 rewind crash recovery, ABA stale-read guard & coworker checkpoint fork/promote/discard", () => {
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
      const prepared = prepareCheckpointDiffAssets({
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
        const cp = insertCheckpoint(fx1.db, prepared);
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
      fx1.ctx.rewindCheckpoint(crashCp1.id, {
        mode: "files_and_context",
        note: "崩溃恢复等价测试",
      }),
    ).toThrow();

    expect(fx1.db.prepare("SELECT stage_dir FROM rewind_journal").all().length).toBe(1);

    fx1.close();
    closed1 = true;

    rmSync(join(wsCrash, "doc.md"), { recursive: true, force: true });
    const fx2 = createNarrowRuntimeContextFixture({ dbPath });
    cleanups.push(() => fx2.close());
    reconcileOrphansOnStartupOp(fx2.ctx);

    expect(readFileSync(join(wsCrash, "doc.md"), "utf8")).toBe("# Crash Test v1\n");
    expect(existsSync(join(wsCrash, "extra.txt"))).toBe(false);

    const cpListRes = fx2.ctx.listCheckpoints("proj-crash");
    expect(cpListRes.status).toBe(200);
    if (cpListRes.status === 200) {
      expect(cpListRes.data.checkpoints.some((c) => c.kind === "rewind_backup")).toBe(true);
      const rewindCp = cpListRes.data.checkpoints.find((c) => c.kind === "rewind");
      expect(rewindCp).toBeDefined();
      expect(rewindCp?.decisionNotes).toBe("崩溃恢复等价测试");
      expect(rewindCp?.files.some((f) => f.path === "extra.txt" && f.change === "deleted")).toBe(
        true,
      );

      const explainRes = fx2.ctx.explainFile("proj-crash", "extra.txt");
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
    expect(fx2.db.prepare("SELECT stage_dir FROM rewind_journal").all()).toEqual([]);
    const orphanStageDirs = readdirSync(join(wsCrash, ".desk")).filter((n) =>
      n.startsWith(".rewind_stage_"),
    );
    expect(orphanStageDirs).toEqual([]);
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
    const cpsRes = fx.ctx.listCheckpoints(topic.id);
    expect(cpsRes.status).toBe(200);
    if (cpsRes.status !== 200) return;
    const cpV1 = cpsRes.data.checkpoints.find((c) => c.taskId === workerId);
    expect(cpV1).toBeDefined();
    if (!cpV1) return;

    await sendAndWait("ABA_STEP_2");
    expect(readFileSync(join(wsDir, "aba.txt"), "utf8")).toBe("version=2\n");
    const msgLenBeforeRewind = fx.store.listMessages(workerId).length;

    const rwFilesOnly = fx.ctx.rewindCheckpoint(cpV1.id, { mode: "files_only" });
    expect(rwFilesOnly.status).toBe(200);
    expect(readFileSync(join(wsDir, "aba.txt"), "utf8")).toBe("version=1\n");
    expect(fx.store.listMessages(workerId).length).toBe(msgLenBeforeRewind);

    await sendAndWait("ABA_STEP_3");
    expect(abaStaleInjected).toBe(true);
    expect(abaStaleWriteBlocked).toBe(true);
    expect(readFileSync(join(wsDir, "aba.txt"), "utf8")).toBe("version=3\n");

    const rwCtx = fx.ctx.rewindCheckpoint(cpV1.id, { mode: "files_and_context" });
    expect(rwCtx.status).toBe(200);
    await sendAndWait("ABA_STEP_4_CTX");
    expect(abaCtxRewindClearedStale).toBe(true);
  });

  it("clones mid-timeline Turn-1 slice on forkCheckpoint, isolates v3 CoW edits, diffs against base & live, rejects strict_patch drift (409), promotes while preserving .env & dist/, and rewinds to backupCheckpoint", async () => {
    const root = makeTempDir("mgb-fork-cp-");
    const ws = join(root, "real-repo");
    const sandboxRoot = join(root, "sandboxes");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "dist"), { recursive: true });
    writeFileSync(
      join(ws, ".gitignore"),
      ["# repo ignore", ".env", "dist/", "*.log", "!important.log"].join("\n"),
      "utf8",
    );
    writeFileSync(join(ws, ".env"), "OPENAI_API_KEY=local-secret-do-not-touch\n", "utf8");
    writeFileSync(join(ws, "dist", "bundle.js"), "console.log('compiled-v0');\n", "utf8");
    writeFileSync(join(ws, "noise.log"), "ephemeral debug noise\n", "utf8");
    writeFileSync(join(ws, "important.log"), "tracked audit log\n", "utf8");
    writeFileSync(join(ws, "src", "calc.js"), "export const calc = (n) => n;\n", "utf8");

    const db = openDatabase(":memory:");
    const snapshots = getSnapshotStore(db);
    const fx = createNarrowRuntimeContextFixture({
      db,
      ownsDb: true,
      snapshots,
      env: { DESK_SANDBOX_ROOT: sandboxRoot },
      onSpawnDelegatedTurn: async (workerSessionId, task) => {
        const worker = fx.store.getWorkerSession(workerSessionId);
        const snap = worker?.activeSnapshotId ? snapshots.getById(worker.activeSnapshotId) : null;
        if (!worker || !snap?.sandboxRelDir) return;
        writeWorkspaceFile(
          snap.sandboxRelDir,
          "src/calc.js",
          "export const calc = (n) => (n * (n + 1)) / 2; // v3 gauss formula\n",
        );
        fx.store.transaction(() => {
          const started = fx.store.startRun({
            threadId: workerSessionId,
            submissionId: `sub_${randomUUID()}`,
            userText: task,
            ownerKind: "human",
          });
          fx.store.completeRun({
            runId: started.runId,
            threadId: workerSessionId,
            replyText: "已完成本轮代码与经验更新。",
          });
          fx.store.saveWorkerReceipt(
            workerSessionId,
            { status: "done", summary: "v3 gauss formula", changedFiles: ["src/calc.js"] },
            "done",
          );
        });
        settleForkedCoworkerTurnOp(fx.ctx, workerSessionId);
      },
    });
    cleanups.push(() => fx.close());

    const topic = fx.ctx.createTopic({
      title: "算法方案对比仓库",
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
      workspacePath: ws,
    });
    const treePaths = listWorkspaceTree(ws).map((e) => e.path);
    expect(treePaths).toContain("src/calc.js");
    expect(treePaths).toContain("important.log");
    expect(treePaths).not.toContain(".env");
    expect(treePaths).not.toContain("noise.log");
    expect(treePaths.some((p) => p.startsWith("dist"))).toBe(false);

    const workerRes = fx.ctx.createCoworkerSession({
      topicId: topic.id,
      name: "主线工程师",
    });
    expect(workerRes.status).toBe(201);
    if (workerRes.status !== 201) return;
    const mainWorkerId = workerRes.data.id;

    const runMainlineEditTurn = (userText: string, nextCalcJs: string) => {
      const topicRow = fx.store.getTopic(topic.id);
      if (!topicRow) throw new Error("Topic missing");
      const baselineManifest = scanWorkspaceManifest(ws);
      writeWorkspaceFile(ws, "src/calc.js", nextCalcJs);
      const replyText = "已完成本轮代码与经验更新。";
      fx.store.transaction(() => {
        const started = fx.store.startRun({
          threadId: mainWorkerId,
          submissionId: `sub_${randomUUID()}`,
          userText,
          ownerKind: "human",
        });
        fx.store.completeRun({
          runId: started.runId,
          threadId: mainWorkerId,
          replyText,
        });
        fx.store.saveWorkerReceipt(
          mainWorkerId,
          { status: "done", summary: userText, changedFiles: ["src/calc.js"] },
          "done",
        );
      });
      const worker = fx.store.getWorkerSession(mainWorkerId);
      if (!worker) throw new Error("Worker missing");
      const prepared = prepareCheckpointDiffAssets({
        topicId: topicRow.id,
        workspacePath: topicRow.workspacePath,
        baselineManifest,
        currentManifest: scanWorkspaceManifest(ws),
        taskId: mainWorkerId,
        parentSessionId: worker.parentThreadId,
        originMessageId: null,
        stage: null,
        kind: "task_complete",
        intentSummary: userText,
        decisionNotes: replyText,
        transcript: {
          task: userText,
          replyText,
          messages: fx.store.listMessages(mainWorkerId),
        },
      });
      return fx.store.transaction(() => {
        const cp = insertCheckpoint(db, prepared);
        fx.store.tasks.update([], mainWorkerId, {
          checkpointId: cp.id,
          markDone: true,
          note: userText,
        });
        return cp;
      });
    };

    const cp1 = runMainlineEditTurn(
      "第一轮：写基础累加 v1",
      "export const calc = (n) => n + 1; // v1 baseline\n",
    );
    expect(cp1.files.map((f) => f.path)).toEqual(["src/calc.js"]);

    runMainlineEditTurn(
      "第二轮：主线改成 for 循环 v2",
      "export function calc(n) {\n  let s = 0;\n  for (let i = 0; i <= n; i++) s += i;\n  return s; // v2 loop\n}\n",
    );
    writeFileSync(join(ws, "dist", "bundle.js"), "console.log('compiled-after-v2');\n", "utf8");
    expect(fx.ctx.listCheckpoints(topic.id)).toMatchObject({ status: 200 });

    const forked = fx.ctx.forkCheckpoint({
      checkpointId: cp1.id,
      name: "高斯公式分叉",
      prompt: "分叉实验：改用高斯公式 O(1) 方案 v3",
    });
    expect(forked.status).toBe(200);
    if (forked.status !== 200) return;
    expect(forked.data.forkedFromCheckpointId).toBe(cp1.id);
    expect(forked.data.clonedMessageCount).toBe(2);
    expect(forked.data.promptDispatched).toBe(true);

    await new Promise<void>((resolve) => setImmediate(resolve));
    await fx.flushBackground();

    const forkWorkerId = forked.data.workerSession.id;
    const forkSnapshotId = forked.data.snapshotId;
    const forkMsgs = fx.store.listMessages(forkWorkerId);
    expect(forkMsgs).toHaveLength(4);
    const forkTranscript = forkMsgs.map((m) => m.text).join("\n");
    expect(forkTranscript).toContain("第一轮：写基础累加 v1");
    expect(forkTranscript).not.toContain("第二轮：主线改成 for 循环 v2");

    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v2 loop");
    expect(fx.store.listMessages(mainWorkerId)).toHaveLength(4);

    const diffVsBase = snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: ws,
      snapshotId: forkSnapshotId,
      relPath: "src/calc.js",
      against: "base",
    });
    expect(diffVsBase.ok).toBe(true);
    if (diffVsBase.ok) {
      expect(diffVsBase.diff.change).toBe("modified");
      expect(diffVsBase.diff.baseText).toContain("v1 baseline");
      expect(diffVsBase.diff.branchText).toContain("v3 gauss formula");
    }

    const diffVsLive = snapshots.readFileDiff({
      topicId: topic.id,
      workspacePath: ws,
      snapshotId: forkSnapshotId,
      relPath: "src/calc.js",
      against: "live",
    });
    expect(diffVsLive.ok).toBe(true);
    if (diffVsLive.ok) {
      expect(diffVsLive.diff.change).toBe("modified");
      expect(diffVsLive.diff.baseText).toContain("v2 loop");
      expect(diffVsLive.diff.branchText).toContain("v3 gauss formula");
    }

    const disposableFork = fx.ctx.forkCheckpoint({
      checkpointId: cp1.id,
      name: "待丢弃分叉",
    });
    expect(disposableFork.status).toBe(200);
    if (disposableFork.status !== 200) return;
    const disposableSnap = snapshots.getById(disposableFork.data.snapshotId);
    const discarded = fx.ctx.discardFork({ workerId: disposableFork.data.workerSession.id });
    expect(discarded.status).toBe(200);
    if (discarded.status === 200) {
      expect(discarded.data.discarded).toBe(true);
      expect(discarded.data.workerSession.dismissedAt).not.toBeNull();
    }
    if (disposableSnap?.sandboxRelDir) {
      expect(existsSync(disposableSnap.sandboxRelDir)).toBe(false);
    }

    expect(
      fx.ctx.promoteFork({
        workerId: forkWorkerId,
        strategy: "strict_patch",
      }),
    ).toEqual({ status: 409, code: "live_workspace_drift" });

    const promoted = fx.ctx.promoteFork({
      workerId: forkWorkerId,
      note: "采纳 O(1) 高斯公式实现",
    });
    expect(promoted.status).toBe(200);
    if (promoted.status !== 200) return;
    expect(promoted.data.workerSession.activeSnapshotId).toBeNull();
    expect(promoted.data.backupCheckpoint).not.toBeNull();
    expect(promoted.data.promotedMemoryIds).toEqual([]);

    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v3 gauss formula");
    expect(readFileSync(join(ws, ".env"), "utf8")).toBe(
      "OPENAI_API_KEY=local-secret-do-not-touch\n",
    );
    expect(readFileSync(join(ws, "dist", "bundle.js"), "utf8")).toBe(
      "console.log('compiled-after-v2');\n",
    );

    const backupId = promoted.data.backupCheckpoint?.id ?? "";
    const rewoundBack = fx.ctx.rewindCheckpoint(backupId, { mode: "files_only" });
    expect(rewoundBack.status).toBe(200);
    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v2 loop");
    expect(existsSync(join(ws, ".env"))).toBe(true);
    expect(existsSync(join(ws, "dist", "bundle.js"))).toBe(true);
  });
});

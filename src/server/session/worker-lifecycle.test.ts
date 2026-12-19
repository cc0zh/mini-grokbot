import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import {
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
} from "../http/openai-stream-fixture.js";
import { captureDatabase, createTurnService } from "../http/turn-service-fixture.js";
import { reconcileOrphansOnStartupOp } from "./worker-lifecycle.js";

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "mgb-lifecycle-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

it("preserves todos and messages on file rewind, then cuts both on full rewind and releases the slot", async () => {
  const workspacePath = workspace();
  const fx = createTurnService(
    modelTransport(({ secretary, user, results }) => {
      if (secretary || results.length) return sseText("已保存。");
      return sseToolCall("write_project_file", {
        path: "app.ts",
        content: user.includes("Save v2") ? "v2" : "v1",
      });
    }),
  );
  onTestFinished(fx.close);
  const { id: topicId } = await fx.createTopic({
    title: "Lifecycle",
    workspacePath,
    capabilityPackIds: ["project_fs"],
  });
  const { id: workerId } = await fx.createWorker({ topicId, name: "Primary" });
  await fx.sendAndWait(workerId, "Save v1");
  const checkpointId = (await fx.projectView(topicId, "checkpoints")).checkpoints[0]?.id ?? "";
  await fx.sendAndWait(workerId, "Save v2");
  const second = fx.store.getLatestRun(workerId)?.inputMessageId;
  const todos = [{ id: "t1", text: "Keep on files_only", status: "in_progress" as const }];
  await fx.perform("update_task_meta", { taskId: workerId, todos });
  const task = () => fx.store.tasks.get(workerId);
  expect(readFileSync(join(workspacePath, "app.ts"), "utf8")).toBe("v2");
  await fx.perform("rewind_checkpoint", { checkpointId, mode: "files_only" });
  expect(readFileSync(join(workspacePath, "app.ts"), "utf8")).toBe("v1");
  expect(task()).toMatchObject({ todos, rewoundMessageGroups: [] });
  await fx.perform("rewind_checkpoint", { checkpointId, mode: "full" });
  expect(task()?.todos).toEqual([]);
  expect(task()?.rewoundMessageGroups.flatMap((g) => g.excludedMessageIds)).toContain(second);
  const result = await fx.perform("dismiss_coworker", { workerId });
  expect(result.workerSession.dismissedAt).toBeTruthy();
  expect(fx.store.listWorkerSessions(topicId)).toHaveLength(0);
});

function stalledRequests(count: number) {
  const signals: AbortSignal[] = [];
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  async function stall(signal: AbortSignal): Promise<never> {
    signal.throwIfAborted();
    signals.push(signal);
    if (signals.length === count) ready();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    throw signal.reason;
  }
  return { signals, started, stall };
}

it("cascades a parent stop to its running scout and cancels both provider requests", async () => {
  const workspacePath = workspace();
  const held = stalledRequests(2);
  const fx = createTurnService(
    modelTransport(({ request, secretary, user, results }) => {
      if (secretary) return sseText("已处理");
      if (!results.length && user.includes("PARENT_LAUNCH"))
        return sseToolCall("spawn_subagent", {
          agentType: "scout",
          mode: "scout",
          wait: false,
          brief: "ChildScout",
          prompt: "SCOUT_INSPECT",
          packs: ["project_fs"],
        });
      return held.stall(request.signal);
    }),
  );
  onTestFinished(fx.close);
  const { id: topicId } = await fx.createTopic({
    title: "Cascade",
    workspacePath,
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    autoDispatch: true,
  });
  const { id: workerId } = await fx.createWorker({ topicId, name: "Parent" });
  expect((await fx.send(workerId, { text: "PARENT_LAUNCH" })).status).toBe(200);
  await held.started;
  const children = fx.store.listSubagentSessionsByParent(workerId);
  expect(children).toHaveLength(1);
  const ids = [workerId, children[0]?.id ?? ""];
  const runs = ids.map((id) => fx.store.getActiveRunId(id));
  expect(runs.every(Boolean)).toBe(true);
  await fx.perform("stop_worker", { workerId });
  for (const [index, id] of ids.entries()) {
    expect(fx.store.getWorkerSession(id)?.workerState).toBe("paused");
    expect(fx.store.getActiveRunId(id)).toBeNull();
    expect(fx.store.getLatestRun(id)).toMatchObject({
      id: runs[index],
      status: "failed",
      reason: "interrupted",
    });
  }
  expect(held.signals.map((s) => s.aborted)).toEqual([true, true]);
});

it("refuses to steer an obsolete live stream after SQLite has committed a replacement run", async () => {
  const held = stalledRequests(1);
  let topicId = "",
    workerId = "";
  let result: unknown;
  const fx = createTurnService(
    modelTransport(({ secretary, user, results, request }) => {
      if (!secretary) return held.stall(request.signal);
      if (user.includes("<desk-updates")) return sseText("ok");
      if (user.includes("<request>dispatch")) {
        if (!results.length)
          return sseToolCall("dispatch_worker", { topicId, brief: "Work", prompt: "original" });
        workerId = JSON.parse(readWireMsgText(results[0])).workerSessionId;
      } else {
        if (!results.length)
          return sseToolCall("steer_worker", { workerSessionId: workerId, instruction: "stale" });
        result = JSON.parse(readWireMsgText(results[0]));
      }
      return sseText("ok");
    }),
  );
  onTestFinished(fx.close);
  topicId = (await fx.createTopic({ title: "Steer", autoDispatch: true })).id;
  await fx.sendAndWait("secretary", "dispatch");
  await held.started;
  const old = fx.store.getActiveRunId(workerId);
  if (!old) throw new Error("Expected an active worker");
  fx.store.transaction(() => {
    fx.store.failRun(workerId, old, "interrupted");
    fx.store.startRun({
      threadId: workerId,
      ownerKind: "system",
      submissionId: "new",
      userText: "replacement",
    });
  });
  await fx.sendAndWait("secretary", "steer");
  expect(result).toMatchObject({ accepted: false, code: "worker_not_running" });
  expect(fx.store.listMessages(workerId).map((m) => m.text)).not.toContain("stale");
  await fx.perform("stop_worker", { workerId });
});

it("admits two foreground requests in order and waits for the outstanding one to settle", async () => {
  const requests: string[] = [];
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active = new Promise<void>((resolve) => {
    started = resolve;
  });
  const fx = createTurnService(
    modelTransport(async ({ user }) => {
      requests.push(user);
      if (requests.length === 1) {
        started();
        await blocked;
      }
      return sseText("ok");
    }),
  );
  onTestFinished(fx.close);
  const submissions = await Promise.all(
    ["first", "second"].map((text) => fx.send("secretary", { text, submissionId: text })),
  );
  expect(submissions.map((response) => response.status)).toEqual([200, 200]);
  await active;
  expect(requests).toEqual([expect.stringContaining("<request>first</request>")]);
  release();
  await fx.wait(
    () => fx.store.findRunBySubmission("secretary", "second")?.assistantMessage != null,
  );
  expect(requests).toEqual([
    expect.stringContaining("<request>first</request>"),
    expect.stringContaining("<request>second</request>"),
  ]);
});

it("does not issue a provider request for a foreground run cancelled before launch", async () => {
  const requests: string[] = [];
  const fx = createTurnService(
    modelTransport(({ user }) => {
      requests.push(user);
      return sseText("ok");
    }),
  );
  onTestFinished(fx.close);
  const { id: topicId } = await fx.createTopic({ title: "Stopped" });
  const { id: workerId } = await fx.createWorker({ topicId, name: "Cancelled" });
  expect((await fx.send(workerId, { text: "original" })).status).toBe(200);
  await fx.perform("stop_worker", { workerId });
  await fx.sendAndWait("secretary", "barrier");
  expect(fx.store.getLatestRun(workerId)).toMatchObject({
    status: "failed",
    reason: "interrupted",
  });
  expect(requests).toEqual([expect.stringContaining("<request>barrier</request>")]);
});

it("rolls back interrupted recovery and restores durable epochs, retries and orphan notices on restart", async () => {
  const backup = captureDatabase();
  const transport = modelTransport(() => sseText("已收到。"));
  const fx1 = createTurnService(transport, { onSeedDatabase: backup.record });
  onTestFinished(fx1.close);
  const topic = await fx1.createTopic({
    title: "重构后主题 📌",
    capabilityPackIds: [],
    autoDispatch: false,
    memoryDoc: "",
    workspacePath: null,
  });
  const topicId = topic.id;

  const idleWorker = fx1.store.createWorkerSession({
    topicId,
    name: "持久测试-Worker",
    workerState: "idle",
  });
  const idleWorkerId = idleWorker.id;
  fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
  fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
  fx1.store.mailbox.bumpAndMintFence(idleWorkerId);
  fx1.store.mailbox.setAutoRetryCount(idleWorkerId, 1);

  const now = new Date().toISOString();
  fx1.store.mailbox.upsertParentNotice({
    targetThreadId: "secretary",
    dedupKey: "worker:test-1",
    fingerprint: "fp-persist-1",
    wake: false,
    update: {
      kind: "worker_done",
      wakeSecretary: false,
      targetSessionId: "secretary",
      topicId,
      topicTitle: "重构后主题 📌",
      workerSessionId: idleWorkerId,
      workerName: "持久测试-Worker",
      summary: "持久化回调",
      blocker: null,
      retryBudget: 0,
      timestamp: now,
    },
  });

  fx1.store.mailbox.enqueueHumanTurn({
    threadId: idleWorkerId,
    submissionId: "sub-q-1",
    text: "排队中的追问 📌",
    message: {
      author: "user",
      senderKind: "user",
      id: "q-msg-1",
      text: "排队中的追问 📌",
      createdAt: now,
    },
  });

  const orphan = fx1.store.createWorkerSession({
    topicId,
    name: "孤儿运行中-Worker",
    workerState: "running",
  });
  const orphanWorkerId = orphan.id;
  fx1.store.startRun({
    threadId: orphanWorkerId,
    submissionId: "sub-orphan-1",
    userText: "重启前正在执行的任务",
    ownerKind: "secretary",
  });

  fx1.store.executor.db.exec(`CREATE TEMP TRIGGER reject_notice BEFORE INSERT ON session_mailbox
        WHEN NEW.signal_kind = 'parent_notice'
        BEGIN SELECT RAISE(ABORT, 'notice failed'); END`);

  expect(() => reconcileOrphansOnStartupOp({ store: fx1.store })).toThrow("notice failed");
  expect(fx1.store.getWorkerSession(orphanWorkerId)?.workerState).toBe("running");
  expect(fx1.store.getActiveRunId(orphanWorkerId)).not.toBeNull();
  expect(fx1.store.listAttentionItems({ status: "open", topicId })).toHaveLength(0);
  const restore = backup.checkpoint();
  fx1.close();

  const fx2 = createTurnService(transport, { onSeedDatabase: restore });
  onTestFinished(fx2.close);
  const persistedIdle = fx2.store.getWorkerSession(idleWorkerId);
  expect(persistedIdle).not.toBeNull();
  expect(fx2.store.mailbox.getThreadEpoch(idleWorkerId)).toBe(3);
  expect(fx2.store.mailbox.getAutoRetryCount(idleWorkerId)).toBe(1);
  expect(fx2.store.mailbox.shiftHumanTurn(idleWorkerId)).toBeNull();

  const notices = fx2.store.mailbox.listParentNotices("secretary");
  const recovered = notices.filter((n) => n.update.workerSessionId === orphanWorkerId);
  expect(recovered).toHaveLength(1);
  expect(recovered[0]?.wake).toBe(true);
  expect(recovered[0]?.update.kind).toBe("worker_interrupted");
  const keptNotice = notices.find((n) => n.dedupKey === "worker:test-1");
  expect(keptNotice?.update.summary).toBe("持久化回调");

  const recoveredOrphan = fx2.store.getWorkerSession(orphanWorkerId);
  expect(recoveredOrphan?.workerState).toBe("stalled");
  expect(recoveredOrphan?.lastReceipt?.blocker).toBe("restart_interrupted");
  expect(fx2.store.getActiveRunId(orphanWorkerId)).toBeNull();
  const attn = fx2.store.listAttentionItems({ status: "open", topicId });
  expect(attn).toHaveLength(1);
  expect(
    attn.some((a) => a.workerSessionId === orphanWorkerId && a.type === "STALLED_OR_ERROR"),
  ).toBe(true);
});

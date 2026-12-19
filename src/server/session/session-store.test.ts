import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PTC_LIMITS } from "../../shared/session-protocol.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { executePtcQuickJs, type PtcHostPort } from "../tools/run-code.js";
import { scanWorkspaceManifest } from "../workspace/workspace-fs.js";
import { createSessionStore } from "./session-store.js";

describe("state/session-store epochs, savepoints, fork cloning & receipt baseline invariants", () => {
  it("enforces fencedTransaction stale_epoch rejection, savepoint afterCommit rollback discipline, and compare-and-delete parent notices", () => {
    const db = openDatabase(":memory:");
    try {
      const store = createSessionStore(db);
      const topic = store.createTopic({
        title: "Epoch & Savepoint",
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "Worker A",
      });

      const fence1 = store.mailbox.bumpAndMintFence(worker.id);
      const fence2 = store.mailbox.bumpAndMintFence(worker.id);
      expect(store.mailbox.isFenceCurrent(fence1)).toBe(false);
      expect(store.mailbox.isFenceCurrent(fence2)).toBe(true);

      const staleCommit = store.fencedTransaction(fence1, () => "should-not-run");
      expect(staleCommit).toEqual({
        committed: false,
        code: "stale_epoch",
        expectedEpoch: fence1.expectedEpoch,
        actualEpoch: fence2.expectedEpoch,
      });

      // Nested savepoint rollback must discard inner afterCommit callbacks while keeping outer ones!
      const fired: string[] = [];
      store.transaction(() => {
        store.afterCommit(() => fired.push("outer-1"));
        expect(() =>
          store.transaction(() => {
            store.afterCommit(() => fired.push("inner-rolled-back"));
            throw new Error("abort-inner");
          }),
        ).toThrow("abort-inner");
        store.afterCommit(() => fired.push("outer-2"));
      });
      expect(fired).toEqual(["outer-1", "outer-2"]);

      // MailboxStore compare-and-delete preserves newer notice if fingerprint upgraded mid-drain
      store.ensureSecretarySession();
      const baseNotice = {
        kind: "worker_done" as const,
        wakeSecretary: true,
        targetSessionId: "secretary",
        topicId: topic.id,
        topicTitle: topic.title,
        workerSessionId: worker.id,
        workerName: worker.name,
        summary: "v1",
        blocker: null,
        retryBudget: 0,
        originalTask: "task",
        timestamp: "2026-12-15T00:00:00.000Z",
      };
      store.mailbox.upsertParentNotice({
        targetThreadId: "secretary",
        dedupKey: `worker:${worker.id}`,
        fingerprint: "fp-v1",
        wake: true,
        update: baseNotice,
      });
      const [claimed] = store.mailbox.listParentNotices("secretary");
      expect(claimed?.fingerprint).toBe("fp-v1");
      if (!claimed) throw new Error("expected claimed notice");

      // Concurrent newer notice overwrites same dedupKey with fp-v2
      store.mailbox.upsertParentNotice({
        targetThreadId: "secretary",
        dedupKey: `worker:${worker.id}`,
        fingerprint: "fp-v2",
        wake: true,
        update: { ...baseNotice, summary: "v2" },
      });
      // Stale delete with fp-v1 must NOT delete fp-v2!
      store.mailbox.deleteParentNoticeIfFingerprint(claimed.id, "fp-v1");
      expect(store.mailbox.listParentNotices("secretary")).toHaveLength(1);
      expect(store.mailbox.listParentNotices("secretary")[0]?.fingerprint).toBe("fp-v2");

      store.mailbox.deleteParentNoticeIfFingerprint(claimed.id, "fp-v2");
      expect(store.mailbox.listParentNotices("secretary")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("clones forked thread history + tool receipts with STRICT FK integrity, excludes discovery tools from readSet, and advances script-mutated baselines safely", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-desk-receipts-"));
    const db = openDatabase(":memory:");
    try {
      const wsDir = join(root, "ws");
      mkdirSync(join(wsDir, "src"), { recursive: true });
      writeFileSync(join(wsDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(join(wsDir, "src", "b.ts"), "export const b = 1;\n", "utf8");

      const store = createSessionStore(db);
      const topic = store.createTopic({
        title: "Fork & Baselines",
        workspacePath: wsDir,
        capabilityPackIds: ["project_fs", "project_exec"],
        autoDispatch: true,
      });
      const source = store.createWorkerSession({
        topicId: topic.id,
        name: "Source",
      });
      const run1 = store.startRun({
        threadId: source.id,
        submissionId: "sub-1",
        userText: "read and inspect",
        ownerKind: "human",
      });
      const recorded = store.receipts.recordTurnExecutions({
        threadId: source.id,
        runId: run1.runId,
        workspacePath: wsDir,
        executions: [
          {
            seq: 1,
            toolCallId: "c1",
            toolName: "read_project_file",
            args: { path: "src/a.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              path: "src/a.ts",
              content: "export const a = 1;\n",
            }),
          },
          {
            seq: 2,
            toolCallId: "c2",
            toolName: "grep_project_files",
            args: { pattern: "export", path: "src/b.ts" },
            ok: true,
            durationMs: 2,
            rawOutput: JSON.stringify({
              ok: true,
              matches: [{ path: "src/b.ts", line: 1, text: "export const b = 1;" }],
              truncated: false,
            }),
          },
        ],
      });
      store.completeRun({
        threadId: source.id,
        runId: run1.runId,
        replyText: `Checked #${recorded[0]?.receiptId ?? ""}`,
      });

      // extractReadSetForThreads includes direct read_project_file (src/a.ts) and excludes grep discovery (src/b.ts)
      const baseManifest = scanWorkspaceManifest(wsDir);
      const readSet = store.receipts.extractReadSetForThreads({
        workspacePath: wsDir,
        threadIds: [source.id],
        baseManifest,
      });
      expect(Object.keys(readSet)).toEqual(["src/a.ts"]);

      // Fork clone copies history slice & remaps receipt IDs cleanly without mutating source
      const forked = store.createWorkerSession({
        topicId: topic.id,
        name: "Forked",
      });
      const sourceMsgs = store.listMessages(source.id);
      const clonedSlice = store.cloneThreadHistorySlice(
        source.id,
        forked.id,
        new Set(sourceMsgs.map((m) => m.id)),
      );
      const clonedCount = store.receipts.cloneForRunMap({
        sourceThreadId: source.id,
        targetThreadId: forked.id,
        runIdMap: clonedSlice.runIdMap,
      });
      expect(clonedCount).toBe(2);
      const forkedReceipts = store.receipts.listReplayReceipts(forked.id);
      expect(forkedReceipts).toHaveLength(2);
      expect(forkedReceipts[0]?.receiptId).not.toBe(recorded[0]?.receiptId);

      // Script-owned mutation advances read baseline; external pre-script edit is NOT silently advanced!
      const preSnap = store.receipts.snapshotVerifiedReadBaselines({
        threadId: source.id,
        workspacePath: wsDir,
      });
      // Script mutates src/a.ts during execution
      writeFileSync(join(wsDir, "src", "a.ts"), "export const a = 2; // formatted\n", "utf8");
      const advanced = store.receipts.advanceScriptMutatedReadBaselines({
        threadId: source.id,
        workspacePath: wsDir,
        preExecSnapshot: preSnap,
      });
      expect(advanced).toEqual(["src/a.ts"]);
      expect(
        store.receipts.checkFileWriteFreshness({
          threadId: source.id,
          workspacePath: wsDir,
          rawRelPath: "src/a.ts",
        }).ok,
      ).toBe(true);

      // External edit BEFORE snapshot -> preExecDiskSha256 !== baselineSha256 -> NOT advanced, stays stale!
      writeFileSync(join(wsDir, "src", "a.ts"), "export const a = 999; // external\n", "utf8");
      const driftedSnap = store.receipts.snapshotVerifiedReadBaselines({
        threadId: source.id,
        workspacePath: wsDir,
      });
      expect(
        store.receipts.advanceScriptMutatedReadBaselines({
          threadId: source.id,
          workspacePath: wsDir,
          preExecSnapshot: driftedSnap,
        }),
      ).toEqual([]);
      expect(
        store.receipts.checkFileWriteFreshness({
          threadId: source.id,
          workspacePath: wsDir,
          rawRelPath: "src/a.ts",
        }).ok,
      ).toBe(false);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exempts distinct pre-edit probes from repeated_failure_streak in computeSessionStats and breaks same-ms run ties by rowid", () => {
    const root = mkdtempSync(join(tmpdir(), "mgb-cas-stats-"));
    const db = openDatabase(":memory:");
    try {
      const store = createSessionStore(db);
      const topic = store.createTopic({
        title: "Stats",
        capabilityPackIds: ["project_fs"],
        autoDispatch: true,
      });
      const worker = store.createWorkerSession({
        topicId: topic.id,
        name: "Worker",
      });
      const run = store.startRun({
        threadId: worker.id,
        submissionId: "sub-stats",
        userText: "probe",
        ownerKind: "human",
      });

      // 3 distinct pre-edit script baseline probes must NOT trigger repeated_failure_streak
      store.receipts.recordTurnExecutions({
        threadId: worker.id,
        runId: run.runId,
        workspacePath: root,
        executions: ["pytest", "vitest", "cargo"].map((cmd, idx) => ({
          seq: idx + 1,
          toolCallId: `p-${idx}`,
          toolName: "run_project_script",
          args: { command: cmd, args: ["--version"] },
          ok: false,
          durationMs: 1,
          rawOutput: JSON.stringify({ ok: false, exitCode: 127 }),
        })),
      });
      const cleanStats = store.receipts.computeSessionStats(worker.id);
      expect(cleanStats?.anomalies).not.toContain("repeated_failure_streak");

      // Same-millisecond runs break ties by insertion order (rowid DESC), not lexicographical UUID
      store.ensureSecretarySession();
      const sameMsTs = "2026-01-01T00:00:00.000Z";
      const earlierRunId = "ffff0000-0000-4000-8000-000000000001";
      const laterRunId = "00000000-0000-4000-8000-000000000002";
      const insertRun = db.prepare(
        "INSERT INTO runs (thread_id, id, input_message_id, owner_kind, status, started_at, ended_at) VALUES ('secretary', ?, ?, 'human', 'completed', ?, ?)",
      );
      insertRun.run(earlierRunId, "msg-earlier", sameMsTs, sameMsTs);
      insertRun.run(laterRunId, "msg-later", sameMsTs, sameMsTs);

      const secRuns = store.listRuns("secretary");
      expect(secRuns.map((r) => r.id)).toEqual([earlierRunId, laterRunId]);
      expect(store.getLatestRun("secretary")?.id).toBe(laterRunId);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("state/session-store PTC store MVCC, quotas, WAL reopen & rollback invariants", () => {
  function createPtcDb(file = ":memory:") {
    const db = openDatabase(file);
    const store = createSessionStore(db);
    const topic = store.createTopic({ title: "topic", autoDispatch: false, capabilityPackIds: [] });
    const make = (name: string) => {
      const threadId = store.createWorkerSession({ topicId: topic.id, name }).id;
      const { runId, inputMessage } = store.startRun({
        threadId,
        userText: name,
        submissionId: name,
      });
      const port = store.ptc.forRun(threadId, runId, store.mailbox.getThreadEpoch(threadId));
      return { threadId, runId, port, inputMessage };
    };
    const { threadId, runId, port, inputMessage } = make("thread-a");
    const host: PtcHostPort = {
      store: port,
      async dispatch({ args }) {
        return { isError: false, status: "succeeded", data: args };
      },
    };
    const run = (code: string, options: Partial<Parameters<typeof executePtcQuickJs>[0]> = {}) =>
      executePtcQuickJs({
        parentToolCallId: "parent",
        code,
        tools: [{ name: "read" }],
        host,
        ...options,
      });
    return { db, store, threadId, runId, port, inputMessage, make, host, run };
  }
  const yes = () => true;
  const val = (key: string, value: unknown) => ({ key, valueJson: JSON.stringify(value) });

  it("loads multi-MiB values, rejects non-JSON/oversized staged values, commits guest_error stages and survives WAL reopen", async () => {
    const isolated0 = createPtcDb();
    try {
      const size = 4 * 1024 * 1024;
      isolated0.port.commit([val("blob", { body: "x".repeat(size) })], yes);
      const big = await isolated0.run(
        `
        await tools.read({});
        const copy = load("blob");
        copy.body = "";
        return load("blob").body.length;
      `,
        { limits: { maxComputeMs: 250 } },
      );
      expect(big.error).toBeUndefined();
      expect(big.valueJson).toBe(String(size));
    } finally {
      isolated0.db.close();
    }

    const dir = mkdtempSync(join(tmpdir(), "mgb-ptc-wal-"));
    const file = join(dir, "ptc.sqlite");
    const { db, run, make, port, threadId, runId } = createPtcDb(file);
    try {
      const isolated1 = createPtcDb();
      try {
        const stagedQuota = await isolated1.run(
          `
          store("existing", 42);
          const errors = [];
          try {store("existing", "x".repeat(1024));} catch(e){errors.push(e.message);}
          store("other","x".repeat(900));
          try {store("last", "y".repeat(900));} catch(e){errors.push(e.message);}
          return [load("existing"),load("last")===undefined,...errors];
        `,
          { limits: { maxBridgeMessageBytes: 1024, maxStoreBytes: 1600 } },
        );
        expect(stagedQuota.error).toBeUndefined();
        expect(JSON.parse(stagedQuota.valueJson ?? "null")).toEqual([
          42,
          true,
          expect.stringContaining("16 MiB"),
          expect.stringContaining("32 MiB"),
        ]);
        expect(isolated1.port.index().map((v) => v.key)).toEqual(["other", "existing"]);
      } finally {
        isolated1.db.close();
      }

      const isolated2 = createPtcDb();
      try {
        const guestErr = await isolated2.run('store("ok", true); throw Error("out of memory")');
        expect(guestErr.error?.code).toBe("guest_error");
        expect(guestErr.storedKeys).toEqual(["ok"]);
        expect(isolated2.port.index()).toMatchObject([{ key: "ok", type: "Boolean" }]);
      } finally {
        isolated2.db.close();
      }

      const result = await run(`
        const cycle={};cycle.me=cycle;
        const bad=[undefined,Symbol(),1n,()=>1, new Map(), new Set(), new Date(), new (class X{})(), /x/,
          cycle, [undefined], {nested:()=>false}, {get value(){return 1}}, {toJSON(){return 1}}, NaN, Infinity, [,,], Promise.resolve(1)];
        const refused=bad.map((v,i)=>{try{store("bad"+i,v);return false;}catch{return true;}});
        for (const key of [null,"","x".repeat(257),35]){
          try{store(key,1);refused.push(false);}catch{}
          try{load(key);refused.push(false);}catch{}
        }
        try{store("bad-desc",0,{});refused.push(false);}catch{}
        store("k\\0ey",{v:["🤖",null]},"test\\0desc");
        store("items", [1,2,3]);
        store("bool",false);store("num",3);store("nil",null);store("s","x");
        JSON.parse=()=>false;
        const copy=load("items"); copy[1]=4;
        return [refused.every(Boolean),load("items"),load("k\\0ey"),load("not-there")===undefined];
      `);
      expect(result.error).toBeUndefined();
      expect(JSON.parse(result.valueJson ?? "null")).toEqual([
        true,
        [1, 2, 3],
        { v: ["🤖", null] },
        true,
      ]);
      const seq = port.index().find((entry) => entry.key === "items")?.seq;
      if (!seq) throw new Error("no version");
      const other = make("thread-b");
      expect(other.port.index()).toEqual([]);
      expect(other.port.read("items", seq)).toBeUndefined();
    } finally {
      db.close();
    }
    const reopened = openDatabase(file);
    try {
      const store = createSessionStore(reopened);
      const reader = store.ptc.forRun(threadId, runId, store.mailbox.getThreadEpoch(threadId));
      const entry = reader.index().find((row) => row.key === "k\0ey");
      expect(entry?.desc).toBe("test\0desc");
      expect(reader.read("k\0ey", entry?.seq ?? 0)).toBe(JSON.stringify({ v: ["🤖", null] }));
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates version batches, live epochs, 16 MiB/32 MiB quotas and discards staged writes on terminal errors", async () => {
    const { db, store, port, threadId } = createPtcDb();
    try {
      port.commit([val("a", 1)], yes);
      const before = port.index();
      let checks = 0;
      expect(() => port.commit([val("a", 2), val("b", true)], () => ++checks === 1)).toThrow(
        "cancelled",
      );
      expect(checks).toBe(2);
      expect(port.index()).toEqual(before);
      expect(() => port.commit([val("b", 1), val("", 1)], yes)).toThrow("key");
      expect(port.index()).toEqual(before);
      port.commit([val("a", 2)], yes);
      const active = port.index();
      expect(active[0]?.seq).toBeGreaterThan(before[0]?.seq ?? 0);
      expect(port.read("a", before[0]?.seq ?? 0)).toBe("1");
      expect(port.read("a", active[0]?.seq ?? 0)).toBe("2");
      store.mailbox.bumpThreadEpoch(threadId);
      expect(() => port.commit([val("a", 4)], yes)).toThrow("stale");
      expect(port.index()).toEqual([]);
      expect(store.ptc.index(threadId)).toEqual(active);
    } finally {
      db.close();
    }

    const quota = createPtcDb();
    try {
      const json = JSON.stringify("x".repeat(PTC_LIMITS.maxBridgeMessageBytes - 2));
      expect(() => quota.port.commit([{ key: "large", valueJson: `${json} ` }], yes)).toThrow(
        "16 MiB",
      );
      quota.port.commit(
        [
          { key: "a", valueJson: json },
          { key: "b", valueJson: json },
        ],
        yes,
      );
      const full = quota.port.index();
      expect(full.reduce((s, r) => s + r.bytes, 0)).toBe(PTC_LIMITS.maxStoreBytes);
      expect(() => quota.port.commit([val("c", 1)], yes)).toThrow("32 MiB");
      expect(quota.port.index()).toEqual(full);
      quota.port.commit([val("a", false), val("c", 1)], yes);
      expect(quota.port.index()).toHaveLength(3);
    } finally {
      quota.db.close();
    }

    for (const mode of [
      "cancelled",
      "wall_clock_exceeded",
      "compute_budget_exceeded",
      "guest_finished_with_pending_calls",
      "worker_error",
    ] as const) {
      const { run, db: d, host, port: p } = createPtcDb();
      const controller = new AbortController();
      try {
        p.commit([val("old", 1)], yes);
        const before = p.index();
        const code = {
          cancelled: "await tools.read({});",
          wall_clock_exceeded: "await new Promise(()=>{});",
          compute_budget_exceeded: "while (true) {}",
          guest_finished_with_pending_calls: "tools.read({});throw Error('early');",
          worker_error: "return new ArrayBuffer(70*1024*1024);",
        }[mode];
        const r = await run(`store("old",2);store("new",3);${code}`, {
          signal: controller.signal,
          host: {
            ...host,
            async dispatch(call) {
              if (mode === "cancelled") controller.abort();
              return host.dispatch(call);
            },
          },
          ...(mode === "wall_clock_exceeded" ? { timeoutMs: 600 } : {}),
          limits: { maxComputeMs: 180, shutdownGraceMs: 200 },
        });
        expect(r.error?.code).toBe(mode);
        expect(r.storedKeys).toEqual([]);
        expect(p.index()).toEqual(before);
        if (mode === "guest_finished_with_pending_calls")
          expect(r.calls[0]?.status).toBe("outcome_unknown");
      } finally {
        d.close();
      }
    }

    const crashed = createPtcDb();
    try {
      const script = `import {parentPort} from "node:worker_threads";
        parentPort.postMessage({type:"stage",write:{key:"bad",valueJson:"42"}});
        parentPort.postMessage({type:"end",pendingRequestIds:[],valueJson:"1"});
        process.exit(9);`;
      const r = await crashed.run("return 1", {
        workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
      });
      expect(r.error?.code).toBe("worker_error");
      expect(r.valueJson).toBeUndefined();
      expect(crashed.port.index()).toEqual([]);
    } finally {
      crashed.db.close();
    }
  }, 20000);
});

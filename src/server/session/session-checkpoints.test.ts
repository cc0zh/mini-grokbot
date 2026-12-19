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
import {
  extractLastUserDecoded,
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  sseTools,
} from "../http/openai-stream-fixture.js";
import { captureDatabase, createTurnService } from "../http/turn-service-fixture.js";
import { getSnapshotStore } from "../workspace/snapshots.js";
import { listWorkspaceTree } from "../workspace/workspace-fs.js";

const write = (path: string, content: string) => ({
  name: "write_project_file",
  args: { path, content },
});
function project(fx: ReturnType<typeof createTurnService>, workspacePath: string) {
  const { id: topicId } = fx.desk.createTopic({
    title: "检查点与分叉",
    workspacePath,
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
  });
  const worker = fx.desk.createCoworkerSession({ topicId, name: "主线工程师" });
  if (worker.status !== 201) throw new Error("Missing mainline worker");
  const workerId = worker.data.id;
  const checkpoints = () => {
    const res = fx.desk.listCheckpoints(topicId);
    if (res.status !== 200) throw new Error("Missing checkpoint history");
    return res.data.checkpoints;
  };
  const send = async (text: string) => {
    const run = await fx.sendAndWait(workerId, text);
    expect(run?.status).toBe("completed");
  };
  const commit = async (text: string) => {
    const before = checkpoints().length;
    await send(text);
    const after = checkpoints();
    expect(after).toHaveLength(before + 1);
    const checkpoint = after[0];
    if (!checkpoint) throw new Error("Missing checkpoint");
    return checkpoint;
  };
  return { topicId, workerId, commit, send };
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

  it("rolls forward a committed rewind journal on startup after the filesystem step fails", async () => {
    const ws = makeTempDir("mgb-rewind-crash-");
    writeFileSync(join(ws, "doc.md"), "# Crash Test v0\n");
    const recovery = captureDatabase();
    const fx = createTurnService(
      modelTransport(({ results, user, secretary }) => {
        if (secretary || results.length) return sseText("已保存。");
        return sseTools(
          user.includes("save v2")
            ? [write("doc.md", "# Crash Test v2\n"), write("extra.txt", "extra-ephemeral\n")]
            : [write("doc.md", "# Crash Test v1\n")],
        );
      }),
      { onSeedDatabase: recovery.record },
    );
    cleanups.push(fx.close);
    const { topicId, workerId, commit } = project(fx, ws);
    const first = await commit("save v1");
    await commit("save v2");
    expect(readFileSync(join(ws, "doc.md"), "utf8")).toBe("# Crash Test v2\n");
    expect(readFileSync(join(ws, "extra.txt"), "utf8")).toBe("extra-ephemeral\n");
    rmSync(join(ws, "doc.md"));
    mkdirSync(join(ws, "doc.md"));
    const broken = await fx.action({
      action: "rewind_checkpoint",
      checkpointId: first.id,
      mode: "files_and_context",
      note: "崩溃恢复等价测试",
    });
    expect(broken.status).toBe(500);
    const journal = "SELECT stage_dir FROM rewind_journal";
    expect(fx.store.executor.db.prepare(journal).all()).toHaveLength(1);
    const restore = recovery.checkpoint();
    fx.close();

    rmSync(join(ws, "doc.md"), { recursive: true });
    const restarted = createTurnService(
      modelTransport(() => sseText("收到。")),
      { onSeedDatabase: restore },
    );
    cleanups.push(restarted.close);
    expect(readFileSync(join(ws, "doc.md"), "utf8")).toBe("# Crash Test v1\n");
    expect(existsSync(join(ws, "extra.txt"))).toBe(false);
    const list = restarted.desk.listCheckpoints(topicId);
    if (list.status !== 200) throw new Error("Missing recovered topic");
    expect(list.data.checkpoints.some((c) => c.kind === "rewind_backup")).toBe(true);
    const rewind = list.data.checkpoints.find((c) => c.kind === "rewind");
    expect(rewind?.decisionNotes).toBe("崩溃恢复等价测试");
    expect(rewind?.files).toContainEqual(
      expect.objectContaining({ path: "extra.txt", change: "deleted" }),
    );
    const explanation = restarted.desk.explainFile(topicId, "extra.txt");
    expect(explanation).toMatchObject({
      status: 200,
      data: {
        history: expect.arrayContaining([
          expect.objectContaining({ kind: "rewind", checkpointId: rewind?.id }),
        ]),
      },
    });
    expect(restarted.store.tasks.get(workerId)?.rewoundMessageGroups.length).toBeGreaterThan(0);
    expect(restarted.store.executor.db.prepare(journal).all()).toEqual([]);
    expect(readdirSync(join(ws, ".desk")).filter((n) => n.startsWith(".rewind_stage_"))).toEqual(
      [],
    );
  });

  it("preserves messages on file rewind and rejects stale writes until a reread or context rewind", async () => {
    const ws = makeTempDir("mgb-aba-guard-");
    const file = join(ws, "aba.txt");
    writeFileSync(file, "version=0\n");
    let stale = "",
      cleared = "",
      blocked: unknown,
      updated: unknown;
    const fx = createTurnService(
      modelTransport(({ secretary, messages, results }) => {
        if (secretary) return sseText("ok");
        const user = extractLastUserDecoded(messages);
        if (user.includes("ABA_STEP_3")) {
          const edit = () =>
            sseToolCall("edit_project_file", {
              path: "aba.txt",
              oldText: "version=1",
              newText: "version=3",
            });
          if (!results.length) {
            stale = user;
            return edit();
          }
          if (results.length === 1) {
            blocked = JSON.parse(readWireMsgText(results[0]));
            return sseToolCall("read_project_file", { path: "aba.txt" });
          }
          if (results.length === 2) return edit();
          updated = JSON.parse(readWireMsgText(results[2]));
        } else if (user.includes("ABA_STEP_4_CTX")) {
          cleared = user;
        } else if (!results.length)
          return sseTools([
            write("aba.txt", user.includes("ABA_STEP_2") ? "version=2\n" : "version=1\n"),
          ]);
        return sseText("完成。");
      }),
    );
    cleanups.push(fx.close);
    const { workerId, send, commit } = project(fx, ws);
    const { id: checkpointId } = await commit("ABA_STEP_1");
    await commit("ABA_STEP_2");
    expect(readFileSync(file, "utf8")).toBe("version=2\n");
    const before = fx.store.listMessages(workerId);
    await fx.perform("rewind_checkpoint", { checkpointId, mode: "files_only" });
    expect(readFileSync(file, "utf8")).toBe("version=1\n");
    expect(fx.store.listMessages(workerId)).toEqual(before);
    await send("ABA_STEP_3");
    expect(stale).toContain("<stale-reads>");
    expect(stale).toContain("aba.txt");
    expect(blocked).toMatchObject({ ok: false, code: "stale_file_write_blocked" });
    expect(updated).toMatchObject({ ok: true });
    expect(readFileSync(file, "utf8")).toBe("version=3\n");
    await fx.perform("rewind_checkpoint", { checkpointId, mode: "files_and_context" });
    await send("ABA_STEP_4_CTX");
    expect(cleared).toContain("ABA_STEP_4_CTX");
    expect(cleared).not.toContain("<stale-reads>");
    expect(cleared).not.toContain("ABA_STEP_3");
  });

  it("forks at a historical turn, protects ignored files and restores drift from the promotion backup", async () => {
    const root = makeTempDir("mgb-fork-cp-");
    const ws = join(root, "real-repo");
    const sandboxRoot = join(root, "sandboxes");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "generated"), { recursive: true });
    writeFileSync(
      join(ws, ".gitignore"),
      ["# repo ignore", ".env", "generated/", "*.log", "!important.log"].join("\n"),
      "utf8",
    );
    writeFileSync(join(ws, ".env"), "OPENAI_API_KEY=local-secret-do-not-touch\n", "utf8");
    writeFileSync(join(ws, "generated", "bundle.js"), "console.log('compiled-v0');\n", "utf8");
    writeFileSync(join(ws, "noise.log"), "ephemeral debug noise\n", "utf8");
    writeFileSync(join(ws, "important.log"), "tracked audit log\n", "utf8");
    writeFileSync(join(ws, "src", "calc.js"), "export const calc = (n) => n;\n", "utf8");

    const fx = createTurnService(
      modelTransport(({ secretary, messages, results }) => {
        if (secretary || results.length) return sseText("已完成本轮代码更新。");
        const input = extractLastUserDecoded(messages);
        if (input.includes("[系统实证收口提示]")) return sseText("仅完成代码编辑。");
        const impl = input.includes("v3")
          ? "(n * (n + 1)) / 2; // v3 gauss formula"
          : input.includes("v2")
            ? "Array.from({length:n},(_,i)=>i+1).reduce((a,b)=>a+b,0); // v2 loop"
            : "n + 1; // v1 baseline";
        return sseTools([write("src/calc.js", `export const calc = (n) => ${impl}\n`)]);
      }),
      { env: { DESK_SANDBOX_ROOT: sandboxRoot } },
    );
    cleanups.push(fx.close);
    const snapshots = getSnapshotStore(fx.store.executor.db);
    const { topicId, workerId, commit } = project(fx, ws);
    const treePaths = listWorkspaceTree(ws).map((e) => e.path);
    expect(treePaths).toContain("src/calc.js");
    expect(treePaths).toContain("important.log");
    expect(treePaths).not.toContain(".env");
    expect(treePaths).not.toContain("noise.log");
    expect(treePaths.some((p) => p.startsWith("generated"))).toBe(false);

    const cp = await commit("第一轮：写基础累加 v1");
    expect(cp.files.map((f) => f.path)).toEqual(["src/calc.js"]);
    await commit("第二轮：主线改成 for 循环 v2");
    writeFileSync(join(ws, "generated", "bundle.js"), "compiled-after-v2\n");
    const fork = await fx.perform("fork_checkpoint", {
      checkpointId: cp.id,
      name: "高斯公式分叉",
      prompt: "分叉实验：改用高斯公式 O(1) 方案 v3",
    });
    expect(fork).toMatchObject({
      forkedFromCheckpointId: cp.id,
      clonedMessageCount: 2,
      promptDispatched: true,
    });
    const forkId = fork.workerSession.id;
    await fx.wait(
      () =>
        fx.store.getLatestRun(forkId)?.status === "completed" &&
        fx.store.listMessages(forkId).length >= 4,
    );
    const transcript = fx.store
      .listMessages(forkId)
      .map((m) => m.text)
      .join("\n");
    expect(transcript).toContain("第一轮：写基础累加 v1");
    expect(transcript).not.toContain("第二轮：主线改成 for 循环 v2");
    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v2 loop");
    expect(fx.store.listMessages(workerId)).toHaveLength(4);
    for (const against of ["base", "live"] as const) {
      const result = fx.desk.getSnapshotFileDiff({
        topicId,
        snapshotId: fork.snapshotId,
        path: "src/calc.js",
        against,
      });
      expect(result).toMatchObject({
        ok: true,
        diff: {
          change: "modified",
          baseText: expect.stringContaining(against === "base" ? "v1 baseline" : "v2 loop"),
          branchText: expect.stringContaining("v3 gauss formula"),
        },
      });
    }
    const disposable = await fx.perform("fork_checkpoint", {
      checkpointId: cp.id,
      name: "待丢弃分叉",
    });
    const sandbox = snapshots.getById(disposable.snapshotId)?.sandboxRelDir;
    if (!sandbox) throw new Error("Missing fork sandbox");
    const discarded = await fx.perform("discard_fork", { workerId: disposable.workerSession.id });
    expect(discarded.discarded).toBe(true);
    expect(discarded.workerSession.dismissedAt).not.toBeNull();
    expect(existsSync(sandbox)).toBe(false);

    const strict = await fx.action({
      action: "promote_fork",
      workerId: forkId,
      strategy: "strict_patch",
    });
    expect(strict.status).toBe(409);
    expect(await strict.json()).toMatchObject({ error: { code: "live_workspace_drift" } });
    const promoted = await fx.perform("promote_fork", {
      workerId: forkId,
      note: "采纳 O(1) 高斯公式实现",
    });
    expect(promoted.workerSession.activeSnapshotId).toBeNull();
    expect(promoted.promotedMemoryIds).toEqual([]);
    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v3 gauss formula");
    if (!promoted.backupCheckpoint) throw new Error("Missing promotion backup");
    const checkIgnored = () => {
      expect(readFileSync(join(ws, ".env"), "utf8")).toBe(
        "OPENAI_API_KEY=local-secret-do-not-touch\n",
      );
      expect(readFileSync(join(ws, "generated", "bundle.js"), "utf8")).toBe("compiled-after-v2\n");
    };
    checkIgnored();
    await fx.perform("rewind_checkpoint", {
      checkpointId: promoted.backupCheckpoint.id,
      mode: "files_only",
    });
    expect(readFileSync(join(ws, "src", "calc.js"), "utf8")).toContain("v2 loop");
    checkIgnored();
  });
});

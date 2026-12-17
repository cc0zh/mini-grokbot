import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import { startOpenAiFixture } from "../openai-fixture.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

async function waitForNextRunSettled(service, threadId, prevRunId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = service.desk.getSessionSnapshot(threadId);
    const run = snap?.latestRun;
    if (run && run.id !== prevRunId && run.status !== "running") {
      return snap;
    }
    await delay(25);
  }
  const latest = service.desk.getSessionSnapshot(threadId)?.latestRun;
  throw new Error(
    `Timed out waiting for thread=${threadId} next run after ${prevRunId ?? "none"} (latest=${latest?.id ?? "none"} status=${latest?.status ?? "none"})`,
  );
}

async function sendWorkerTurnAndWait(service, workerThreadId, text) {
  const prevRunId = service.desk.getSessionSnapshot(workerThreadId)?.latestRun?.id ?? null;
  const sendRes = await service.desk.sendMessage(workerThreadId, { text });
  assert.equal(sendRes.status, 200, `expected 200 for worker turn, got ${sendRes.status}`);
  const settled = await waitForNextRunSettled(service, workerThreadId, prevRunId);
  assert.equal(
    settled.latestRun?.status,
    "completed",
    `worker turn must complete cleanly, got ${settled.latestRun?.status} (${settled.latestRun?.failureReason ?? ""})`,
  );
  return settled;
}

export default async function verifySnapshotIsolationAndMerge() {
  const root = await mkdtemp(join(tmpdir(), "mini-grokbot-snapshot-e2e-"));
  const workspaceDir = join(root, "plain-project");
  const sandboxRoot = join(root, "sandboxes");
  const globalMemoryDir = join(root, "global-memory");
  const dbPath = join(root, "desk.sqlite");
  const token = `snap-${randomUUID()}`;

  await mkdir(join(workspaceDir, "src"), { recursive: true });
  await mkdir(join(workspaceDir, ".venv", "lib"), { recursive: true });
  await mkdir(join(workspaceDir, "node_modules", "pkg"), { recursive: true });
  await mkdir(globalMemoryDir, { recursive: true });

  const initialAppText = "v0-app-content\nTOKEN_SHARED_A\n";
  const initialConfigText = "v0-config\nTOKEN_CFG\n";
  const venvSentinelText = "venv-sentinel-must-survive\n";
  const nmSentinelText = "nm-sentinel-must-survive\n";

  await writeFile(join(workspaceDir, "src", "app.txt"), initialAppText, "utf8");
  await writeFile(join(workspaceDir, "src", "config.txt"), initialConfigText, "utf8");
  await writeFile(join(workspaceDir, ".venv", "lib", "sentinel.txt"), venvSentinelText, "utf8");
  await writeFile(
    join(workspaceDir, "node_modules", "pkg", "sentinel.txt"),
    nmSentinelText,
    "utf8",
  );

  // Explicitly verify this is a plain non-Git directory
  assert.equal(existsSync(join(workspaceDir, ".git")), false);

  const fixture = await startOpenAiFixture();
  let service = null;
  let db = null;

  try {
    const env = {
      ...process.env,
      ...fixture.env,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_OPEN_DRY_RUN: "1",
    };

    service = createService({ dbPath, accessToken: token, env });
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

    // 1. Create topic bound to non-Git plain directory + seed initial mainline experience memory
    const topicRes = await api("/api/v1/desk/topics", {
      method: "POST",
      body: {
        title: "Non-Git Snapshot Project",
        workspacePath: workspaceDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      },
    });
    assert.equal(topicRes.status, 201);
    const topic = topicRes.body;

    const baseMemRes = await api("/api/v1/desk/memory", {
      method: "POST",
      body: {
        action: "create",
        scope: "topic",
        topicId: topic.id,
        kind: "experience",
        summary: "Baseline mainline finding v0",
        detail: "Original mainline experience before isolated branching.",
      },
    });
    assert.equal(baseMemRes.status, 201);
    const baseMem = baseMemRes.body;

    const memoryMirrorPath = join(workspaceDir, ".desk", "memory", "MEMORY.md");
    assert.equal(existsSync(memoryMirrorPath), true);
    const baselineMirrorText = await readFile(memoryMirrorPath, "utf8");
    assert(baselineMirrorText.includes("Baseline mainline finding v0"));

    // 2. Fork two cow_isolated branches (A and B) with dedicated workers
    const branchA = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-a",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-a", depth: 1 },
    });
    assert.equal(branchA.ok, true, `fork branch A failed: ${JSON.stringify(branchA)}`);
    assert(branchA.sandboxDir && branchA.workerThreadId);
    assert.equal(branchA.sandboxDir.includes(".desk"), false);

    const branchB = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-b",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-b", depth: 1 },
    });
    assert.equal(branchB.ok, true, `fork branch B failed: ${JSON.stringify(branchB)}`);
    assert(branchB.sandboxDir && branchB.workerThreadId);

    // 3. Branch A executes write_project_file + run_project_script (V0 removes online memory_upsert)
    const branchAAppContent = "v1-branch-a-app\nTOKEN_SHARED_A\n";
    const branchAScriptPayload = "branch-a-script-artifact-ok";
    const branchAMemSummary = "Mainline V0 finding v1";
    const branchAPrompt = [
      `[[call:write_project_file ${JSON.stringify({ path: "src/app.txt", content: branchAAppContent })}]]`,
      `[[call:run_project_script ${JSON.stringify({
        command: `node -e "require('fs').writeFileSync('src/a-script-out.txt','${branchAScriptPayload}')"`,
      })}]]`,
      "[[final:Branch A isolated work complete.]]",
    ].join(" ");

    await sendWorkerTurnAndWait(service, branchA.workerThreadId, branchAPrompt);

    // Verify sandbox mutated while real workspace, MEMORY.md, and GET /api/v1/desk/memory have ZERO leakage
    assert.equal(
      await readFile(join(branchA.sandboxDir, "src", "app.txt"), "utf8"),
      branchAAppContent,
    );
    assert.equal(
      await readFile(join(branchA.sandboxDir, "src", "a-script-out.txt"), "utf8"),
      branchAScriptPayload,
    );
    assert.equal(await readFile(join(workspaceDir, "src", "app.txt"), "utf8"), initialAppText);
    assert.equal(existsSync(join(workspaceDir, "src", "a-script-out.txt")), false);

    const memBeforePromo = (
      await api(`/api/v1/desk/memory?topicId=${encodeURIComponent(topic.id)}&status=all`)
    ).body.items;
    assert.equal(
      memBeforePromo.some((m) => m.summary === branchAMemSummary),
      false,
      "staged memory must not leak into GET /api/v1/desk/memory before promotion",
    );
    const baseMemBefore = memBeforePromo.find((m) => m.id === baseMem.id);
    assert.equal(baseMemBefore?.status, "active");
    assert.equal(await readFile(memoryMirrorPath, "utf8"), baselineMirrorText);

    // Verify postExecTreeSha256 was persisted in tool_receipts.file_sha256 for run_project_script
    db = new DatabaseSync(dbPath);
    const execReceiptRow = db
      .prepare(
        `SELECT tool_name, file_sha256 FROM tool_receipts
         WHERE thread_id = ? AND tool_name = 'run_project_script'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(branchA.workerThreadId);
    assert(execReceiptRow, "run_project_script receipt must be persisted");
    assert.match(
      String(execReceiptRow.file_sha256 ?? ""),
      /^[0-9a-f]{64}$/,
      "run_project_script receipt must record 64-hex postExecTreeSha256",
    );

    // 4. Verify depth=2 readonly_shared child snapshot physically strips write tools, ask, and ungranted packs
    const childReadonly = service.desk.forkSnapshot({
      topicId: topic.id,
      parentSnapshotId: branchA.snapshot.id,
      branchKey: "branch-a-readonly-child",
      sandboxMode: "readonly_shared",
      depth: 2,
      allowedPacks: ["project_fs"],
      createWorker: {
        name: "worker-readonly-child",
        parentThreadId: branchA.workerThreadId,
        depth: 2,
        allowedPacks: ["project_fs"],
      },
    });
    assert.equal(childReadonly.ok, true);
    assert(childReadonly.workerThreadId);
    const reqCountBeforeChild = fixture.getRequestCount();
    await sendWorkerTurnAndWait(
      service,
      childReadonly.workerThreadId,
      "Inspect only [[reply:Readonly check complete.]]",
    );
    const childReq = fixture.getRequests()[reqCountBeforeChild];
    assert(childReq, "fixture must capture child readonly request");
    const childToolNames = new Set(
      (childReq.body.tools ?? []).map((t) => (t?.type === "function" ? t.function?.name : "")),
    );
    assert.equal(childToolNames.has("read_project_file"), true);
    assert.equal(childToolNames.has("write_project_file"), false);
    assert.equal(childToolNames.has("edit_project_file"), false);
    assert.equal(childToolNames.has("run_project_script"), false);
    assert.equal(childToolNames.has("memory_upsert"), false);
    assert.equal(childToolNames.has("ask"), false);
    assert.equal(childToolNames.has("web_search"), false);

    // 5. Branch B Turn 1: explicit read_project_file on src/app.txt (read-set) + disjoint write on src/config.txt
    const branchBTurn1Prompt = [
      `[[call:grep_project_files ${JSON.stringify({ pattern: "TOKEN_SHARED_A" })}]]`,
      `[[call:read_project_file ${JSON.stringify({ path: "src/app.txt" })}]]`,
      `[[call:write_project_file ${JSON.stringify({ path: "src/config.txt", content: "v1-branch-b-config\n" })}]]`,
      "[[final:Branch B turn 1 done.]]",
    ].join(" ");
    await sendWorkerTurnAndWait(service, branchB.workerThreadId, branchBTurn1Prompt);

    // mergeSnapshots([A, B]) must reject with read_write_conflict on src/app.txt
    const rwMerge = service.desk.mergeSnapshots({
      snapshotIds: [branchA.snapshot.id, branchB.snapshot.id],
    });
    assert.equal(rwMerge.ok, false);
    assert.equal(rwMerge.code, "snapshot_conflict");
    assert.equal(rwMerge.reason, "read_write_conflict");
    assert(rwMerge.conflictPaths.includes("src/app.txt"));
    assert.equal(await readFile(join(workspaceDir, "src", "app.txt"), "utf8"), initialAppText);
    assert.equal(
      await readFile(join(workspaceDir, "src", "config.txt"), "utf8"),
      initialConfigText,
    );

    // 6. Branch B Turn 2: write src/app.txt -> mergeSnapshots([A, B]) must reject with write_write_conflict
    const branchBTurn2Prompt = [
      `[[call:write_project_file ${JSON.stringify({ path: "src/app.txt", content: "v1-branch-b-conflict\n" })}]]`,
      "[[final:Branch B turn 2 done.]]",
    ].join(" ");
    await sendWorkerTurnAndWait(service, branchB.workerThreadId, branchBTurn2Prompt);

    const wwMerge = service.desk.mergeSnapshots({
      snapshotIds: [branchA.snapshot.id, branchB.snapshot.id],
    });
    assert.equal(wwMerge.ok, false);
    assert.equal(wwMerge.code, "snapshot_conflict");
    assert.equal(wwMerge.reason, "write_write_conflict");
    assert(wwMerge.conflictPaths.includes("src/app.txt"));
    assert.equal(await readFile(join(workspaceDir, "src", "app.txt"), "utf8"), initialAppText);

    // 7. External live workspace drift blocks promoteSnapshot(A) without blind overwrite
    const externalDriftText = "external-human-edit-do-not-clobber\n";
    await writeFile(join(workspaceDir, "src", "app.txt"), externalDriftText, "utf8");
    const driftPromo = service.desk.promoteSnapshot({
      snapshotId: branchA.snapshot.id,
      intentSummary: "Should fail on live drift",
    });
    assert.equal(driftPromo.ok, false);
    assert.equal(driftPromo.code, "snapshot_conflict");
    assert.equal(driftPromo.reason, "live_workspace_drift");
    assert(driftPromo.conflictPaths.includes("src/app.txt"));
    assert.equal(await readFile(join(workspaceDir, "src", "app.txt"), "utf8"), externalDriftText);

    // 8. Restore baseline, promote Branch A via WAL, verify workspace, Checkpoint, memory & mirror, cleanup
    await writeFile(join(workspaceDir, "src", "app.txt"), initialAppText, "utf8");
    const promo = service.desk.promoteSnapshot({
      snapshotId: branchA.snapshot.id,
      intentSummary: "Promote verified Branch A",
    });
    assert.equal(promo.ok, true, `promoteSnapshot(A) failed: ${JSON.stringify(promo)}`);
    assert.equal(await readFile(join(workspaceDir, "src", "app.txt"), "utf8"), branchAAppContent);
    assert.equal(
      await readFile(join(workspaceDir, "src", "a-script-out.txt"), "utf8"),
      branchAScriptPayload,
    );

    const cpRes = await api(
      `/api/v1/desk/projects/${encodeURIComponent(topic.id)}?view=checkpoints`,
    );
    assert.equal(cpRes.status, 200);
    assert.equal(
      cpRes.body.checkpoints.some((cp) => cp.id === promo.checkpoint.id),
      true,
      "promotion must create a durable Checkpoint",
    );

    assert.deepEqual(promo.promotedMemoryIds, []);
    const committedAfterPromo = service.desk.store.transaction(() =>
      service.desk.store.memory.recordExperience({
        topicId: topic.id,
        summary: branchAMemSummary,
        detail: "Committed to mainline V0 LSM store decoupled from snapshot promotion.",
        supersedesId: baseMem.id,
      }),
    );
    assert.equal(committedAfterPromo.ok, true);
    service.desk.store.memory.syncTopicMirrors(topic.id, topic.title, workspaceDir);

    const memAfterPromo = (
      await api(`/api/v1/desk/memory?topicId=${encodeURIComponent(topic.id)}&status=all`)
    ).body.items;
    const promotedMem = memAfterPromo.find((m) => m.summary === branchAMemSummary);
    assert(promotedMem, "committed V0 memory must be visible via GET /api/v1/desk/memory");
    assert.equal(promotedMem.status, "active");
    assert.equal(promotedMem.snapshotId, null);
    assert.equal(promotedMem.checkpointId, null);

    const oldMainMem = memAfterPromo.find((m) => m.id === baseMem.id);
    assert.equal(oldMainMem?.status, "superseded");
    assert.equal(oldMainMem?.supersededBy, promotedMem.id);

    const refreshedMirrorText = await readFile(memoryMirrorPath, "utf8");
    assert(
      refreshedMirrorText.includes(branchAMemSummary),
      "MEMORY.md must be refreshed with committed V0 memory",
    );
    assert.equal(existsSync(branchA.sandboxDir), false, "Branch A sandbox must be cleaned up");
    assert.equal(
      await readFile(join(workspaceDir, ".venv", "lib", "sentinel.txt"), "utf8"),
      venvSentinelText,
      ".venv sentinel must survive Branch A sandbox teardown",
    );
    assert.equal(
      await readFile(join(workspaceDir, "node_modules", "pkg", "sentinel.txt"), "utf8"),
      nmSentinelText,
      "node_modules sentinel must survive Branch A sandbox teardown",
    );

    // 9. Drop Branch B -> 0 staged/dropped memories coupled to snapshot, sandbox deleted, sentinels intact
    const nonNullSnapRows = db
      .prepare("SELECT count(*) AS cnt FROM memory_items WHERE snapshot_id IS NOT NULL")
      .get();
    assert.equal(Number(nonNullSnapRows.cnt), 0);

    const dropB = service.desk.dropSnapshot(branchB.snapshot.id);
    assert.equal(dropB.ok, true);
    assert(dropB.droppedIds.includes(branchB.snapshot.id));
    assert.equal(dropB.droppedMemories, 0);
    assert.equal(existsSync(branchB.sandboxDir), false, "Branch B sandbox must be removed on drop");

    const activeV0RowAfter = db
      .prepare("SELECT id, status, snapshot_id, checkpoint_id FROM memory_items WHERE id = ?")
      .get(promotedMem.id);
    assert.equal(activeV0RowAfter?.status, "active");
    assert.equal(activeV0RowAfter?.snapshot_id, null);
    assert.equal(activeV0RowAfter?.checkpoint_id, null);

    // Verify sentinels still intact after dropping Branch B too
    assert.equal(
      await readFile(join(workspaceDir, ".venv", "lib", "sentinel.txt"), "utf8"),
      venvSentinelText,
    );
    assert.equal(
      await readFile(join(workspaceDir, "node_modules", "pkg", "sentinel.txt"), "utf8"),
      nmSentinelText,
    );

    // 10. Pure discovery tools (grep/find/list) hitting peer-modified src/app.txt must NOT trigger false read_write_conflict
    const branchC = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-c",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-c", depth: 1 },
    });
    const branchD = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-d",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-branch-d", depth: 1 },
    });
    assert.equal(branchC.ok, true);
    assert.equal(branchD.ok, true);

    const branchCAppContent = "v2-branch-c-app\nTOKEN_SHARED_A\n";
    const branchDConfigContent = "v2-branch-d-config\n";
    await sendWorkerTurnAndWait(
      service,
      branchC.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/app.txt", content: branchCAppContent })}]] [[final:Branch C write done.]]`,
    );
    await sendWorkerTurnAndWait(
      service,
      branchD.workerThreadId,
      [
        `[[call:grep_project_files ${JSON.stringify({ pattern: "TOKEN_SHARED_A" })}]]`,
        `[[call:find_project_files ${JSON.stringify({ pattern: "app" })}]]`,
        `[[call:list_project_files {}]]`,
        `[[call:write_project_file ${JSON.stringify({ path: "src/config.txt", content: branchDConfigContent })}]]`,
        "[[final:Branch D grep + disjoint write done.]]",
      ].join(" "),
    );

    const cleanDisjointMerge = service.desk.mergeSnapshots({
      snapshotIds: [branchC.snapshot.id, branchD.snapshot.id],
    });
    assert.equal(
      cleanDisjointMerge.ok,
      true,
      `grep discovery hit must not cause false read_write_conflict: ${JSON.stringify(cleanDisjointMerge)}`,
    );
    assert.equal(await readFile(join(workspaceDir, "src", "app.txt"), "utf8"), branchCAppContent);
    assert.equal(
      await readFile(join(workspaceDir, "src", "config.txt"), "utf8"),
      branchDConfigContent,
    );

    // 11. A06-02: Multi-baseline merge CAS must check each branch against its own baseManifest (permutation-invariant)
    await writeFile(join(workspaceDir, "src", "e.txt"), "e-v0\n", "utf8");
    await writeFile(join(workspaceDir, "src", "f.txt"), "f-v0\n", "utf8");
    await writeFile(join(workspaceDir, "src", "g.txt"), "g-v0\n", "utf8");
    await writeFile(join(workspaceDir, "src", "h.txt"), "h-v0\n", "utf8");

    // Fork E1, E2, G, and prepF at baseline v0 (src/f.txt = "f-v0")
    const branchE1 = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-e1",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-e1", depth: 1 },
    });
    const branchE2 = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-e2",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-e2", depth: 1 },
    });
    const branchG = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-g",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-g", depth: 1 },
    });
    const prepF = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "prep-f",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-prep-f", depth: 1 },
    });
    assert(branchE1.ok && branchE2.ok && branchG.ok && prepF.ok);

    // Advance live workspace src/f.txt to "f-v1" via prepF
    await sendWorkerTurnAndWait(
      service,
      prepF.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/f.txt", content: "f-v1\n" })}]] [[final:prepF done.]]`,
    );
    const prepFPromo = service.desk.promoteSnapshot({
      snapshotId: prepF.snapshot.id,
      intentSummary: "Advance f.txt to f-v1",
    });
    assert.equal(prepFPromo.ok, true);

    // Fork F1, F2, and H at newer baseline v1 (src/f.txt = "f-v1")
    const branchF1 = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-f1",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-f1", depth: 1 },
    });
    const branchF2 = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-f2",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-f2", depth: 1 },
    });
    const branchH = service.desk.forkSnapshot({
      topicId: topic.id,
      branchKey: "branch-h",
      sandboxMode: "cow_isolated",
      createWorker: { name: "worker-h", depth: 1 },
    });
    assert(branchF1.ok && branchF2.ok && branchH.ok);

    await sendWorkerTurnAndWait(
      service,
      branchE1.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/e.txt", content: "e-from-E\n" })}]] [[final:E1 done.]]`,
    );
    await sendWorkerTurnAndWait(
      service,
      branchE2.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/e.txt", content: "e-from-E\n" })}]] [[final:E2 done.]]`,
    );
    await sendWorkerTurnAndWait(
      service,
      branchF1.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/f.txt", content: "f-from-F\n" })}]] [[final:F1 done.]]`,
    );
    await sendWorkerTurnAndWait(
      service,
      branchF2.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/f.txt", content: "f-from-F\n" })}]] [[final:F2 done.]]`,
    );
    // branchG reads stale src/f.txt ("f-v0") and writes src/g.txt; branchH writes src/h.txt
    await sendWorkerTurnAndWait(
      service,
      branchG.workerThreadId,
      [
        `[[call:read_project_file ${JSON.stringify({ path: "src/f.txt" })}]]`,
        `[[call:write_project_file ${JSON.stringify({ path: "src/g.txt", content: "g-from-G\n" })}]]`,
        "[[final:G done.]]",
      ].join(" "),
    );
    await sendWorkerTurnAndWait(
      service,
      branchH.workerThreadId,
      `[[call:write_project_file ${JSON.stringify({ path: "src/h.txt", content: "h-from-H\n" })}]] [[final:H done.]]`,
    );

    // Order 1: [E1, F1] (older baseline first) -> must succeed without false drift on src/f.txt
    const mergeOrder1 = service.desk.mergeSnapshots({
      snapshotIds: [branchE1.snapshot.id, branchF1.snapshot.id],
      promoteToWorkspace: false,
      mergedBranchKey: "merged-ef-1",
    });
    assert.equal(
      mergeOrder1.ok,
      true,
      `multi-baseline merge [E1, F1] must succeed: ${JSON.stringify(mergeOrder1)}`,
    );

    // Order 2: [F2, E2] (newer baseline first) -> must succeed and match Order 1
    const mergeOrder2 = service.desk.mergeSnapshots({
      snapshotIds: [branchF2.snapshot.id, branchE2.snapshot.id],
      promoteToWorkspace: true,
      intentSummary: "Multi-baseline merge [F2, E2]",
    });
    assert.equal(
      mergeOrder2.ok,
      true,
      `multi-baseline merge [F2, E2] must succeed: ${JSON.stringify(mergeOrder2)}`,
    );
    assert.deepEqual(mergeOrder1.mergedWriteSet, mergeOrder2.mergedWriteSet);
    assert.equal(await readFile(join(workspaceDir, "src", "e.txt"), "utf8"), "e-from-E\n");
    assert.equal(await readFile(join(workspaceDir, "src", "f.txt"), "utf8"), "f-from-F\n");

    // Stale-baseline detection must hold regardless of branch order ([H, G] vs [G, H])
    const staleFirst = service.desk.mergeSnapshots({
      snapshotIds: [branchG.snapshot.id, branchH.snapshot.id],
    });
    const staleSecond = service.desk.mergeSnapshots({
      snapshotIds: [branchH.snapshot.id, branchG.snapshot.id],
    });
    assert.equal(staleFirst.ok, false, "merge([G, H]) must reject stale read on src/f.txt");
    assert.equal(staleSecond.ok, false, "merge([H, G]) must ALSO reject stale read on src/f.txt");
    assert.equal(staleFirst.reason, "live_workspace_drift");
    assert.equal(staleSecond.reason, "live_workspace_drift");
    assert.deepEqual(staleFirst.conflictPaths, ["src/f.txt"]);
    assert.deepEqual(staleSecond.conflictPaths, ["src/f.txt"]);
  } finally {
    db?.close();
    service?.close();
    await fixture.close();
    await rm(root, RM_OPTS);
  }
}

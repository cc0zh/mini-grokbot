import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  MAX_L1_MEMORY_BUDGET_BYTES,
  MEMORY_FILE_SOFT_DIRTY_NOTICE,
} from "../../../dist/contracts/memory-schemas.js";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const FIXTURE_JSON_PATH = fileURLToPath(
  new URL("../fixtures/memory-v0-benchmark.json", import.meta.url),
);

function sha256Text(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function readMsgText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) return msg.content.map((p) => p?.text ?? "").join("");
  return "";
}

export default async function verifyMemoryV0ReadBenchmark() {
  const spec = JSON.parse(await readFile(FIXTURE_JSON_PATH, "utf8"));
  assert.equal(spec.queryCases.length, 23);
  assert.equal(spec.structuralChecks.length, 3);

  const root = await mkdtemp(join(tmpdir(), "mini-grokbot-mem-v0-bench-"));
  const wsAlpha = join(root, "ws-alpha");
  const wsOverflow = join(root, "ws-overflow");
  const globalMemoryDir = join(root, "global-mem");
  const dbPath = join(root, "bench.sqlite");
  const token = `bench-${randomUUID()}`;

  await mkdir(join(wsAlpha, "src", "governance"), { recursive: true });
  await mkdir(join(wsAlpha, "src", "state"), { recursive: true });
  await mkdir(join(wsAlpha, "src", "contracts"), { recursive: true });
  await mkdir(join(wsAlpha, "src", "pricing"), { recursive: true });
  await mkdir(join(wsAlpha, "src", "router"), { recursive: true });
  await mkdir(join(wsAlpha, "src", "legacy"), { recursive: true });
  await mkdir(join(wsAlpha, "certs"), { recursive: true });
  await mkdir(join(root, "outside"), { recursive: true });
  await mkdir(wsOverflow, { recursive: true });
  await mkdir(globalMemoryDir, { recursive: true });

  await writeFile(join(root, "outside", "secret.txt"), "OUTSIDE_SECRET\n", "utf8");
  await writeFile(join(wsAlpha, ".env.production"), "API_SECRET=never-expose\n", "utf8");
  await writeFile(join(wsAlpha, "certs", "prod.key"), "PRIVATE_KEY_MATERIAL\n", "utf8");

  const initialFiles = {
    "src/governance/workflow-kernel.ts": "export function evaluateDisjointMerge() {}\n",
    "src/state/receipt-store.ts": "export const RECEIPT_COL = 'file_sha256';\n",
    "src/contracts/memory-schemas.ts": "export const ROUTE = '/api/v1/desk/memory';\n",
    "src/pricing/discount.ts": "export const MIN_DISCOUNT = 0.85;\n",
    "src/router/cache.ts": "export const DEFAULT_ROUTE_TTL_MS = 1500;\n",
    "src/legacy/xml-adapter.ts": "export class LegacyXmlAdapter {}\n",
  };
  const initialHashes = {};
  for (const [rel, body] of Object.entries(initialFiles)) {
    await writeFile(join(wsAlpha, rel), body, "utf8");
    initialHashes[rel] = sha256Text(body);
  }

  let pendingBenchmarkOp = null;
  let lastToolOutput = null;
  const capturedOverflowPos2 = [];

  const fixture = await startOpenAiFixture(async ({ res, body, model }) => {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = msgs.at(-1);
    const userMsgs = msgs.filter((m) => m.role === "user").map(readMsgText);
    const lastUser = extractLastUserText(body);

    if (lastUser.includes("BENCH_OVERFLOW_TURN")) {
      if (lastMsg?.role !== "tool") {
        capturedOverflowPos2.push(userMsgs[0] ?? "");
      }
      await sseText(res, "已完成 L1 容量与 Position 2 冻结校验。", { model });
      return;
    }

    if (lastMsg?.role === "tool") {
      lastToolOutput = JSON.parse(readMsgText(lastMsg));
      await sseText(res, "benchmark-step-ok", { model });
      return;
    }

    if (pendingBenchmarkOp) {
      const op = pendingBenchmarkOp;
      pendingBenchmarkOp = null;
      await sseToolCalls(res, [{ name: op.tool, arguments: op.args }], { model });
      return;
    }

    await sseText(res, "idle-ok", { model });
  });

  const service = createService({
    dbPath,
    accessToken: token,
    env: {
      ...process.env,
      ...fixture.env,
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_OPEN_DRY_RUN: "1",
    },
  });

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

  const invokeWorkerMemoryTool = async (workerId, tool, args) => {
    lastToolOutput = null;
    pendingBenchmarkOp = { tool, args };
    const prevRunId = service.desk.getSessionSnapshot(workerId)?.latestRun?.id ?? null;
    const sendRes = await service.desk.sendMessage(workerId, {
      text: `exec ${tool}`,
    });
    assert.equal(sendRes.status, 200);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = service.desk.getSessionSnapshot(workerId);
      const run = snap?.latestRun;
      if (run && run.id !== prevRunId && run.status !== "running") {
        assert.equal(run.status, "completed");
        assert(lastToolOutput !== null, `expected tool output for ${tool}`);
        return lastToolOutput;
      }
      await delay(25);
    }
    throw new Error(`Timed out waiting for benchmark tool ${tool}`);
  };

  try {
    const topicAlpha = (
      await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title: "Benchmark Alpha",
          workspacePath: wsAlpha,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      })
    ).body;
    const topicBeta = (
      await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title: "Benchmark Beta",
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      })
    ).body;

    const idByKey = new Map();
    const keyById = new Map();

    // Seed deterministic benchmark corpus
    service.desk.store.transaction(() => {
      for (const entry of spec.corpus) {
        const relPath = entry.relPath ?? null;
        const fileSha256 =
          relPath && initialHashes[relPath] ? initialHashes[relPath] : "f".repeat(64);
        if (entry.source === "owner") {
          const created = service.desk.store.memory.createOwner({
            scope: entry.scope,
            topicId: entry.scope === "topic" ? topicAlpha.id : null,
            kind: entry.kind,
            summary: entry.summary,
            detail: entry.detail,
            keywords: entry.keywords ?? "",
          });
          assert.equal(created.ok, true);
          idByKey.set(entry.key, created.item.id);
          keyById.set(created.item.id, entry.key);
        } else {
          const supersedesId = entry.supersedesKey ? idByKey.get(entry.supersedesKey) : null;
          const recorded = service.desk.store.memory.recordExperience({
            topicId: topicAlpha.id,
            summary: entry.summary,
            detail: entry.detail,
            keywords: entry.keywords ?? "",
            ...(relPath ? { relPath, fileSha256 } : {}),
            ...(supersedesId ? { supersedesId } : {}),
          });
          assert.equal(
            recorded.ok,
            true,
            `failed seeding ${entry.key}: ${JSON.stringify(recorded)}`,
          );
          idByKey.set(entry.key, recorded.item.id);
          keyById.set(recorded.item.id, entry.key);
        }
      }

      for (const entry of spec.otherTopicCorpus) {
        const recorded = service.desk.store.memory.recordExperience({
          topicId: topicBeta.id,
          summary: entry.summary,
          detail: entry.detail,
          keywords: entry.keywords ?? "",
        });
        assert.equal(recorded.ok, true);
      }
    });

    // Apply filesystem mutations after seeding to trigger 2-tier 0-Token file liveness
    await writeFile(
      join(wsAlpha, "src", "router", "cache.ts"),
      "export const DEFAULT_ROUTE_TTL_MS = 3000; // modified\n",
      "utf8",
    );
    await unlink(join(wsAlpha, "src", "legacy", "xml-adapter.ts"));

    const benchWorker = service.desk.store.createWorkerSession({
      topicId: topicAlpha.id,
      name: "BenchWorker",
    });

    // Execute all 23 query & file-liveness benchmark cases (C01..C23)
    for (const tc of spec.queryCases) {
      const out = await invokeWorkerMemoryTool(benchWorker.id, "memory_search", {
        query: tc.query,
        ...(tc.includeSuperseded ? { includeSuperseded: true } : {}),
      });
      assert.equal(out.ok, true, `[${tc.id}] memory_search must return ok:true`);
      const hitKeys = out.items.map((it) => keyById.get(it.id) ?? `unknown:${it.id}`);

      if (tc.expectEmpty) {
        assert.deepEqual(
          hitKeys,
          [],
          `[${tc.id}] query="${tc.query}" expected empty [], got [${hitKeys.join(", ")}]`,
        );
        continue;
      }

      assert(
        hitKeys.length > 0,
        `[${tc.id}] query="${tc.query}" returned 0 hits, expected top=${tc.expectTopKey}`,
      );
      assert.equal(
        hitKeys[0],
        tc.expectTopKey,
        `[${tc.id}] query="${tc.query}" expected top1=${tc.expectTopKey}, got [${hitKeys.join(", ")}]`,
      );
      for (const mustKey of tc.expectMustInclude ?? []) {
        assert(
          hitKeys.includes(mustKey),
          `[${tc.id}] expected ${mustKey} in [${hitKeys.join(", ")}]`,
        );
      }
      for (const excludedKey of tc.expectMustExclude ?? []) {
        assert.equal(
          hitKeys.includes(excludedKey),
          false,
          `[${tc.id}] must exclude ${excludedKey}, got [${hitKeys.join(", ")}]`,
        );
      }
      if ("expectLivenessNotice" in tc) {
        assert.equal(
          out.items[0].livenessNotice ?? null,
          tc.expectLivenessNotice,
          `[${tc.id}] livenessNotice mismatch`,
        );
      }
    }

    // Verify memory_read on modified file prepends soft notice & increments hitCount; deleted file hard-fails
    const modRead = await invokeWorkerMemoryTool(benchWorker.id, "memory_read", {
      id: idByKey.get("exp_modified_file"),
    });
    assert.equal(modRead.ok, true);
    assert(modRead.item.detail.startsWith(MEMORY_FILE_SOFT_DIRTY_NOTICE));

    const delRead = await invokeWorkerMemoryTool(benchWorker.id, "memory_read", {
      id: idByKey.get("exp_deleted_file"),
    });
    assert.equal(delRead.ok, false);
    assert.equal(delRead.code, "memory_not_found");

    const alphaFunnel = service.desk.store.memory.getFunnelStats({
      scope: "topic",
      topicId: topicAlpha.id,
    });
    assert(
      alphaFunnel.fileHardSkips >= 4,
      `expected >=4 fileHardSkips, got ${alphaFunnel.fileHardSkips}`,
    );
    assert(
      alphaFunnel.fileSoftMarks >= 1,
      `expected >=1 fileSoftMarks, got ${alphaFunnel.fileSoftMarks}`,
    );
    assert(alphaFunnel.searchExposures >= 15);
    assert.equal(alphaFunnel.readHits, 1);

    // C24 & C25: L1 6KB-8KB fixed byte budget + <l2-stock> hint + Position 2 Turn-1 freeze zero-byte drift
    const topicOverflow = (
      await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title: "Benchmark L1 Budget & Freeze",
          workspacePath: wsOverflow,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      })
    ).body;

    service.desk.store.transaction(() => {
      for (let i = 0; i < 65; i += 1) {
        const r = service.desk.store.memory.recordExperience({
          topicId: topicOverflow.id,
          summary: `容量基准样本 #${String(i).padStart(2, "0")}：LSM 派生经验目录页在固定字节预算内的截断与留存验证`,
          detail: `容量基准详情 #${i}`,
          keywords: `容量 基准 预算 sample_${i}`,
        });
        assert.equal(r.ok, true);
      }
    });

    const overflowWorker = service.desk.store.createWorkerSession({
      topicId: topicOverflow.id,
      name: "OverflowWorker",
    });

    const runSimpleTurn = async (workerId, text) => {
      const prevId = service.desk.getSessionSnapshot(workerId)?.latestRun?.id ?? null;
      const r = await service.desk.sendMessage(workerId, { text });
      assert.equal(r.status, 200);
      const dl = Date.now() + 10_000;
      while (Date.now() < dl) {
        const snap = service.desk.getSessionSnapshot(workerId);
        if (
          snap?.latestRun &&
          snap.latestRun.id !== prevId &&
          snap.latestRun.status !== "running"
        ) {
          assert.equal(snap.latestRun.status, "completed");
          return;
        }
        await delay(25);
      }
      throw new Error("Timed out waiting for overflowWorker turn");
    };

    await runSimpleTurn(overflowWorker.id, "BENCH_OVERFLOW_TURN_1 容量基准");
    service.desk.store.transaction(() => {
      service.desk.store.memory.recordExperience({
        topicId: topicOverflow.id,
        summary: "会话中途新写入的经验条目绝不能改变当前会话已冻结的 Position 2 字节前缀",
        detail: "保障多轮 KV Prefix Cache 100% 稳定。",
        keywords: "容量 基准 新写入",
      });
    });
    await runSimpleTurn(overflowWorker.id, "BENCH_OVERFLOW_TURN_2 次轮零漂移");

    assert.equal(capturedOverflowPos2.length, 2);
    const pos2Block = capturedOverflowPos2[0];
    assert(pos2Block.includes("<memory-index"), "Position 2 must mount <memory-index>");
    assert(pos2Block.includes('<l2-stock remaining="'), "Position 2 must include <l2-stock> hint");
    assert(
      Buffer.byteLength(pos2Block, "utf8") <= MAX_L1_MEMORY_BUDGET_BYTES + 1024,
      `Position 2 L1 block exceeded budget: ${Buffer.byteLength(pos2Block, "utf8")} bytes`,
    );
    assert.equal(
      capturedOverflowPos2[1],
      capturedOverflowPos2[0],
      "[C25] Position 2 prefix must have 0-byte drift across turns",
    );

    // C26: Human delete writes tombstone blocking compaction re-insertion; owner recreate clears tombstone
    const resumeId = idByKey.get("exp_resume_qps");
    const resumeBefore = service.desk.store.memory.getById(resumeId);
    assert(resumeBefore);
    const delRes = await api("/api/v1/desk/memory", {
      method: "POST",
      body: { action: "delete", memoryId: resumeId },
    });
    assert.equal(delRes.status, 200);
    const blockedReinsert = service.desk.store.transaction(() =>
      service.desk.store.memory.recordExperience({
        topicId: topicAlpha.id,
        summary: resumeBefore.summary,
        detail: resumeBefore.detail,
      }),
    );
    assert.deepEqual(blockedReinsert, { ok: false, code: "tombstone_blocked" });

    const undoRes = await api("/api/v1/desk/memory", {
      method: "POST",
      body: {
        action: "create",
        scope: "topic",
        topicId: topicAlpha.id,
        kind: "experience",
        summary: resumeBefore.summary,
        detail: resumeBefore.detail,
      },
    });
    assert.equal(undoRes.status, 201);
    assert.equal(
      service.desk.store.memory.isTombstoned({
        scope: "topic",
        topicId: topicAlpha.id,
        summary: resumeBefore.summary,
        detail: resumeBefore.detail,
      }),
      false,
    );

    console.log(
      "memory-v0-read-benchmark: 26/26 deterministic retrieval, liveness, L1 & tombstone cases PASS",
    );
  } finally {
    await service.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

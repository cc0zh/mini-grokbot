import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { startChild, stopChild } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const results = [];

const { values: cli } = parseArgs({
  options: {
    screenshots: { type: "string" },
  },
});

const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}

function runNode(args, label) {
  const res = spawnSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(`${label} exited with ${res.status}:\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

function resolveChromiumExecutable() {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit && existsSync(explicit)) return explicit;

  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault && existsSync(pwDefault)) return pwDefault;
  } catch {
    // Fall back to cached ms-playwright installs below.
  }

  const cacheRoots = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "ms-playwright") : "",
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "AppData", "Local", "ms-playwright"),
  ].filter(Boolean);

  for (const cacheDir of cacheRoots) {
    if (!existsSync(cacheDir)) continue;
    const dirs = readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dirName of dirs) {
      for (const rel of [
        join(cacheDir, dirName, "chrome-win64", "chrome.exe"),
        join(cacheDir, dirName, "chrome-win", "chrome.exe"),
        join(cacheDir, dirName, "chrome-linux", "chrome"),
        join(cacheDir, dirName, "chrome-linux64", "chrome"),
      ]) {
        if (existsSync(rel)) return rel;
      }
    }
  }
  throw new Error(
    "No Chromium executable found for Playwright; set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH or run `npx playwright install chromium`.",
  );
}

async function runCheck(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail });
    console.log(`PASS [${id}/5] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/5] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

// Check 5 first: fresh typecheck + build + arch:check + lint before booting real server.
let buildAndStaticOk = false;
await runCheck(5, "构建与 0 成本门禁（typecheck + build + paidLlmCalls === 0）", async () => {
  runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
  runNode(["node_modules/typescript/bin/tsc"], "tsc");
  runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
  runNode(["scripts/arch-check.mjs"], "arch:check");
  runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");
  buildAndStaticOk = true;
  return "typecheck/build/arch:check/lint exit=0 (runtime paidLlmCalls check runs after E2E)";
});

if (!buildAndStaticOk) {
  process.exit(1);
}

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { commitPageForTopic } = await import("../dist/state/pages.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p2-"));
const dbPath = join(tempDir, "p2-desk.sqlite");
const token = `p2-token-${randomUUID().slice(0, 8)}`;

let seedPageId = "";
let interviewWorkerId = "";
let proseBlockId = "";
const checklistBlockIds = [];

// Seed real SQLite DB with Secretary, 2 Topics, a 5-block pre-seeded living Page (3 checklist items),
// and 0 open attention_items so right rail starts physically blank.
{
  const seedDb = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.ensureSystemBot({
        id: "desk-worker",
        name: "DeskWorker",
        color: "teal",
        roleSummary: "主题 Worker：在隔离 Topic 内产生活 Page。",
        instructions: "你是独立主题 Worker。",
        allowedTools: ["write_page", "write_memory"],
      });
      store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc:
          "目标岗位：AI Agent / 后端高级工程师。重点补强 Redis 限流、幂等提交状态机与 ToolGate 隔离。",
      });
      store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: false,
        memoryDoc: "调研主题：三栏指挥台与静默唤醒队列。",
      });

      const worker = store.createWorkerSession({
        id: "worker-interview-p2",
        topicId: "topic-interview",
        name: "岗位面试准备-Worker",
        parentThreadId: "secretary",
        workerState: "done",
      });
      interviewWorkerId = worker.id;

      store.createWorkerSession({
        id: "worker-research-iso",
        topicId: "topic-research",
        name: "调研隔离-Worker",
        parentThreadId: "secretary",
        workerState: "idle",
      });

      const run = store.startDeskRun({
        threadId: worker.id,
        botId: "desk-worker",
        submissionId: "p2-seed-page-v1",
        userText: "准备系统设计面试冲刺清单与要点",
      });
      const created = commitPageForTopic(seedDb, {
        actorTopicId: "topic-interview",
        threadId: worker.id,
        runId: run.runId,
        change: {
          operation: "create",
          blocks: [
            "岗位面试准备 · 后端与 Agent 系统设计冲刺页",
            "高频追问：分布式限流、SQLite 乐观锁并发控制与工具控制面隔离。",
            "- [ ] 整理高并发限流与熔断降级对比卡片",
            "- [ ] 复盘幂等提交状态机与单活串行锁实现",
            "- [ ] 准备 ToolGate 控制面/执行面物理隔离问答",
          ],
        },
      });
      assert.equal(created.ok, true, "seed living page creation must succeed");
      seedPageId = created.page.id;
      proseBlockId = created.page.blocks[1].id;
      checklistBlockIds.push(
        created.page.blocks[2].id,
        created.page.blocks[3].id,
        created.page.blocks[4].id,
      );
      store.completeDeskRun({
        threadId: worker.id,
        runId: run.runId,
        botId: "desk-worker",
        replyText: "已生成系统设计冲刺活 Page。",
      });
      store.saveWorkerReceipt(
        worker.id,
        {
          status: "done",
          summary: "已产出系统设计冲刺活 Page（含 3 条清单与追问要点）。",
          page_id: seedPageId,
        },
        "done",
      );
    });
  } finally {
    seedDb.close();
  }
}

let running;
let browser;
const checkedBlockIds = [checklistBlockIds[0], checklistBlockIds[2]];
let createdAnnotationId = "";
const annotationBody = "请补充 Redis 令牌桶 Lua 原子脚本关键要点";

try {
  running = await startChild(dbPath, token, {
    AI_MODE: "mock",
    WORKER_STEP_DELAY_MS: "350",
  });
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Check 1: Checklist persistence across browser hard reload.
  await runCheck(1, "勾选持久化门禁（勾选 2 项 → 强刷浏览器 → 100% 保持）", async () => {
    await page.goto(running.origin, { waitUntil: "networkidle" });
    await page.fill("#access-token", token);
    await page.click('button[type="submit"]');

    await page.waitForSelector(`[data-testid="page-card-${seedPageId}"]`);
    const initialRailEmpty = await page.getAttribute(
      '[data-testid="desk-right-rail"]',
      "data-empty",
    );
    assert.equal(initialRailEmpty, "true", "right rail must start physically blank");

    await page.click(`[data-testid="page-card-${seedPageId}"]`);
    await page.waitForSelector('[data-testid="fullwidth-page-reader"]');

    for (const blockId of checkedBlockIds) {
      const box = page.locator(`[data-testid="block-checkbox-${blockId}"]`);
      await box.waitFor({ state: "visible" });
      await box.check();
      await page.waitForFunction((id) => {
        const el = document.querySelector(`[data-testid="block-checkbox-${id}"]`);
        return el instanceof HTMLInputElement && el.checked;
      }, blockId);
    }

    // Ensure DB persisted both checkstates before reload.
    await page.waitForTimeout(150);
    await snap(page, "01-checklist-checked.png");

    // Hard browser reload (use "load" since persistent SSE stream keeps network active after login).
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(`[data-testid="page-card-${seedPageId}"]`);
    await page.click(`[data-testid="page-card-${seedPageId}"]`);
    await page.waitForSelector('[data-testid="fullwidth-page-reader"]');

    for (const blockId of checkedBlockIds) {
      const isChecked = await page.isChecked(`[data-testid="block-checkbox-${blockId}"]`);
      assert.equal(isChecked, true, `checkbox for ${blockId} must remain checked after reload`);
    }

    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = dbCheck
        .prepare("SELECT block_id, checked FROM page_checkstates WHERE page_id = ? AND checked = 1")
        .all(seedPageId);
      assert.equal(rows.length, 2, "SQLite page_checkstates must persist 2 checked rows");
    } finally {
      dbCheck.close();
    }

    return `2 checklist items checked -> reloaded browser -> 100% persisted in UI & SQLite`;
  });

  // Check 2: Annotation -> Submit to Secretary -> ToolGate 0-violation check -> Worker revises -> resolved.
  await runCheck(
    2,
    "批注回流与铁律门禁（留批注 → 回流秘书确认卡 → 0 越权写 Page → Worker 修订并 resolved）",
    async () => {
      await page.click(`[data-testid="open-annotate-${proseBlockId}"]`);
      await page.fill(`[data-testid="annotation-input-${proseBlockId}"]`, annotationBody);
      await page.click(`[data-testid="save-annotation-${proseBlockId}"]`);

      const annLocator = page.locator('[data-testid^="annotation-item-"]').first();
      await annLocator.waitFor({ state: "visible" });
      const annTestId = await annLocator.getAttribute("data-testid");
      createdAnnotationId = annTestId?.replace("annotation-item-", "") ?? "";
      assert(createdAnnotationId, "created annotation ID must exist");
      assert.equal(await annLocator.getAttribute("data-annotation-status"), "open");

      await snap(page, "02-annotation-and-submit.png");

      await page.click('[data-testid="submit-annotations-btn"]');
      await page.waitForSelector(
        `[data-testid="annotation-item-${createdAnnotationId}"][data-annotation-status="submitted"]`,
      );
      await page.waitForSelector('[data-testid="go-to-secretary-from-page-btn"]');
      await page.click('[data-testid="go-to-secretary-from-page-btn"]');
      await page.waitForSelector('[data-testid="secretary-timeline"]');

      const timelineText =
        (await page.locator('[data-testid="secretary-timeline"]').textContent()) ?? "";
      assert(
        timelineText.includes(annotationBody),
        "secretary timeline must receive the annotation revision request",
      );

      const approvalCard = page.locator('[data-testid^="approval-card-"]').first();
      await approvalCard.waitFor({ state: "visible" });
      const cardId = (await approvalCard.getAttribute("data-testid"))?.replace(
        "approval-card-",
        "",
      );
      assert(cardId, "APPROVAL_DISPATCH card must render after annotation submit");

      // Inspect ToolGate stdout logs so far: Secretary must have 0 write_page / web_search calls.
      const gateEvents = running
        .stdout()
        .split(/\r?\n/)
        .filter((line) => line.includes('"type":"tool_gate"'))
        .map((line) => JSON.parse(line));
      const secEvents = gateEvents.filter((evt) => evt.botId === "desk-secretary");
      assert(secEvents.length >= 1, "desk-secretary must emit tool_gate events");
      for (const evt of secEvents) {
        assert.notEqual(evt.toolName, "write_page", "secretary must NEVER call write_page");
        assert.equal(evt.decision, "allow");
        assert.equal(evt.toolName, "dispatch_worker", "secretary only calls dispatch_worker");
      }

      // Approve dispatch and IMMEDIATELY reopen the Page to observe live in-place refresh v1 -> v2.
      await page.click(`[data-testid="approve-dispatch-${cardId}"]`);
      await page.click(`[data-testid="page-card-${seedPageId}"]`);
      await page.waitForSelector('[data-testid="fullwidth-page-reader"]');

      await page.waitForSelector('[data-testid="fullwidth-page-reader"][data-page-version="2"]', {
        timeout: 10_000,
      });
      await page.waitForSelector(
        `[data-testid="annotation-item-${createdAnnotationId}"][data-annotation-status="resolved"]`,
        { timeout: 10_000 },
      );

      const dbVerify = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const annRow = dbVerify
          .prepare("SELECT status FROM page_annotations WHERE id = ?")
          .get(createdAnnotationId);
        assert.equal(annRow?.status, "resolved");
        const reviewRow = dbVerify
          .prepare(
            "SELECT type, status FROM attention_items WHERE type = 'READY_FOR_REVIEW' AND page_id = ? AND status = 'open'",
          )
          .get(seedPageId);
        assert(reviewRow, "open READY_FOR_REVIEW attention item must exist after Worker revision");
      } finally {
        dbVerify.close();
      }

      return `annotation ${createdAnnotationId} submitted -> 0 secretary write_page -> Worker updated to v2 & resolved`;
    },
  );

  // Check 3: Zero checkstate loss + highlight changed block + quiet right rail after resolve.
  await runCheck(
    3,
    "防丢数据与变更高亮门禁（v2 保留全部 2 项勾选 + 轻高亮变更块 + 验收后右栏归零）",
    async () => {
      for (const blockId of checkedBlockIds) {
        const stillChecked = await page.isChecked(`[data-testid="block-checkbox-${blockId}"]`);
        assert.equal(
          stillChecked,
          true,
          `checkbox ${blockId} must stay 100% checked after v1 -> v2 revision`,
        );
      }

      const targetSection = page.locator(`[data-block-id="${proseBlockId}"]`);
      assert.equal(await targetSection.getAttribute("data-block-changed"), "true");
      const revisedText = (await targetSection.textContent()) ?? "";
      assert(
        revisedText.includes(annotationBody),
        "revised block must reflect annotation feedback",
      );

      await page.waitForSelector('[data-testid="page-change-banner"]');
      await snap(page, "03-revised-highlight-checkstates-kept.png");

      await page.click('[data-testid="dismiss-page-highlights-btn"]');
      await page.locator('[data-testid="page-change-banner"]').waitFor({ state: "detached" });
      assert.equal(await page.locator('[data-block-changed="true"]').count(), 0);

      await page.click('[data-testid="accept-review-from-page-btn"]');
      await page.click('[data-testid="close-page-btn"]');
      await page.locator('[data-testid="fullwidth-page-reader"]').waitFor({ state: "detached" });

      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');
      const railChildren = await page.evaluate(
        () => document.querySelector('[data-testid="desk-right-rail"]')?.children.length ?? -1,
      );
      assert.equal(railChildren, 0, "right rail must return to 0 children after review");

      await snap(page, "04-resolved-quiet-rail.png");
      return "2/2 checkstates retained on v2, changed block highlighted & dismissed, right rail cleared to 0 nodes";
    },
  );

  // Check 4: Optimistic lock rejects stale version & concurrent double-write without silent overwrite.
  await runCheck(
    4,
    "乐观锁防覆盖门禁（过期 version 拒绝 409 + 并发双写互斥 200/409 + 无静默覆盖）",
    async () => {
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      // 1) Stale version=1 against live v2 page must return 409 stale_version.
      const staleRes = await fetch(`${running.origin}/api/v1/desk/pages/${seedPageId}/changes`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workerSessionId: interviewWorkerId,
          change: {
            operation: "replace_block",
            expectedVersion: 1,
            blockId: proseBlockId,
            text: "STALE_OVERWRITE_SHOULD_FAIL",
          },
        }),
      });
      assert.equal(staleRes.status, 409);
      const staleJson = await staleRes.json();
      assert.equal(staleJson?.error?.code, "stale_version");

      // 2) Secretary forbidden & cross-topic worker denied.
      const secRes = await fetch(`${running.origin}/api/v1/desk/pages/${seedPageId}/changes`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workerSessionId: "secretary",
          change: {
            operation: "replace_block",
            expectedVersion: 2,
            blockId: proseBlockId,
            text: "SECRETARY_SHOULD_FAIL",
          },
        }),
      });
      assert.equal(secRes.status, 403);
      assert.equal((await secRes.json())?.error?.code, "secretary_forbidden");

      const crossRes = await fetch(`${running.origin}/api/v1/desk/pages/${seedPageId}/changes`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workerSessionId: "worker-research-iso",
          change: {
            operation: "replace_block",
            expectedVersion: 2,
            blockId: proseBlockId,
            text: "CROSS_TOPIC_SHOULD_FAIL",
          },
        }),
      });
      assert.equal(crossRes.status, 403);
      assert.equal((await crossRes.json())?.error?.code, "cross_topic_denied");

      // Verify SQLite stayed on v2 and was NOT silently overwritten.
      const dbBeforeRace = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = dbBeforeRace.prepare("SELECT version FROM pages WHERE id = ?").get(seedPageId);
        assert.equal(Number(row?.version), 2);
      } finally {
        dbBeforeRace.close();
      }

      // 3) Two concurrent writes both carrying expectedVersion=2 -> exactly one 200 (v3) and one 409 (stale_version).
      const [r1, r2] = await Promise.all([
        fetch(`${running.origin}/api/v1/desk/pages/${seedPageId}/changes`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            workerSessionId: interviewWorkerId,
            change: {
              operation: "replace_block",
              expectedVersion: 2,
              blockId: proseBlockId,
              text: "并发胜利写 · 补充 Redis Lua 令牌桶脚本与分段锁压测数据。",
            },
            changeSummary: "并发写请求 #1 获胜升级至 v3",
          }),
        }),
        fetch(`${running.origin}/api/v1/desk/pages/${seedPageId}/changes`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            workerSessionId: interviewWorkerId,
            change: {
              operation: "replace_block",
              expectedVersion: 2,
              blockId: proseBlockId,
              text: "CONCURRENT_LOSER_SHOULD_BE_REJECTED",
            },
            changeSummary: "并发写请求 #2 应被拒绝",
          }),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(
        statuses,
        [200, 409],
        `expected [200, 409], got ${JSON.stringify(statuses)}`,
      );
      const loserBody = await (r1.status === 409 ? r1 : r2).json();
      assert.equal(loserBody?.error?.code, "stale_version");

      const dbAfterRace = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const pageRow = dbAfterRace
          .prepare("SELECT version FROM pages WHERE id = ?")
          .get(seedPageId);
        assert.equal(Number(pageRow?.version), 3);
        const checkCount = dbAfterRace
          .prepare("SELECT count(*) AS cnt FROM page_checkstates WHERE page_id = ? AND checked = 1")
          .get(seedPageId);
        assert.equal(
          Number(checkCount?.cnt),
          2,
          "concurrent batch write kept 2 checkstates intact",
        );
      } finally {
        dbAfterRace.close();
      }

      return "stale v1 -> 409, secretary/cross-topic -> 403, concurrent v2 race -> [200, 409] at v3";
    },
  );

  // Runtime part of Check 5: zero paid LLM calls throughout the entire real E2E session.
  const deskTurns = running
    .stdout()
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
  assert(deskTurns.length >= 2, `expected >= 2 real desk_turn logs, got ${deskTurns.length}`);
  for (const turn of deskTurns) {
    assert.equal(turn.mode, "stub", "desk turn must run in zero-cost stub mode");
    assert.equal(turn.paidLlmCalls, 0, "paidLlmCalls must strictly equal 0");
  }
  console.log(
    `PASS [5/5-RUNTIME] 0 付费 LLM 门禁核验通过（${deskTurns.length} 次真实 desk_turn，paidLlmCalls=0）`,
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (running) await stopChild(running.child).catch(() => {});
  await rm(tempDir, { recursive: true, force: true });
}

if (results.some((r) => !r.ok) || results.length !== 5) {
  process.exitCode = 1;
}

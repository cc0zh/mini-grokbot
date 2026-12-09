import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const results = [];
const TOTAL_CHECKS = 4;

const { values: cli } = parseArgs({
  options: {
    screenshots: { type: "string" },
    build: { type: "boolean", default: false },
  },
});

const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}

async function runCheck(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail });
    console.log(`PASS [${id}/${TOTAL_CHECKS}] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/${TOTAL_CHECKS}] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

async function selectTopic(page, topicId) {
  await page.getByTestId("topic-selector").click();
  await page.getByTestId(`topic-option-${topicId}`).click();
}

ensureDistBuilt({ rootDir, force: Boolean(cli.build) });

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { READONLY_MIRROR_BANNER } = await import("../dist/state/memory-mirror.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-workspace-memory-"));
const dbPath = join(tempDir, "workspace-memory.sqlite");
const interviewDir = join(tempDir, "interview");
const dailyWorkDir = join(tempDir, "daily-work");
const globalMemoryDir = join(tempDir, "global-memory");
const token = `e2e-ws-mem-${randomUUID().slice(0, 8)}`;

await mkdir(join(interviewDir, "jd"), { recursive: true });
await mkdir(join(interviewDir, "resume"), { recursive: true });
await mkdir(join(interviewDir, "projects"), { recursive: true });
await mkdir(dailyWorkDir, { recursive: true });
await mkdir(globalMemoryDir, { recursive: true });

await writeFile(
  join(interviewDir, "jd", "backend-jd.md"),
  "# 高级 AI Agent 后端工程师 JD\n\n- 熟悉 TypeScript / SQLite / 异步调度\n",
  "utf8",
);
await writeFile(join(interviewDir, "resume", "v1.md"), "# 简历 v1\n初始项目经历\n", "utf8");
await writeFile(
  join(interviewDir, "projects", "mini-grokbot.md"),
  "# mini-grokbot\n三层调度工作台。\n",
  "utf8",
);
await writeFile(join(interviewDir, "tracker.csv"), "公司,岗位,状态\nAcme,AI后端,一面\n", "utf8");
await writeFile(
  join(interviewDir, "diagram.png"),
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);
await writeFile(
  join(interviewDir, "chart.html"),
  "<!doctype html><html><body><h1>面试漏斗图</h1></body></html>",
  "utf8",
);

{
  const seedDb = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-interview",
        title: "面试准备",
        workspacePath: interviewDir,
        stages: ["JD", "简历", "一面", "Offer"],
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
      });
      store.createTopic({
        id: "topic-daily",
        title: "每日工作区",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "初始长期记忆。",
      });
    });
  } finally {
    seedDb.close();
  }
}

let fixture;
let running;
let browser;

try {
  fixture = await startOpenAiFixture(async ({ res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已派发面试总结与经验沉淀任务。");
      } else if (userStr.includes("<desk-updates")) {
        await sseText(res, "任务已完成，沉淀的经验已绑定到本轮回传。");
      } else {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "精修高并发项目表述",
              prompt: "梳理高并发限流项目，并调用 memory_upsert 沉淀一条经验。",
              requiresApproval: false,
            },
          },
        ]);
      }
      return;
    }

    if (lastMsg?.role !== "tool") {
      await sseToolCalls(res, [
        {
          name: "memory_upsert",
          arguments: {
            summary: "STAR 法则重构高并发项目经历",
            detail: "先交待业务瓶颈，再给出 QPS/P99 量化结果。",
          },
        },
      ]);
    } else {
      await sseText(res, "已完成高并发项目复盘并沉淀经验。");
    }
  });

  running = await startChild(dbPath, token, {
    ...fixture.env,
    DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
    DESK_OPEN_DRY_RUN: "1",
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  const page = await context.newPage();

  await page.goto(`${running.origin}/`, { waitUntil: "domcontentloaded" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });

  // Check 1: Runtime badge, progressive Topic creation, local folder picker & Topic CRUD
  await runCheck(
    1,
    "Runtime badge, progressive Topic creation, local folder picker & Topic CRUD",
    async () => {
      const badge = page.getByTestId("runtime-model-badge");
      await badge.waitFor({ state: "visible", timeout: 10_000 });
      const badgeText = (await badge.textContent()) ?? "";
      const badgeTitle = (await badge.getAttribute("title")) ?? "";
      assert(
        /live/i.test(badgeText) && badgeText.includes(fixture.model),
        `expected LIVE & modelId in runtime badge, got: ${badgeText}`,
      );
      assert(
        !badgeText.includes(fixture.apiKey) &&
          !badgeTitle.includes(fixture.apiKey) &&
          !badgeText.includes(token) &&
          !badgeTitle.includes(token),
        "runtime badge must never leak API keys or access tokens",
      );

      // Progressive Topic creation + FolderPickerModal + zero-config default stages
      await page.getByTestId("create-topic-btn").click();
      await page.getByTestId("new-topic-title-input").waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const input = document.querySelector('[data-testid="new-topic-title-input"]');
        const form = input?.closest("form");
        const dialog = input?.closest('[role="dialog"]');
        return (
          Boolean(dialog && form) &&
          getComputedStyle(dialog).opacity === "1" &&
          getComputedStyle(form).opacity === "1"
        );
      });
      assert.equal(
        await page.getByTestId("new-topic-stages-input").count(),
        0,
        "advanced settings must stay collapsed by default",
      );

      await page.getByTestId("new-topic-browse-btn").click();
      await page.getByTestId("folder-picker-modal").waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const modal = document.querySelector('[data-testid="folder-picker-modal"]');
        const confirmBtn = document.querySelector('[data-testid="folder-picker-confirm-btn"]');
        return (
          Boolean(modal && confirmBtn) &&
          getComputedStyle(modal).opacity === "1" &&
          !confirmBtn.hasAttribute("disabled")
        );
      });
      await snap(page, "01-folder-picker-modal.png");

      await page.getByTestId("folder-picker-confirm-btn").click();
      await page.getByTestId("folder-picker-modal").waitFor({ state: "hidden" });
      const pickedPath = await page.getByTestId("new-topic-workspace-input").inputValue();
      assert(pickedPath.trim().length > 0, "folder picker must populate workspace path");

      await page.getByTestId("new-topic-advanced-toggle").click();
      await page.getByTestId("new-topic-stages-input").waitFor({ state: "visible" });
      assert.equal(
        await page.getByTestId("new-topic-stages-input").inputValue(),
        "",
        "stages input must default to empty for AI inference",
      );
      await page.getByTestId("new-topic-memory-input").fill("新建项目初始约束文档");

      await page.getByTestId("new-topic-title-input").fill("极简新建测试项目");
      await page.getByTestId("confirm-create-topic-btn").click();
      await page.getByTestId("new-topic-title-input").waitFor({ state: "hidden" });
      await page
        .locator('[data-testid^="topic-item-"]', { hasText: "极简新建测试项目" })
        .first()
        .waitFor({ state: "visible" });

      // Topic CRUD: rename, edit workspacePath/stages, verify memory entry point, archive & restore + reload
      await page.getByTestId("topic-settings-topic-daily").click();
      await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
      await page.getByTestId("topic-settings-title-input").fill("重构后日常主题");
      await page.getByTestId("topic-settings-workspace-input").fill(dailyWorkDir);
      await page.getByTestId("topic-settings-stages-input").fill("调研, 初稿, 复核, 归档");
      await page.getByTestId("topic-settings-open-memory-btn").waitFor({ state: "visible" });
      await page.getByTestId("topic-settings-save-btn").click();
      await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
      await page.getByTestId("topic-item-topic-daily").getByText("重构后日常主题").waitFor();

      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .getByTestId("topic-settings-topic-daily")
        .waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("topic-settings-topic-daily").click();
      await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
      assert.equal(
        await page.getByTestId("topic-settings-title-input").inputValue(),
        "重构后日常主题",
      );
      assert.equal(
        await page.getByTestId("topic-settings-workspace-input").inputValue(),
        dailyWorkDir,
      );
      assert.equal(
        await page.getByTestId("topic-settings-stages-input").inputValue(),
        "调研, 初稿, 复核, 归档",
      );
      await page.getByTestId("topic-settings-open-memory-btn").waitFor({ state: "visible" });
      await snap(page, "02-topic-settings-and-badge.png");

      await page.getByTestId("topic-settings-archive-btn").click();
      await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
      await page.getByTestId("topic-item-topic-daily").waitFor({ state: "detached" });

      await page.getByTestId("toggle-archived-topics-btn").click();
      await page.getByTestId("archived-topic-item-topic-daily").waitFor({ state: "visible" });
      await page.getByTestId("unarchive-topic-topic-daily").click();
      await page.getByTestId("topic-item-topic-daily").waitFor({ state: "visible" });

      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .getByTestId("topic-item-topic-daily")
        .waitFor({ state: "visible", timeout: 10_000 });
      await page
        .locator('[data-testid^="topic-item-"]', { hasText: "极简新建测试项目" })
        .first()
        .waitFor({ state: "visible" });

      return `runtime badge "${badgeText.replace(/\s+/g, " ").trim()}" secret-safe; progressive create, folder picker, CRUD, archive/restore persisted across reload`;
    },
  );

  // Check 2: Workspace read-only file preview sidebar
  await runCheck(2, "Workspace read-only file preview sidebar (MD/CSV/PNG/HTML/open)", async () => {
    await selectTopic(page, "topic-interview");
    await page.getByTestId("toggle-workspace-panel-btn").click();
    await page.getByTestId("workspace-sidebar").waitFor({ state: "visible", timeout: 10_000 });

    // Markdown preview
    await page.getByTestId("workspace-file-jd/backend-jd.md").click();
    await page.waitForFunction(() =>
      (
        document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? ""
      ).includes("高级 AI Agent 后端工程师"),
    );

    // CSV table preview
    await page.getByTestId("workspace-file-tracker.csv").click();
    await page.waitForFunction(() => {
      const preview = document.querySelector('[data-testid="workspace-file-preview"]');
      return (
        Boolean(preview?.querySelector("table")) && (preview?.textContent ?? "").includes("Acme")
      );
    });

    // Cache-busted PNG preview
    const pngRawResPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/desk/projects/topic-interview/file") &&
        res.url().includes("diagram.png") &&
        res.url().includes("raw=1"),
    );
    await page.getByTestId("workspace-file-diagram.png").click();
    const pngRawRes = await pngRawResPromise;
    assert.equal(pngRawRes.status(), 200, "raw PNG fetch must return 200");
    assert(
      /[?&]v=\d+/.test(pngRawRes.url()),
      `expected cache-busting v=<mtimeMs> query on PNG rawUrl, got: ${pngRawRes.url()}`,
    );
    await page.waitForFunction(() => {
      const img = document.querySelector('[data-testid="workspace-file-preview"] img');
      return Boolean(img?.src.startsWith("blob:") && img.complete && img.naturalWidth > 0);
    });

    // Sandboxed HTML iframe preview
    await page.getByTestId("workspace-file-chart.html").click();
    await page.waitForFunction(() => {
      const iframe = document.querySelector(
        '[data-testid="workspace-file-preview"] iframe[sandbox][srcdoc]',
      );
      return (
        iframe?.getAttribute("sandbox") === "allow-scripts" &&
        (iframe.getAttribute("srcdoc") ?? "").includes("面试漏斗图")
      );
    });

    // Native open action affordance
    const openResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/v1/desk/actions") && res.request().method() === "POST",
    );
    await page.getByTestId("file-open-native-btn").click();
    const openRes = await openResPromise;
    assert.equal(openRes.status(), 200, "native open dry-run must return 200");

    await snap(page, "03-workspace-preview-sidebar.png");
    await page.getByTestId("close-workspace-sidebar-btn").click();
    await page.getByTestId("workspace-sidebar").waitFor({ state: "detached" });

    return "previewed MD, CSV table, cache-busted Blob PNG, sandboxed HTML iframe & native open dry-run 200";
  });

  // Check 3: Dual-layer Memory Drawer, FTS5 CJK search, completion card pin/edit & delete
  await runCheck(
    3,
    "Dual-layer Memory Drawer, FTS5 CJK search, completion card pin/edit & delete",
    async () => {
      await selectTopic(page, "topic-interview");
      await page.getByTestId("toggle-memory-drawer-btn").click();
      await page.getByTestId("memory-drawer").waitFor({ state: "visible" });

      // Add global hard rule
      await page.getByTestId("memory-open-create-btn").click();
      await page.getByTestId("memory-create-kind").selectOption("rule");
      await page.getByTestId("memory-create-scope").selectOption("global");
      await page.getByTestId("memory-create-summary").fill("回答核心结论必须给证据链");
      await page.getByTestId("memory-create-detail").fill("严禁编造文件或基准数字。");
      await page.getByTestId("memory-create-submit").click();
      await page
        .getByTestId("memory-items-list")
        .getByText("回答核心结论必须给证据链")
        .waitFor({ state: "visible" });

      // Add topic hard rule with 2-char CJK term "简历"
      await page.getByTestId("memory-open-create-btn").click();
      await page.getByTestId("memory-create-kind").selectOption("rule");
      await page.getByTestId("memory-create-scope").selectOption("topic");
      await page.getByTestId("memory-create-summary").fill("简历项目必须量化 QPS");
      await page.getByTestId("memory-create-submit").click();
      await page
        .getByTestId("memory-items-list")
        .getByText("简历项目必须量化 QPS")
        .waitFor({ state: "visible" });

      // Assert readonly mirror files sync on disk (RULES.md & MEMORY.md)
      const globalRulesMd = await readFile(join(globalMemoryDir, "RULES.md"), "utf8");
      const globalMemoryMd = await readFile(join(globalMemoryDir, "MEMORY.md"), "utf8");
      const topicRulesMd = await readFile(
        join(interviewDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      const topicMemoryMd = await readFile(
        join(interviewDir, ".desk", "memory", "MEMORY.md"),
        "utf8",
      );
      assert(globalRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(globalRulesMd.includes("回答核心结论必须给证据链"));
      assert(globalMemoryMd.startsWith(READONLY_MIRROR_BANNER));
      assert(topicRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(topicRulesMd.includes("简历项目必须量化 QPS"));
      assert(topicMemoryMd.startsWith(READONLY_MIRROR_BANNER));
      await snap(page, "04-memory-drawer-rules.png");

      // FTS5 2-char CJK search filtering
      await page.getByTestId("memory-search-input").fill("简历");
      await page.waitForFunction(() => {
        const items = document.querySelectorAll('[data-testid^="memory-item-"]');
        return items.length === 1 && (items[0]?.textContent ?? "").includes("简历项目必须量化 QPS");
      });
      await page.getByTestId("memory-search-input").fill("");
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid^="memory-item-"]').length >= 2,
      );

      // Trigger Worker run that infers memory -> verify completion card + inline edit + pin-as-rule
      await page.getByTestId("desk-input").fill("请精修高并发项目经验");
      await page.getByTestId("desk-send-btn").click();

      const learnedStrip = page.locator('[data-testid^="timeline-learned-memories-"]').first();
      await learnedStrip.waitFor({ state: "visible", timeout: 20_000 });
      const stripText = (await learnedStrip.textContent()) ?? "";
      assert(stripText.includes("本轮记下了"), `expected 本轮记下了 in: ${stripText}`);
      assert(stripText.includes("STAR 法则重构高并发项目经历"));

      const inferredMemoryMd = await readFile(
        join(interviewDir, ".desk", "memory", "MEMORY.md"),
        "utf8",
      );
      assert(inferredMemoryMd.startsWith(READONLY_MIRROR_BANNER));
      assert(inferredMemoryMd.includes("STAR 法则重构高并发项目经历"));

      // Inline edit on completion card
      await learnedStrip.locator('[data-testid^="edit-memory-btn-"]').first().click();
      await learnedStrip
        .locator('[data-testid^="learned-edit-summary-"]')
        .first()
        .fill("STAR 法则量化 QPS 与 P99");
      await learnedStrip.locator('[data-testid^="learned-edit-save-"]').first().click();
      await learnedStrip
        .locator('[data-testid^="learned-memory-"]')
        .first()
        .getByText("STAR 法则量化 QPS 与 P99")
        .waitFor({ state: "visible" });

      // Pin as hard rule on completion card
      const pinBtn = learnedStrip.locator('[data-testid^="pin-memory-btn-"]').first();
      await pinBtn.click();
      await pinBtn.waitFor({ state: "detached" });

      const pinnedTopicRulesMd = await readFile(
        join(interviewDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      assert(pinnedTopicRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(pinnedTopicRulesMd.includes("STAR 法则量化 QPS 与 P99"));
      await snap(page, "05-learned-strip-pinned.png");

      // Delete memory item in MemoryDrawer & verify mirror file updates on disk
      const beforeCount = await page.locator('[data-testid^="memory-item-"]').count();
      const targetRow = page
        .locator('[data-testid^="memory-item-"]', { hasText: "简历项目必须量化 QPS" })
        .first();
      await targetRow.waitFor({ state: "visible" });
      const deleteResPromise = page.waitForResponse(
        (res) => res.url().includes("/api/v1/desk/memory") && res.request().method() === "POST",
      );
      await targetRow.locator('[data-testid^="drawer-delete-memory-"]').click();
      const deleteRes = await deleteResPromise;
      assert.equal(deleteRes.status(), 200, "memory delete must return 200");
      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll('[data-testid^="memory-item-"]').length === expected,
        beforeCount - 1,
      );

      const postDeleteTopicRulesMd = await readFile(
        join(interviewDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      assert(postDeleteTopicRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(
        !postDeleteTopicRulesMd.includes("简历项目必须量化 QPS"),
        "deleted rule must be removed from RULES.md mirror on disk",
      );
      assert(postDeleteTopicRulesMd.includes("STAR 法则量化 QPS 与 P99"));

      await page.getByTestId("memory-drawer-close").click();
      await page.getByTestId("memory-drawer").waitFor({ state: "detached" });

      return `rules/mirrors synced, 2-char CJK FTS5 filtered, learned memory edited & pinned, delete synced RULES.md (${beforeCount} -> ${beforeCount - 1})`;
    },
  );

  // Check 4: Schedule panel CRUD, dry-run/digest dedupe & reload persistence
  await runCheck(4, "Schedule panel CRUD, dry-run/digest dedupe & reload persistence", async () => {
    const baselineAttentionCount = await page.locator('[data-testid^="attention-item-"]').count();

    await page.getByTestId("open-schedules-btn").click();
    await page.getByTestId("schedule-panel-dialog").waitFor({ state: "visible" });
    await page.getByTestId("schedule-topic-select").selectOption("topic-daily");
    await page.getByTestId("schedule-kind-recurring").click();
    await page.getByTestId("schedule-cadence-select").selectOption("every:1h");
    await page.getByTestId("schedule-task-input").fill("巡检核心结论变化");
    await page.getByTestId("schedule-create-submit-btn").click();

    const row = page.locator('[data-testid^="schedule-item-"]').first();
    await row.waitFor({ state: "visible" });
    const attr = await row.getAttribute("data-testid");
    assert(attr, "expected schedule row data-testid");
    const createdScheduleId = attr.replace("schedule-item-", "");
    await snap(page, "06-schedules-panel-create.png");

    // 1st run: creates 1 new attention item
    const firstRunResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/v1/desk/schedules") && res.request().method() === "POST",
    );
    await page.getByTestId(`schedule-run-${createdScheduleId}`).click();
    const firstRunRes = await firstRunResPromise;
    assert.equal(firstRunRes.status(), 200);
    const firstRunBody = await firstRunRes.json();
    assert.equal(firstRunBody.executed, true, "1st schedule run must execute");
    assert.equal(firstRunBody.changed, true, "1st schedule run must detect initial digest change");
    assert.equal(firstRunBody.attentionCreated, true, "1st run must create 1 attention item");
    assert(firstRunBody.attentionItemId, "1st run must return created attentionItemId");

    const feedback = page.getByTestId(`schedule-feedback-${createdScheduleId}`);
    await feedback.waitFor({ state: "visible" });
    const firstFeedbackText = (await feedback.textContent()) ?? "";
    const expectedAfterFirst = baselineAttentionCount + 1;
    await page.waitForFunction(
      (expected) =>
        document.querySelectorAll('[data-testid^="attention-item-"]').length === expected,
      expectedAfterFirst,
    );
    assert.equal(
      await page.getByTestId(`attention-item-${firstRunBody.attentionItemId}`).count(),
      1,
      "1st run attention item must appear in AttentionRail",
    );
    assert.equal(
      (await page.getByTestId("secretary-attention-badge").textContent())?.trim(),
      String(expectedAfterFirst),
    );

    // 2nd run with same digest: 0 duplicate attention items
    const secondRunResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/v1/desk/schedules") && res.request().method() === "POST",
    );
    await page.getByTestId(`schedule-run-${createdScheduleId}`).click();
    const secondRunRes = await secondRunResPromise;
    assert.equal(secondRunRes.status(), 200);
    const secondRunBody = await secondRunRes.json();
    assert.equal(secondRunBody.executed, true, "2nd schedule run must execute");
    assert.equal(secondRunBody.changed, false, "repeat unchanged digest must report changed=false");
    assert.equal(
      secondRunBody.attentionCreated,
      false,
      "repeat unchanged digest must create 0 duplicate attention items",
    );
    assert.equal(
      secondRunBody.attentionItemId,
      undefined,
      "repeat unchanged digest must not return a new attentionItemId",
    );

    await page.waitForFunction(
      ({ sid, prevText }) => {
        const el = document.querySelector(`[data-testid="schedule-feedback-${sid}"]`);
        const cur = el?.textContent ?? "";
        return cur.length > 0 && cur !== prevText;
      },
      { sid: createdScheduleId, prevText: firstFeedbackText },
      { timeout: 5_000 },
    );
    assert.equal(
      await page.locator('[data-testid^="attention-item-"]').count(),
      expectedAfterFirst,
      "repeat run must add 0 duplicate attention items",
    );
    await snap(page, "07-schedule-run-dedupe.png");

    // Pause & resume schedule
    await page.getByTestId(`schedule-toggle-${createdScheduleId}`).click();
    await page.waitForFunction(
      (sid) =>
        document
          .querySelector(`[data-testid="schedule-item-${sid}"]`)
          ?.getAttribute("data-schedule-status") === "paused",
      createdScheduleId,
      { timeout: 5_000 },
    );

    await page.getByTestId(`schedule-toggle-${createdScheduleId}`).click();
    await page.waitForFunction(
      (sid) =>
        document
          .querySelector(`[data-testid="schedule-item-${sid}"]`)
          ?.getAttribute("data-schedule-status") === "active",
      createdScheduleId,
      { timeout: 5_000 },
    );
    assert.equal(await row.getAttribute("data-schedule-status"), "active");

    // Delete schedule & verify persistence after reload
    await page.getByTestId(`schedule-delete-${createdScheduleId}`).click();
    await page.getByTestId(`schedule-item-${createdScheduleId}`).waitFor({ state: "detached" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("open-schedules-btn").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("open-schedules-btn").click();
    await page.getByTestId("schedule-panel-dialog").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId(`schedule-item-${createdScheduleId}`).count(), 0);

    return `created ${createdScheduleId}, 1st run created 1 attention & 2nd deduped 0 duplicates, paused/resumed, deleted & persisted across reload`;
  });
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  if (fixture) await fixture.close();
  await rm(tempDir, { recursive: true, force: true });
}

console.log("\n=== E2E Journey 2: Workspace, Memory & Schedules Summary ===");
for (const item of results) {
  console.log(
    `${item.ok ? "PASS" : "FAIL"} [${item.id}/${TOTAL_CHECKS}] ${item.name} — ${item.detail}`,
  );
}
if (results.length !== TOTAL_CHECKS || results.some((r) => !r.ok)) {
  process.exitCode = 1;
}

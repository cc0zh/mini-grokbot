import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { createE2eContext, loginDeskPage } from "./verify/e2e-harness.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";
import { createDeskStreamActions } from "./verify/ui-actions.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { buildRequested, runCheck, snap, printSummary } = await createE2eContext({
  rootDir,
  totalChecks: 4,
  title: "E2E Journey 2: Workspace, Memory & Schedules Summary",
});

ensureDistBuilt({ rootDir, force: buildRequested });

const { createService } = await import("../dist/server/http/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/shared/agent-primitives.js");
const READONLY_MIRROR_BANNER =
  "<!-- 自动生成的只读镜像，请勿直接编辑，修改请使用工作台记忆抽屉 -->";

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-workspace-memory-"));
const dbPath = join(tempDir, "workspace-memory.sqlite");
const interviewDir = join(tempDir, "interview");
const dailyWorkDir = join(tempDir, "daily-work");
const globalMemoryDir = join(tempDir, "global-memory");
const pickedDir = join(tempDir, "picker");
const token = `e2e-ws-mem-${randomUUID().slice(0, 8)}`;

await mkdir(join(interviewDir, "jd"), { recursive: true });
await mkdir(join(interviewDir, "resume"), { recursive: true });
await mkdir(join(interviewDir, "projects"), { recursive: true });
await mkdir(dailyWorkDir, { recursive: true });
await mkdir(globalMemoryDir, { recursive: true });
await mkdir(pickedDir);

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
  const seedService = createService({
    dbPath,
    accessToken: token,
    env: {
      ...TEST_LIVE_ENV,
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    seedService.desk.store.transaction(() => {
      seedService.desk.store.ensureSecretarySession();
      seedService.desk.store.createTopic({
        id: "topic-interview",
        title: "面试准备",
        workspacePath: interviewDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "",
      });
      seedService.desk.store.createTopic({
        id: "topic-daily",
        title: "每日工作区",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "初始长期记忆。",
      });
    });
  } finally {
    seedService.close();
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
        await sseText(res, "已派发面试总结与经验核对任务。");
      } else if (userStr.includes("<desk-updates")) {
        await sseText(res, "任务已完成，已按硬规矩量化高并发项目指标。");
      } else {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "精修高并发项目表述",
              prompt: "检索项目记忆与硬规矩，梳理高并发限流项目量化指标。",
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
          name: "memory_search",
          arguments: {
            query: "QPS STAR",
          },
        },
      ]);
    } else {
      await sseText(res, "已按硬规矩完成高并发项目 QPS/P99 量化复盘。");
    }
  });

  running = await startChild(dbPath, token, {
    ...fixture.env,
    DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
    DESK_OPEN_DRY_RUN: "1",
    DESK_BROWSE_ROOTS: pickedDir,
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const deskUi = createDeskStreamActions(page);

  await loginDeskPage(page, `${running.origin}/`, token, { waitUntil: "domcontentloaded" });
  await page.getByTestId("desk-left-sidebar").waitFor({ state: "visible", timeout: 10_000 });

  // Check 1: Runtime badge, Topic creation, local folder picker & Topic CRUD (archive/restore)
  await runCheck(1, "Runtime badge, Topic creation, local folder picker & Topic CRUD", async () => {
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

    // Topic creation + FolderPickerModal (CommandPalette removed from sidebar)
    assert.equal(
      await page.getByTestId("open-command-palette-btn").count(),
      0,
      "command palette trigger must be removed from sidebar",
    );
    await page.getByTestId("new-topic-btn").click();
    await page.getByTestId("create-topic-dialog").waitFor({ state: "visible" });
    await page.getByTestId("create-topic-title-input").waitFor({ state: "visible" });

    await page.getByTestId("open-folder-picker-btn").click();
    await page.getByTestId("folder-picker-modal").waitFor({ state: "visible" });
    assert.equal(
      await page.locator('[role="dialog"]').count(),
      2,
      "nested FolderPickerModal must stack cleanly over CreateTopicDialog",
    );
    await page.waitForFunction(() => {
      const confirmBtn = document.querySelector('[data-testid="folder-picker-confirm-btn"]');
      return Boolean(confirmBtn && !confirmBtn.hasAttribute("disabled"));
    });
    await snap(page, "01-folder-picker-modal.png");

    await page.getByTestId("folder-picker-confirm-btn").click();
    await page.getByTestId("folder-picker-modal").waitFor({ state: "hidden" });
    const pickedPath = await page.getByTestId("create-topic-workspace-input").inputValue();
    assert.equal(pickedPath, pickedDir, "folder picker must stay inside the test workspace");

    await page.getByTestId("create-topic-memory-doc").fill("新建项目初始约束文档");
    await page.getByTestId("create-topic-title-input").fill("极简新建测试项目");
    await page.getByTestId("create-topic-submit-btn").click();
    await page.getByTestId("create-topic-dialog").waitFor({ state: "hidden" });
    await page
      .locator('[data-testid^="sidebar-topic-"]', { hasText: "极简新建测试项目" })
      .first()
      .waitFor({ state: "visible" });

    // Topic CRUD: rename, edit workspacePath, verify autoDispatch state, archive & restore + reload
    await page.getByTestId("topic-settings-btn-topic-daily").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="edit-topic-title-input"]')?.value ?? "") !== "",
    );
    await page.getByTestId("edit-topic-title-input").fill("重构后日常主题");
    await page.getByTestId("edit-topic-workspace-input").fill(dailyWorkDir);
    await page.getByTestId("topic-settings-save-btn").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
    await page
      .getByTestId("sidebar-topic-topic-daily")
      .getByText("重构后日常主题")
      .waitFor({ state: "visible" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page
      .getByTestId("topic-settings-btn-topic-daily")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("topic-settings-btn-topic-daily").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="edit-topic-title-input"]')?.value ?? "") !== "",
    );
    assert.equal(await page.getByTestId("edit-topic-title-input").inputValue(), "重构后日常主题");
    assert.equal(await page.getByTestId("edit-topic-workspace-input").inputValue(), dailyWorkDir);
    assert.equal(
      await page.getByTestId("edit-topic-auto-dispatch").getAttribute("aria-checked"),
      "false",
    );
    await snap(page, "02-topic-settings-and-badge.png");

    await page.getByTestId("topic-toggle-archive-btn").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
    await page.getByTestId("sidebar-topic-topic-daily").waitFor({ state: "detached" });

    await page.getByTestId("toggle-archived-topics-btn").click();
    await page.getByTestId("sidebar-topic-topic-daily").waitFor({ state: "visible" });
    await page.getByTestId("topic-settings-btn-topic-daily").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
    await page.getByTestId("topic-toggle-archive-btn").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
    await page.getByTestId("sidebar-topic-topic-daily").waitFor({ state: "visible" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page
      .getByTestId("sidebar-topic-topic-daily")
      .waitFor({ state: "visible", timeout: 10_000 });
    await page
      .locator('[data-testid^="sidebar-topic-"]', { hasText: "极简新建测试项目" })
      .first()
      .waitFor({ state: "visible" });

    return `runtime badge "${badgeText.replace(/\s+/g, " ").trim()}" secret-safe; create, folder picker, CRUD, archive/restore persisted across reload`;
  });

  // Check 2: Single Right Context Inspector file preview (MD/CSV/PNG/HTML/open)
  await runCheck(
    2,
    "Single Right Context Inspector file preview (MD/CSV/PNG/HTML/open)",
    async () => {
      await deskUi.selectTopic("topic-interview");
      await deskUi.openFilesInspector();
      assert.equal(
        await page.getByTestId("desk-right-inspector-pane").count(),
        1,
        "at most one right ContextInspector pane may exist globally",
      );

      // Markdown preview (Provenance subtab removed, rich preview preserved)
      await page.getByTestId("workspace-file-jd/backend-jd.md").click();
      await page.waitForFunction(() =>
        (
          document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? ""
        ).includes("高级 AI Agent 后端工程师"),
      );
      assert.equal(
        await page.getByTestId("file-explain-btn").count(),
        0,
        "legacy Provenance subtab button must be removed while rich previews stay intact",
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

      await snap(page, "03-workspace-preview-inspector.png");
      await deskUi.closeInspector();

      return "previewed MD, CSV table, cache-busted Blob PNG, sandboxed HTML iframe & native open dry-run 200 in single ContextInspector";
    },
  );

  // Check 3: ContextInspector Memory & Rules tab, Intl.Segmenter FTS5 CJK search, drawer edit/pin & delete/undo
  await runCheck(
    3,
    "ContextInspector Memory & Rules tab, FTS5 CJK search, drawer edit/pin & delete/undo",
    async () => {
      await deskUi.selectTopic("topic-interview");
      await deskUi.openMemoryInspector();
      assert.equal(
        await page.getByTestId("desk-right-inspector-pane").count(),
        1,
        "opening memory inspector must reuse the single right ContextInspector pane",
      );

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

      // Add topic experience in drawer -> verify MEMORY.md mirror sync
      await page.getByTestId("memory-open-create-btn").click();
      await page.getByTestId("memory-create-kind").selectOption("experience");
      await page.getByTestId("memory-create-scope").selectOption("topic");
      await page.getByTestId("memory-create-summary").fill("STAR 法则重构高并发项目经历");
      await page
        .getByTestId("memory-create-detail")
        .fill("先交待业务瓶颈，再给出 QPS/P99 量化结果。");
      await page.getByTestId("memory-create-submit").click();
      await page
        .getByTestId("memory-items-list")
        .getByText("STAR 法则重构高并发项目经历")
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
      assert(topicMemoryMd.includes("STAR 法则重构高并发项目经历"));
      await snap(page, "04-memory-inspector-rules.png");

      // FTS5 2-char CJK search filtering via Intl.Segmenter pre-tokenized index
      await page.getByTestId("memory-search-input").fill("简历");
      await page.waitForFunction(() => {
        const items = document.querySelectorAll('[data-testid^="memory-item-"]');
        return items.length === 1 && (items[0]?.textContent ?? "").includes("简历项目必须量化 QPS");
      });
      await page.getByTestId("memory-search-input").fill("");
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid^="memory-item-"]').length >= 3,
      );

      // Edit experience card directly in MemoryRulesPane & pin as hard rule
      const expCard = page
        .locator('[data-testid^="memory-item-"]', { hasText: "STAR 法则重构高并发项目经历" })
        .first();
      await expCard.waitFor({ state: "visible" });
      const expTestId = await expCard.getAttribute("data-testid");
      assert(expTestId, "expected experience memory card data-testid");
      const expMemoryId = expTestId.replace("memory-item-", "");
      await page.getByTestId(`drawer-edit-memory-${expMemoryId}`).click();
      const editSummaryInput = page.getByTestId(`memory-edit-summary-${expMemoryId}`);
      await editSummaryInput.waitFor({ state: "visible" });
      await editSummaryInput.fill("STAR 法则量化 QPS 与 P99");
      await page.getByTestId(`memory-edit-save-${expMemoryId}`).click();
      await editSummaryInput.waitFor({ state: "detached" });

      const updatedCard = page
        .locator('[data-testid^="memory-item-"]', { hasText: "STAR 法则量化 QPS 与 P99" })
        .first();
      await updatedCard.waitFor({ state: "visible" });

      const pinBtn = page.getByTestId(`drawer-pin-memory-${expMemoryId}`);
      await pinBtn.click();
      await pinBtn.waitFor({ state: "detached" });

      const pinnedTopicRulesMd = await readFile(
        join(interviewDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      assert(pinnedTopicRulesMd.startsWith(READONLY_MIRROR_BANNER));
      assert(pinnedTopicRulesMd.includes("STAR 法则量化 QPS 与 P99"));
      await snap(page, "05-memory-drawer-pinned.png");

      // Dispatch Worker turn that uses read-only memory_search (zero online memory_upsert)
      await deskUi.sendChatMessage("请精修高并发项目经验");
      await page
        .getByText("已按硬规矩量化高并发项目指标")
        .first()
        .waitFor({ state: "visible", timeout: 20_000 });

      // Delete memory item in MemoryRulesPane, verify RULES.md updates, then click undo-delete-memory-btn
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
      const undoBtn = page.getByTestId("undo-delete-memory-btn");
      await undoBtn.waitFor({ state: "visible" });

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

      // Undo delete restores the item and clears tombstone
      await undoBtn.click();
      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll('[data-testid^="memory-item-"]').length === expected,
        beforeCount,
      );
      const restoredTopicRulesMd = await readFile(
        join(interviewDir, ".desk", "memory", "RULES.md"),
        "utf8",
      );
      assert(restoredTopicRulesMd.includes("简历项目必须量化 QPS"));

      await deskUi.closeInspector();

      return `rules/mirrors synced, 2-char CJK FTS5 filtered, drawer experience edited & pinned, delete + undo synced RULES.md (${beforeCount} -> ${beforeCount - 1} -> ${beforeCount})`;
    },
  );

  // Check 4: Schedule panel CRUD, dry-run/digest dedupe & reload persistence
  await runCheck(4, "Schedule panel CRUD, dry-run/digest dedupe & reload persistence", async () => {
    const badgeLoc = page.getByTestId("nav-secretary-triage-count");
    const baselineTriageCount =
      (await badgeLoc.count()) > 0 ? Number((await badgeLoc.textContent())?.trim() ?? "0") : 0;

    await page.getByTestId("open-schedules-btn").click();
    await page.getByTestId("schedules-dialog").waitFor({ state: "visible" });
    await page.getByTestId("schedule-topic-select").selectOption("topic-daily");
    await page.getByTestId("schedule-kind-select").selectOption("recurring");
    await page.getByTestId("schedule-cron-input").fill("0 9 * * *");
    await page.getByTestId("schedule-prompt-input").fill("巡检核心结论变化");
    await page.getByTestId("schedule-create-btn").click();

    const row = page.locator('[data-testid^="schedule-item-"]').first();
    await row.waitFor({ state: "visible" });
    const attr = await row.getAttribute("data-testid");
    assert(attr, "expected schedule row data-testid");
    const createdScheduleId = attr.replace("schedule-item-", "");
    await snap(page, "06-schedules-panel-create.png");

    // 1st run: creates 1 new APPROVAL_DISPATCH triage attention item (since topic-daily has autoDispatch=false)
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
    const expectedAfterFirst = baselineTriageCount + 1;
    await page.waitForFunction(
      (expected) =>
        document
          .querySelector('[data-testid="nav-secretary-triage-count"]')
          ?.textContent?.trim() === String(expected),
      expectedAfterFirst,
    );
    assert.equal(
      await page.getByTestId(`decision-inbox-item-${firstRunBody.attentionItemId}`).count(),
      1,
      "1st run manual schedule dispatch item must appear in Secretary DecisionInbox",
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
    assert.equal(secondRunBody.attentionItemId, undefined);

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
      (await page.getByTestId("nav-secretary-triage-count").textContent())?.trim(),
      String(expectedAfterFirst),
      "repeat run must add 0 duplicate triage attention items",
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
    await page.getByTestId("schedules-dialog").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId(`schedule-item-${createdScheduleId}`).count(), 0);

    return `created ${createdScheduleId}, 1st run created 1 triage item & 2nd deduped 0 duplicates, paused/resumed, deleted & persisted across reload`;
  });
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  if (fixture) await fixture.close();
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

printSummary();

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";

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

async function runCheck(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail });
    console.log(`PASS [${id}/4] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/4] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

async function waitForSingleReader(page, expectedTitle) {
  await page.waitForFunction(
    (label) => {
      const els = document.querySelectorAll('[data-testid="fullwidth-page-reader"]');
      return els.length === 1 && els[0]?.getAttribute("aria-label") === `活页：${label}`;
    },
    expectedTitle,
    { timeout: 10_000 },
  );
  return page.getByTestId("fullwidth-page-reader");
}

runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { createTopicPageByUser } = await import("../dist/state/pages.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p8-"));
const dbPath = join(tempDir, "p8-desk.sqlite");
const token = `p8-token-${randomUUID().slice(0, 8)}`;

let hubPage;
let secretPageB;

{
  const seedDb = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-a",
        title: "深度活页研究区",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "同主题隔离上下文。",
      });
      store.createTopic({
        id: "topic-b",
        title: "财务隔离主题",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "跨主题不可引用。",
      });
    });

    const createdHub = createTopicPageByUser(seedDb, {
      topicId: "topic-a",
      kind: "hub",
      title: "产品规划总览",
      blocks: [
        "# 产品规划总览\n\n这里是总览活页的首段导语，用于验证页间引用跳转。",
        "- [ ] 关键核对项：拖拽重排后必须保留勾选与批注",
        "待编辑富文本段落，将被改写为 6 类富文本结构。",
      ],
    });
    assert.equal(createdHub.ok, true);
    hubPage = createdHub.page;

    const createdSecret = createTopicPageByUser(seedDb, {
      topicId: "topic-b",
      kind: "hub",
      title: "财务私密活页",
      blocks: ["# 财务私密活页", "仅财务主题可访问。"],
    });
    assert.equal(createdSecret.ok, true);
    secretPageB = createdSecret.page;
  } finally {
    seedDb.close();
  }
}

const [b0, b1, b2] = hubPage.blocks.map((b) => b.id);
let subPageId = "";

let running;
let browser;

try {
  running = await startChild(dbPath, token, TEST_LIVE_ENV);
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();

  await page.goto(`${running.origin}/`, { waitUntil: "domcontentloaded" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });

  await runCheck(1, "同主题子页树创建、重命名与 Hub 切换", async () => {
    await page.getByTestId(`nav-page-${hubPage.id}`).click();
    await waitForSingleReader(page, "产品规划总览");

    await page.getByTestId("create-subpage-topic-a").click();
    const subButton = page
      .getByTestId("topic-subpage-tree-topic-a")
      .locator('button[data-page-kind="subpage"]')
      .first();
    await subButton.waitFor({ state: "visible", timeout: 10_000 });
    const testId = await subButton.getAttribute("data-testid");
    assert(testId?.startsWith("nav-page-"), `unexpected subpage testId: ${testId}`);
    subPageId = testId.slice("nav-page-".length);

    await page.waitForFunction(
      () => {
        const els = document.querySelectorAll('[data-testid="fullwidth-page-reader"]');
        return els.length === 1 && els[0]?.getAttribute("aria-label") !== "活页：产品规划总览";
      },
      { timeout: 10_000 },
    );

    await page.getByTestId("rename-page-btn").click();
    await page.getByTestId("rename-page-input").fill("周报与里程碑子页");
    await page.getByTestId("confirm-rename-page-btn").click();
    await page
      .getByTestId(`nav-page-${subPageId}`)
      .getByText("周报与里程碑子页")
      .waitFor({ state: "visible" });
    await waitForSingleReader(page, "周报与里程碑子页");

    await page.getByTestId("promote-hub-btn").click();
    await page
      .locator(`[data-testid="nav-page-${subPageId}"][data-page-kind="hub"]`)
      .waitFor({ state: "visible" });
    await page
      .locator(`[data-testid="nav-page-${hubPage.id}"][data-page-kind="subpage"]`)
      .waitFor({ state: "visible" });

    await snap(page, "01-subpage-tree-and-hub.png");

    // Promote original hub back so subsequent checks start cleanly on its 3 blocks
    await page.getByTestId(`nav-page-${hubPage.id}`).click();
    await waitForSingleReader(page, "产品规划总览");
    await page.getByTestId("promote-hub-btn").waitFor({ state: "visible" });
    await page.getByTestId("promote-hub-btn").click();
    await page
      .locator(`[data-testid="nav-page-${hubPage.id}"][data-page-kind="hub"]`)
      .waitFor({ state: "visible" });

    return `subpage ${subPageId.slice(0, 8)} created, renamed, promoted to Hub & swapped cleanly`;
  });

  await runCheck(2, "TipTap 6 类富文本编辑与刷新无损往返", async () => {
    const activeReader = await waitForSingleReader(page, "产品规划总览");
    const blockEl = activeReader.locator(`[data-block-id="${b2}"]`);
    await blockEl.hover();
    await page.getByTestId(`edit-block-${b2}`).click();
    const editor = page.getByTestId(`block-edit-input-${b2}`);
    await editor.waitFor({ state: "visible" });
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");

    await page.getByTestId("fmt-h2").click();
    await page.keyboard.type("发布检查清单");
    await page.keyboard.press("Enter");

    await page.getByTestId("fmt-bold").click();
    await page.keyboard.type("重点加粗结论");
    await page.getByTestId("fmt-bold").click();
    await page.keyboard.type(" 执行命令 ");
    await page.getByTestId("fmt-code").click();
    await page.keyboard.type("pnpm run check");
    await page.getByTestId("fmt-code").click();
    await page.keyboard.press("Enter");

    await page.getByTestId("fmt-bullet").click();
    await page.keyboard.type("列表条目一");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");

    await page.getByTestId("fmt-quote").click();
    await page.keyboard.type("引用核心依据段落");

    await page.getByTestId(`save-block-edit-${b2}`).click();
    await editor.waitFor({ state: "hidden" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId(`nav-page-${hubPage.id}`).waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId(`nav-page-${hubPage.id}`).click();
    const reader = await waitForSingleReader(page, "产品规划总览");

    const renderedB2 = reader.locator(`[data-block-id="${b2}"]`);
    await renderedB2.locator("h2", { hasText: "发布检查清单" }).waitFor({ state: "visible" });
    await renderedB2.locator("strong", { hasText: "重点加粗结论" }).waitFor({ state: "visible" });
    await renderedB2.locator("code", { hasText: "pnpm run check" }).waitFor({ state: "visible" });
    await renderedB2.locator("ul li", { hasText: "列表条目一" }).waitFor({ state: "visible" });
    await renderedB2.locator("blockquote", { hasText: "引用核心依据段落" }).waitFor({
      state: "visible",
    });
    await reader.getByTestId(`block-checkbox-${b1}`).waitFor({ state: "visible" });

    await snap(page, "02-rich-text-six-types.png");
    return "H2, bold, inline code, bullet list, checklist checkbox, and blockquote rendered cleanly after reload";
  });

  await runCheck(3, "块级指针拖拽重排 + 勾选与批注按 blockId 100% 留存", async () => {
    const checkBox = page.getByTestId(`block-checkbox-${b1}`);
    await checkBox.click();
    await page.locator(`[data-testid="block-checkbox-${b1}"][aria-checked="true"]`).waitFor();

    const block1El = page.locator(`[data-block-id="${b1}"]`);
    await block1El.hover();
    await page.getByTestId(`open-annotate-${b1}`).click();
    await page.getByTestId(`annotation-input-${b1}`).fill("拖拽后此批注必须留在原区块");
    await page.getByTestId(`save-annotation-${b1}`).click();
    await block1El.getByText("拖拽后此批注必须留在原区块").waitFor({ state: "visible" });

    await block1El.hover();
    const dragHandle = page.getByTestId(`drag-block-${b1}`);
    await dragHandle.waitFor({ state: "visible" });
    const targetBlock = page.locator(`[data-block-id="${b2}"]`);
    const srcBox = await dragHandle.boundingBox();
    const dstBox = await targetBlock.boundingBox();
    assert(srcBox && dstBox, "missing bounding box for drag handles");

    const reorderResponsePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/v1/desk/pages/${hubPage.id}/blocks`) &&
        res.request().method() === "POST",
    );
    await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height / 2, { steps: 10 });
    await page.mouse.up();
    const reorderResp = await reorderResponsePromise;
    assert.equal(reorderResp.status(), 200);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId(`nav-page-${hubPage.id}`).waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId(`nav-page-${hubPage.id}`).click();
    await waitForSingleReader(page, "产品规划总览");

    const blockIdsAfter = await page
      .locator("[data-block-id]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-block-id")));
    assert.deepEqual(blockIdsAfter, [b0, b2, b1]);
    await page.locator(`[data-testid="block-checkbox-${b1}"][aria-checked="true"]`).waitFor();
    await page
      .locator(`[data-block-id="${b1}"]`)
      .getByText("拖拽后此批注必须留在原区块")
      .waitFor({ state: "visible" });

    await snap(page, "03-drag-reorder-retained.png");
    return `reordered [b0,b1,b2] -> [b0,b2,b1] cleanly with 100% checkState & annotation retained`;
  });

  await runCheck(4, "同主题页间引用插入与点击跳转（跨主题引用不暴露）", async () => {
    const block0El = page.locator(`[data-block-id="${b0}"]`);
    await block0El.hover();
    await page.getByTestId(`edit-block-${b0}`).click();
    const editor = page.getByTestId(`block-edit-input-${b0}`);
    await editor.waitFor({ state: "visible" });

    const refSelect = page.getByTestId("insert-page-ref-select");
    await refSelect.waitFor({ state: "visible" });
    const optionValues = await refSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((opt) => opt.getAttribute("value")));
    assert.equal(optionValues.includes(subPageId), true);
    assert.equal(optionValues.includes(secretPageB.id), false);

    await refSelect.selectOption(subPageId);
    await page.getByTestId(`save-block-edit-${b0}`).click();
    await editor.waitFor({ state: "hidden" });

    const refButton = page.getByTestId(`page-ref-${subPageId}`);
    await refButton.waitFor({ state: "visible" });
    await snap(page, "04-page-ref-jump.png");

    await refButton.click();
    await waitForSingleReader(page, "周报与里程碑子页");
    return `clicked inline page-ref -> navigated cleanly to "${subPageId.slice(0, 8)}"`;
  });

  if (results.some((r) => !r.ok)) {
    process.exitCode = 1;
  }
} finally {
  await browser?.close();
  if (running) await stopChild(running.child);
  await rm(tempDir, { recursive: true, force: true });
}

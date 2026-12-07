import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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

runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p6-"));
const dbPath = join(tempDir, "p6-desk.sqlite");
const token = `p6-token-${randomUUID().slice(0, 8)}`;

{
  const seedDb = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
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

let running;
let browser;

try {
  running = await startChild(dbPath, token, TEST_LIVE_ENV);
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

  await runCheck(1, "只读模型运行态徽标", async () => {
    const badgeText = (await page.getByTestId("runtime-model-badge").textContent()) ?? "";
    assert(
      /live/i.test(badgeText) && badgeText.includes(TEST_LIVE_ENV.OPENAI_MODEL),
      `expected LIVE & modelId in runtime badge, got: ${badgeText}`,
    );
    return `runtime badge displayed "${badgeText.replace(/\s+/g, " ").trim()}"`;
  });

  await runCheck(2, "主题改名、记忆编辑与归档/恢复持久化", async () => {
    await page.getByTestId("topic-settings-topic-daily").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
    await page.getByTestId("topic-settings-title-input").fill("重构后日常主题");
    await page.getByTestId("topic-settings-memory-input").fill("已更新记忆：\n- 保留真实勾选状态");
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
      await page.getByTestId("topic-settings-memory-input").inputValue(),
      "已更新记忆：\n- 保留真实勾选状态",
    );
    await snap(page, "01-topic-settings-and-badge.png");

    await page.getByTestId("topic-settings-archive-btn").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
    await page.getByTestId("topic-item-topic-daily").waitFor({ state: "detached" });

    await page.getByTestId("toggle-archived-topics-btn").click();
    await page.getByTestId("archived-topic-item-topic-daily").waitFor({ state: "visible" });
    await snap(page, "02-archived-topic.png");

    await page.getByTestId("unarchive-topic-topic-daily").click();
    await page.getByTestId("topic-item-topic-daily").waitFor({ state: "visible" });
    return "topic renamed, memory edited, reload-persisted, archived & unarchived cleanly";
  });

  await runCheck(3, "总览页保护与带实时勾选的 Markdown 导出", async () => {
    await page.getByTestId("create-subpage-topic-daily").click();
    await page.getByTestId("fullwidth-page-reader").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("delete-subpage-btn").count(), 0, "hub cannot be deleted");

    await page.getByTestId("create-subpage-topic-daily").click();
    await page.getByRole("region", { name: /总览/ }).waitFor({ state: "detached" });
    await page.getByTestId("delete-subpage-btn").waitFor({ state: "visible" });

    await page.getByTestId("add-block-btn").click();
    await page.getByTestId("new-block-input").fill("- [ ] 导出一份实时勾选清单");
    await page.getByTestId("confirm-new-block-btn").click();

    const checkBlock = page.locator("[data-block-id]").filter({
      hasText: "导出一份实时勾选清单",
    });
    await checkBlock.waitFor({ state: "visible" });
    const checkbox = checkBlock.getByRole("checkbox");
    await checkbox.click();
    await page.waitForFunction(
      () =>
        document.querySelector("[data-block-id] [role='checkbox'][aria-checked='true']") !== null,
      null,
      { timeout: 5_000 },
    );

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("export-page-md-btn").click(),
    ]);
    await page.getByTestId("export-page-md-done").waitFor({ state: "visible" });
    const dlPath = await download.path();
    assert(dlPath, "expected download path");
    const md = await readFile(dlPath, "utf8");
    assert(md.includes("- [x] 导出一份实时勾选清单"), `exported MD missing checked item: ${md}`);
    await snap(page, "03-subpage-export.png");
    return `exported ${download.suggestedFilename()} with live checked item`;
  });

  await runCheck(4, "子活页二次确认删除并持久化移除", async () => {
    const pagesBefore = await page
      .locator('[data-testid="topic-item-topic-daily"] [data-testid^="nav-page-"]')
      .count();
    await page.getByTestId("delete-subpage-btn").click();
    await page.getByTestId("confirm-delete-subpage-btn").waitFor({ state: "visible" });
    await snap(page, "04-subpage-delete-confirm.png");
    await page.getByTestId("confirm-delete-subpage-btn").click();
    await page.getByTestId("fullwidth-page-reader").waitFor({ state: "detached" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });
    const pagesAfter = await page
      .locator('[data-testid="topic-item-topic-daily"] [data-testid^="nav-page-"]')
      .count();
    assert.equal(pagesAfter, pagesBefore - 1);
    return `subpage deleted (${pagesBefore} -> ${pagesAfter} pages after reload)`;
  });
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  await rm(tempDir, { recursive: true, force: true });
}

console.log("\n=== P6 日常刚需闭环体检单 ===");
for (const item of results) {
  console.log(`${item.ok ? "🟢" : "🔴"} [${item.id}/4] ${item.name} — ${item.detail}`);
}
if (results.length !== 4 || results.some((r) => !r.ok)) {
  process.exitCode = 1;
}

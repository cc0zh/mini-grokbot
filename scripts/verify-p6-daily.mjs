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
    console.log(`PASS [${id}/3] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/3] ${name}: ${message}`);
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

  await runCheck(2, "主题改名、路径/阶段/资料编辑与归档/恢复持久化", async () => {
    const workspaceDir = join(tempDir, "daily-work");
    await mkdir(workspaceDir, { recursive: true });

    await page.getByTestId("topic-settings-topic-daily").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "visible" });
    await page.getByTestId("topic-settings-title-input").fill("重构后日常主题");
    await page.getByTestId("topic-settings-workspace-input").fill(workspaceDir);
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
      workspaceDir,
    );
    assert.equal(
      await page.getByTestId("topic-settings-stages-input").inputValue(),
      "调研, 初稿, 复核, 归档",
    );
    await page.getByTestId("topic-settings-open-memory-btn").waitFor({ state: "visible" });
    await snap(page, "01-topic-settings-and-badge.png");

    await page.getByTestId("topic-settings-archive-btn").click();
    await page.getByTestId("topic-settings-dialog").waitFor({ state: "hidden" });
    await page.getByTestId("topic-item-topic-daily").waitFor({ state: "detached" });

    await page.getByTestId("toggle-archived-topics-btn").click();
    await page.getByTestId("archived-topic-item-topic-daily").waitFor({ state: "visible" });
    await snap(page, "02-archived-topic.png");

    await page.getByTestId("unarchive-topic-topic-daily").click();
    await page.getByTestId("topic-item-topic-daily").waitFor({ state: "visible" });
    return "topic renamed, workspacePath/stages/memory edited, reload-persisted, archived & unarchived cleanly";
  });

  await runCheck(3, "新建项目渐进式交互、本地文件夹浏览选择与零配置默认阶段", async () => {
    await page.getByTestId("create-topic-btn").click();
    await page.getByTestId("new-topic-title-input").waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const dialog = document.querySelector('[aria-label="新建项目"]');
      const form = dialog?.querySelector("form");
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
    await snap(page, "03-create-topic-minimal.png");

    await page.getByTestId("new-topic-browse-btn").click();
    await page.getByTestId("folder-picker-modal").waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const modal = document.querySelector('[data-testid="folder-picker-modal"]');
      const sheet = modal?.querySelector(".apple-vibrancy-sheet");
      const btn = document.querySelector('[data-testid="folder-picker-confirm-btn"]');
      return (
        Boolean(modal && sheet && btn) &&
        getComputedStyle(modal).opacity === "1" &&
        getComputedStyle(sheet).opacity === "1" &&
        !btn.hasAttribute("disabled")
      );
    });
    await snap(page, "04-folder-picker-modal.png");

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
    await snap(page, "05-create-topic-advanced.png");

    await page.getByTestId("new-topic-title-input").fill("极简新建测试项目");
    await page.getByTestId("confirm-create-topic-btn").click();
    await page.getByTestId("new-topic-title-input").waitFor({ state: "hidden" });
    await page
      .getByTestId("desk-sidebar")
      .getByText("极简新建测试项目")
      .waitFor({ state: "visible" });
    return "minimal dialog, local folder picker, empty AI-inferred stages & topic creation verified";
  });
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  await rm(tempDir, { recursive: true, force: true });
}

console.log("\n=== P6 日常刚需闭环体检单 ===");
for (const item of results) {
  console.log(`${item.ok ? "🟢" : "🔴"} [${item.id}/3] ${item.name} — ${item.detail}`);
}
if (results.length !== 3 || results.some((r) => !r.ok)) {
  process.exitCode = 1;
}

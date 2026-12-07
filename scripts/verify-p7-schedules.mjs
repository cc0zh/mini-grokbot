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

runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p7-"));
const dbPath = join(tempDir, "p7-desk.sqlite");
const token = `p7-token-${randomUUID().slice(0, 8)}`;

{
  const seedDb = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-watch",
        title: "AI 竞品追踪",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "跟踪核心模型发布与定价变化。",
      });
    });
  } finally {
    seedDb.close();
  }
}

let running;
let browser;
let createdScheduleId = "";

try {
  running = await startChild(dbPath, token, TEST_LIVE_ENV);
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  await page.goto(`${running.origin}/`, { waitUntil: "domcontentloaded" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("open-schedules-btn").waitFor({ state: "visible", timeout: 10_000 });

  await runCheck(1, "打开定时巡检面板并新建周期任务", async () => {
    await page.getByTestId("open-schedules-btn").click();
    await page.getByTestId("schedule-panel-dialog").waitFor({ state: "visible" });
    await page.getByTestId("schedule-topic-select").selectOption("topic-watch");
    await page.getByTestId("schedule-kind-recurring").click();
    await page.getByTestId("schedule-cadence-select").selectOption("every:1h");
    await page.getByTestId("schedule-task-input").fill("巡检核心结论变化");
    await page.getByTestId("schedule-create-submit-btn").click();

    const row = page.locator('[data-testid^="schedule-item-"]').first();
    await row.waitFor({ state: "visible" });
    const attr = await row.getAttribute("data-testid");
    assert(attr, "expected schedule row testid");
    createdScheduleId = attr.replace("schedule-item-", "");
    await snap(page, "01-schedules-panel-create.png");
    return `created recurring schedule ${createdScheduleId}`;
  });

  await runCheck(2, "试跑触发提醒与同指纹零打扰降噪", async () => {
    await page.getByTestId(`schedule-run-${createdScheduleId}`).click();
    const feedback = page.getByTestId(`schedule-feedback-${createdScheduleId}`);
    await feedback.waitFor({ state: "visible" });
    const firstText = (await feedback.textContent()) ?? "";
    assert(firstText.includes("检测到变化"), `expected change alert on 1st run, got: ${firstText}`);

    await page.getByTestId(`schedule-run-${createdScheduleId}`).click();
    await page.waitForFunction(
      (sid) => {
        const el = document.querySelector(`[data-testid="schedule-feedback-${sid}"]`);
        return Boolean(el?.textContent?.includes("内容无变化"));
      },
      createdScheduleId,
      { timeout: 5_000 },
    );
    await snap(page, "02-schedule-run-and-dedupe.png");
    return "1st run created attention; repeat unchanged run showed 0-noise dedupe";
  });

  await runCheck(3, "暂停与恢复巡检任务", async () => {
    const row = page.getByTestId(`schedule-item-${createdScheduleId}`);
    await page.getByTestId(`schedule-toggle-${createdScheduleId}`).click();
    await page.waitForFunction(
      (sid) =>
        document
          .querySelector(`[data-testid="schedule-item-${sid}"]`)
          ?.getAttribute("data-schedule-status") === "paused",
      createdScheduleId,
      { timeout: 5_000 },
    );
    await snap(page, "03-schedule-pause-resume.png");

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
    return "paused and resumed schedule cleanly";
  });

  await runCheck(4, "删除巡检任务并重载持久化", async () => {
    await page.getByTestId(`schedule-delete-${createdScheduleId}`).click();
    await page.getByTestId(`schedule-item-${createdScheduleId}`).waitFor({ state: "detached" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("open-schedules-btn").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("open-schedules-btn").click();
    await page.getByTestId("schedule-panel-dialog").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId(`schedule-item-${createdScheduleId}`).count(), 0);
    return "deleted schedule persisted gone across reload";
  });
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  await rm(tempDir, { recursive: true, force: true });
}

console.log("\n=== P7 后台定时巡检闭环体检单 ===");
for (const item of results) {
  console.log(`${item.ok ? "🟢" : "🔴"} [${item.id}/4] ${item.name} — ${item.detail}`);
}
if (results.length !== 4 || results.some((r) => !r.ok)) {
  process.exitCode = 1;
}

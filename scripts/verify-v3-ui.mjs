import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { chromium } from "playwright-core";
import { DeterministicStageAdapter } from "../dist/runtime/kernel-runtime.js";
import { createV3Service } from "../dist/transport/server.js";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { values: cli } = parseArgs({ options: { screenshots: { type: "string" } } });
const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

const token = `v3-ci-${randomUUID().slice(0, 8)}`;
const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v3-ui-"));
const wsDir = join(tempDir, "interview");
await mkdir(join(wsDir, "jd"), { recursive: true });
await mkdir(join(wsDir, "resume"), { recursive: true });
await writeFile(join(wsDir, "jd", "字节后端.md"), "- 高并发网关\n- P99 延迟优化\n", "utf8");
await writeFile(join(wsDir, "resume", "base_resume.md"), "# 基线简历\n", "utf8");
await writeFile(join(wsDir, "tracker.csv"), "company,role,status,resume_file,jd_file\n", "utf8");

const svc = createV3Service({
  dbPath: join(tempDir, "v3-ui.sqlite"),
  accessToken: token,
  adapter: new DeterministicStageAdapter(),
});
const proj = svc.store.upsertProject("interview", wsDir, ["求职", "字节"]);

const server = serve({ fetch: svc.app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise((r) => server.once("listening", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  executablePath: resolveChromiumExecutable(),
  headless: true,
});

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });

  const box = page.locator("textarea").first();
  await box.fill("字节后端全套");
  await box.press("Enter");
  await page.getByTestId("blind-review-card").waitFor({ state: "visible", timeout: 15_000 });
  await delay(200);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "01-v3-blind-review.png") });
  }

  await page.locator('[data-testid="blind-review-card"] button').first().click();
  await delay(200);
  await page.locator('input[placeholder*="反悔原因"]').fill("禁止赋能");
  await page.locator('button:has-text("原子 Rewind + 编译定律")').click();
  await delay(300);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "02-v3-rewind-and-law.png") });
  }

  assert.ok(svc.kernel.laws.listActiveLaws(proj.id).length >= 1);
  console.log("PASS v3-ui E2E + atomic rewind + law compile");
} finally {
  await browser.close();
  server.close();
  svc.close();
  await rm(tempDir, { recursive: true, force: true });
}

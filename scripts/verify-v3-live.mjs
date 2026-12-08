import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createV3Service } from "../dist/transport/server.js";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { values: cli } = parseArgs({ options: { screenshots: { type: "string" } } });
const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

async function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  const buf = await readFile(filePath);
  const out = {};
  for (const rawLine of buf.toString("utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const dotEnv = await loadEnvFile(join(rootDir, ".env"));
const liveEnv = { ...process.env, ...dotEnv };
for (const k of ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"]) {
  if (!liveEnv[k]?.trim()) throw new Error(`Missing env var: ${k}`);
}

const token = `v3-live-${randomUUID().slice(0, 8)}`;
const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v3-live-"));
const dbPath = join(tempDir, "v3-live.sqlite");
const wsDir = join(tempDir, "interview");

await mkdir(join(wsDir, "jd"), { recursive: true });
await mkdir(join(wsDir, "resume"), { recursive: true });
await writeFile(
  join(wsDir, "jd", "字节后端.md"),
  "# 字节跳动后端架构师 JD\n- 高并发网关与分布式存储\n- 亿级流量 P99 延迟优化\n",
  "utf8",
);
await writeFile(
  join(wsDir, "resume", "base_resume.md"),
  "# 个人基线简历\n- 主导核心网关重构，峰值 QPS 提升 3.2x，P99 延迟从 180ms 降至 42ms。\n",
  "utf8",
);
await writeFile(join(wsDir, "tracker.csv"), "company,role,status,resume_file,jd_file\n", "utf8");

const { serve } = await import("@hono/node-server");
const svc = createV3Service({ dbPath, accessToken: token, env: liveEnv });
const proj = svc.store.upsertProject("interview", wsDir, ["求职", "字节", "面试"]);
svc.kernel.laws.compileFromReason(proj.id, "禁止赋能，必须包含[证据:");

const server = serve({ fetch: svc.app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise((r) => server.once("listening", r));
const addr = server.address();
const origin = `http://127.0.0.1:${addr.port}`;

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

  // Send <10-char ambiguous command in real UI powered by live deepseek-flash
  const box = page.locator("textarea").first();
  await box.fill("字节后端全套");
  await box.press("Enter");

  await page.getByTestId("blind-review-card").waitFor({ state: "visible", timeout: 90_000 });
  await delay(400);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "01-v3-live-blind-review-card.png") });
  }

  // Click first changed file for 1-hop Explain lineage
  await page.locator('[data-testid="blind-review-card"] button').first().click();
  await delay(400);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "02-v3-live-1hop-explain.png") });
  }

  // Regret -> Atomic Rewind + Auto-Compile Physical Law
  await page.locator('input[placeholder*="反悔原因"]').fill("禁止使用抓手");
  await page.locator('button:has-text("原子 Rewind + 编译定律")').click();
  await delay(500);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "03-v3-live-atomic-rewind-law.png") });
  }

  const laws = svc.kernel.laws.listActiveLaws(proj.id);
  console.log(
    JSON.stringify(
      {
        PASS: true,
        model: liveEnv.OPENAI_MODEL,
        activeLawsCount: laws.length,
        latestCheckpointKind: svc.store.latestCheckpoint(proj.id)?.kind,
      },
      null,
      2,
    ),
  );
  assert.ok(laws.length >= 3);
} finally {
  await browser.close();
  server.close();
  svc.close();
  await rm(tempDir, { recursive: true, force: true });
}

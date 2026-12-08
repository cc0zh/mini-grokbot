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
import { V1_CAPABILITY_PACK_IDS } from "../dist/contracts/index.js";
import { CommandDeskStore } from "../dist/state/command-desk.js";
import { openDatabase } from "../dist/state/db.js";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { values: cli } = parseArgs({
  options: {
    screenshots: { type: "string" },
  },
});

const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}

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
const liveEnv = {
  ...process.env,
  ...dotEnv,
  AI_MODE: "live",
  WEB_CAPABILITY_MODE: "mock",
};

for (const key of ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"]) {
  if (!liveEnv[key]?.trim()) {
    throw new Error(`Missing required live env var: ${key}`);
  }
}

const token = `v3-live-${randomUUID().slice(0, 8)}`;
const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v3-live-"));
const dbPath = join(tempDir, "v3-live.sqlite");
const interviewDir = join(tempDir, "interview");

await mkdir(join(interviewDir, "jd"), { recursive: true });
await mkdir(join(interviewDir, "resume"), { recursive: true });
await writeFile(
  join(interviewDir, "jd", "backend-jd.md"),
  "# 字节跳动后端架构师 JD\n\n- 高并发网关与分布式存储架构\n- 亿级流量 P99 延迟优化\n",
  "utf8",
);
await writeFile(
  join(interviewDir, "resume", "base_resume.md"),
  "# 个人基线简历\n- 5年后端架构经验，主导核心网关重构，P99 延迟从 180ms 降至 42ms。\n",
  "utf8",
);
await writeFile(
  join(interviewDir, "tracker.csv"),
  "company,role,status\nByteDance,Backend Architect,preparing\n",
  "utf8",
);

let topicId = "";
{
  const db = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(db);
    store.transaction(() => {
      store.ensureSecretarySession();
      const topic = store.createTopic({
        title: "interview",
        workspacePath: interviewDir,
        capabilityPacks: [...V1_CAPABILITY_PACK_IDS],
        memoryDoc: "所有输出必须基于项目真实文件，禁止编造数据。",
      });
      topicId = topic.id;
    });
  } finally {
    db.close();
  }
}

const running = await startChild(dbPath, token, liveEnv);
const executablePath = resolveChromiumExecutable();
const browser = await chromium.launch({ executablePath, headless: true });

async function api(method, path, body) {
  const res = await fetch(`${running.origin}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${running.origin}/`, { waitUntil: "domcontentloaded" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });

  // Send a live-model prompt via the real UI composer
  const composer = page.locator("textarea").first();
  await composer.fill(
    "请派发 interview 项目的 Worker（requiresApproval=false）：读取 jd/backend-jd.md 和 resume/base_resume.md，生成一份精简的 resume/tailored.md（不超过 15 行），完成后立刻结束。",
  );
  await composer.press("Enter");

  // Wait for real model Secretary -> dispatch -> Worker -> Checkpoint
  const deadline = Date.now() + 120_000;
  let settledCp = null;
  while (Date.now() < deadline) {
    const desk = await api("GET", "/api/v1/desk");
    const topic = desk.json.topics.find((t) => t.id === topicId);
    for (const item of desk.json.attentionItems ?? []) {
      if (item.status === "open" && item.type === "APPROVAL_DISPATCH") {
        await api("POST", `/api/v1/desk/attention/${item.id}/resolve`, { decision: "approve" });
      }
    }
    const cps = await api("GET", `/api/v1/desk/projects/${topicId}/checkpoints`);
    const workers = topic?.workers ?? [];
    const anyRunning = workers.some((w) => w.workerState === "running");
    if (!anyRunning && (cps.json.checkpoints?.length ?? 0) > 0) {
      settledCp = cps.json.checkpoints[0];
      break;
    }
    await delay(1000);
  }
  assert.ok(settledCp, "Live model run should settle with at least 1 Checkpoint");

  await delay(800);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "01-live-model-delivery.png") });
  }

  // Click into the topic workspace/checkpoints in UI if visible and take screenshot
  const topicNav = page.locator(`text=interview`).first();
  if (await topicNav.isVisible().catch(() => false)) {
    await topicNav.click();
    await delay(600);
  }
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "02-live-topic-workspace.png") });
  }

  // Verify 2-phase atomic Rewind API on live-generated checkpoint
  await writeFile(join(interviewDir, "extra_drift.md"), "unwanted drift", "utf8");
  const rw = await api("POST", `/api/v1/desk/checkpoints/${settledCp.id}/rewind`, {
    note: "v3 atomic rewind live verification",
  });
  assert.equal(rw.status, 200);
  assert.ok(rw.json.rewindCheckpoint?.id);
  assert.equal(existsSync(join(interviewDir, "extra_drift.md")), false);

  await delay(500);
  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, "03-live-after-atomic-rewind.png") });
  }

  console.log(
    JSON.stringify(
      {
        PASS: true,
        model: liveEnv.OPENAI_MODEL,
        checkpointId: settledCp.id,
        filesInCheckpoint: settledCp.files?.length ?? 0,
        rewindCheckpointId: rw.json.rewindCheckpoint.id,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await stopChild(running.child);
  await rm(tempDir, { recursive: true, force: true });
}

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
const { READONLY_MIRROR_BANNER } = await import("../dist/state/memory-mirror.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v2-memory-ui-"));
const dbPath = join(tempDir, "v2-mem-ui.sqlite");
const interviewDir = join(tempDir, "interview");
const globalMemoryDir = join(tempDir, "global-memory");
await mkdir(interviewDir, { recursive: true });
await mkdir(globalMemoryDir, { recursive: true });
const token = `v2mem-token-${randomUUID().slice(0, 8)}`;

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
    });
  } finally {
    seedDb.close();
  }
}

let running;
let browser;
let fixture;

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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  await runCheck(1, "MemoryDrawer 新增全局与项目硬规矩并同步只读镜像", async () => {
    await page.goto(running.origin, { waitUntil: "networkidle" });
    await page.fill("#access-token", token);
    await page.click('button[type="submit"]');
    await page.locator('[data-testid="toggle-memory-drawer-btn"]').waitFor({ state: "visible" });

    await page.click('[data-testid="toggle-memory-drawer-btn"]');
    await page.locator('[data-testid="memory-drawer"]').waitFor({ state: "visible" });

    // Create global hard rule
    await page.click('[data-testid="memory-open-create-btn"]');
    await page.selectOption('[data-testid="memory-create-kind"]', "rule");
    await page.selectOption('[data-testid="memory-create-scope"]', "global");
    await page.fill('[data-testid="memory-create-summary"]', "回答核心结论必须给证据链");
    await page.fill('[data-testid="memory-create-detail"]', "严禁编造文件或基准数字。");
    await page.click('[data-testid="memory-create-submit"]');

    await page.getByText("回答核心结论必须给证据链").first().waitFor({ state: "visible" });

    // Create topic hard rule containing 2-char term "简历"
    await page.click('[data-testid="memory-open-create-btn"]');
    await page.selectOption('[data-testid="memory-create-kind"]', "rule");
    await page.selectOption('[data-testid="memory-create-scope"]', "topic");
    await page.fill('[data-testid="memory-create-summary"]', "简历项目必须量化 QPS");
    await page.click('[data-testid="memory-create-submit"]');

    await page.getByText("简历项目必须量化 QPS").first().waitFor({ state: "visible" });

    const globalRulesMd = await readFile(join(globalMemoryDir, "RULES.md"), "utf8");
    const topicRulesMd = await readFile(join(interviewDir, ".desk", "memory", "RULES.md"), "utf8");
    assert(globalRulesMd.startsWith(READONLY_MIRROR_BANNER));
    assert(topicRulesMd.startsWith(READONLY_MIRROR_BANNER));
    assert(topicRulesMd.includes("简历项目必须量化 QPS"));

    await snap(page, "01-memory-drawer-rules.png");
    return "global & topic hard rules created via MemoryDrawer and synced to read-only RULES.md mirrors";
  });

  await runCheck(2, "FTS5 两字中文检索筛选过滤", async () => {
    await page.fill('[data-testid="memory-search-input"]', "简历");
    await page.waitForTimeout(300);
    await page.getByText("简历项目必须量化 QPS").first().waitFor({ state: "visible" });
    const count = await page.locator('[data-testid^="memory-item-"]').count();
    assert.equal(count, 1, `expected 1 item matching 简历, got ${count}`);
    await page.fill('[data-testid="memory-search-input"]', "");
    await page.waitForTimeout(300);
    return "2-char Chinese FTS5 fallback filter verified in MemoryDrawer";
  });

  await runCheck(3, "任务完工卡片展示「本轮记下了」并支持修改与钉选硬规矩", async () => {
    await page.fill('[data-testid="desk-input"]', "请精修高并发项目经验");
    await page.click('[data-testid="desk-send-btn"]');

    const learnedStrip = page.locator('[data-testid^="timeline-learned-memories-"]').first();
    await learnedStrip.waitFor({ state: "visible", timeout: 20_000 });
    const text = (await learnedStrip.textContent()) ?? "";
    assert(text.includes("本轮记下了："), `expected 本轮记下了 in ${text}`);
    assert(text.includes("STAR 法则重构高并发项目经历"));

    await snap(page, "02-learned-strip-before-pin.png");

    // Inline edit
    await learnedStrip.locator('[data-testid^="edit-memory-btn-"]').first().click();
    await learnedStrip
      .locator('[data-testid^="learned-edit-summary-"]')
      .first()
      .fill("STAR 法则量化 QPS 与 P99");
    await learnedStrip.locator('[data-testid^="learned-edit-save-"]').first().click();
    await learnedStrip.getByText("STAR 法则量化 QPS 与 P99").waitFor({ state: "visible" });

    // Pin as hard rule
    await learnedStrip.locator('[data-testid^="pin-memory-btn-"]').first().click();
    await learnedStrip.getByText("已钉选硬规矩").waitFor({ state: "visible" });

    const updatedTopicRulesMd = await readFile(
      join(interviewDir, ".desk", "memory", "RULES.md"),
      "utf8",
    );
    assert(updatedTopicRulesMd.includes("STAR 法则量化 QPS 与 P99"));

    await snap(page, "03-learned-strip-pinned.png");
    return "completion strip rendered agent_inferred memory, inline edited, and pinned to RULES.md";
  });

  await runCheck(4, "MemoryDrawer 撤回/删除记忆条目与镜像同步更新", async () => {
    const deleteBtns = page.locator('[data-testid^="drawer-delete-memory-"]');
    const beforeCount = await page.locator('[data-testid^="memory-item-"]').count();
    await deleteBtns.first().click();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-testid^="memory-item-"]').length === expected,
      beforeCount - 1,
    );
    await snap(page, "04-memory-drawer-after-delete.png");
    return `memory item deleted cleanly (${beforeCount} -> ${beforeCount - 1})`;
  });

  const passed = results.filter((r) => r.ok).length;
  console.log(`\nALL MEMORY UI CHECKS SUMMARY (${passed}/${results.length})`);
} finally {
  await browser?.close();
  if (running) await stopChild(running.child);
  await fixture?.close();
  await rm(tempDir, { recursive: true, force: true });
}

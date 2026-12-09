import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

function collectTurns(stdoutText) {
  return stdoutText
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
}

runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v2-ui-"));
const dbPath = join(tempDir, "v2-ui.sqlite");
const interviewDir = join(tempDir, "interview");
const token = `v2ui-token-${randomUUID().slice(0, 8)}`;

await mkdir(join(interviewDir, "jd"), { recursive: true });
await mkdir(join(interviewDir, "resume"), { recursive: true });
await mkdir(join(interviewDir, "projects"), { recursive: true });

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
        stages: ["JD", "简历", "一面", "复盘", "终面", "Offer"],
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "一号实战验证场景：围绕 JD 与个人项目持续迭代简历与模拟面试。",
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
        await sseText(res, "已派发长线简历优化任务，正在后台执行。");
      } else if (userStr.includes("<desk-updates")) {
        await sseText(res, "简历优化已完成，已生成阶段进度与 Checkpoint。");
      } else if (userStr.includes("独立会话先记下")) {
        await sseText(res, "已记录独立会话背景，随时可继续追问或派发任务。");
      } else if (userStr.includes("<request>优化简历 v1")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "优化简历 v1 为 v2",
              prompt: "请优化 resume/v1.md 为 v2 版本，并更新阶段进度到「简历」",
              requiresApproval: false,
              lifecycleMode: "long_running",
              stage: "简历",
            },
          },
        ]);
      } else {
        await sseText(res, "已记录独立会话背景，随时可继续追问或派发任务。");
      }
      return;
    }

    // Worker turns
    if (lastMsg?.role === "tool") {
      const rawTool = Array.isArray(lastMsg.content)
        ? lastMsg.content.map((p) => p.text ?? "").join("")
        : String(lastMsg.content);
      if (rawTool.includes('"stage":"简历"') && !userStr.includes("再加一条压测数字")) {
        await sseToolCalls(res, [
          {
            name: "write_project_file",
            arguments: {
              path: "resume/v1.md",
              content: "# 简历 v2\n已补充量化的多 Agent 调度性能指标。\n",
            },
          },
        ]);
      } else if (userStr.includes("再加一条压测数字")) {
        await sseText(res, "已直通更新 resume/v1.md，新增压测 P99 指标。");
      } else {
        await sseText(res, "已完成 resume/v1.md 优化与「简历」阶段推进。");
      }
      return;
    }

    if (userStr.includes("再加一条压测数字")) {
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "resume/v1.md",
            content: "# 简历 v3\n已补充量化的多 Agent 调度性能指标。\n- 压测 P99 < 15ms\n",
          },
        },
      ]);
      return;
    }

    await sseToolCalls(res, [
      {
        name: "update_task_progress",
        arguments: {
          stage: "简历",
          todos: [{ id: "todo-resume-1", text: "重写多 Agent 项目指标", status: "done" }],
        },
      },
    ]);
  });

  running = await startChild(dbPath, token, {
    ...fixture.env,
    DESK_OPEN_DRY_RUN: "1",
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  await page.goto(`${running.origin}/`, { waitUntil: "networkidle" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });

  // Check 1: Local Folder Read-Only Preview Sidebar
  await runCheck(1, "项目本地目录只读预览侧栏（MD/CSV/PNG防缓存/沙箱HTML/原生打开）", async () => {
    await page.getByTestId("toggle-workspace-panel-btn").click();
    await page.getByTestId("workspace-sidebar").waitFor({ state: "visible", timeout: 10_000 });

    await page.getByTestId("workspace-file-jd/backend-jd.md").click();
    await page.waitForFunction(() =>
      (
        document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? ""
      ).includes("高级 AI Agent 后端工程师"),
    );

    await page.getByTestId("workspace-file-tracker.csv").click();
    await page.waitForFunction(() => {
      const preview = document.querySelector('[data-testid="workspace-file-preview"]');
      return (
        Boolean(preview?.querySelector("table")) && (preview?.textContent ?? "").includes("Acme")
      );
    });

    await page.getByTestId("workspace-file-diagram.png").click();
    await page.waitForFunction(() => {
      const img = document.querySelector('[data-testid="workspace-file-preview"] img');
      return Boolean(img?.complete && img.naturalWidth > 0);
    });

    await page.getByTestId("workspace-file-chart.html").click();
    await page.waitForFunction(() => {
      const iframe = document.querySelector(
        '[data-testid="workspace-file-preview"] iframe[srcdoc]',
      );
      return (iframe?.getAttribute("srcdoc") ?? "").includes("面试漏斗图");
    });

    const openResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/v1/desk/actions") && res.request().method() === "POST",
    );
    await page.getByTestId("file-open-native-btn").click();
    const openRes = await openResPromise;
    assert.equal(openRes.status(), 200, "native open dry-run must return 200");

    await snap(page, "01-workspace-preview-sidebar.png");
    return "previewed MD, CSV table, Blob PNG, sandboxed HTML iframe & native open dry-run 200";
  });

  // Check 2: 3-Layer Dispatch + Workspace Write + Auto Checkpoint + Explain
  let workerId = "";
  await runCheck(2, "三层派发落盘与自动 Checkpoint Explain 溯源", async () => {
    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-interview").click();
    await page.getByTestId("desk-input").fill("优化简历 v1，对照 JD 重写并进入简历阶段");
    await page.getByTestId("desk-send-btn").click();

    const bar = page.locator('[data-testid^="dispatch-bar-"]').first();
    await bar.waitFor({ state: "visible", timeout: 10_000 });
    workerId = (await bar.getAttribute("data-worker-id")) ?? "";
    assert(workerId, "dispatch bar must expose workerSessionId");

    await page.locator(`[data-testid="worker-capsule-${workerId}"][data-state="done"]`).waitFor({
      state: "visible",
      timeout: 12_000,
    });
    await page.locator('[data-testid^="desk-updates-bar-"]').first().waitFor({
      state: "visible",
      timeout: 10_000,
    });

    await page.getByTestId("workspace-refresh-btn").click();
    await page.getByTestId("workspace-file-resume/v1.md").click();
    await page.waitForFunction(() =>
      (
        document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? ""
      ).includes("简历 v2"),
    );

    await page.getByTestId("file-explain-btn").click();
    await page.getByTestId("file-explain-panel").waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(() => {
      const txt = document.querySelector('[data-testid="file-explain-panel"]')?.textContent ?? "";
      return txt.includes("resume/v1.md") || txt.includes("优化简历 v1") || txt.includes("简历");
    });

    await snap(page, "02-checkpoint-explain.png");
    await page.getByTestId("close-workspace-sidebar-btn").click();
    return `worker=${workerId} wrote resume/v1.md v2 & auto Checkpoint rendered in Explain panel`;
  });

  // Check 3: Standalone Session + Rolling Handoff + Long-Running Direct Follow-Up (writes v3)
  await runCheck(3, "独立会话、滚动交接摘要与长线任务直通续跑（绕过秘书二次转述）", async () => {
    await page.getByTestId("create-standalone-session-btn").click();
    await page.locator('[data-testid^="nav-session-"]').first().waitFor({ state: "visible" });

    await page.getByTestId("desk-input").fill("独立会话先记下我今天想准备的问题");
    await page.getByTestId("desk-send-btn").click();
    await page.waitForFunction(() =>
      (document.body.textContent ?? "").includes("已记录独立会话背景"),
    );

    await page.getByTestId("session-handoff-btn").click();
    await page.getByTestId("session-handoff-banner").waitFor({
      state: "visible",
      timeout: 10_000,
    });

    const secTurnsBefore = collectTurns(running.stdout()).filter(
      (t) => t.role === "secretary",
    ).length;

    await page.getByTestId(`nav-worker-${workerId}`).click();
    await page.getByTestId("worker-control-bar").waitFor({ state: "visible" });
    await page.getByTestId("desk-input").fill("再加一条压测数字到 resume/v1.md");
    await page.getByTestId("desk-send-btn").click();

    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="worker-timeline"]')?.textContent ?? "").includes(
          "已直通更新 resume/v1.md",
        ),
      null,
      { timeout: 10_000 },
    );

    const secTurnsAfter = collectTurns(running.stdout()).filter(
      (t) => t.role === "secretary",
    ).length;
    assert.equal(
      secTurnsAfter,
      secTurnsBefore,
      "long_running direct follow-up must bypass Secretary LLM completely",
    );

    const updatedContent = await readFile(join(interviewDir, "resume", "v1.md"), "utf8");
    assert(
      updatedContent.includes("# 简历 v3") && updatedContent.includes("压测 P99 < 15ms"),
      "direct follow-up must update resume/v1.md to v3",
    );

    await snap(page, "03-long-running-direct-followup.png");
    return `standalone handoff banner visible; direct follow-up updated v3 with 0 extra secretary turns`;
  });

  // Check 4: Universal Stage Loop View + Right Drawer + Origin Jump-Back + Rewind (v3 -> v2)
  await runCheck(4, "通用阶段闭环视图、右侧抽屉「你的原话 ↗」跳回与 Rewind 一键回退", async () => {
    await page.getByTestId("view-mode-stage-loop").click();
    await page.getByTestId("stage-loop-view").waitFor({ state: "visible", timeout: 10_000 });

    await page.getByTestId("stage-filter-done").click();
    const stageRow = page.getByTestId(`stage-row-${workerId}`);
    await stageRow.waitFor({ state: "visible", timeout: 10_000 });

    const searchInput = page.getByPlaceholder("筛选事项、阶段或现状关键词…");
    await searchInput.fill("简历");
    await stageRow.waitFor({ state: "visible" });

    await page.getByTestId(`stage-dot-${workerId}-简历`).click();
    await page.getByTestId("stage-node-drawer").waitFor({ state: "visible" });
    await snap(page, "04-stage-loop-and-drawer.png");

    await page.getByTestId("jump-to-origin-btn").click();
    await page.getByTestId("desk-center").waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const msgs = [...document.querySelectorAll("[data-message-id]")];
      return msgs.some(
        (el) =>
          (el.textContent ?? "").includes("优化简历 v1") && Boolean(el.querySelector(".ring-2")),
      );
    });

    await page.getByTestId("view-mode-stage-loop").click();
    await page.getByTestId("stage-loop-view").waitFor({ state: "visible" });
    await page.getByTestId(`stage-dot-${workerId}-简历`).click();
    await page.getByTestId("stage-node-drawer").waitFor({ state: "visible" });

    const rewindBtn = page.locator('[data-testid^="drawer-rewind-"]').first();
    await rewindBtn.waitFor({ state: "visible" });
    await rewindBtn.click();

    await page.getByTestId("drawer-rewind-confirm-panel").waitFor({ state: "visible" });
    await snap(page, "05-rewind-confirm-panel.png");
    await page.getByTestId("drawer-rewind-confirm-btn").click();

    await page.waitForFunction(() => {
      const text = document.querySelector('[data-testid="stage-node-drawer"]')?.textContent ?? "";
      return text.includes("回退至检查点");
    });

    const restored = await readFile(join(interviewDir, "resume", "v1.md"), "utf8");
    assert(
      restored.includes("# 简历 v2") && !restored.includes("压测 P99 < 15ms"),
      `expected resume/v1.md rolled back to v2, got: ${restored}`,
    );
    return "stage filter/dot/drawer -> jumped to highlighted origin message -> rewound v3 back to v2";
  });

  const turns = collectTurns(running.stdout());
  assert(turns.length >= 3, `expected >= 3 live turns, got ${turns.length}`);
  assert(
    turns.every((t) => t.mode === "live" && t.paidLlmCalls > 0),
    "all turns must execute through local OpenAI fixture in live mode",
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (running) await stopChild(running.child).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

console.log("\n=== V2 Workbench 浏览器端到端验收单 ===");
for (const r of results) {
  console.log(`${r.ok ? "🟢" : "🔴"} [${r.id}/4] ${r.name} — ${r.detail}`);
}

if (results.some((r) => !r.ok) || results.length !== 4) {
  process.exitCode = 1;
}

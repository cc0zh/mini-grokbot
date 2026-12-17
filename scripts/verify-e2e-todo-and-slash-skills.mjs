import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { apiJson, createE2eContext, loginDeskPage } from "./verify/e2e-harness.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { buildRequested, runCheck, snap, printSummary } = await createE2eContext({
  rootDir,
  totalChecks: 2,
  title: "E2E Todo Tracker & Slash Skill Completion Summary",
});

ensureDistBuilt({ rootDir, force: buildRequested });

const { createService } = await import("../dist/transport/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/contracts/agent-primitives.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-todo-slash-"));
const dbPath = join(tempDir, "todo-slash.sqlite");
const projectDir = join(tempDir, "demo-project");
const sandboxRoot = join(tempDir, "sandboxes");
const token = `todo-slash-e2e-${randomUUID().slice(0, 8)}`;

await mkdir(join(projectDir, ".agents", "skills", "repo-lint"), { recursive: true });
await mkdir(sandboxRoot, { recursive: true });
await writeFile(
  join(projectDir, ".agents", "skills", "repo-lint", "SKILL.md"),
  [
    "---",
    "name: repo-lint",
    "description: 运行本项目静态检查与格式校验。",
    "---",
    "# Repo Lint",
    "检查代码格式与类型安全。",
  ].join("\n"),
  "utf8",
);

{
  const seedService = createService({
    dbPath,
    accessToken: token,
    env: {
      ...TEST_LIVE_ENV,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    seedService.desk.store.transaction(() => {
      seedService.desk.store.ensureSecretarySession();
      seedService.desk.store.createTopic({
        id: "topic-demo",
        title: "交互收口演练",
        workspacePath: projectDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
      });
    });
  } finally {
    seedService.close();
  }
}

let running;
let browser;
let fixture;
let holdRunningWorkerTurn = false;
let releaseHeldWorkerTurn = null;
let heldTurnStartedResolve = null;
const heldTurnStartedPromise = new Promise((resolve) => {
  heldTurnStartedResolve = resolve;
});

try {
  fixture = await startOpenAiFixture(async ({ res, body }) => {
    const model = body?.model ?? "gpt-4o-mini";
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      await sseText(res, "总控秘书已收到。", { model });
      return;
    }

    if (lastMsg?.role === "tool") {
      if (userStr.includes("E2E_TODO_RUNNING_HOLD") && holdRunningWorkerTurn) {
        heldTurnStartedResolve?.();
        await new Promise((resolve) => {
          releaseHeldWorkerTurn = resolve;
        });
        await sseText(res, "已完成第一步，第二步暂未完结。", { model });
        return;
      }
      if (userStr.includes("E2E_TODO_ALL_DONE")) {
        await sseText(res, "全部 3 个步骤已完成。", { model });
        return;
      }
      await sseText(res, "步骤已更新。", { model });
      return;
    }

    if (userStr.includes("E2E_TODO_RUNNING_HOLD")) {
      await sseToolCalls(
        res,
        [
          {
            id: "e2e_todo_1",
            name: "todo_write",
            arguments: {
              todos: [
                { id: "t1", text: "读取项目配置与契约", status: "done" },
                { id: "t2", text: "实现核心交互逻辑", status: "in_progress" },
                { id: "t3", text: "补齐三层零付费验证", status: "pending" },
              ],
            },
          },
        ],
        { model },
      );
      return;
    }

    if (userStr.includes("E2E_TODO_ALL_DONE")) {
      await sseToolCalls(
        res,
        [
          {
            id: "e2e_todo_2",
            name: "todo_write",
            arguments: {
              todos: [
                { id: "t1", text: "读取项目配置与契约", status: "done" },
                { id: "t2", text: "实现核心交互逻辑", status: "done" },
                { id: "t3", text: "补齐三层零付费验证", status: "completed" },
              ],
            },
          },
        ],
        { model },
      );
      return;
    }

    await sseText(res, "已收到请求。", { model });
  });

  running = await startChild(dbPath, token, {
    ...fixture.env,
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_OPEN_DRY_RUN: "1",
  });

  const workerRes = await apiJson(running.origin, token, "/api/v1/desk/sessions", {
    method: "POST",
    body: JSON.stringify({
      topicId: "topic-demo",
      name: "前端协作同事",
      agentType: "general",
    }),
  });
  assert.equal(
    workerRes.status,
    201,
    `Expected 201 creating worker, got ${JSON.stringify(workerRes)}`,
  );
  const workerId = workerRes.data?.id;
  assert(workerId, `Expected worker session id, got: ${JSON.stringify(workerRes)}`);

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Check 1: Slash skill menu isolation, completion without submit, paste & path guards
  await runCheck(
    1,
    "输入框句首 / 技能补全（总控/驻场作用域隔离、Enter 补全不发送、粘贴与路径防误弹）",
    async () => {
      await loginDeskPage(page, running.origin, token);
      await page.getByTestId("desk-center").waitFor({ state: "visible", timeout: 10_000 });

      const composer = page.getByTestId("chat-composer-input");
      await composer.waitFor({ state: "visible" });
      await composer.click();
      await composer.type("/");

      const menu = page.getByTestId("slash-skill-menu");
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("slash-skill-opt-in-your-own-words").waitFor({ state: "visible" });
      assert.equal(
        await page.getByTestId("slash-skill-opt-repo-lint").count(),
        0,
        "Secretary slash menu must NOT expose repo-local skill",
      );
      await snap(page, "01-slash-menu-secretary.png");

      // Filter and complete with Enter (must NOT submit)
      await composer.type("in-your");
      await page.getByTestId("slash-skill-opt-in-your-own-words").waitFor({ state: "visible" });
      await composer.press("Enter");
      await menu.waitFor({ state: "hidden", timeout: 3_000 });
      const completedVal = await composer.inputValue();
      assert.equal(completedVal, "/skill:in-your-own-words ");

      // Switch to worker session -> slash menu resets & shows repo-lint
      const workerNav = page.getByTestId(`nav-worker-${workerId}`);
      await workerNav.waitFor({ state: "visible", timeout: 8_000 });
      await workerNav.click();
      await delay(250);

      await composer.click();
      await composer.fill("");
      await composer.type("/");
      await menu.waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("slash-skill-opt-repo-lint").waitFor({ state: "visible" });
      await snap(page, "02-slash-menu-worker.png");

      // Typing a second slash (/src/web/foo.ts) must immediately close menu
      await composer.type("src/web/foo.ts");
      await menu.waitFor({ state: "hidden", timeout: 3_000 });

      // Pasting a path (/src/web/foo.ts) must NOT open slash menu
      await composer.fill("");
      await composer.evaluate((el) => {
        const dt = new DataTransfer();
        dt.setData("text/plain", "/src/web/foo.ts");
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true }));
      });
      await composer.fill("/src/web/foo.ts");
      await delay(150);
      assert.equal(await menu.isVisible(), false, "Pasting a path must not open slash-skill-menu");
      await composer.fill("");
      return "secretary isolated global+builtin, Enter completed '/skill:in-your-own-words ' without submit, worker exposed repo-lint, path/paste suppressed menu";
    },
  );

  // Check 2: ProgressTracker auto-expand, Esc guard while running, honest unfinished & 2.5s settle collapse
  await runCheck(
    2,
    "ProgressTracker 自动展开、运行中 Esc 仅关浮层不误停、诚实未完结态与 2.5s 完成收起条",
    async () => {
      const composer = page.getByTestId("chat-composer-input");
      const menu = page.getByTestId("slash-skill-menu");
      const tracker = page.getByTestId("docked-todo-tracker");

      holdRunningWorkerTurn = true;
      await composer.fill("E2E_TODO_RUNNING_HOLD");
      await composer.press("Enter");

      // Wait until worker hits the held 2nd LLM call (after todo_write completed)
      await heldTurnStartedPromise;
      await tracker.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await tracker.getAttribute("data-expanded"), "true");
      await page.getByTestId("todo-step-t2").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("todo-step-t2").getAttribute("data-status"), "active");
      await page.getByTestId("composer-running-status").waitFor({ state: "visible" });
      await snap(page, "03-todo-tracker-running.png");

      // While worker is running: open slash menu and press Esc -> closes menu ONLY, worker keeps running
      await composer.click();
      await composer.type("/");
      await menu.waitFor({ state: "visible", timeout: 3_000 });
      await composer.press("Escape");
      await menu.waitFor({ state: "hidden", timeout: 3_000 });
      await delay(200);
      assert.equal(
        await page.getByTestId("composer-running-status").isVisible(),
        true,
        "Pressing Esc to close slash menu must NOT stop running worker",
      );
      await composer.fill("");

      // Release held worker turn -> ends with residual in_progress -> honest static unfinished projection
      holdRunningWorkerTurn = false;
      releaseHeldWorkerTurn?.();
      await page
        .getByTestId("composer-running-status")
        .waitFor({ state: "hidden", timeout: 10_000 });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="todo-step-t2"]');
          return el?.getAttribute("data-status") === "unfinished";
        },
        null,
        { timeout: 10_000 },
      );
      const unfinishedText = (await tracker.textContent()) ?? "";
      assert(
        unfinishedText.includes("已完成 1/3 · 未完结"),
        `Expected honest unfinished header, got: ${unfinishedText}`,
      );
      await snap(page, "04-todo-tracker-unfinished.png");

      // Turn 2: mark all 3 todos done -> wait 2.5s settle -> collapses into ✓ 已完成 3/3 summary bar
      await composer.fill("E2E_TODO_ALL_DONE");
      await composer.press("Enter");
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="docked-todo-tracker"]');
          return el?.getAttribute("data-mode") === "completed-summary";
        },
        null,
        { timeout: 10_000 },
      );
      const summaryText = (await tracker.textContent()) ?? "";
      assert(
        summaryText.includes("✓ 已完成 3/3"),
        `Expected settled summary bar, got: ${summaryText}`,
      );
      await snap(page, "05-todo-tracker-settled-summary.png");

      // Dismiss summary bar
      await page.getByTestId("todo-summary-dismiss").click();
      await tracker.waitFor({ state: "hidden", timeout: 3_000 });
      return "auto-expanded 1/3 running -> Esc closed slash menu without stopping worker -> honest '已完成 1/3 · 未完结' -> 2.5s settled '✓ 已完成 3/3' & dismiss";
    },
  );
} finally {
  if (releaseHeldWorkerTurn) releaseHeldWorkerTurn();
  if (browser) await browser.close().catch(() => {});
  if (running) await stopChild(running.child).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
    () => {},
  );
}

printSummary();

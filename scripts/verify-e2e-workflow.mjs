import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { apiJson, createE2eContext, loginDeskPage } from "./verify/e2e-harness.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  handleDirectiveChatCompletion,
  isSecretaryRequest,
  sseHang,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { buildRequested, runCheck, snap, printSummary } = await createE2eContext({
  rootDir,
  totalChecks: 5,
  title: "E2E Journey 4: Inline 2D Workflow Micro-Topology, Docked Todo & Branch Diff",
});

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function hasToolResultInCurrentTurn(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const tail = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  return tail.some(
    (msg) =>
      msg?.role === "tool" ||
      (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result")),
  );
}

async function waitUntil(fn, { timeoutMs = 20_000, intervalMs = 60, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveTimer) => setTimeout(resolveTimer, intervalMs));
  }
  const suffix = lastError
    ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    : "";
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

async function ensureThemeMode(page, targetTheme) {
  for (let i = 0; i < 4; i += 1) {
    const cur = await page.evaluate(() => document.documentElement.dataset.theme ?? "");
    const btnText = (await page.getByTestId("theme-cycle-btn").textContent()) ?? "";
    const explicitMatch =
      (targetTheme === "light" && btnText.includes("亮色")) ||
      (targetTheme === "dark" && btnText.includes("暗色"));
    if (cur === targetTheme && explicitMatch) return;
    await page.getByTestId("theme-cycle-btn").click();
    await page.waitForTimeout(60);
  }
  const finalTheme = await page.evaluate(() => document.documentElement.dataset.theme ?? "");
  assert.equal(finalTheme, targetTheme, `failed to switch theme to ${targetTheme}`);
}

async function auditCleanDesignInvariants(
  page,
  expectedTheme,
  expectedCanvasRgb,
  expectedSidebarRgb,
) {
  const report = await page.evaluate(
    ({ theme, canvasRgb, sidebarRgb }) => {
      const rootTheme = document.documentElement.dataset.theme ?? "";
      const canvasBg = getComputedStyle(document.body).backgroundColor;
      const inspectorEl = document.querySelector('[data-testid="context-inspector"]');
      const sidebarBg = inspectorEl ? getComputedStyle(inspectorEl).backgroundColor : "";
      const scrollWidth = document.documentElement.scrollWidth;
      const clientWidth = document.documentElement.clientWidth;

      const gradientViolations = [];
      const scopes = [
        ".ui-alpc",
        '[data-testid="branch-diff-view"]',
        '[data-testid="decision-inbox"]',
      ];
      for (const selector of scopes) {
        const container = document.querySelector(selector);
        if (!container) continue;
        for (const el of [container, ...container.querySelectorAll("*")]) {
          const bgImage = getComputedStyle(el).backgroundImage;
          if (bgImage && bgImage !== "none" && /gradient\(/i.test(bgImage)) {
            gradientViolations.push(`${selector}:${el.tagName}.${el.className}`);
          }
        }
      }

      const branchStatsEls = Array.from(document.querySelectorAll(".ui-alpc__branch-stats"));
      const diffStatsEl = document.querySelector('[data-testid="branch-diff-stats"]');
      const branchTabularOk =
        branchStatsEls.length >= 2 &&
        branchStatsEls.every((el) =>
          getComputedStyle(el).fontVariantNumeric.includes("tabular-nums"),
        );
      const diffStatsTabularOk = Boolean(
        diffStatsEl && getComputedStyle(diffStatsEl).fontVariantNumeric.includes("tabular-nums"),
      );

      const proseEl = document.querySelector(".desk-prose");
      const proseLetterSpacing = proseEl ? getComputedStyle(proseEl).letterSpacing : "0px";
      const cjkZeroSpacingOk =
        proseLetterSpacing === "normal" ||
        proseLetterSpacing === "0px" ||
        Number.parseFloat(proseLetterSpacing) === 0;

      const rightInspectorCount = document.querySelectorAll(
        '[data-testid="desk-right-inspector-pane"]',
      ).length;

      const getRect = (sel) => {
        const r = document.querySelector(sel)?.getBoundingClientRect();
        return r
          ? {
              left: Math.round(r.left),
              right: Math.round(r.right),
              width: Math.round(r.width),
              height: Math.round(r.height),
            }
          : null;
      };
      const rects = {
        left: getRect('[data-testid="desk-left-sidebar"]'),
        center: getRect('[data-testid="desk-center"]'),
        right: getRect('[data-testid="desk-right-inspector-pane"]'),
        workflow: getRect(".ui-alpc"),
      };

      return {
        expectedTheme: theme,
        rootTheme,
        expectedCanvasRgb: canvasRgb,
        canvasBg,
        expectedSidebarRgb: sidebarRgb,
        sidebarBg,
        scrollWidth,
        clientWidth,
        gradientViolations,
        branchStatsCount: branchStatsEls.length,
        branchTabularOk,
        diffStatsTabularOk,
        cjkZeroSpacingOk,
        proseLetterSpacing,
        rightInspectorCount,
        rects,
      };
    },
    { theme: expectedTheme, canvasRgb: expectedCanvasRgb, sidebarRgb: expectedSidebarRgb },
  );

  assert.equal(
    report.rootTheme,
    expectedTheme,
    `expected data-theme=${expectedTheme}, got ${report.rootTheme}`,
  );
  assert.equal(
    report.canvasBg,
    expectedCanvasRgb,
    `expected canvas bg ${expectedCanvasRgb} in ${expectedTheme} theme, got ${report.canvasBg}`,
  );
  assert.equal(
    report.sidebarBg,
    expectedSidebarRgb,
    `expected sidebar bg ${expectedSidebarRgb} in ${expectedTheme} theme, got ${report.sidebarBg}`,
  );
  assert.equal(
    report.gradientViolations.length,
    0,
    `decorative gradients forbidden by affectUI Clean: ${report.gradientViolations.join(", ")}`,
  );
  assert(
    report.branchTabularOk && report.diffStatsTabularOk,
    `expected tabular-nums on branch stats (${report.branchStatsCount}) & branch-diff-stats`,
  );
  assert(
    report.cjkZeroSpacingOk,
    `expected CJK letter-spacing: 0 on .desk-prose, got ${report.proseLetterSpacing}`,
  );
  assert.equal(
    report.rightInspectorCount,
    1,
    `expected exactly 1 right ContextInspector pane when open, got ${report.rightInspectorCount}`,
  );
  assert(
    report.scrollWidth <= report.clientWidth,
    `horizontal viewport overflow in ${expectedTheme}: scrollWidth=${report.scrollWidth} > clientWidth=${report.clientWidth}`,
  );
  assert(
    report.rects.left &&
      report.rects.center &&
      report.rects.right &&
      report.rects.workflow &&
      report.rects.workflow.width <= 660,
    `3-column or 660px stream geometry violated: ${JSON.stringify(report.rects)}`,
  );
  assert(
    report.rects.left.right <= report.rects.center.left + 1 &&
      report.rects.center.right <= report.rects.right.left + 2 &&
      report.rects.right.right <= report.clientWidth + 1,
    `3-column panes overlap or exceed viewport: ${JSON.stringify(report.rects)} (clientWidth=${report.clientWidth})`,
  );
  return report;
}

ensureDistBuilt({ rootDir, force: buildRequested });

const { createService } = await import("../dist/transport/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-workflow-"));
const dbPath = join(tempDir, "workflow-e2e.sqlite");
const wsArena = join(tempDir, "arena-workspace");
const sandboxRoot = join(tempDir, "sandboxes");
const globalMemoryDir = join(tempDir, "global-memory");
const token = `e2e-workflow-${randomUUID().slice(0, 8)}`;

const INITIAL_APP = [
  'export const strategy = "baseline";',
  "export const answer = 0;",
  "export const latencyMs = 120;",
  "",
].join("\n");

const BRANCH_1_APP = [
  'export const strategy = "cache-first";',
  "export const answer = 101;",
  "export const latencyMs = 24;",
  "",
].join("\n");

const BRANCH_1_NOTES = [
  "# 方案A · 缓存优先",
  "",
  "- 本地热缓存命中率 94%，P99 降至 24ms。",
  "",
].join("\n");

const BRANCH_2_APP = [
  'export const strategy = "stream-batch";',
  "export const answer = 202;",
  "export const latencyMs = 14;",
  "export const throughputRps = 8400;",
  "",
].join("\n");

const BRANCH_2_REPORT = [
  "# 方案B · 流式批处理",
  "",
  "- 异步微批流水线将 P99 降至 14ms，吞吐提升至 8400 RPS。",
  "",
].join("\n");

await mkdir(join(wsArena, "src"), { recursive: true });
await mkdir(sandboxRoot, { recursive: true });
await mkdir(globalMemoryDir, { recursive: true });

await writeFile(join(wsArena, "src", "app.mjs"), INITIAL_APP, "utf8");
await writeFile(
  join(wsArena, "verify-arena.mjs"),
  [
    'import { answer, latencyMs, strategy } from "./src/app.mjs";',
    "if (answer !== 101 && answer !== 202) {",
    '  console.error("ARENA_VERIFY_FAIL_" + answer);',
    "  process.exit(1);",
    "}",
    'console.log("ARENA_VERIFY_OK strategy=" + strategy + " answer=" + answer + " p99=" + latencyMs + "ms");',
    "",
  ].join("\n"),
  "utf8",
);
assert.equal(existsSync(join(wsArena, ".git")), false, "workspace must be non-Git");

{
  const seedService = createService({
    dbPath,
    accessToken: token,
    env: {
      ...TEST_LIVE_ENV,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    seedService.desk.store.transaction(() => {
      seedService.desk.store.ensureSecretarySession();
      seedService.desk.store.createTopic({
        id: "topic-arena",
        title: "并发策略赛马",
        workspacePath: wsArena,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "通过隔离快照实测对比两套性能优化策略，择优原子落盘。",
      });
      seedService.desk.store.createTopic({
        id: "topic-aux",
        title: "辅助巡检项目",
        workspacePath: null,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "用于验证秘书流跨项目聚合不随底部派单选择器闪烁。",
      });
    });
  } finally {
    seedService.close();
  }
}

let fixture;
let running;
let browser;
const consoleErrors = [];
const pageErrors = [];

try {
  fixture = await startOpenAiFixture(async ({ req, res, body, model }) => {
    if (isSecretaryRequest(body)) {
      await handleDirectiveChatCompletion({ res, body, model });
      return;
    }

    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const afterTool = hasToolResultInCurrentTurn(messages);

    if (lastUser.includes("TAG_E2E_RUNNING_HOLD")) {
      sseHang(req, res, 15_000);
      return;
    }

    if (lastUser.includes("TAG_E2E_ARENA")) {
      if (lastUser.includes("只读审阅当前工作区")) {
        await sseText(
          res,
          "已完成共同约束梳理：两套方案须各自在隔离快照内通过 verify-arena 实测。",
          { model },
        );
        return;
      }

      if (lastUser.includes("方案A")) {
        if (!afterTool) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "src/app.mjs", content: BRANCH_1_APP },
              },
              {
                name: "write_project_file",
                arguments: { path: "src/alpha-notes.md", content: BRANCH_1_NOTES },
              },
              {
                name: "run_project_script",
                arguments: { command: "node verify-arena.mjs" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "方案A · 缓存优先已实现并通过实证验核（P99=24ms）。", { model });
        return;
      }

      if (lastUser.includes("方案B")) {
        if (!afterTool) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "src/app.mjs", content: BRANCH_2_APP },
              },
              {
                name: "write_project_file",
                arguments: { path: "src/beta-report.md", content: BRANCH_2_REPORT },
              },
              {
                name: "run_project_script",
                arguments: { command: "node verify-arena.mjs" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "方案B · 流式批处理已实现并通过实证验核（P99=14ms，8400 RPS）。", {
          model,
        });
        return;
      }
    }

    await handleDirectiveChatCompletion({ res, body, model });
  });

  running = await startChild(dbPath, token, {
    ...fixture.env,
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_OPEN_DRY_RUN: "1",
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1680, height: 960 },
  });
  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  await loginDeskPage(page, `${running.origin}/`, token, { waitUntil: "domcontentloaded" });
  await page.getByTestId("desk-left-sidebar").waitFor({ state: "visible", timeout: 10_000 });
  await ensureThemeMode(page, "light");

  let arenaRunId = "";

  // Check 1: Single-stream red lines -> dispatch arena-compare -> inline .ui-alpc micro-topology + read-only docked Todo + untouched disk (I1)
  await runCheck(
    1,
    "Single-stream inline 2D micro-topology (.ui-alpc), node detail tray, read-only docked Todo & untouched disk (I1)",
    async () => {
      const rail = page.getByTestId("desk-right-rail");
      await rail.waitFor({ state: "attached", timeout: 10_000 });
      assert.equal(await rail.getAttribute("data-empty"), "true");
      assert.equal(await rail.evaluate((el) => el.childElementCount), 0);
      assert.equal(
        await page.getByTestId("view-mode-stage-loop").count(),
        0,
        "legacy StageLoopView tab switcher must not exist",
      );
      assert.equal(
        await page.getByTestId("docked-todo-tracker").count(),
        0,
        "docked Todo tracker must remain invisible when idle",
      );

      // Dispatch arena-compare workflow through public Secretary message endpoint
      const secPrompt = [
        `[[call:dispatch_workflow ${JSON.stringify({
          topicId: "topic-arena",
          presetId: "arena-compare",
          title: "并发策略双方案实测赛马",
          prompt: "TAG_E2E_ARENA 在隔离快照中对比缓存优先与流式批处理两套优化策略",
          verifyCommand: "node verify-arena.mjs",
          branches: ["方案A · 缓存优先", "方案B · 流式批处理"],
        })}]]`,
        "[[final:已派发双方案并发实测赛马工作流。]]",
      ].join(" ");
      const sendRes = await apiJson(
        running.origin,
        token,
        "/api/v1/desk/sessions/secretary/messages",
        {
          method: "POST",
          body: JSON.stringify({ submissionId: randomUUID(), text: secPrompt }),
        },
      );
      assert.equal(sendRes.status, 200, `dispatch failed: ${JSON.stringify(sendRes.data)}`);

      const settledRun = await waitUntil(
        async () => {
          const res = await apiJson(
            running.origin,
            token,
            "/api/v1/desk/projects/topic-arena?view=workflows",
          );
          if (res.status !== 200) return null;
          const run = res.data.workflowRuns?.find((r) => r.presetId === "arena-compare");
          return run?.status === "waiting_human" ? run : null;
        },
        { timeoutMs: 25_000, label: "arena-compare waiting_human" },
      );
      arenaRunId = settledRun.id;
      assert.equal(settledRun.branches.length, 2, "expected 2 candidate branches");

      // Left sidebar red line: 0 workflow internal subagent threads AND 0 workflow run rows in sidebar!
      assert.equal(
        await page.locator('[data-testid^="nav-worker-"]').count(),
        0,
        "workflow internal subagents must never appear in left sidebar",
      );
      assert.equal(
        await page.locator('[data-testid^="sidebar-workflow-"]').count(),
        0,
        "one-off WorkflowRun instances must never be hung in left sidebar",
      );

      // Inline 2D micro-topology card (.ui-alpc) inside single stream
      const wfBlock = page.getByTestId(`inline-workflow-${arenaRunId}`);
      await wfBlock.waitFor({ state: "visible", timeout: 10_000 });
      await waitUntil(
        async () => (await wfBlock.getAttribute("data-workflow-status")) === "waiting_human",
        { timeoutMs: 10_000, label: "inline workflow waiting_human DOM update" },
      );

      const passedNodes = await wfBlock.locator('[data-node-status="passed"]').count();
      assert(
        passedNodes >= 2,
        `expected >= 2 passed nodes in inline 2D topology, got ${passedNodes}`,
      );

      // Read-only docked Todo tracker above composer emerges for active multi-step workflow
      const dockedTodo = page.getByTestId("docked-todo-tracker");
      await dockedTodo.waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(
        await dockedTodo.locator('input[type="checkbox"]').count(),
        0,
        "docked Todo tracker must be strictly read-only with zero interactive checkboxes",
      );

      // Click a verify_gate node -> inline tray displays ARENA_VERIFY_OK stdout
      const verifyNode = settledRun.blueprint.nodes.find((n) => n.kind === "verify_gate");
      assert(verifyNode, "arena-compare blueprint must contain verify_gate node");
      await wfBlock.getByTestId(`workflow-node-${verifyNode.nodeId}`).click();
      const verifyTray = wfBlock.getByTestId(`workflow-node-detail-${verifyNode.nodeId}`);
      await verifyTray.waitFor({ state: "visible", timeout: 5_000 });
      assert(
        ((await verifyTray.textContent()) ?? "").includes("ARENA_VERIFY_OK"),
        "inline node tray must render VerifyGate stdout logs",
      );
      await wfBlock.getByTestId(`workflow-node-${verifyNode.nodeId}`).click();

      // Click a task node -> inline tray shows sanitized prompt
      const taskNode = settledRun.blueprint.nodes.find((n) => n.kind === "task");
      assert(taskNode, "arena-compare blueprint must contain task node");
      await wfBlock.getByTestId(`workflow-node-${taskNode.nodeId}`).click();
      const taskTray = wfBlock.getByTestId(`workflow-node-detail-${taskNode.nodeId}`);
      await taskTray.waitFor({ state: "visible", timeout: 5_000 });
      assert(
        ((await taskTray.textContent()) ?? "").includes("TAG_E2E_ARENA"),
        "inline node tray must render sanitized prompt text",
      );
      await wfBlock.getByTestId(`workflow-node-${taskNode.nodeId}`).click();

      // I1: Real workspace on disk MUST remain completely untouched before promotion
      assert.equal(await readFile(join(wsArena, "src", "app.mjs"), "utf8"), INITIAL_APP);
      assert.equal(existsSync(join(wsArena, "src", "alpha-notes.md")), false);
      assert.equal(existsSync(join(wsArena, "src", "beta-report.md")), false);

      return `runId=${arenaRunId}, inline .ui-alpc (${passedNodes} passed nodes) + read-only docked Todo + untouched disk (I1)`;
    },
  );

  // Check 2: Single aggregated DecisionInbox triage entry jumps to inline empirical branch compare
  await runCheck(
    2,
    "Single aggregated DecisionInbox triage entry jumps to inline empirical branch comparison",
    async () => {
      const inbox = page.getByTestId("decision-inbox");
      await inbox.waitFor({ state: "visible", timeout: 10_000 });

      const inboxItems = inbox.locator('[data-testid^="decision-inbox-item-"]');
      assert.equal(
        await inboxItems.count(),
        1,
        "multi-branch arena join must aggregate into 1 DecisionInbox triage entry (not 2)",
      );

      // Choice rail stays empty because workflow comparison is rendered directly inline on .ui-alpc
      assert.equal(await page.getByTestId("desk-right-rail").getAttribute("data-empty"), "true");

      await inbox.locator('[data-testid^="decision-inbox-jump-"]').first().click();

      const compareDeck = page.getByTestId(`workflow-compare-${arenaRunId}`);
      await compareDeck.waitFor({ state: "visible", timeout: 10_000 });

      // Secretary stream aggregation guard: switching bottom composer dispatch target must NOT hide historical workflow blocks
      await page.getByTestId("composer-topic-select").click();
      await page.getByTestId("composer-topic-opt-topic-aux").click();
      assert.equal(
        await page.getByTestId("composer-topic-select").getAttribute("data-topic-id"),
        "topic-aux",
      );
      assert.equal(
        await compareDeck.isVisible(),
        true,
        "Secretary stream must retain all non-archived workflows when composer target topic changes",
      );
      await page.getByTestId("composer-topic-select").click();
      await page.getByTestId("composer-topic-opt-topic-arena").click();

      const card1 = compareDeck.getByTestId("workflow-branch-card-branch_1");
      const card2 = compareDeck.getByTestId("workflow-branch-card-branch_2");
      await card1.waitFor({ state: "visible" });
      await card2.waitFor({ state: "visible" });

      const text1 = (await card1.textContent()) ?? "";
      const text2 = (await card2.textContent()) ?? "";
      assert(text1.includes("变更 2 文件"), `branch_1 card should show 2 changed files: ${text1}`);
      assert(text2.includes("变更 2 文件"), `branch_2 card should show 2 changed files: ${text2}`);
      assert(/\+\d+/.test(text1) && /-\d+/.test(text1), `branch_1 missing +/- stats: ${text1}`);
      assert(/\+\d+/.test(text2) && /-\d+/.test(text2), `branch_2 missing +/- stats: ${text2}`);

      return "1 aggregated DecisionInbox card -> jumped to inline empirical compare with tabular +/- stats";
    },
  );

  // Check 3: Live right-pane branch diff switching + Light/Dark screenshots + affectUI Clean visual & CJK letter-spacing=0 audit
  await runCheck(
    3,
    "Live right-pane branch diff switching, Light/Dark screenshots & affectUI Clean visual invariants",
    async () => {
      const compareDeck = page.getByTestId(`workflow-compare-${arenaRunId}`);
      const diffView = page.getByTestId("branch-diff-view");

      // Click Branch 1's src/app.mjs -> verify Branch 1 diff lines & VerifyGate receipt excerpt in single right ContextInspector
      await compareDeck.getByTestId("branch-diff-trigger-branch_1-src/app.mjs").click();
      await diffView.waitFor({ state: "visible", timeout: 10_000 });
      await waitUntil(async () => (await diffView.getAttribute("data-branch-key")) === "branch_1", {
        timeoutMs: 10_000,
        label: "branch_1 diff loaded",
      });
      const diff1Text = (await diffView.textContent()) ?? "";
      assert(diff1Text.includes("cache-first"), `branch_1 diff missing cache-first: ${diff1Text}`);
      assert(diff1Text.includes("101"), `branch_1 diff missing 101: ${diff1Text}`);
      const receipt1 = await diffView.getByTestId("branch-diff-verify-receipt").textContent();
      assert(
        receipt1?.includes("ARENA_VERIFY_OK strategy=cache-first answer=101"),
        `branch_1 receipt excerpt mismatch: ${receipt1}`,
      );

      // Click Branch 2's src/app.mjs -> verify live switch to Branch 2 diff lines & receipt excerpt
      await compareDeck.getByTestId("branch-diff-trigger-branch_2-src/app.mjs").click();
      await waitUntil(async () => (await diffView.getAttribute("data-branch-key")) === "branch_2", {
        timeoutMs: 10_000,
        label: "branch_2 diff loaded",
      });
      const diff2Text = (await diffView.textContent()) ?? "";
      assert(
        diff2Text.includes("stream-batch"),
        `branch_2 diff missing stream-batch: ${diff2Text}`,
      );
      assert(
        diff2Text.includes("throughputRps"),
        `branch_2 diff missing throughputRps: ${diff2Text}`,
      );
      const receipt2 = await diffView.getByTestId("branch-diff-verify-receipt").textContent();
      assert(
        receipt2?.includes("ARENA_VERIFY_OK strategy=stream-batch answer=202"),
        `branch_2 receipt excerpt mismatch: ${receipt2}`,
      );

      // Audit Light theme (#ffffff canvas / #fcfcfc sidebar) + capture full-window screenshot
      await ensureThemeMode(page, "light");
      await page.waitForTimeout(120);
      const lightAudit = await auditCleanDesignInvariants(
        page,
        "light",
        "rgb(255, 255, 255)",
        "rgb(252, 252, 252)",
      );
      await snap(page, "workflow-parallel-diff-light.png");

      // Audit Dark theme (#0c0c0d canvas / #111113 sidebar) + capture full-window screenshot
      await ensureThemeMode(page, "dark");
      await page.waitForTimeout(120);
      const darkAudit = await auditCleanDesignInvariants(
        page,
        "dark",
        "rgb(12, 12, 13)",
        "rgb(17, 17, 19)",
      );
      await snap(page, "workflow-parallel-diff-dark.png");

      // Verify zero horizontal viewport overflow at standard 1440x900 desktop viewport
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(100);
      const narrowOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert(
        narrowOverflow.scrollWidth <= narrowOverflow.clientWidth,
        `horizontal overflow at 1440x900: scrollWidth=${narrowOverflow.scrollWidth} > clientWidth=${narrowOverflow.clientWidth}`,
      );
      await page.setViewportSize({ width: 1680, height: 960 });

      // Verify prefers-reduced-motion: reduce honored cleanly
      await page.emulateMedia({ reducedMotion: "reduce" });
      const reducedMs = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="promote-branch-branch_2"]');
        if (!btn) return -1;
        const raw = getComputedStyle(btn).transitionDuration.split(",")[0]?.trim() ?? "1s";
        return raw.endsWith("ms") ? Number.parseFloat(raw) : Number.parseFloat(raw) * 1000;
      });
      assert(
        reducedMs >= 0 && reducedMs <= 1,
        `prefers-reduced-motion must clamp transition duration <= 1ms, got ${reducedMs}ms`,
      );
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await ensureThemeMode(page, "light");

      return `branch_1->branch_2 live diff OK; light=${lightAudit.canvasBg} dark=${darkAudit.canvasBg} CJK-spacing=0 gradients=0 reducedMotion=${reducedMs}ms`;
    },
  );

  // Check 4: Promote Branch 2 -> completed status, diff auto-cleared, docked Todo auto-hidden, DecisionInbox & rail empty, disk matches Branch 2
  await runCheck(
    4,
    "Promote branch_2 atomically updates disk, clears diff, hides docked Todo & empties DecisionInbox",
    async () => {
      const promoteBtn = page.getByTestId("promote-branch-branch_2");
      await promoteBtn.scrollIntoViewIfNeeded();
      await promoteBtn.click();

      const wfBlock = page.getByTestId(`inline-workflow-${arenaRunId}`);
      await waitUntil(
        async () => (await wfBlock.getAttribute("data-workflow-status")) === "completed",
        { timeoutMs: 15_000, label: "inline workflow completed" },
      );

      // Branch diff preview, DecisionInbox, and docked Todo tracker all auto-clear on completion
      assert.equal(
        await page.getByTestId("branch-diff-view").count(),
        0,
        "branch-diff-view must auto-clear after promotion succeeds",
      );
      assert.equal(
        await page.getByTestId("docked-todo-tracker").count(),
        0,
        "docked Todo tracker must auto-hide once all workflow steps complete",
      );
      assert.equal(
        await page.getByTestId("decision-inbox").count(),
        0,
        "DecisionInbox must render nothing once all blockers clear",
      );
      const rail = page.getByTestId("desk-right-rail");
      assert.equal(await rail.getAttribute("data-empty"), "true");
      assert.equal(await rail.evaluate((el) => el.childElementCount), 0);

      // Merged workflow block now displays inline Checkpoint anchor!
      await wfBlock
        .locator('[data-testid^="checkpoint-anchor-"]')
        .first()
        .waitFor({ state: "visible", timeout: 8_000 });

      // Real workspace files on disk match Branch 2 byte-for-byte (and Branch 1 file absent)
      assert.equal(await readFile(join(wsArena, "src", "app.mjs"), "utf8"), BRANCH_2_APP);
      assert.equal(await readFile(join(wsArena, "src", "beta-report.md"), "utf8"), BRANCH_2_REPORT);
      assert.equal(existsSync(join(wsArena, "src", "alpha-notes.md")), false);

      assert.equal(
        consoleErrors.length,
        0,
        `unexpected browser console errors: ${consoleErrors.join(" | ")}`,
      );
      assert.equal(
        pageErrors.length,
        0,
        `unexpected browser page errors: ${pageErrors.join(" | ")}`,
      );

      return "workflow completed, inline checkpoint anchored, docked Todo & DecisionInbox auto-hidden, disk matches branch_2 byte-for-byte";
    },
  );

  // Check 5: Completed & active running workflows coexist inline in stream + composer preset capsule + cancel running workflow
  await runCheck(
    5,
    "Completed & running workflows coexist inline with docked Todo re-emerging & clean cancel",
    async () => {
      // Composer preset capsule offers all 4 workflow presets
      await page.getByTestId("workflow-preset-trigger").click();
      await page.getByTestId("workflow-preset-opt-arena-compare").waitFor({ state: "visible" });
      await page.getByTestId("workflow-preset-opt-tdd-critic-loop").waitFor({ state: "visible" });
      await page.getByTestId("workflow-preset-opt-parallel-research").waitFor({ state: "visible" });
      await page.getByTestId("workflow-preset-opt-normal").click();

      assert.equal(
        await page.getByTestId(`workflow-compare-${arenaRunId}`).count(),
        0,
        "completed workflow must not display active branch chooser cards",
      );

      // Dispatch a 2-node running workflow -> renders inline, left sidebar stays clean, docked Todo re-emerges
      const runDispatch = await apiJson(running.origin, token, "/api/v1/desk/actions", {
        method: "POST",
        body: JSON.stringify({
          action: "dispatch_workflow",
          topicId: "topic-arena",
          blueprint: {
            id: "e2e-running-hold",
            title: "运行中拓扑巡检流",
            entryNodeId: "hold_step",
            nodes: [
              {
                kind: "task",
                nodeId: "hold_step",
                title: "执行阻塞巡检",
                agentType: "scout",
                sandboxMode: "readonly_shared",
                promptTemplate: "TAG_E2E_RUNNING_HOLD",
              },
              {
                kind: "task",
                nodeId: "summarize_step",
                title: "汇总巡检结论",
                agentType: "scout",
                sandboxMode: "readonly_shared",
                promptTemplate: "汇总结论",
              },
            ],
            edges: [
              {
                kind: "next",
                edgeId: "e_hold_sum",
                fromNodeId: "hold_step",
                toNodeId: "summarize_step",
              },
            ],
          },
        }),
      });
      assert.equal(
        runDispatch.status,
        200,
        `dispatch running workflow failed: ${JSON.stringify(runDispatch.data)}`,
      );
      const runningRunId = runDispatch.data.workflowRun.id;

      const runningBlock = page.getByTestId(`inline-workflow-${runningRunId}`);
      await runningBlock.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await runningBlock.getAttribute("data-workflow-status"), "running");
      assert.equal(
        await page.locator('[data-testid^="nav-worker-"]').count(),
        0,
        "running workflow subagents must never appear in left sidebar",
      );
      await page.getByTestId("docked-todo-tracker").waitFor({ state: "visible", timeout: 8_000 });

      // Cancel directly via inline button -> transitions away from running & hides docked Todo
      await runningBlock.getByTestId(`cancel-workflow-${runningRunId}`).click();
      await waitUntil(
        async () => (await runningBlock.getAttribute("data-workflow-status")) === "cancelled",
        { timeoutMs: 10_000, label: "inline workflow cancelled" },
      );
      await page.getByTestId("docked-todo-tracker").waitFor({ state: "detached", timeout: 8_000 });

      assert.equal(
        consoleErrors.length,
        0,
        `unexpected console errors: ${consoleErrors.join(" | ")}`,
      );
      assert.equal(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join(" | ")}`);

      return `completed=${arenaRunId} & running=${runningRunId} rendered inline (0 sidebar clutter), docked Todo tracked & auto-hid on cancel`;
    },
  );
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  if (fixture) await fixture.close();
  await rm(tempDir, RM_OPTS).catch(() => {});
  printSummary();
}

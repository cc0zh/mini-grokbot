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
  title: "E2E Journey 4: Workflow Topology, Compare & Branch Diff",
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

async function auditDesignInvariants(page, expectedTheme, expectedShellRgb) {
  const report = await page.evaluate(
    ({ theme, shellRgb }) => {
      const rootTheme = document.documentElement.dataset.theme ?? "";
      const shellEl = document.querySelector(".surface-shell") ?? document.body;
      const shellBg = getComputedStyle(shellEl).backgroundColor;
      const scrollWidth = document.documentElement.scrollWidth;
      const clientWidth = document.documentElement.clientWidth;

      const gradientViolations = [];
      const scopes = [
        '[data-testid="workflow-topology-canvas"]',
        '[data-testid="workflow-compare-drawer"]',
        '[data-testid="branch-diff-view"]',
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

      const metricEls = Array.from(document.querySelectorAll(".wf-metric-value"));
      const diffStatsEl = document.querySelector('[data-testid="branch-diff-stats"]');
      const metricTabularOk =
        metricEls.length > 0 &&
        metricEls.every((el) => getComputedStyle(el).fontVariantNumeric.includes("tabular-nums"));
      const diffStatsTabularOk = Boolean(
        diffStatsEl && getComputedStyle(diffStatsEl).fontVariantNumeric.includes("tabular-nums"),
      );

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
        canvas: getRect('[data-testid="workflow-topology-canvas"]'),
        drawer: getRect('[data-testid="workflow-compare-drawer"]'),
        diff: getRect('[data-testid="branch-diff-view"]'),
      };

      return {
        expectedTheme: theme,
        rootTheme,
        expectedShellRgb: shellRgb,
        shellBg,
        scrollWidth,
        clientWidth,
        gradientViolations,
        metricCount: metricEls.length,
        metricTabularOk,
        diffStatsTabularOk,
        rects,
      };
    },
    { theme: expectedTheme, shellRgb: expectedShellRgb },
  );

  assert.equal(
    report.rootTheme,
    expectedTheme,
    `expected data-theme=${expectedTheme}, got ${report.rootTheme}`,
  );
  assert.equal(
    report.shellBg,
    expectedShellRgb,
    `expected shell bg ${expectedShellRgb} in ${expectedTheme} theme, got ${report.shellBg}`,
  );
  assert.equal(
    report.gradientViolations.length,
    0,
    `decorative gradients forbidden by DESIGN.md: ${report.gradientViolations.join(", ")}`,
  );
  assert(
    report.metricCount >= 8 && report.metricTabularOk,
    `expected tabular-nums on all workflow scoreboard metrics (count=${report.metricCount})`,
  );
  assert(report.diffStatsTabularOk, "expected tabular-nums on branch-diff-stats");
  assert(
    report.scrollWidth <= report.clientWidth,
    `horizontal viewport overflow in ${expectedTheme} theme: scrollWidth=${report.scrollWidth} > clientWidth=${report.clientWidth}`,
  );
  assert(
    report.rects.canvas && report.rects.canvas.width >= 300 && report.rects.canvas.height >= 180,
    `workflow canvas clipped: ${JSON.stringify(report.rects.canvas)}`,
  );
  assert(
    report.rects.drawer && report.rects.drawer.width >= 360 && report.rects.drawer.height >= 360,
    `compare drawer clipped: ${JSON.stringify(report.rects.drawer)}`,
  );
  assert(
    report.rects.diff && report.rects.diff.width >= 320 && report.rects.diff.height >= 300,
    `branch diff view clipped: ${JSON.stringify(report.rects.diff)}`,
  );
  assert(
    report.rects.canvas.right <= report.rects.drawer.left + 1 &&
      report.rects.drawer.right <= report.rects.diff.left + 1 &&
      report.rects.diff.right <= report.clientWidth + 1,
    `panes overlap or exceed viewport: ${JSON.stringify(report.rects)} (clientWidth=${report.clientWidth})`,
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
          {
            model,
          },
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
  await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("theme-option-light").click();

  let arenaRunId = "";

  // Check 1: Quiet Rail baseline -> dispatch arena-compare -> parallel canvas + green VerifyGate + I1 disk untouched
  await runCheck(
    1,
    "Quiet Rail baseline, arena-compare fork canvas, VerifyGate stamps & untouched disk (I1)",
    async () => {
      const rail = page.getByTestId("desk-right-rail");
      await rail.waitFor({ state: "attached", timeout: 10_000 });
      assert.equal(
        await rail.getAttribute("data-empty"),
        "true",
        "rail must start data-empty=true",
      );
      assert.equal(
        await rail.evaluate((el) => el.childElementCount),
        0,
        "empty rail must contain 0 DOM children",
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

      // Wait for workflow to settle into waiting_human with 2 verified branches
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

      // Sidebar denoising: 0 workflow internal subagent threads in nav-worker-*, 1 active workflow row
      assert.equal(
        await page.locator('[data-testid^="nav-worker-"]').count(),
        0,
        "workflow internal subagent threads must never appear in left sidebar",
      );
      await page.getByTestId(`sidebar-workflow-${arenaRunId}`).waitFor({ state: "visible" });

      // Open Single-Track 2D StageLoopView: top action bar with HH:mm:ss, 0 legacy 1D dot matrix
      await page.getByTestId("view-mode-stage-loop").click();
      const topBar = page.getByTestId("workflow-top-action-bar");
      await topBar.waitFor({ state: "visible", timeout: 10_000 });
      const topBarText = (await topBar.textContent()) ?? "";
      assert(/\d{2}:\d{2}:\d{2}/.test(topBarText), `expected HH:mm:ss in top bar: ${topBarText}`);
      assert.equal(
        await page.locator('[data-testid^="stage-row-"]').count(),
        0,
        "legacy 1D dot-matrix stage rows must be completely removed",
      );

      const canvas = page.getByTestId("workflow-topology-canvas");
      await canvas.waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("workflow-lane-branch_1").waitFor({ state: "visible" });
      await page.getByTestId("workflow-lane-branch_2").waitFor({ state: "visible" });

      const passedStamps = await canvas.locator('[data-verify-status="passed"]').count();
      assert(passedStamps >= 2, `expected >= 2 passed VerifyGate stamps, got ${passedStamps}`);

      // Click a VerifyGate node on the 2D canvas -> StageNodeDrawer displays VerifyGate stdout logs
      await canvas.locator('[data-node-kind="verify_gate"]').first().click();
      const nodeDrawer = page.getByTestId("stage-node-drawer");
      await nodeDrawer.waitFor({ state: "visible", timeout: 5_000 });
      const stdoutEl = nodeDrawer.getByTestId("node-verify-stdout");
      await stdoutEl.waitFor({ state: "visible", timeout: 5_000 });
      assert(
        ((await stdoutEl.textContent()) ?? "").includes("ARENA_VERIFY_OK"),
        "node drawer must render VerifyGate stdout logs",
      );
      await nodeDrawer.getByTestId("close-stage-drawer-btn").click();

      // Click a task node on the 2D canvas -> StageNodeDrawer shows collapsed dispatch instruction block
      await canvas.locator('[data-node-kind="task"]').first().click();
      await nodeDrawer.waitFor({ state: "visible", timeout: 5_000 });
      const dispatchDetails = nodeDrawer.getByTestId("node-dispatch-instruction");
      await dispatchDetails.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(
        await dispatchDetails.getAttribute("open"),
        null,
        "node dispatch instruction block must be collapsed by default",
      );
      await dispatchDetails.locator("summary").click();
      const dispatchContent = nodeDrawer.getByTestId("node-dispatch-instruction-content");
      await dispatchContent.waitFor({ state: "visible", timeout: 5_000 });
      assert(
        ((await dispatchContent.textContent()) ?? "").includes("TAG_E2E_ARENA"),
        "node dispatch instruction block must render sanitized prompt text",
      );
      await nodeDrawer.getByTestId("close-stage-drawer-btn").click();

      // I1: Real workspace on disk MUST remain completely untouched before promotion
      assert.equal(await readFile(join(wsArena, "src", "app.mjs"), "utf8"), INITIAL_APP);
      assert.equal(existsSync(join(wsArena, "src", "alpha-notes.md")), false);
      assert.equal(existsSync(join(wsArena, "src", "beta-report.md")), false);

      return `runId=${arenaRunId}, 2 parallel lanes + ${passedStamps} passed VerifyGate stamps, disk untouched (I1)`;
    },
  );

  // Check 2: Exactly 1 aggregated AttentionRail card -> click inspect -> WorkflowCompareDrawer scoreboard
  await runCheck(
    2,
    "Single aggregated AttentionRail card jumps to WorkflowCompareDrawer scoreboard",
    async () => {
      await page.getByTestId("view-mode-chat").click();
      const rail = page.getByTestId("desk-right-rail");
      await waitUntil(async () => (await rail.getAttribute("data-empty")) === "false", {
        timeoutMs: 10_000,
        label: "attention rail populated",
      });

      const cards = rail.locator('[data-testid^="attention-item-"]');
      assert.equal(
        await cards.count(),
        1,
        "multi-branch arena join must render exactly 1 aggregated Attention card (not 2)",
      );

      const inspectBtn = rail.getByTestId("attention-inspect-workflow-btn");
      await inspectBtn.waitFor({ state: "visible", timeout: 5_000 });
      await inspectBtn.click();

      // Jumps straight to StageLoopView with WorkflowCompareDrawer open for this run
      const drawer = page.getByTestId("workflow-compare-drawer");
      await drawer.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await drawer.getAttribute("data-workflow-run-id"), arenaRunId);

      const card1 = drawer.getByTestId("workflow-branch-card-branch_1");
      const card2 = drawer.getByTestId("workflow-branch-card-branch_2");
      await card1.waitFor({ state: "visible" });
      await card2.waitFor({ state: "visible" });

      const text1 = (await card1.textContent()) ?? "";
      const text2 = (await card2.textContent()) ?? "";
      assert(text1.includes("2 个"), `branch_1 card should show 2 changed files: ${text1}`);
      assert(text2.includes("2 个"), `branch_2 card should show 2 changed files: ${text2}`);
      assert(/\+\d+/.test(text1) && /-\d+/.test(text1), `branch_1 missing +/- stats: ${text1}`);
      assert(/\+\d+/.test(text2) && /-\d+/.test(text2), `branch_2 missing +/- stats: ${text2}`);

      return "1 aggregated card -> drawer opened with both branches tabular scoreboard stats";
    },
  );

  // Check 3: Live branch diff switching + Light/Dark screenshots + DESIGN.md programmatic audit
  await runCheck(
    3,
    "Live branch diff switching, Light/Dark screenshots & DESIGN.md visual invariants",
    async () => {
      const drawer = page.getByTestId("workflow-compare-drawer");
      const diffView = page.getByTestId("branch-diff-view");

      // Click Branch 1's src/app.mjs -> verify Branch 1 diff lines & VerifyGate receipt excerpt
      await drawer
        .locator('[data-testid="workflow-branch-file-branch_1"][data-file-path="src/app.mjs"]')
        .click();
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
      await drawer
        .locator('[data-testid="workflow-branch-file-branch_2"][data-file-path="src/app.mjs"]')
        .click();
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

      // Audit Light theme (#f8f8f8) + capture full-window screenshot
      await page.getByTestId("theme-option-light").click();
      await waitUntil(
        () => page.evaluate(() => document.documentElement.dataset.theme === "light"),
        { timeoutMs: 5_000, label: "light theme active" },
      );
      await page.waitForTimeout(150);
      const lightAudit = await auditDesignInvariants(page, "light", "rgb(248, 248, 248)");
      await snap(page, "workflow-parallel-diff-light.png");

      // Audit Dark theme (#0e0e10) + capture full-window screenshot (identical viewport)
      await page.getByTestId("theme-option-dark").click();
      await waitUntil(
        () => page.evaluate(() => document.documentElement.dataset.theme === "dark"),
        { timeoutMs: 5_000, label: "dark theme active" },
      );
      await page.waitForTimeout(150);
      const darkAudit = await auditDesignInvariants(page, "dark", "rgb(14, 14, 16)");
      await snap(page, "workflow-parallel-diff-dark.png");

      // Also verify zero horizontal viewport overflow at standard 1440x900 desktop viewport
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
        const btn = document.querySelector(".wf-promote-btn");
        if (!btn) return -1;
        const raw = getComputedStyle(btn).transitionDuration.split(",")[0]?.trim() ?? "1s";
        return raw.endsWith("ms") ? Number.parseFloat(raw) : Number.parseFloat(raw) * 1000;
      });
      assert(
        reducedMs >= 0 && reducedMs <= 1,
        `prefers-reduced-motion must clamp transition duration <= 1ms, got ${reducedMs}ms`,
      );
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.getByTestId("theme-option-light").click();

      return `branch_1->branch_2 live diff OK; light=${lightAudit.shellBg} dark=${darkAudit.shellBg} overflow=0 gradients=0 reducedMotion=${reducedMs}ms`;
    },
  );

  // Check 4: Promote Branch 2 -> completed status, Quiet Rail empty, disk matches Branch 2 byte-for-byte
  await runCheck(
    4,
    "Promote branch_2 atomically updates disk, completes workflow & empties Quiet Rail",
    async () => {
      const promoteBtn = page.locator(
        '[data-testid="promote-workflow-branch-btn"][data-branch-key="branch_2"]',
      );
      await promoteBtn.waitFor({ state: "visible", timeout: 5_000 });
      await promoteBtn.click();

      // Workflow run moves to completed and branch_2 card shows promoted state
      const card2 = page.getByTestId("workflow-branch-card-branch_2");
      await waitUntil(async () => (await card2.getAttribute("data-promoted")) === "true", {
        timeoutMs: 15_000,
        label: "branch_2 promoted in UI",
      });

      const wfAfter = await apiJson(
        running.origin,
        token,
        "/api/v1/desk/projects/topic-arena?view=workflows",
      );
      assert.equal(wfAfter.status, 200);
      const completedRun = wfAfter.data.workflowRuns.find((r) => r.id === arenaRunId);
      assert.equal(completedRun?.status, "completed", "workflow run must move to completed");

      // Branch diff preview auto-cleared after successful promotion
      assert.equal(
        await page.getByTestId("branch-diff-view").count(),
        0,
        "branch-diff-view must auto-clear after promotion succeeds",
      );

      // Return to chat view -> completed workflow collapses into "历史作业" in sidebar & Quiet Rail empties
      await page.getByTestId("view-mode-chat").click();
      await page
        .getByTestId("sidebar-history-workflows-toggle-topic-arena")
        .waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(
        await page.getByTestId(`sidebar-workflow-${arenaRunId}`).count(),
        0,
        "completed workflow must move out of active sidebar rows into collapsible history",
      );
      const rail = page.getByTestId("desk-right-rail");
      await waitUntil(async () => (await rail.getAttribute("data-empty")) === "true", {
        timeoutMs: 10_000,
        label: "attention rail returns to empty",
      });
      assert.equal(
        await rail.evaluate((el) => el.childElementCount),
        0,
        "rail must have 0 children after workflow promotion",
      );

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

      return "workflow completed, Quiet Rail empty (0 children), disk matches branch_2 byte-for-byte, 0 console/page errors";
    },
  );

  // Check 5: Clicking completed or running workflow in sidebar keeps 2D canvas unobstructed (no auto CompareDrawer)
  await runCheck(
    5,
    "Clicking completed or running workflow in sidebar opens 2D canvas without CompareDrawer",
    async () => {
      await page.getByTestId("sidebar-history-workflows-toggle-topic-arena").click();
      const historyItem = page.getByTestId(`sidebar-history-workflow-${arenaRunId}`);
      await historyItem.waitFor({ state: "visible", timeout: 5_000 });
      await historyItem.click();

      await page
        .getByTestId("workflow-topology-canvas")
        .waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await page.getByTestId("workflow-compare-drawer").count(),
        0,
        "clicking a completed workflow from sidebar must not auto-open CompareDrawer",
      );

      // Dispatch a running workflow and click it from active sidebar list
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
            ],
            edges: [],
          },
        }),
      });
      assert.equal(
        runDispatch.status,
        200,
        `dispatch running workflow failed: ${JSON.stringify(runDispatch.data)}`,
      );
      const runningRunId = runDispatch.data.workflowRun.id;

      await page.getByTestId("view-mode-chat").click();
      const activeSidebarWf = page.getByTestId(`sidebar-workflow-${runningRunId}`);
      await activeSidebarWf.waitFor({ state: "visible", timeout: 10_000 });
      await activeSidebarWf.locator("button").first().click();

      await page
        .getByTestId("workflow-topology-canvas")
        .waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await page.getByTestId("workflow-compare-drawer").count(),
        0,
        "clicking a running workflow from sidebar must not auto-open CompareDrawer",
      );

      const cancelRes = await apiJson(running.origin, token, "/api/v1/desk/actions", {
        method: "POST",
        body: JSON.stringify({ action: "cancel_workflow", workflowRunId: runningRunId }),
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(
        consoleErrors.length,
        0,
        `unexpected console errors: ${consoleErrors.join(" | ")}`,
      );
      assert.equal(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join(" | ")}`);

      return `completed=${arenaRunId} & running=${runningRunId} opened clean 2D canvas without auto CompareDrawer`;
    },
  );
} finally {
  if (browser) await browser.close();
  if (running) await stopChild(running.child);
  if (fixture) await fixture.close();
  await rm(tempDir, RM_OPTS).catch(() => {});
  printSummary();
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  extractTopicWorkerId,
  isSecretaryRequest,
  sseError,
  sseHang,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const results = [];
const suiteStart = Date.now();

const { values: cli } = parseArgs({
  options: {
    screenshots: { type: "string" },
    build: { type: "boolean", default: false },
  },
});

const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}

async function runCheck(id, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ id, name, ok: true, detail, ms });
    console.log(`PASS [${id}/4] ${name} (${ms}ms): ${detail}`);
  } catch (error) {
    const ms = Date.now() - t0;
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message, ms });
    console.error(`FAIL [${id}/4] ${name} (${ms}ms): ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

async function apiJson(origin, token, path, init) {
  const headers = { Authorization: `Bearer ${token}` };
  if (init?.body) headers["Content-Type"] = "application/json";
  const t0 = Date.now();
  const res = await fetch(`${origin}${path}`, {
    ...init,
    headers: { ...headers, ...init?.headers },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  return { status: res.status, data, ms: Date.now() - t0 };
}

async function waitUntil(fn, { timeoutMs = 10_000, intervalMs = 60, label = "condition" } = {}) {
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

function collectTurns(stdoutText) {
  return stdoutText
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
}

async function loginToDesk(page, origin, token) {
  await page.goto(origin, { waitUntil: "networkidle" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
}

// Ensure dist/ is built before launching real servers + Chromium.
ensureDistBuilt({ rootDir, force: Boolean(cli.build) });

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

function seedDeskDb(pathToDb, interviewDir, researchDir) {
  const seedDb = openDatabase(pathToDb);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        workspacePath: interviewDir,
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc:
          "目标岗位：后端与 AI Agent 工程师。重点：Redis 限流熔断、线上压测容量与 SQLite 乐观锁。",
      });
      store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
        workspacePath: researchDir,
        capabilityPackIds: ["topic_memory", "project_fs"],
        autoDispatch: false,
        memoryDoc: "调研边缘缓存与本地状态持久层一致性方案。",
      });
    });
  } finally {
    seedDb.close();
  }
}

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-resilience-"));
const dbPathA = join(tempDir, "resilience-phase-a.sqlite");
const dbPathSteer = join(tempDir, "resilience-steer.sqlite");
const dbPathB = join(tempDir, "resilience-phase-b.sqlite");
const interviewDir = join(tempDir, "interview");
const researchDir = join(tempDir, "research");
await mkdir(interviewDir, { recursive: true });
await mkdir(researchDir, { recursive: true });
const token = `e2e-resilience-${randomUUID().slice(0, 8)}`;

seedDeskDb(dbPathA, interviewDir, researchDir);
seedDeskDb(dbPathSteer, interviewDir, researchDir);
seedDeskDb(dbPathB, interviewDir, researchDir);

let runningA;
let runningSteer;
let runningB1;
let runningB2;
let runningB3;
let browser;
let fixture;
let fixtureSteer;
let transientFailCount = 0;
let autoRetryDispatchCount = 0;

try {
  fixture = await startOpenAiFixture(async ({ req, res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已按要求完成后台调度。");
      } else if (userStr.includes("<desk-updates")) {
        const retryMatch = userStr.match(/kind="worker_error"[^>]*retryBudget="1"/);
        if (retryMatch) {
          autoRetryDispatchCount += 1;
          const workerMatch = userStr.match(/workerSessionId="([^"]+)"/);
          await sseToolCalls(res, [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: "topic-interview",
                ...(workerMatch?.[1] ? { workerSessionId: workerMatch[1] } : {}),
                brief: "自动重试：高并发限流与缓存压测清单",
                prompt: "收窄范围重试：补充一份高并发限流与缓存压测清单并落地活 Page",
                requiresApproval: false,
              },
            },
          ]);
        } else if (userStr.includes("worker_waiting_user")) {
          await sseText(res, "后台任务遇到方案分歧，需要你拍板决定：请选择方案 A 或方案 B。");
        } else if (userStr.includes("worker_stalled")) {
          await sseText(res, "后台调研任务超时已自动中止，建议重新派发或旁路接管。");
        } else if (userStr.includes("worker_interrupted")) {
          await sseText(
            res,
            "检测到此前执行中的架构调研任务因服务重启已中断收口，请确认是否重新派发。",
          );
        } else {
          await sseText(res, "后台任务已完成，活 Page 已更新。");
        }
      } else if (userStr.includes("需要拍板")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "整理后端面试活页方案待拍板",
              prompt: "需要拍板：整理后端系统设计面试活页，方案A或方案B请先让我二选一确认",
              requiresApproval: false,
            },
          },
        ]);
      } else if (userStr.includes("模拟可恢复异常")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "补充限流与缓存压测清单",
              prompt: "模拟可恢复异常：补充一份高并发限流与缓存压测清单",
              requiresApproval: false,
            },
          },
        ]);
      } else if (userStr.includes("模拟卡死")) {
        const isInterview = userStr.includes("架构调研");
        const targetTopicId = isInterview ? "topic-interview" : "topic-research";
        const existingWorkerId = isInterview
          ? undefined
          : extractTopicWorkerId(body, targetTopicId);
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: targetTopicId,
              ...(existingWorkerId ? { workerSessionId: existingWorkerId } : {}),
              brief: isInterview ? "执行架构调研任务" : "执行阻塞调研任务",
              prompt: isInterview
                ? "模拟卡死：服务强杀重启前正在执行的后端架构调研"
                : "模拟卡死：验证阻塞超时与接管互斥",
              requiresApproval: false,
            },
          },
        ]);
      } else {
        await sseText(res, "已收到，请告知具体主题任务。");
      }
      return;
    }

    // Worker turns
    if (lastMsg?.role === "tool") {
      await sseText(res, "已完成本轮工具执行。");
      return;
    }

    if (userStr.includes("旁路接管")) {
      await sseText(res, "收到，先暂停自动调研，已由你直接接手。");
      return;
    }

    if (userStr.includes("【用户拍板决定】")) {
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/plan.md",
            content:
              "# 后端系统设计面试方案（方案 A）\n聚焦高并发限流、熔断策略与压测基线。\n- [ ] 梳理令牌桶与熔断降级阈值",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("需要拍板")) {
      await sseToolCalls(res, [
        {
          name: "request_user_decision",
          arguments: {
            question: "请选择后端系统设计面试方案的重点方向：",
            options: ["方案 A：高并发限流与熔断深度剖析", "方案 B：分布式一致性与事务实战"],
            summary: "存在互斥方案，需用户先拍板后再落地项目文档",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("收窄范围重试")) {
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/plan.md",
            content:
              "# 高并发限流与缓存压测清单\n已完成限流阈值与缓存压测关键指标整理。\n- [ ] 核对压测基线与雪崩预案",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("模拟可恢复异常")) {
      if (transientFailCount === 0) {
        transientFailCount += 1;
        sseError(res, 500, "TRANSIENT_UPSTREAM_TIMEOUT");
        return;
      }
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/plan.md",
            content: "# 高并发限流与缓存压测清单\n已完成限流与缓存压测梳理。",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("模拟卡死")) {
      await sseHang(req, res, 60_000);
      return;
    }

    await sseText(res, "收到任务。");
  });

  fixtureSteer = await startOpenAiFixture(async ({ res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已派发持久化对比任务。");
      } else if (userStr.includes("列出全部主题")) {
        await sseText(res, "当前共有 2 个主题：个人项目调研、岗位面试准备。");
      } else if (userStr.includes("<desk-updates")) {
        await sseText(res, "后台本地持久化对比笔记已完成，已同步至主时间线供你审阅。", {
          delayMs: 120,
          chunkSize: 4,
        });
      } else if (userStr.includes("中途插话补充")) {
        await sseText(res, "收到中途插话补充，已把 SQLite WAL 写入并发纳入技术选型报告考量。");
      } else if (userStr.includes("帮我整理本地持久化对比笔记")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-research",
              brief: "整理本地持久化对比笔记",
              prompt: "帮我整理本地持久化对比笔记并写入 notes/storage.md",
              requiresApproval: false,
            },
          },
        ]);
      } else {
        await sseText(res, "已收到技术选型背景，正在梳理要点并等待补充细节。", {
          delayMs: 120,
          chunkSize: 4,
        });
      }
      return;
    }

    if (lastMsg?.role === "tool") {
      await sseText(res, "已完成持久化对比笔记。");
    } else {
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/storage.md",
            content: "# 本地持久化对比笔记\nSQLite WAL 并发性能对比。\n- [ ] 核对并发写入表现",
          },
        },
      ]);
    }
  });

  runningA = await startChild(dbPathA, token, {
    ...fixture.env,
    DESK_WORKER_IDLE_MS: "1200",
    DESK_WORKER_HARD_TIMEOUT_MS: "2200",
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Check 1: Worker waiting_user decision closure loop & background resume (absorbs p4 Check 1).
  await runCheck(1, "Worker waiting_user decision closure loop & background resume", async () => {
    await loginToDesk(page, runningA.origin, token);
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-interview").click();
    await page
      .getByTestId("desk-input")
      .fill("需要拍板：整理后端系统设计面试活页，方案A或方案B请先让我二选一确认");
    await page.getByTestId("desk-send-btn").click();

    const decisionCard = page.locator('[data-attention-type="NEED_DECISION"]').first();
    await decisionCard.waitFor({ state: "visible", timeout: 10_000 });

    const cardAttr = await decisionCard.getAttribute("data-testid");
    const attentionId = cardAttr?.replace("attention-item-", "");
    assert(attentionId, "NEED_DECISION attention id required");

    await page
      .getByTestId(`rail-decision-option-${attentionId}-0`)
      .waitFor({ state: "visible", timeout: 5_000 });
    await page
      .getByTestId(`rail-decision-option-${attentionId}-1`)
      .waitFor({ state: "visible", timeout: 5_000 });
    await page.waitForFunction(() => {
      const text = document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "";
      return text.includes("需要你拍板决定") && text.includes("方案 A");
    });

    const deskSnap = await apiJson(runningA.origin, token, "/api/v1/desk");
    assert.equal(deskSnap.status, 200);
    const interviewTopic = deskSnap.data.topics.find((t) => t.id === "topic-interview");
    const waitingWorker = interviewTopic?.workers[0];
    assert.equal(waitingWorker?.workerState, "waiting_user", "worker must enter waiting_user");
    assert.equal(waitingWorker?.lastReceipt?.status, "waiting_user");
    assert(waitingWorker?.lastReceipt?.needs_user_input, "needs_user_input must be recorded");

    await snap(page, "01-waiting-user-decision.png");

    await page.getByTestId(`rail-decision-option-${attentionId}-0`).click();
    await page.getByTestId(`rail-decision-submit-${attentionId}`).click();
    await decisionCard.waitFor({ state: "detached", timeout: 10_000 });

    const reviewCard = page.locator('[data-attention-type="READY_FOR_REVIEW"]').first();
    await reviewCard.waitFor({ state: "visible", timeout: 10_000 });

    const planPath = join(interviewDir, "notes", "plan.md");
    assert(existsSync(planPath), "notes/plan.md must be written after decision resume");
    const planText = await readFile(planPath, "utf8");
    assert(planText.includes("方案 A"), "resumed worker must apply chosen option A");

    const afterDecision = await apiJson(runningA.origin, token, "/api/v1/desk");
    const resumedWorker = afterDecision.data.topics
      .find((t) => t.id === "topic-interview")
      ?.workers.find((w) => w.id === waitingWorker.id);
    assert.equal(resumedWorker?.workerState, "done", "worker must complete cleanly after decision");

    await page.locator('[data-testid^="rail-resolve-"]').first().click();
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    return "NEED_DECISION -> option 0 submitted -> resumed to done + notes/plan.md written + rail cleared";
  });

  // Check 2: Mid-flight steer & callback preemption (zero 409 blocking, <500ms) (absorbs p5 Check 2).
  await runCheck(2, "Mid-flight steer & callback preemption (0 409, <500ms)", async () => {
    runningSteer = await startChild(dbPathSteer, token, fixtureSteer.env);

    const first = await apiJson(
      runningSteer.origin,
      token,
      "/api/v1/desk/sessions/secretary/messages",
      {
        method: "POST",
        body: JSON.stringify({
          submissionId: randomUUID(),
          topicId: "topic-research",
          text: "先同步下背景：我要整理技术选型报告",
        }),
      },
    );
    assert.equal(first.status, 200, "first async send must return 200");
    assert(first.ms < 500, `first async send took ${first.ms}ms (>= 500ms)`);

    await new Promise((resolveTimer) => setTimeout(resolveTimer, 150));

    const steered = await apiJson(
      runningSteer.origin,
      token,
      "/api/v1/desk/sessions/secretary/messages",
      {
        method: "POST",
        body: JSON.stringify({
          submissionId: randomUUID(),
          topicId: "topic-research",
          text: "中途插话补充：请把 SQLite WAL 写入并发也写进去",
        }),
      },
    );
    assert.equal(steered.status, 200, "mid-flight steer must return 200 (never 409 thread_busy)");
    assert(steered.ms < 500, `mid-flight steer took ${steered.ms}ms (>= 500ms)`);

    const steeredMsgs = await waitUntil(
      async () => {
        const snapRes = await apiJson(
          runningSteer.origin,
          token,
          "/api/v1/desk/sessions/secretary",
        );
        const msgs = snapRes.data.messages ?? [];
        const hasInitial = msgs.some((m) => m.author === "user" && m.text.includes("先同步下背景"));
        const hasSteerUser = msgs.some(
          (m) => m.author === "user" && m.text.includes("中途插话补充"),
        );
        const hasSteerBot = msgs.some((m) => m.author === "bot" && m.text.includes("中途插话"));
        return hasInitial && hasSteerUser && hasSteerBot ? msgs : null;
      },
      { timeoutMs: 10_000, intervalMs: 80, label: "steered conversation intents" },
    );
    assert(steeredMsgs.length >= 3, "both user intents and secretary steer reply must persist");

    // Dispatch a Worker whose callback turn streams slowly, then preempt mid-callback.
    const triggerWork = await apiJson(
      runningSteer.origin,
      token,
      "/api/v1/desk/sessions/secretary/messages",
      {
        method: "POST",
        body: JSON.stringify({
          submissionId: randomUUID(),
          topicId: "topic-research",
          text: "帮我整理本地持久化对比笔记",
        }),
      },
    );
    assert.equal(triggerWork.status, 200, "dispatch trigger must return 200");
    assert(triggerWork.ms < 500, `dispatch trigger took ${triggerWork.ms}ms (>= 500ms)`);

    await waitUntil(
      async () => {
        const s = await apiJson(runningSteer.origin, token, "/api/v1/desk/sessions/secretary");
        return (s.data.messages ?? []).some((m) => m.text.includes("<desk-updates"));
      },
      { timeoutMs: 8_000, intervalMs: 60, label: "worker callback <desk-updates> turn" },
    );

    const preempt = await apiJson(
      runningSteer.origin,
      token,
      "/api/v1/desk/sessions/secretary/messages",
      {
        method: "POST",
        body: JSON.stringify({
          submissionId: randomUUID(),
          topicId: "topic-interview",
          text: "列出全部主题",
        }),
      },
    );
    assert.equal(preempt.status, 200, "user message during callback must return 200 immediately");
    assert(preempt.ms < 500, `callback preemption send took ${preempt.ms}ms (>= 500ms)`);

    await waitUntil(
      async () => {
        const s = await apiJson(runningSteer.origin, token, "/api/v1/desk/sessions/secretary");
        const msgs = s.data.messages ?? [];
        const hasCallback = msgs.some((m) => m.text.includes("<desk-updates"));
        const hasPreemptUser = msgs.some(
          (m) => m.author === "user" && m.text.includes("列出全部主题"),
        );
        const hasPreemptBot = msgs.some(
          (m) => m.author === "bot" && m.text.includes("当前共有 2 个主题"),
        );
        return hasCallback && hasPreemptUser && hasPreemptBot;
      },
      { timeoutMs: 10_000, intervalMs: 80, label: "preempted reply and preserved callback" },
    );

    // Verify rendered timeline in Chromium preserves both steer + callback preemption without error banner.
    const pageSteer = await context.newPage();
    try {
      await loginToDesk(pageSteer, runningSteer.origin, token);
      await pageSteer
        .getByTestId("secretary-timeline")
        .waitFor({ state: "visible", timeout: 10_000 });
      await pageSteer.locator('[data-testid^="desk-updates-bar-"]').first().waitFor({
        state: "visible",
        timeout: 10_000,
      });
      assert.equal(
        await pageSteer.getByTestId("desk-error-banner").count(),
        0,
        "steer and callback preemption must render zero error banners",
      );
      await snap(pageSteer, "02-steer-and-preempt.png");
    } finally {
      await pageSteer.close();
    }

    const steerTurns = collectTurns(runningSteer.stdout());
    assert(steerTurns.length > 0, "steer server must emit live desk_turn telemetry");
    assert(
      steerTurns.every((t) => t.mode === "live"),
      "steer server turns must run in live mode",
    );
    assert(fixtureSteer.getRequestCount() > 0, "steer fixture must receive live requests");

    await stopChild(runningSteer.child);
    runningSteer = undefined;

    return `first=${first.ms}ms, mid-flight steer=${steered.ms}ms (0 409), callback preempt=${preempt.ms}ms, both intents preserved`;
  });

  // Check 3: Transient failure auto-retry (cap 1) + Watchdog stall red card + takeover mutual exclusion (absorbs p4 Check 2).
  await runCheck(
    3,
    "Transient auto-retry (cap 1) + Watchdog stall red card + takeover mutual exclusion",
    async () => {
      // 3a) Transient upstream 500 -> Secretary self-judges and auto-retries ONCE cleanly.
      const barsBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();
      await page.getByTestId("topic-selector").click();
      await page.getByTestId("topic-option-topic-interview").click();
      await page.getByTestId("desk-input").fill("模拟可恢复异常：补充一份高并发限流与缓存压测清单");
      await page.getByTestId("desk-send-btn").click();

      await page.waitForFunction(
        (beforeCount) => {
          const bars = [...document.querySelectorAll('[data-testid^="dispatch-bar-"]')];
          const hasAutoRetryBar =
            bars.length >= beforeCount + 2 &&
            bars.some((b) => (b.textContent ?? "").includes("自动重试："));
          const hasReview = Boolean(
            document.querySelector('[data-attention-type="READY_FOR_REVIEW"]'),
          );
          return hasAutoRetryBar && hasReview;
        },
        barsBefore,
        { timeout: 10_000 },
      );

      assert.equal(transientFailCount, 1, "transient upstream 500 must fail exactly once");
      assert.equal(autoRetryDispatchCount, 1, "auto-retry dispatch must be capped at 1");

      await page.locator('[data-testid^="rail-resolve-"]').first().click();
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

      // 3b) Hanging Worker -> Watchdog idle/hard timeout -> STALLED_OR_ERROR red card.
      await page.getByTestId("topic-selector").click();
      await page.getByTestId("topic-option-topic-research").click();
      await page.getByTestId("desk-input").fill("模拟卡死：执行长时间阻塞调研任务");
      await page.getByTestId("desk-send-btn").click();

      const stalledCard = page.locator('[data-attention-type="STALLED_OR_ERROR"]').first();
      await stalledCard.waitFor({ state: "visible", timeout: 10_000 });
      const stalledCardAttr = await stalledCard.getAttribute("data-testid");
      const stalledAttentionId = stalledCardAttr?.replace("attention-item-", "");
      assert(stalledAttentionId, "STALLED_OR_ERROR attention id required");

      await page
        .getByTestId(`rail-dismiss-${stalledAttentionId}`)
        .waitFor({ state: "visible", timeout: 5_000 });
      await page
        .getByTestId(`rail-retry-${stalledAttentionId}`)
        .waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForFunction(() => {
        const text =
          document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "";
        return text.includes("超时已自动中止") && text.includes("重新派发");
      });

      const deskStalled = await apiJson(runningA.origin, token, "/api/v1/desk");
      const researchTopic = deskStalled.data.topics.find((t) => t.id === "topic-research");
      const researchWorker = researchTopic?.workers[0];
      assert(researchWorker?.id, "research worker id required");
      assert.equal(researchWorker.workerState, "stalled");
      assert.equal(researchWorker.lastReceipt?.status, "stalled");

      await snap(page, "03-watchdog-stalled.png");

      await page.getByTestId(`rail-dismiss-${stalledAttentionId}`).click();
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

      // 3c) human_taken_over mutual exclusion: bypass intervention silences watchdog.
      await page.getByTestId("topic-selector").click();
      await page.getByTestId("topic-option-topic-research").click();
      await page.getByTestId("desk-input").fill("模拟卡死：验证接管强互斥不误报超时");
      await page.getByTestId("desk-send-btn").click();

      await page.waitForSelector(
        `[data-testid="nav-worker-${researchWorker.id}"][data-worker-status="running"]`,
        { timeout: 10_000 },
      );

      await page.getByTestId(`nav-worker-${researchWorker.id}`).click();
      await page.getByTestId("worker-control-bar").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("desk-input").fill("旁路接管：先停下自动调研，由我直接接手");
      await page.getByTestId("desk-send-btn").click();
      await page.waitForSelector(
        '[data-testid="worker-control-bar"][data-worker-state="human_taken_over"]',
        { timeout: 10_000 },
      );

      // Sleep beyond DESK_WORKER_HARD_TIMEOUT_MS (2200ms) and assert zero timeout pollution.
      await page.waitForTimeout(2600);
      assert.equal(
        await page.getByTestId("desk-right-rail").getAttribute("data-empty"),
        "true",
        "human_taken_over must silence watchdog with zero STALLED_OR_ERROR cards",
      );
      const afterMutualEx = await apiJson(runningA.origin, token, "/api/v1/desk");
      const afterWorker = afterMutualEx.data.topics
        .find((t) => t.id === "topic-research")
        ?.workers.find((w) => w.id === researchWorker.id);
      assert.equal(afterWorker?.workerState, "human_taken_over");

      return "transient 500 auto-retry (1x) -> watchdog STALLED_OR_ERROR card -> human_taken_over silenced watchdog";
    },
  );

  // Check 4: Real SIGKILL server crash & restart orphan reconciliation (absorbs p4 Check 3).
  await runCheck(4, "Real SIGKILL server crash & restart orphan reconciliation", async () => {
    runningB1 = await startChild(dbPathB, token, {
      ...fixture.env,
      DESK_WORKER_IDLE_MS: "15000",
      DESK_WORKER_HARD_TIMEOUT_MS: "25000",
    });

    const sendRes = await apiJson(
      runningB1.origin,
      token,
      "/api/v1/desk/sessions/secretary/messages",
      {
        method: "POST",
        body: JSON.stringify({
          submissionId: randomUUID(),
          topicId: "topic-interview",
          text: "模拟卡死：服务强杀重启前正在执行的后端架构调研",
        }),
      },
    );
    assert.equal(sendRes.status, 200);
    let orphanWorkerId = sendRes.data.workerSession?.id ?? "";

    orphanWorkerId = await waitUntil(
      async () => {
        const snapB1 = await apiJson(runningB1.origin, token, "/api/v1/desk");
        const interviewTopic = snapB1.data.topics.find((t) => t.id === "topic-interview");
        const w = orphanWorkerId
          ? interviewTopic?.workers.find((item) => item.id === orphanWorkerId)
          : interviewTopic?.workers.find((item) => item.workerState === "running");
        return w?.workerState === "running" ? w.id : null;
      },
      { timeoutMs: 8_000, intervalMs: 50, label: "worker entering running state before SIGKILL" },
    );
    // Allow background run setup transaction to commit before hard kill.
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 180));

    // Hard-kill server without graceful stop() hook.
    const exited = once(runningB1.child, "exit");
    runningB1.child.kill("SIGKILL");
    await exited;
    runningB1 = undefined;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 350));

    // Verify pre-restart DB still contains orphan running state on disk.
    {
      const preRestartDb = openDatabase(dbPathB);
      try {
        const orphanRow = preRestartDb
          .prepare("SELECT worker_state FROM threads WHERE id = ?")
          .get(orphanWorkerId);
        const activeRun = preRestartDb
          .prepare("SELECT id FROM runs WHERE thread_id = ? AND status = 'running'")
          .get(orphanWorkerId);
        assert.equal(
          orphanRow?.worker_state,
          "running",
          "orphan must still be running pre-restart",
        );
        assert(activeRun, "orphan worker must have an active running run pre-restart");
      } finally {
        preRestartDb.close();
      }
    }

    // Boot fresh server against same DB -> startup reconciliation must clear orphans & notify Secretary.
    runningB2 = await startChild(dbPathB, token, {
      ...fixture.env,
      DESK_WORKER_IDLE_MS: "15000",
      DESK_WORKER_HARD_TIMEOUT_MS: "25000",
    });

    const pageB = await context.newPage();
    try {
      await loginToDesk(pageB, runningB2.origin, token);

      await pageB.locator('[data-attention-type="STALLED_OR_ERROR"]').first().waitFor({
        state: "visible",
        timeout: 10_000,
      });
      await pageB.waitForSelector(
        `[data-testid="nav-worker-${orphanWorkerId}"][data-worker-status="interrupted"]`,
        { timeout: 10_000 },
      );
      await pageB.waitForFunction(
        () => {
          const timeline =
            document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "";
          return timeline.includes("因服务重启已中断");
        },
        null,
        { timeout: 10_000 },
      );

      assert.equal(
        await pageB.locator('[data-worker-status="running"]').count(),
        0,
        "zero zombie running indicators allowed in UI after restart",
      );

      const b2Snap = await apiJson(runningB2.origin, token, "/api/v1/desk");
      const allB2Workers = b2Snap.data.topics.flatMap((t) => t.workers);
      assert(
        allB2Workers.every((w) => w.workerState !== "running"),
        "zero zombie running workers allowed after restart",
      );
      const b2Worker = allB2Workers.find((w) => w.id === orphanWorkerId);
      assert.equal(b2Worker?.workerState, "stalled");
      assert.equal(b2Worker?.lastReceipt?.status, "interrupted");

      {
        const postRestartDb = openDatabase(dbPathB);
        try {
          const failedRuns = postRestartDb
            .prepare("SELECT status, failure_code FROM runs WHERE thread_id = ?")
            .all(orphanWorkerId);
          assert(failedRuns.length >= 1);
          assert(
            failedRuns.every((r) => r.status === "failed" && r.failure_code === "interrupted"),
            "all orphan worker runs must transition to failed/interrupted",
          );
        } finally {
          postRestartDb.close();
        }
      }

      await snap(pageB, "04-restart-orphan-interrupted.png");
    } finally {
      await pageB.close();
    }

    // Verify zero-cost & idempotency on a 2nd restart.
    await stopChild(runningB2.child);
    const b2Turns = collectTurns(runningB2.stdout());
    runningB2 = undefined;

    runningB3 = await startChild(dbPathB, token, TEST_LIVE_ENV);
    const b3Snap = await apiJson(runningB3.origin, token, "/api/v1/desk");
    assert.equal(
      b3Snap.data.attentionItems.filter(
        (item) => item.status === "open" && item.type === "STALLED_OR_ERROR",
      ).length,
      1,
      "orphan attention card must remain idempotent (1 open card) across restarts",
    );

    assert(b2Turns.length > 0, "restart reconciliation must trigger Secretary callback turn");
    for (const t of b2Turns) {
      assert.equal(t.mode, "live");
      assert(t.paidLlmCalls > 0);
    }
    assert.equal(
      collectTurns(runningB3.stdout()).length,
      0,
      "2nd restart must be zero-cost with no duplicate reconciliation turns",
    );

    return `orphan ${orphanWorkerId} reconciled -> interrupted badge + 0 zombie indicators + idempotent red card + callback notice`;
  });

  // Final live loopback assertion across Phase A + Phase B.
  for (const stdoutText of [runningA.stdout(), runningB3?.stdout() ?? ""]) {
    const turns = collectTurns(stdoutText);
    assert(turns.every((t) => t.mode === "live"));
  }
  assert(fixture.getRequestCount() > 0, "must exercise local OpenAI SSE HTTP fixture");
} finally {
  if (browser) await browser.close().catch(() => {});
  if (runningA) await stopChild(runningA.child).catch(() => {});
  if (runningSteer) await stopChild(runningSteer.child).catch(() => {});
  if (runningB1) await stopChild(runningB1.child).catch(() => {});
  if (runningB2) await stopChild(runningB2.child).catch(() => {});
  if (runningB3) await stopChild(runningB3.child).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  if (fixtureSteer) await fixtureSteer.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

const totalMs = Date.now() - suiteStart;
console.log(`\n=== E2E Journey 3: Resilience & Crash Recovery (${totalMs}ms) ===`);
for (const r of results) {
  console.log(`${r.ok ? "🟢" : "🔴"} [${r.id}/4] ${r.name} (${r.ms}ms) — ${r.detail}`);
}

if (results.some((r) => !r.ok) || results.length !== 4) {
  process.exitCode = 1;
}

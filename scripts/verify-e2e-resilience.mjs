import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { apiJson, collectTurns, createE2eContext, loginDeskPage } from "./verify/e2e-harness.mjs";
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
import { createDeskStreamActions } from "./verify/ui-actions.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { buildRequested, runCheck, snap, printSummary } = await createE2eContext({
  rootDir,
  totalChecks: 5,
  title: "E2E Journey 3: Resilience & Crash Recovery",
});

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

ensureDistBuilt({ rootDir, force: buildRequested });

const { createService } = await import("../dist/transport/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/contracts/agent-primitives.js");

function seedDeskDb(pathToDb, interviewDir, researchDir, seedToken) {
  const seedService = createService({
    dbPath: pathToDb,
    accessToken: seedToken,
    env: {
      ...TEST_LIVE_ENV,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    seedService.desk.store.transaction(() => {
      seedService.desk.store.ensureSecretarySession();
      seedService.desk.store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        workspacePath: interviewDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc:
          "目标岗位：后端与 AI Agent 工程师。重点：Redis 限流熔断、线上压测容量与 SQLite 乐观锁。",
      });
      seedService.desk.store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
        workspacePath: researchDir,
        capabilityPackIds: ["topic_memory", "project_fs"],
        autoDispatch: false,
        memoryDoc: "调研边缘缓存与本地状态持久层一致性方案。",
      });
    });
  } finally {
    seedService.close();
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

seedDeskDb(dbPathA, interviewDir, researchDir, token);
seedDeskDb(dbPathSteer, interviewDir, researchDir, token);
seedDeskDb(dbPathB, interviewDir, researchDir, token);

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
          name: "ask",
          arguments: {
            question: "请选择后端系统设计面试方案的重点方向：",
            options: ["方案 A：高并发限流与熔断深度剖析", "方案 B：分布式一致性与事务实战"],
            must_ask_human: true,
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
      if (transientFailCount < 3) {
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
    DESK_LLM_RETRY_BASE_MS: "20",
    DESK_WORKER_IDLE_MS: "1200",
    DESK_WORKER_HARD_TIMEOUT_MS: "2200",
  });

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const deskUi = createDeskStreamActions(page);

  // Check 1: NEED_DECISION option card + direct bottom composer reply auto-answering & collapsing card.
  await runCheck(
    1,
    "NEED_DECISION inline card + direct bottom composer reply auto-collapses card & resumes worker",
    async () => {
      await loginDeskPage(page, runningA.origin, token);
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]', {
        state: "attached",
      });

      await deskUi.selectTopic("topic-interview");
      await deskUi.sendChatMessage(
        "需要拍板：整理后端系统设计面试活页，方案A或方案B请先让我二选一确认",
      );

      const decisionCard = page.locator('[data-attention-type="NEED_DECISION"]').first();
      await decisionCard.waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("decision-option-0").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("decision-option-1").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(
        await page.getByTestId("decision-option-recommended").count(),
        0,
        "neutral A/B options without recommendation must not show 推荐 badge",
      );
      assert.equal(
        await page.getByTestId("decision-option-0").getAttribute("data-active"),
        "",
        "option 0 must stay pre-selected for quick Enter confirmation",
      );
      assert.equal(
        await page.getByTestId("composer-decision-reply-bar").count(),
        0,
        "composer must not duplicate NEED_DECISION with a separate reply bar",
      );

      await page.waitForFunction(() => {
        const text = document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "";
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

      // Direct typing in bottom composer automatically answers and collapses NEED_DECISION card!
      await deskUi.sendChatMessage("方案 A：高并发限流与熔断深度剖析");
      await decisionCard.waitFor({ state: "detached", timeout: 10_000 });
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]', {
        state: "attached",
      });

      // Wait for worker completion & quiet sidebar unread dot (no mandatory review sign-off card!)
      await page
        .locator(`[data-testid="nav-worker-${waitingWorker.id}"][data-worker-state="done"]`)
        .waitFor({ state: "visible", timeout: 15_000 });
      await page
        .locator(`[data-testid="nav-worker-${waitingWorker.id}"][data-unread="true"]`)
        .waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await page.locator('[data-attention-type="READY_FOR_REVIEW"]').count(),
        0,
        "finished worker must never render an OA review sign-off card",
      );

      const planPath = join(interviewDir, "notes", "plan.md");
      assert(existsSync(planPath), "notes/plan.md must be written after decision resume");
      const planText = await readFile(planPath, "utf8");
      assert(planText.includes("方案 A"), "resumed worker must apply chosen option A");

      const afterDecision = await apiJson(runningA.origin, token, "/api/v1/desk");
      const resumedWorker = afterDecision.data.topics
        .find((t) => t.id === "topic-interview")
        ?.workers.find((w) => w.id === waitingWorker.id);
      assert.equal(resumedWorker?.workerState, "done", "worker must complete cleanly after reply");

      // Entering coworker auto-clears unread dot
      await page.getByTestId(`nav-worker-${waitingWorker.id}`).click();
      await page.waitForSelector(
        `[data-testid="nav-worker-${waitingWorker.id}"][data-unread="false"]`,
        { timeout: 10_000 },
      );
      await page.getByTestId("nav-secretary").click();

      return "NEED_DECISION -> answered directly via bottom composer -> card auto-collapsed -> resumed to done + notes/plan.md written";
    },
  );

  // Check 2: Mid-flight steer & callback preemption (zero 409 blocking, <500ms).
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
        const hasSteerBot = msgs.some(
          (m) => m.author === "assistant" && m.text.includes("中途插话"),
        );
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
          (m) => m.author === "assistant" && m.text.includes("当前共有 2 个主题"),
        );
        return hasCallback && hasPreemptUser && hasPreemptBot;
      },
      { timeoutMs: 10_000, intervalMs: 80, label: "preempted reply and preserved callback" },
    );

    // Verify rendered single stream in Chromium preserves both steer + callback preemption without error banner.
    const pageSteer = await context.newPage();
    try {
      await loginDeskPage(pageSteer, runningSteer.origin, token);
      await pageSteer.getByTestId("stream-timeline").waitFor({ state: "visible", timeout: 10_000 });
      await pageSteer
        .locator('[data-has-updates="true"]')
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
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

  // Check 3: Transient failure auto-retry (cap 1) + Watchdog stall anomaly bar + takeover mutual exclusion.
  await runCheck(
    3,
    "Transient auto-retry (cap 1) + Watchdog STALLED_OR_ERROR bar + takeover mutual exclusion",
    async () => {
      // 3a) Transient upstream 500 -> Secretary self-judges and auto-retries ONCE cleanly.
      const barsBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();
      await deskUi.selectTopic("topic-interview");
      await deskUi.sendChatMessage("模拟可恢复异常：补充一份高并发限流与缓存压测清单");

      await page.waitForFunction(
        (beforeCount) => {
          const bars = [...document.querySelectorAll('[data-testid^="dispatch-bar-"]')];
          const hasAutoRetryBar =
            bars.length >= beforeCount + 2 &&
            bars.some((b) => (b.textContent ?? "").includes("自动重试："));
          const workerDone = Boolean(
            document.querySelector('[data-testid^="nav-worker-"][data-worker-state="done"]'),
          );
          return hasAutoRetryBar && workerDone;
        },
        barsBefore,
        { timeout: 12_000 },
      );

      assert.equal(
        transientFailCount,
        3,
        "transient upstream 500 must exhaust 1 + 2 stream retries before Secretary callback retry",
      );
      assert.equal(autoRetryDispatchCount, 1, "auto-retry dispatch must be capped at 1");
      assert.equal(
        await page.getByTestId("desk-right-rail").getAttribute("data-empty"),
        "true",
        "recovered worker completion stays quiet in De-OA rail",
      );

      // 3b) Hanging Worker -> Watchdog idle/hard timeout -> STALLED_OR_ERROR anomaly bar + DecisionInbox entry.
      await deskUi.selectTopic("topic-research");
      await deskUi.sendChatMessage("模拟卡死：执行长时间阻塞调研任务");

      const stalledCard = page.locator('[data-attention-type="STALLED_OR_ERROR"]').first();
      await stalledCard.waitFor({ state: "visible", timeout: 10_000 });
      const stalledCardAttr = await stalledCard.getAttribute("data-testid");
      const stalledAttentionId = stalledCardAttr?.replace("attention-card-", "");
      assert(stalledAttentionId, "STALLED_OR_ERROR attention id required");

      await page
        .getByTestId(`dismiss-attention-${stalledAttentionId}`)
        .waitFor({ state: "visible", timeout: 5_000 });
      await page
        .getByTestId(`retry-attention-${stalledAttentionId}`)
        .waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(
        await page.getByTestId(`decision-inbox-item-${stalledAttentionId}`).count(),
        0,
        "active topic STALLED_OR_ERROR must render only in bottom rail, not duplicated in DecisionInbox",
      );
      await page.waitForFunction(() => {
        const text = document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "";
        return text.includes("超时已自动中止") && text.includes("重新派发");
      });

      const deskStalled = await apiJson(runningA.origin, token, "/api/v1/desk");
      const researchTopic = deskStalled.data.topics.find((t) => t.id === "topic-research");
      const researchWorker = researchTopic?.workers[0];
      assert(researchWorker?.id, "research worker id required");
      assert.equal(researchWorker.workerState, "stalled");
      assert.equal(researchWorker.lastReceipt?.status, "stalled");

      await snap(page, "03-watchdog-stalled.png");

      await page.getByTestId(`dismiss-attention-${stalledAttentionId}`).click();
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]', {
        state: "attached",
      });

      // 3c) Direct human foreground message on stalled worker settles cleanly to done and silences watchdog.
      await page.getByTestId(`nav-worker-${researchWorker.id}`).click();
      await page.waitForSelector(
        `[data-testid="desk-topbar"][data-active-thread="${researchWorker.id}"]`,
        { timeout: 10_000 },
      );
      await deskUi.sendChatMessage("旁路接管：先停下自动调研，由我直接接手");
      await page.waitForSelector('[data-testid="desk-topbar"][data-worker-state="done"]', {
        timeout: 10_000,
      });

      // Sleep beyond DESK_WORKER_HARD_TIMEOUT_MS (2200ms) and assert zero timeout pollution.
      await page.waitForTimeout(2600);
      assert.equal(
        await page.getByTestId("desk-right-rail").getAttribute("data-empty"),
        "true",
        "human foreground turn must settle cleanly with zero STALLED_OR_ERROR cards",
      );
      const afterMutualEx = await apiJson(runningA.origin, token, "/api/v1/desk");
      const afterWorker = afterMutualEx.data.topics
        .find((t) => t.id === "topic-research")
        ?.workers.find((w) => w.id === researchWorker.id);
      assert.equal(afterWorker?.workerState, "done");

      return "transient 500 auto-retry (1x) -> watchdog STALLED_OR_ERROR bar -> human foreground turn settled to done without watchdog pollution";
    },
  );

  // Check 4: Real SIGKILL server crash & restart orphan reconciliation.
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
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 180));

    // Hard-kill server without graceful stop() hook.
    const exited = once(runningB1.child, "exit");
    runningB1.child.kill("SIGKILL");
    await exited;
    runningB1 = undefined;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 350));

    // Verify pre-restart DB still contains orphan running state on disk.
    {
      const preRestartDb = new DatabaseSync(dbPathB, { readOnly: true });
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
      await loginDeskPage(pageB, runningB2.origin, token);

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
            document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "";
          return timeline.includes("因服务重启已中断");
        },
        null,
        { timeout: 10_000 },
      );

      assert.equal(
        await pageB.locator('[data-worker-state="running"]').count(),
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
        const postRestartDb = new DatabaseSync(dbPathB, { readOnly: true });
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

  // Check 5: Multi-card single-keystroke isolation, 409 draft/quote preservation, out-of-order session fence, & SSE 409 resync.
  await runCheck(
    5,
    "Multi-card shortcut isolation, 409 draft/quote preservation, out-of-order session fence & SSE 409 resync",
    async () => {
      // Create 2 coworkers on topic-research and trigger concurrent NEED_DECISION cards.
      const createW1 = await apiJson(runningA.origin, token, "/api/v1/desk/sessions", {
        method: "POST",
        body: JSON.stringify({ topicId: "topic-research", name: "分歧校验甲" }),
      });
      const createW2 = await apiJson(runningA.origin, token, "/api/v1/desk/sessions", {
        method: "POST",
        body: JSON.stringify({ topicId: "topic-research", name: "分歧校验乙" }),
      });
      assert.equal(createW1.status, 201);
      assert.equal(createW2.status, 201);
      const w1Id = createW1.data.id;
      const w2Id = createW2.data.id;

      await apiJson(runningA.origin, token, `/api/v1/desk/sessions/${w1Id}/messages`, {
        method: "POST",
        body: JSON.stringify({ submissionId: randomUUID(), text: "需要拍板：方案甲二选一" }),
      });
      await apiJson(runningA.origin, token, `/api/v1/desk/sessions/${w2Id}/messages`, {
        method: "POST",
        body: JSON.stringify({ submissionId: randomUUID(), text: "需要拍板：方案乙二选一" }),
      });

      await waitUntil(
        async () => {
          const snapRes = await apiJson(runningA.origin, token, "/api/v1/desk");
          const openNeedDecisions = snapRes.data.attentionItems.filter(
            (item) =>
              item.status === "open" &&
              item.type === "NEED_DECISION" &&
              item.topicId === "topic-research",
          );
          return openNeedDecisions.length >= 2 ? openNeedDecisions : null;
        },
        { timeoutMs: 10_000, intervalMs: 60, label: "2 concurrent NEED_DECISION items" },
      );

      const context5 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page5 = await context5.newPage();
      const deskUi5 = createDeskStreamActions(page5);
      try {
        await loginDeskPage(page5, runningA.origin, token);
        await deskUi5.selectTopic("topic-research");
        await page5.waitForFunction(
          () => document.querySelectorAll('[data-attention-type="NEED_DECISION"]').length >= 2,
          null,
          { timeout: 10_000 },
        );

        // 5a (P1-1): Single keystroke "1" with 2 open NEED_DECISION cards must resolve AT MOST ONE card.
        const resolveActions = [];
        const onReq = (req) => {
          if (req.url().includes("/api/v1/desk/actions") && req.method() === "POST") {
            const body = req.postData() ?? "";
            if (body.includes('"resolve_attention"')) resolveActions.push(body);
          }
        };
        page5.on("request", onReq);
        await page5
          .locator('[data-testid="stream-timeline"]')
          .click({ position: { x: 12, y: 12 } });
        await page5.keyboard.press("1");
        await page5.waitForFunction(
          () => document.querySelectorAll('[data-attention-type="NEED_DECISION"]').length === 1,
          null,
          { timeout: 10_000 },
        );
        await page5.waitForTimeout(300);
        page5.off("request", onReq);
        assert.equal(
          resolveActions.length,
          1,
          `single keystroke must trigger exactly 1 resolve_attention, got ${resolveActions.length}`,
        );

        // 5b (P1-2): When composer resolves the remaining NEED_DECISION card and receives 409, draft & quote MUST be preserved.
        await page5.evaluate(() => {
          const zones = [
            ...document.querySelectorAll(
              '[data-testid="stream-timeline"] [data-quote-zone="stream"]',
            ),
          ];
          const prose = zones.at(-1);
          if (!prose) return;
          prose.scrollIntoView({ block: "nearest" });
          const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
          let firstText = walker.nextNode();
          while (firstText && (firstText.textContent?.trim().length ?? 0) < 2) {
            firstText = walker.nextNode();
          }
          if (!firstText) return;
          const range = document.createRange();
          range.setStart(firstText, 0);
          range.setEnd(firstText, Math.min(firstText.textContent?.length ?? 0, 10));
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          prose.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        });
        await page5
          .getByTestId("quote-selection-btn")
          .waitFor({ state: "visible", timeout: 5_000 });
        await page5.getByTestId("quote-selection-btn").click();
        await page5
          .getByTestId("composer-quote-tray")
          .waitFor({ state: "visible", timeout: 5_000 });

        let failResolveOnce = true;
        await page5.route("**/api/v1/desk/actions", async (route) => {
          if (
            failResolveOnce &&
            route.request().method() === "POST" &&
            (route.request().postData() ?? "").includes('"resolve_attention"')
          ) {
            failResolveOnce = false;
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "attention_not_open" } }),
            });
            return;
          }
          await route.continue();
        });
        await deskUi5.sendChatMessage("保留我的草稿和引用");
        await page5.getByTestId("desk-error-banner").waitFor({ state: "visible", timeout: 5_000 });
        assert.equal(
          await page5.getByTestId("chat-composer-input").inputValue(),
          "保留我的草稿和引用",
          "composer draft must be preserved when resolve_attention fails with 409",
        );
        assert.equal(
          await page5.getByTestId("composer-quote-item").count(),
          1,
          "Quote-to-Steer item must be preserved when resolve_attention fails with 409",
        );
        await page5.unroute("**/api/v1/desk/actions");

        // Retry submit cleanly -> settles remaining card and clears draft/quotes
        await page5.getByTestId("chat-send-btn").click();
        await page5.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]', {
          state: "attached",
          timeout: 10_000,
        });

        // 5c (P1-4): Delayed getSession(w1) arriving AFTER switch to w2 must NOT overwrite w2.
        await page5.route(`**/api/v1/desk/sessions/${w1Id}*`, async (route) => {
          await new Promise((r) => setTimeout(r, 450));
          await route.continue();
        });
        await page5.getByTestId(`nav-worker-${w1Id}`).click();
        await page5.waitForTimeout(30);
        await page5.getByTestId(`nav-worker-${w2Id}`).click();
        await page5.waitForSelector(`[data-testid="stream-timeline"][data-session-id="${w2Id}"]`, {
          timeout: 10_000,
        });
        await page5.waitForTimeout(600);
        assert.equal(
          await page5.getByTestId("stream-timeline").getAttribute("data-session-id"),
          w2Id,
          "delayed w1 session response must NOT overwrite active w2 timeline",
        );
        await page5.unroute(`**/api/v1/desk/sessions/${w1Id}*`);

        // 5d (P1-5): SSE offline -> missed memory creation -> 409 event_cursor_reset resync must refresh Memory pane.
        let forceSse409Once = true;
        await page5.route("**/api/v1/desk/events", async (route) => {
          if (forceSse409Once) {
            forceSse409Once = false;
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({ error: { code: "event_cursor_reset" } }),
            });
            return;
          }
          await route.continue();
        });
        await context5.setOffline(true);
        const memRes = await apiJson(runningA.origin, token, "/api/v1/desk/memory", {
          method: "POST",
          body: JSON.stringify({
            action: "create",
            scope: "topic",
            topicId: "topic-research",
            kind: "rule",
            summary: "断线重连后必须同步的规则",
            detail: "用于验证 SSE 409 重同步后刷新 Memory 子视图。",
          }),
        });
        assert.equal(memRes.status, 201);
        await context5.setOffline(false);

        await deskUi5.openMemoryInspector();
        await page5.waitForFunction(
          () =>
            (document.querySelector('[data-testid="memory-drawer"]')?.textContent ?? "").includes(
              "断线重连后必须同步的规则",
            ),
          null,
          { timeout: 10_000 },
        );
        await page5.unroute("**/api/v1/desk/events");
      } finally {
        await page5.close();
        await context5.close();
      }

      return "P1-1 single-card shortcut + P1-2 409 draft/quote preserved + P1-4 stale session fenced + P1-5 SSE 409 memory resynced";
    },
  );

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
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
    () => {},
  );
}

printSummary({ passIcon: "🟢", failIcon: "🔴" });

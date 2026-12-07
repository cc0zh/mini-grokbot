import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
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

const { values: cli } = parseArgs({
  options: {
    screenshots: { type: "string" },
  },
});

const screenshotDir = resolve(rootDir, cli.screenshots ?? "docs/screenshots/p4");
await mkdir(screenshotDir, { recursive: true });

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
    console.log(`PASS [${id}/3] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/3] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

async function apiJson(origin, token, path, init) {
  const headers = { Authorization: `Bearer ${token}` };
  if (init?.body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${origin}${path}`, {
    ...init,
    headers: { ...headers, ...init?.headers },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  return { status: res.status, data };
}

function collectTurns(stdoutText) {
  return stdoutText
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
}

// Build dist/ and run static gates before launching real servers + Chromium.
runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

function seedDeskDb(pathToDb) {
  const seedDb = openDatabase(pathToDb);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc:
          "目标岗位：后端与 AI Agent 工程师。重点：Redis 限流熔断、线上压测容量与 SQLite 乐观锁。",
      });
      store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
        capabilityPackIds: ["topic_memory", "topic_page_rw"],
        autoDispatch: false,
        memoryDoc: "调研边缘缓存与本地状态持久层一致性方案。",
      });
    });
  } finally {
    seedDb.close();
  }
}

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p4-"));
const dbPathA = join(tempDir, "p4-phase-a.sqlite");
const dbPathB = join(tempDir, "p4-phase-b.sqlite");
const token = `p4-token-${randomUUID().slice(0, 8)}`;

seedDeskDb(dbPathA);
seedDeskDb(dbPathB);

let runningA;
let runningB1;
let runningB2;
let runningB3;
let browser;
let fixture;
let transientFailedOnce = false;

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
          name: "write_page",
          arguments: {
            topicId: "topic-interview",
            change: {
              operation: "create",
              blocks: [
                "后端系统设计面试活页（方案 A）\n聚焦高并发限流、熔断策略与压测基线。",
                "- [ ] 梳理令牌桶与熔断降级阈值",
              ],
            },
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
            question: "请选择后端系统设计面试活页的重点方案：",
            options: ["方案 A：高并发限流与熔断深度剖析", "方案 B：分布式一致性与事务实战"],
            summary: "存在互斥方案，需用户先拍板后再落地活 Page",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("收窄范围重试")) {
      await sseToolCalls(res, [
        {
          name: "write_page",
          arguments: {
            topicId: "topic-interview",
            change: {
              operation: "create",
              blocks: [
                "高并发限流与缓存压测清单\n已完成限流阈值与缓存压测关键指标整理。",
                "- [ ] 核对压测基线与雪崩预案",
              ],
            },
          },
        },
      ]);
      return;
    }

    if (userStr.includes("模拟可恢复异常")) {
      if (!transientFailedOnce) {
        transientFailedOnce = true;
        sseError(res, 500, "TRANSIENT_UPSTREAM_TIMEOUT");
        return;
      }
      await sseToolCalls(res, [
        {
          name: "write_page",
          arguments: {
            topicId: "topic-interview",
            change: {
              operation: "create",
              blocks: ["高并发限流与缓存压测清单\n已完成限流与缓存压测梳理。"],
            },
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

  runningA = await startChild(dbPathA, token, {
    ...fixture.env,
    DESK_WORKER_IDLE_MS: "1200",
    DESK_WORKER_HARD_TIMEOUT_MS: "2200",
  });
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Check 1: waiting_user decision card + Secretary decision listing -> user decision -> resume & complete.
  await runCheck(1, "Worker waiting_user 拍板闭环 + 决策后后台续跑交差", async () => {
    await page.goto(runningA.origin, { waitUntil: "networkidle" });
    await page.fill("#access-token", token);
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-interview"]');
    await page.fill(
      '[data-testid="desk-input"]',
      "需要拍板：整理后端系统设计面试活页，方案A或方案B请先让我二选一确认",
    );
    await page.click('[data-testid="desk-send-btn"]');

    const decisionCard = page.locator('[data-attention-type="NEED_DECISION"]').first();
    await decisionCard.waitFor({ state: "visible", timeout: 10_000 });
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

    const cardAttr = await decisionCard.getAttribute("data-testid");
    const attentionId = cardAttr?.replace("attention-item-", "");
    assert(attentionId, "NEED_DECISION attention id required");

    const pageLinksBefore = await page.locator('[data-testid^="callback-page-link-"]').count();
    await page.click(`[data-testid="rail-decision-option-${attentionId}-0"]`);
    await page.click(`[data-testid="rail-decision-submit-${attentionId}"]`);
    await decisionCard.waitFor({ state: "detached", timeout: 10_000 });

    await page.waitForFunction(
      (minLinks) => {
        const links = document.querySelectorAll('[data-testid^="callback-page-link-"]');
        const review = document.querySelector('[data-attention-type="READY_FOR_REVIEW"]');
        return links.length > minLinks && Boolean(review);
      },
      pageLinksBefore,
      { timeout: 10_000 },
    );

    const resolveBtn = page.locator('[data-testid^="rail-resolve-"]').first();
    await resolveBtn.click();
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    return "waiting_user NEED_DECISION raised -> user decided option A -> resumed to done + Page linked";
  });

  // Check 2: Graceful transient auto-retry (ceiling=1) + Watchdog stall + human_taken_over mutual exclusion.
  await runCheck(2, "临时异常优雅自判重试（上限 1）+ 看门狗超时停滞红卡 + 接管强互斥", async () => {
    // 2a) Transient error -> Secretary self-judges and auto-retries ONCE cleanly.
    const retriesBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();
    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-interview"]');
    await page.fill(
      '[data-testid="desk-input"]',
      "模拟可恢复异常：补充一份高并发限流与缓存压测清单",
    );
    await page.click('[data-testid="desk-send-btn"]');

    await page.waitForFunction(
      (beforeBars) => {
        const bars = [...document.querySelectorAll('[data-testid^="dispatch-bar-"]')];
        const hasAutoRetryBar =
          bars.length >= beforeBars + 2 &&
          bars.some((b) => (b.textContent ?? "").includes("自动重试："));
        const hasReview = Boolean(
          document.querySelector('[data-attention-type="READY_FOR_REVIEW"]'),
        );
        return hasAutoRetryBar && hasReview;
      },
      retriesBefore,
      { timeout: 10_000 },
    );

    const resolveAfterRetry = page.locator('[data-testid^="rail-resolve-"]').first();
    await resolveAfterRetry.click();
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    // 2b) Simulated hang -> Watchdog aborts cleanly -> STALLED_OR_ERROR red card + 2-sentence callback.
    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-research"]');
    await page.fill('[data-testid="desk-input"]', "模拟卡死：执行长时间阻塞调研任务");
    await page.click('[data-testid="desk-send-btn"]');

    const stalledCard = page.locator('[data-attention-type="STALLED_OR_ERROR"]').first();
    await stalledCard.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(() => {
      const text = document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "";
      return text.includes("超时已自动中止") && text.includes("重新派发");
    });

    const deskStalled = await apiJson(runningA.origin, token, "/api/v1/desk");
    const researchTopic = deskStalled.data.topics.find((t) => t.id === "topic-research");
    const researchWorker = researchTopic?.workers[0];
    assert.equal(researchWorker?.workerState, "stalled");
    assert.equal(researchWorker?.lastReceipt?.status, "stalled");

    await snap(page, "02-watchdog-stalled.png");

    const dismissStalled = page.locator('[data-testid^="rail-dismiss-"]').first();
    await dismissStalled.click();
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    // 2c) human_taken_over mutual exclusion: bypass intervention disposes watchdog silently.
    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-research"]');
    await page.fill('[data-testid="desk-input"]', "模拟卡死：验证接管强互斥不误报超时");
    await page.click('[data-testid="desk-send-btn"]');

    assert(researchWorker?.id, "research worker id required");
    await page.waitForFunction((workerId) => {
      const nav = document.querySelector(`[data-testid="nav-worker-${workerId}"]`);
      return nav?.getAttribute("data-worker-status") === "running";
    }, researchWorker.id);

    await page.click(`[data-testid="nav-worker-${researchWorker.id}"]`);
    await page.waitForSelector('[data-testid="worker-control-bar"]');
    await page.fill('[data-testid="desk-input"]', "旁路接管：先停下自动调研，由我直接接手");
    await page.click('[data-testid="desk-send-btn"]');
    await page.waitForSelector(
      '[data-testid="worker-control-bar"][data-worker-state="human_taken_over"]',
    );

    // Sleep beyond DESK_WORKER_HARD_TIMEOUT_MS (2200ms) and assert zero timeout pollution.
    await page.waitForTimeout(2600);
    assert.equal(
      await page.locator('[data-testid="desk-right-rail"]').getAttribute("data-empty"),
      "true",
      "human_taken_over must silence watchdog with zero STALLED_OR_ERROR cards",
    );
    const afterMutualEx = await apiJson(runningA.origin, token, "/api/v1/desk");
    const afterWorker = afterMutualEx.data.topics
      .find((t) => t.id === "topic-research")
      ?.workers.find((w) => w.id === researchWorker.id);
    assert.equal(afterWorker?.workerState, "human_taken_over");

    return "transient auto-retry (1x) -> watchdog stalled + red card -> takeover silenced watchdog";
  });

  // Check 3: Real SIGKILL server restart -> startup orphan reconciliation -> zero zombies, idempotent red card.
  await runCheck(
    3,
    "服务强杀重启孤儿收口（无僵尸绿灯 + 幂等异常卡 + 秘书提示重启中断）",
    async () => {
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

      const deadline = Date.now() + 8_000;
      let sawRunningState = false;
      while (Date.now() < deadline) {
        const snapB1 = await apiJson(runningB1.origin, token, "/api/v1/desk");
        const interviewTopic = snapB1.data.topics.find((t) => t.id === "topic-interview");
        const w = orphanWorkerId
          ? interviewTopic?.workers.find((item) => item.id === orphanWorkerId)
          : interviewTopic?.workers.find((item) => item.workerState === "running");
        if (w?.workerState === "running") {
          orphanWorkerId = w.id;
          sawRunningState = true;
          break;
        }
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 50));
      }
      assert(orphanWorkerId, "dispatched workerSessionId required");
      assert(sawRunningState, "background worker must enter running state before SIGKILL");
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
      await pageB.goto(runningB2.origin, { waitUntil: "networkidle" });
      await pageB.fill("#access-token", token);
      await pageB.click('button[type="submit"]');

      await pageB.waitForSelector('[data-attention-type="STALLED_OR_ERROR"]', { timeout: 10_000 });
      await pageB.waitForFunction(
        (workerId) => {
          const nav = document.querySelector(`[data-testid="nav-worker-${workerId}"]`);
          const timeline =
            document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "";
          return (
            nav?.getAttribute("data-worker-status") === "interrupted" &&
            timeline.includes("因服务重启已中断")
          );
        },
        orphanWorkerId,
        { timeout: 10_000 },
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

      await snap(pageB, "03-restart-orphan-interrupted.png");
      await pageB.close();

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

      for (const t of b2Turns) {
        assert.equal(t.mode, "live");
        assert(t.paidLlmCalls > 0);
      }

      return `orphan ${orphanWorkerId} reconciled -> interrupted badge + idempotent red card + callback notice`;
    },
  );

  // Final live loopback assertion across Phase A + Phase B.
  for (const stdoutText of [runningA.stdout(), runningB3?.stdout() ?? ""]) {
    const turns = collectTurns(stdoutText);
    assert(turns.every((t) => t.mode === "live"));
  }
  assert(fixture.getRequestCount() > 0, "P4 must exercise local OpenAI SSE HTTP fixture");
} finally {
  if (browser) await browser.close().catch(() => {});
  if (runningA) await stopChild(runningA.child).catch(() => {});
  if (runningB1) await stopChild(runningB1.child).catch(() => {});
  if (runningB2) await stopChild(runningB2.child).catch(() => {});
  if (runningB3) await stopChild(runningB3.child).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true });
}

console.log("\n=== P4 红绿灯体检单 ===");
for (const r of results) {
  console.log(`${r.ok ? "🟢" : "🔴"} [${r.id}/3] ${r.name} — ${r.detail}`);
}

if (results.some((r) => !r.ok) || results.length !== 3) {
  process.exitCode = 1;
}

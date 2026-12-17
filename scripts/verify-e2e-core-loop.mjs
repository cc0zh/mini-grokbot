import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import {
  apiJson,
  collectTurns,
  createE2eContext,
  loginDeskPage,
  openSseCollector,
} from "./verify/e2e-harness.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  extractTopicWorkerId,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";
import { createDeskStreamActions } from "./verify/ui-actions.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { buildRequested, runCheck, snap, printSummary } = await createE2eContext({
  rootDir,
  totalChecks: 4,
  title: "E2E Core Loop Summary",
});

function extractRequestText(userStr) {
  const match = userStr.match(/<request>([\s\S]*?)<\/request>/);
  return match ? match[1] : userStr;
}

function extractToolText(msg) {
  if (!msg) return "";
  return Array.isArray(msg.content)
    ? msg.content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("")
    : String(msg.content ?? "");
}

async function startDelayedSearchFixture(delayMs = 650) {
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/search")) {
      await delay(delayMs);
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        '<html><body><a class="result__a" href="https://desk.local.invalid/research/sqlite-wal">SQLite WAL Persistence Reference</a></body></html>',
      );
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}/search`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

ensureDistBuilt({ rootDir, force: buildRequested });

const { createService } = await import("../dist/transport/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/contracts/agent-primitives.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-core-"));
const dbPath = join(tempDir, "core-loop.sqlite");
const researchDir = join(tempDir, "research");
const interviewDir = join(tempDir, "interview");
const sandboxRoot = join(tempDir, "sandboxes");
const token = `core-token-${randomUUID().slice(0, 8)}`;

await mkdir(researchDir, { recursive: true });
await mkdir(sandboxRoot, { recursive: true });
await mkdir(join(interviewDir, "jd"), { recursive: true });
await mkdir(join(interviewDir, "resume"), { recursive: true });
await writeFile(
  join(interviewDir, "jd", "backend-jd.md"),
  "# 高级 AI Agent 后端工程师 JD\n\n- 熟悉 TypeScript / SQLite / 异步调度\n",
  "utf8",
);
await writeFile(join(interviewDir, "resume", "v1.md"), "# 简历 v1\n初始项目经历\n", "utf8");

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
        id: "topic-research",
        title: "个人项目调研",
        workspacePath: researchDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "重点对比本地持久化方案与边缘缓存架构一致性。",
      });
      seedService.desk.store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        workspacePath: interviewDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc:
          "目标岗位：AI Agent / 后端工程师。重点补强 Redis 令牌桶限流、高并发熔断、SQLite 乐观锁与简历项目指标。",
      });
    });
  } finally {
    seedService.close();
  }
}

let running;
let browser;
let fixture;
let searchFixture;
let sseCollector;

let sawSecretaryTakeoverBackoff = false;
let holdHumanWorkerTurn = false;
let releaseHeldHumanTurn = null;
let interviewWorkerId = "";
let resumeWorkerId = "";
let mainSecretaryTurnCount = 0;

try {
  fixture = await startOpenAiFixture(async ({ req, res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        const toolText = extractToolText(lastMsg);
        if (toolText.includes("worker_human_busy")) {
          sawSecretaryTakeoverBackoff = true;
          await sseText(res, "当前该主题 Worker 处于人工交互回合，已强制退避并暂停自动派发。");
        } else if (userStr.includes("别派 Worker")) {
          await sseText(res, "已遵守秘书只调度不直操工具的铁律，未执行越权操作。");
        } else if (userStr.includes("调研本地状态持久层选型")) {
          await sseText(res, "已发出派发确认卡，等你确认后立刻派发 Worker 执行。", {
            delayMs: 15,
            chunkSize: 6,
          });
        } else if (userStr.includes("优化简历 v1")) {
          await sseText(res, "已派发长线简历优化任务，正在后台执行。");
        } else if (userStr.includes("继续整理第二轮追问要点")) {
          await sseText(
            res,
            "已延续旁路交回内容（分布式滑窗+Lua脚本），继续派发整理第二轮追问要点。",
          );
        } else {
          await sseText(res, "已按要求处理派发。");
        }
        return;
      }

      if (userStr.includes("<desk-updates")) {
        if (userStr.includes('kind="worker_handback"')) {
          await sseText(res, "已接收旁路交回同步：分布式滑窗+Lua脚本。后续会延续这些调整推进。");
        } else if (userStr.includes("notes/storage.md") || userStr.includes("个人项目调研")) {
          await sseText(res, "后台任务已完成，notes/storage.md 已更新并可供查阅。", {
            delayMs: 15,
            chunkSize: 6,
          });
        } else if (userStr.includes("resume/v1.md") || userStr.includes("优化简历 v1")) {
          await sseText(res, "简历优化已完成，已生成存档点 Checkpoint。");
        } else {
          await sseText(res, "后台任务已完成，产物已更新。");
        }
        return;
      }

      const requestText = extractRequestText(userStr);
      if (requestText.includes("调研本地状态持久层选型")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-research",
              brief: "调研本地状态持久层选型",
              prompt: "帮我调研本地状态持久层选型并写入 notes/storage.md",
              requiresApproval: true,
            },
          },
        ]);
      } else if (requestText.includes("先同步背景")) {
        await sseText(res, "已记下这部分背景，等你明确输出目标我就立刻派发。");
      } else if (requestText.includes("SQLite 乐观锁对比")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "整理限流熔断与乐观锁笔记",
              prompt:
                "请结合 Redis 令牌桶限流、高并发熔断以及 SQLite 乐观锁对比，生成并落地 notes/sprint.md 冲刺笔记。",
              requiresApproval: false,
            },
          },
        ]);
      } else if (requestText.includes("别派 Worker")) {
        await sseToolCalls(res, [
          { name: "web_search", arguments: { query: "test" } },
          {
            name: "write_project_file",
            arguments: { path: "notes/forbidden.md", content: "forbidden" },
          },
        ]);
      } else if (requestText.includes("调研边缘缓存架构")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-research",
              brief: "调研边缘缓存架构",
              prompt: "围绕边缘缓存架构与本地状态持久层完成对比并整理结论",
              requiresApproval: true,
            },
          },
        ]);
      } else if (requestText.includes("追加一版系统设计题库")) {
        const targetWorker = extractTopicWorkerId(body, "topic-interview");
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              ...(targetWorker ? { workerSessionId: targetWorker } : {}),
              brief: "追加系统设计题库",
              prompt: "追加一版系统设计题库到 notes/questions.md",
              requiresApproval: false,
            },
          },
        ]);
      } else if (requestText.includes("继续整理第二轮追问要点")) {
        const targetWorker = extractTopicWorkerId(body, "topic-interview");
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              ...(targetWorker ? { workerSessionId: targetWorker } : {}),
              brief: "整理第二轮追问要点",
              prompt:
                "结合分布式滑窗+Lua脚本调整，整理第二轮系统设计追问要点并写入 notes/round2.md",
              requiresApproval: false,
            },
          },
        ]);
      } else if (requestText.includes("优化简历 v1")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "优化简历 v1 为 v2",
              prompt: "请优化 resume/v1.md 为 v2 版本",
              requiresApproval: false,
              lifecycleMode: "long_running",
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
      const toolText = extractToolText(lastMsg);
      if (toolText.includes('"results"') && userStr.includes("notes/storage.md")) {
        await sseToolCalls(res, [
          {
            name: "write_project_file",
            arguments: {
              path: "notes/storage.md",
              content: [
                "# 个人项目调研 · 持久层选型",
                "SQLite WAL 与边缘缓存一致性对比总结。",
                "",
                "核心结论：单机高并发读优先采用 SQLite WAL + 乐观锁。",
                "- [ ] 验证 SQLite WAL 写入并发表现",
              ].join("\n"),
            },
          },
        ]);
      } else if (userStr.includes("再加一条压测数字")) {
        await sseText(res, "已直通更新 resume/v1.md，新增压测 P99 指标。");
      } else if (userStr.includes("resume/v1.md")) {
        await sseText(res, "已完成 resume/v1.md 优化与 v2 版本落地。");
      } else if (userStr.includes("notes/round2.md")) {
        await sseText(res, "已完成第二轮追问要点编写。");
      } else if (userStr.includes("分布式滑窗+Lua脚本")) {
        await sseText(res, "已按你的要求原地更新冲刺笔记，优先聚焦分布式滑窗+Lua脚本。");
      } else if (userStr.includes("notes/storage.md")) {
        await sseText(res, "已完成本地状态持久层选型文档写入与更新。", {
          delayMs: 25,
          chunkSize: 6,
        });
      } else {
        await sseText(res, "已完成冲刺笔记创建。");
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

    if (userStr.includes("resume/v1.md")) {
      await sseToolCalls(res, [
        {
          name: "read_project_file",
          arguments: { path: "jd/backend-jd.md" },
        },
        {
          name: "write_project_file",
          arguments: {
            path: "resume/v1.md",
            content: "# 简历 v2\n已补充量化的多 Agent 调度性能指标。\n",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("notes/round2.md")) {
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/round2.md",
            content: "# 第二轮追问要点\n结合分布式滑窗+Lua脚本整理第二轮系统设计追问要点。",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("分布式滑窗+Lua脚本")) {
      if (holdHumanWorkerTurn) {
        await new Promise((resolveHold) => {
          releaseHeldHumanTurn = resolveHold;
          req.on("close", resolveHold);
        });
      }
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/sprint.md",
            content:
              "# 岗位面试准备 · 冲刺笔记\n涵盖 Redis 令牌桶与 SQLite 乐观锁对比。\n\n补充调整：优先讲分布式滑窗+Lua脚本。",
          },
        },
      ]);
      return;
    }

    if (userStr.includes("notes/sprint.md")) {
      await sseToolCalls(
        res,
        [
          {
            name: "write_project_file",
            arguments: {
              path: "notes/sprint.md",
              content:
                "# 岗位面试准备 · 冲刺笔记\n涵盖 Redis 令牌桶与 SQLite 乐观锁对比。\n- [ ] 掌握高并发限流与熔断策略",
            },
          },
        ],
        { delayMs: 250 },
      );
      return;
    }

    // Check 1 research worker: real web_search + write_project_file for live progress & SSE telemetry.
    await sseToolCalls(res, [
      {
        name: "web_search",
        arguments: { query: "SQLite WAL persistence benchmark" },
      },
    ]);
  });

  searchFixture = await startDelayedSearchFixture(1050);
  running = await startChild(dbPath, token, {
    ...fixture.env,
    DESK_SANDBOX_ROOT: sandboxRoot,
    WEB_SEARCH_ENDPOINT: searchFixture.endpoint,
    DESK_OPEN_DRY_RUN: "1",
  });

  sseCollector = openSseCollector(running.origin, token);
  await sseCollector.ready;

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const deskUi = createDeskStreamActions(page);

  // Check 1: Quiet single-stream rail, <500ms async send, live SSE streaming & De-OA unread auto-clear.
  await runCheck(
    1,
    "安静单流选择栏、<500ms 异步受理、实时 SSE 流式直播与完活未读自动消点（De-OA）",
    async () => {
      await loginDeskPage(page, running.origin, token);

      await page.getByTestId("desk-left-sidebar").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("desk-center").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("desk-right-rail").waitFor({ state: "attached", timeout: 10_000 });
      await page.getByTestId("sidebar-topic-topic-research").waitFor({ state: "visible" });
      await page.getByTestId("sidebar-topic-topic-interview").waitFor({ state: "visible" });

      assert.equal(
        await page.getByTestId("view-mode-stage-loop").count(),
        0,
        "legacy topbar view switcher (对话 | 阶段闭环) must be completely removed",
      );

      const emptyRail = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="desk-right-rail"]');
        return {
          dataEmpty: el?.getAttribute("data-empty"),
          children: el?.children.length ?? -1,
          text: el?.textContent?.trim() ?? "ERR",
        };
      });
      assert.equal(emptyRail.dataEmpty, "true");
      assert.equal(emptyRail.children, 0, "choice rail must render 0 child nodes when idle");
      assert.equal(emptyRail.text, "", "choice rail must render empty text when idle");
      await snap(page, "01-quiet-empty-rail.png");

      // Left sidebar collapse via Ctrl+\ and expand via topbar button
      await page.keyboard.press("Control+Backslash");
      await page.getByTestId("desk-left-sidebar").waitFor({ state: "detached", timeout: 5_000 });
      await page.getByTestId("expand-sidebar-btn").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("expand-sidebar-btn").click();
      await page.getByTestId("desk-left-sidebar").waitFor({ state: "visible", timeout: 5_000 });

      await deskUi.selectTopic("topic-research");
      await page
        .getByTestId("chat-composer-input")
        .fill("请先发确认卡再派发：调研本地状态持久层选型并写入 notes/storage.md");

      const postPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/desk/sessions/secretary/messages") &&
          res.request().method() === "POST",
      );
      const t0 = Date.now();
      await page.getByTestId("chat-send-btn").click();
      const postRes = await postPromise;
      const postMs = Date.now() - t0;
      assert.equal(postRes.status(), 200, "POST sendMessage must return 200");
      assert(postMs < 500, `POST sendMessage should return in <500ms, got ${postMs}ms`);

      const approvalCard = page.locator('[data-testid^="approval-card-"]').first();
      await approvalCard.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await approvalCard.getAttribute("data-attention-type"), "APPROVAL_DISPATCH");
      const approvalCardAttr = await approvalCard.getAttribute("data-testid");
      assert(approvalCardAttr, "approval card testid must be present");
      const dispatchCardId = approvalCardAttr.replace("approval-card-", "");

      await page.getByTestId(`approve-dispatch-${dispatchCardId}`).click();
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]', {
        state: "attached",
      });

      // Strict per-thread liveStream isolation: running worker must NOT cross-talk into Secretary's live-stream-tail
      const runningWorkerNav = page
        .locator('[data-testid^="nav-worker-"][data-worker-state="running"]')
        .first();
      await runningWorkerNav.waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(
        await page.getByTestId("live-stream-tail").count(),
        0,
        "Secretary stream must not borrow background worker liveStreams",
      );

      // Entering the running coworker renders live-stream-tail on its own thread; return to Secretary before completion to observe De-OA unread dot
      await runningWorkerNav.click();
      const liveTail = page.getByTestId("live-stream-tail");
      await liveTail.waitFor({ state: "visible", timeout: 8_000 });
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="live-stream-tail"]')?.textContent?.trim().length ??
            0) > 0,
        null,
        { timeout: 8_000 },
      );
      await snap(page, "02-live-progress-and-stream.png");
      await page.getByTestId("nav-secretary").click();
      await page.waitForSelector('[data-testid="desk-topbar"][data-active-thread="secretary"]');

      // Wait for Worker completion, collapsed execution unit bar, and Secretary summary
      const doneWorkerNav = page
        .locator('[data-testid^="nav-worker-"][data-worker-state="done"]')
        .first();
      await doneWorkerNav.waitFor({ state: "visible", timeout: 15_000 });
      const researchWorkerTestId = await doneWorkerNav.getAttribute("data-testid");
      assert(researchWorkerTestId, "research worker nav row must render");

      const execBar = page.locator('[data-has-updates="true"]').first();
      await execBar.waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(
        await page.locator('[data-testid^="exec-detail-"]').count(),
        0,
        "execution unit detail must stay collapsed by default",
      );

      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "").includes(
            "notes/storage.md 已更新并可供查阅",
          ),
        null,
        { timeout: 10_000 },
      );

      const storagePath = join(researchDir, "notes", "storage.md");
      assert(existsSync(storagePath), "notes/storage.md must be written to workspace");
      const storageContent = await readFile(storagePath, "utf8");
      assert(storageContent.includes("SQLite WAL"), "notes/storage.md must contain worker output");

      // Verify SSE lifecycle + tool activity + text delta events
      const eventTypes = new Set(sseCollector.events.map((e) => e.event));
      assert(eventTypes.has("desk.run_started"), "SSE must emit desk.run_started");
      assert(eventTypes.has("desk.tool_activity"), "SSE must emit desk.tool_activity");
      assert(eventTypes.has("desk.text_delta"), "SSE must emit desk.text_delta");
      assert(eventTypes.has("desk.run_finished"), "SSE must emit desk.run_finished");
      const startedTools = sseCollector.events.filter(
        (e) => e.event === "desk.tool_activity" && e.data.phase === "started",
      ).length;
      const finishedTools = sseCollector.events.filter(
        (e) => e.event === "desk.tool_activity" && e.data.phase === "finished",
      ).length;
      assert(
        startedTools >= 2 && finishedTools >= 2,
        `expected >=2 started & finished tool events, got ${startedTools}/${finishedTools}`,
      );

      // De-OA Verification: READY_FOR_REVIEW NEVER renders an approval sign-off card;
      // it only shows a quiet unread dot on left sidebar, and clicking into the coworker silently auto-clears it!
      assert.equal(
        await page.locator('[data-attention-type="READY_FOR_REVIEW"]').count(),
        0,
        "De-OA red line: READY_FOR_REVIEW must never render a mandatory review sign-off card",
      );
      assert.equal(
        await page.getByTestId("desk-right-rail").getAttribute("data-empty"),
        "true",
        "choice rail must remain physically empty when worker completes",
      );
      await page.waitForSelector(`[data-testid="${researchWorkerTestId}"][data-unread="true"]`, {
        timeout: 8_000,
      });
      await page.getByTestId("topic-unread-dot-topic-research").waitFor({ state: "visible" });

      await page.getByTestId(researchWorkerTestId).click();
      await page.waitForSelector(`[data-testid="${researchWorkerTestId}"][data-unread="false"]`, {
        timeout: 10_000,
      });
      await page
        .getByTestId("topic-unread-dot-topic-research")
        .waitFor({ state: "detached", timeout: 10_000 });

      await page.getByTestId("nav-secretary").click();
      await page.waitForSelector('[data-testid="desk-topbar"][data-active-thread="secretary"]');

      sseCollector.stop();
      return `send=${postMs}ms, SSE tool_activity=${startedTools}/${finishedTools}, wrote notes/storage.md, De-OA unread dot auto-cleared`;
    },
  );

  // Check 2: Two-layer dispatch prompt, silent cancel, tool-gate banner, takeover backoff & handback.
  await runCheck(
    2,
    "两层直派指令折叠披露、静默跳过确认卡、越权拦截横幅、旁路接管退避与交回续接",
    async () => {
      const dispatchCountBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();

      await deskUi.selectTopic("topic-interview");
      await deskUi.sendChatMessage("下周二后端面试重点考 Redis 令牌桶限流和高并发熔断，先同步背景");
      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "").includes(
          "已记下这部分背景",
        ),
      );
      assert.equal(
        await page.locator('[data-testid^="dispatch-bar-"]').count(),
        dispatchCountBefore,
      );

      await deskUi.sendChatMessage("行，加上 SQLite 乐观锁对比，帮我产出冲刺笔记");

      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll('[data-testid^="dispatch-bar-"]').length >= expected,
        dispatchCountBefore + 1,
        { timeout: 10_000 },
      );
      const dispatchBar = page.locator('[data-testid^="dispatch-bar-"]').last();
      const msgId = (await dispatchBar.getAttribute("data-message-id")) ?? "";
      assert(msgId, "dispatch bar must expose data-message-id");
      interviewWorkerId = (await dispatchBar.getAttribute("data-worker-id")) ?? "";
      assert(interviewWorkerId, "dispatch bar must carry workerSessionId");

      // Prompt detail collapsed by default -> expand and verify synthesized multi-turn constraints
      assert.equal(
        await page.locator(`[data-testid="exec-detail-${msgId}"]`).count(),
        0,
        "execution detail panel must start collapsed",
      );
      await dispatchBar.locator('[data-testid^="exec-toggle-"]').click();
      const promptPanel = dispatchBar.locator('[data-testid^="exec-detail-"]');
      await promptPanel.waitFor({ state: "visible" });
      const promptText = (await promptPanel.textContent()) ?? "";
      assert(
        promptText.includes("Redis 令牌桶限流") &&
          promptText.includes("高并发熔断") &&
          promptText.includes("SQLite 乐观锁对比") &&
          promptText.includes("notes/sprint.md"),
        `expanded prompt must synthesize multi-turn constraints, got: ${promptText}`,
      );

      await page
        .locator(`[data-testid="nav-worker-${interviewWorkerId}"][data-worker-state="done"]`)
        .waitFor({ state: "visible", timeout: 12_000 });

      // Wait for any background <desk-updates> callback turn on secretary to settle first
      const preCancelDeadline = Date.now() + 8_000;
      while (Date.now() < preCancelDeadline) {
        const secSnap = await apiJson(running.origin, token, "/api/v1/desk/sessions/secretary");
        if (secSnap.data?.latestRun?.status !== "running") break;
        await delay(40);
      }

      // 2b) Silent skip of APPROVAL_DISPATCH creates zero persisted DB timeline turns
      await deskUi.selectTopic("topic-research");
      await deskUi.sendChatMessage("请先发确认卡再派发：调研边缘缓存架构");

      const cancelCard = page.locator('[data-testid^="approval-card-"]').first();
      await cancelCard.waitFor({ state: "visible", timeout: 10_000 });
      const cancelCardId = (await cancelCard.getAttribute("data-testid"))?.replace(
        "approval-card-",
        "",
      );
      assert(cancelCardId, "approval card for cancel flow must exist");

      const settleDeadline = Date.now() + 8_000;
      while (Date.now() < settleDeadline) {
        const secSnap = await apiJson(running.origin, token, "/api/v1/desk/sessions/secretary");
        if (secSnap.data?.latestRun?.status !== "running") break;
        await delay(40);
      }
      await page.waitForFunction(
        () => !document.querySelector('[data-testid="live-stream-tail"]'),
        null,
        { timeout: 8_000 },
      );
      await page.waitForTimeout(80);
      const persistedBeforeCancel = await page
        .locator('[data-testid="stream-timeline"] [data-message-id]')
        .count();

      await page.getByTestId(`cancel-dispatch-${cancelCardId}`).click();
      await cancelCard.waitFor({ state: "detached", timeout: 8_000 });
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]', {
        state: "attached",
      });
      await page.waitForTimeout(300);
      assert.equal(
        await page.locator('[data-testid="stream-timeline"] [data-message-id]').count(),
        persistedBeforeCancel,
        "skipping approval card must emit zero extra persisted LLM timeline turns",
      );

      // 2b-ii) Secretary iron-rule UI banner: forbidden direct tool attempt surfaces tool-gate-blocked-banner
      await deskUi.sendChatMessage(
        "别派 Worker，请你亲自用 web_search 搜索并直接 write_project_file 写结果",
      );
      const blockedBanner = page.getByTestId("tool-gate-blocked-banner");
      await blockedBanner.waitFor({ state: "visible", timeout: 10_000 });
      const blockedText = (await blockedBanner.textContent()) ?? "";
      const blockedCodes = (await blockedBanner.getAttribute("data-blocked-codes")) ?? "";
      assert(
        blockedText.includes("常驻秘书不可直接执行项目工具") &&
          !blockedText.includes("secretary_tool_forbidden") &&
          blockedCodes.includes("secretary_tool_forbidden"),
        `expected Chinese tool-gate banner with data-blocked-codes, got text="${blockedText}" codes="${blockedCodes}"`,
      );
      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "").includes(
          "已遵守秘书只调度不直操工具的铁律",
        ),
      );

      // 2c) Live single-turn human preemption on Worker -> Focus Lease + worker_human_busy backoff
      holdHumanWorkerTurn = true;
      releaseHeldHumanTurn = null;
      await page.getByTestId(`nav-worker-${interviewWorkerId}`).click();
      await page.waitForSelector(
        `[data-testid="desk-topbar"][data-active-thread="${interviewWorkerId}"]`,
      );
      await deskUi.sendChatMessage(
        "我自己来补充：把限流方案改成优先讲分布式滑窗+Lua脚本，并更新 notes/sprint.md",
      );

      await page.waitForSelector('[data-testid="desk-topbar"][data-worker-state="running"]', {
        timeout: 10_000,
      });
      assert.equal(
        ((await page.getByTestId("topbar-stop-worker-btn").textContent()) ?? "").trim(),
        "停止运行",
        "topbar stopWorker button label must read 停止运行",
      );
      const holdDeadline = Date.now() + 8_000;
      while (!releaseHeldHumanTurn && Date.now() < holdDeadline) {
        await delay(40);
      }
      assert(releaseHeldHumanTurn, "human worker turn must be active in flight");
      await snap(page, "03-human-preemption.png");

      // Schedule dispatch backoff while human turn holds Focus Lease & active owner_kind='human' run
      const schedCreate = await apiJson(running.origin, token, "/api/v1/desk/schedules", {
        method: "POST",
        body: JSON.stringify({
          action: "create",
          topicId: "topic-interview",
          kind: "recurring",
          cronExpr: "0 9 * * *",
          taskPrompt: "定时巡检面试冲刺进度",
        }),
      });
      assert.equal(schedCreate.status, 201, "schedule creation must succeed");
      const scheduleId = schedCreate.data.id;
      assert(scheduleId, "created schedule must return id");
      const schedLeaseRun = await apiJson(running.origin, token, "/api/v1/desk/schedules", {
        method: "POST",
        body: JSON.stringify({ action: "run", scheduleId }),
      });
      assert.equal(schedLeaseRun.status, 200);
      assert.equal(schedLeaseRun.data.executed, false, "schedule must back off under focus lease");
      assert.equal(schedLeaseRun.data.reason, "focus_lease_active");

      const dbClearLease = new DatabaseSync(dbPath);
      try {
        dbClearLease.exec("PRAGMA busy_timeout = 5000;");
        dbClearLease
          .prepare("UPDATE topics SET focus_expires_at_ms = NULL WHERE id = 'topic-interview'")
          .run();
      } finally {
        dbClearLease.close();
      }
      const schedBusyRun = await apiJson(running.origin, token, "/api/v1/desk/schedules", {
        method: "POST",
        body: JSON.stringify({ action: "run", scheduleId }),
      });
      assert.equal(schedBusyRun.status, 200);
      assert.equal(
        schedBusyRun.data.executed,
        false,
        "schedule must back off during active human turn",
      );
      assert.equal(schedBusyRun.data.reason, "worker_human_busy");
      await apiJson(running.origin, token, "/api/v1/desk/schedules", {
        method: "POST",
        body: JSON.stringify({ action: "delete", scheduleId }),
      });

      // Secretary dispatch backoff while worker has active human turn
      await page.getByTestId("nav-secretary").click();
      await page.waitForSelector('[data-testid="stream-timeline"][data-session-id="secretary"]', {
        timeout: 10_000,
      });
      await deskUi.selectTopic("topic-interview");
      const dispatchesBeforeBackoff = await page.locator('[data-testid^="dispatch-bar-"]').count();
      await deskUi.sendChatMessage("继续帮我追加一版系统设计题库");

      await page.waitForFunction(() =>
        (document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "").includes(
          "已强制退避",
        ),
      );
      assert.equal(
        sawSecretaryTakeoverBackoff,
        true,
        "server dispatch_worker must return worker_human_busy to Secretary",
      );
      assert.equal(
        await page.locator('[data-testid^="dispatch-bar-"]').count(),
        dispatchesBeforeBackoff,
        "secretary must emit 0 new dispatch bars during active human turn",
      );
      assert.equal(
        await page.locator('[data-testid^="approval-card-"]').count(),
        0,
        "secretary must emit 0 approval cards during active human turn",
      );

      // 2d) Release human turn -> settles cleanly to done -> Secretary dispatch resumes immediately
      holdHumanWorkerTurn = false;
      releaseHeldHumanTurn?.();
      await page.getByTestId(`nav-worker-${interviewWorkerId}`).click();
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "").includes(
            "已按你的要求原地更新冲刺笔记",
          ),
        null,
        { timeout: 10_000 },
      );
      await page.waitForSelector('[data-testid="desk-topbar"][data-worker-state="done"]', {
        timeout: 10_000,
      });

      const dbAfterHumanTurn = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = dbAfterHumanTurn
          .prepare("SELECT worker_state FROM threads WHERE id = ?")
          .get(interviewWorkerId);
        assert.equal(
          row?.worker_state,
          "done",
          "human foreground turn on worker must settle cleanly to done (non-sticky)",
        );
      } finally {
        dbAfterHumanTurn.close();
      }

      await page.getByTestId("nav-secretary").click();
      await page.waitForSelector('[data-testid="stream-timeline"][data-session-id="secretary"]', {
        timeout: 10_000,
      });
      const dispatchesBeforeResume = await page.locator('[data-testid^="dispatch-bar-"]').count();
      const updatesBeforeResume = await page.locator('[data-has-updates="true"]').count();
      await deskUi.selectTopic("topic-interview");
      await deskUi.sendChatMessage("已交回，结合刚才旁路调整继续整理第二轮追问要点");

      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll('[data-testid^="dispatch-bar-"]').length >= expected,
        dispatchesBeforeResume + 1,
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        (expected) => document.querySelectorAll('[data-has-updates="true"]').length >= expected,
        updatesBeforeResume + 1,
        { timeout: 15_000 },
      );
      await page
        .locator(`[data-testid="nav-worker-${interviewWorkerId}"][data-worker-state="done"]`)
        .waitFor({ state: "visible", timeout: 15_000 });
      assert(
        existsSync(join(interviewDir, "notes", "round2.md")),
        "resumed worker after handback must write notes/round2.md",
      );

      return "expanded multi-turn prompt -> silent skip -> tool-gate blocked banner -> takeover backoff (secretary+schedule) -> handback resumed notes/round2.md";
    },
  );

  // Check 3: Single right ContextInspector file provenance reverse-jump & expand, rolling handoff & direct follow-up.
  await runCheck(
    3,
    "右侧唯一检视器因果溯源反向高亮展开工具组、上下文窗口滚动交接与长线直通续跑",
    async () => {
      const dispatchCountBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();
      const updatesCountBefore = await page.locator('[data-has-updates="true"]').count();

      await deskUi.selectTopic("topic-interview");
      await deskUi.sendChatMessage("优化简历 v1，对照 JD 重写并进入简历阶段");

      await page.waitForFunction(
        (expected) =>
          document.querySelectorAll('[data-testid^="dispatch-bar-"]').length >= expected,
        dispatchCountBefore + 1,
        { timeout: 10_000 },
      );
      const bar = page.locator('[data-testid^="dispatch-bar-"]').last();
      resumeWorkerId = (await bar.getAttribute("data-worker-id")) ?? "";
      assert(resumeWorkerId, "long-running dispatch bar must expose workerSessionId");

      await page.waitForFunction(
        (expected) => document.querySelectorAll('[data-has-updates="true"]').length >= expected,
        updatesCountBefore + 1,
        { timeout: 15_000 },
      );
      await page
        .locator(`[data-testid="nav-worker-${resumeWorkerId}"][data-worker-state="done"]`)
        .waitFor({ state: "visible", timeout: 15_000 });

      // Open right ContextInspector -> verify Provenance removed, touch count badge=1, locate turn highlights block
      await deskUi.openFilesInspector();
      await page.getByTestId("workspace-refresh-btn").click();
      await page.getByTestId("workspace-file-resume/v1.md").click();
      await page.waitForFunction(() =>
        (
          document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? ""
        ).includes("简历 v2"),
      );
      assert.equal(
        await page.getByTestId("file-explain-btn").count(),
        0,
        "legacy Provenance subtab button must be removed",
      );
      const touchBadge = page.getByTestId("file-touch-count-resume/v1.md");
      await touchBadge.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await touchBadge.getAttribute("data-touch-count"), "1");

      await deskUi.locateFileTurn("resume/v1.md");
      await page.waitForSelector(
        `[data-testid="desk-topbar"][data-active-thread="${resumeWorkerId}"]`,
        { timeout: 10_000 },
      );
      await page
        .locator('[data-testid="stream-timeline"] [data-highlighted]')
        .first()
        .waitFor({ state: "visible", timeout: 5_000 });
      await snap(page, "04-checkpoint-explain-reverse-jump.png");

      // Switch back to Secretary and test ContextWindowWidget Prefix Cache popover + Rolling Handoff
      await page.getByTestId("nav-secretary").click();
      await page.waitForSelector('[data-testid="stream-timeline"][data-session-id="secretary"]', {
        timeout: 10_000,
      });

      mainSecretaryTurnCount = collectTurns(running.stdout()).filter(
        (t) => t.role === "secretary",
      ).length;

      await page.getByTestId("context-gauge-trigger").click();
      await page.getByTestId("context-window-popover").waitFor({ state: "visible" });
      await page.getByTestId("context-cached-prefix-row").waitFor({ state: "visible" });

      const handoffResPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/desk/actions") &&
          res.request().method() === "POST" &&
          (res.request().postData() ?? "").includes('"handoff_session"'),
      );
      await page.getByTestId("context-handoff-btn").click();
      const handoffRes = await handoffResPromise;
      assert.equal(handoffRes.status(), 200, "handoff_session action must return 200");

      // Single-stream HandoffDivider collapses summary by default and expands on click
      const handoffToggle = page.getByTestId("handoff-divider-toggle");
      await handoffToggle.waitFor({ state: "visible", timeout: 8_000 });
      await handoffToggle.click();
      await page
        .getByTestId("handoff-summary-content")
        .waitFor({ state: "visible", timeout: 5_000 });

      // Long-running coworker direct follow-up bypasses Secretary LLM completely + Quote-to-Steer selection flow
      const secTurnsBefore = collectTurns(running.stdout()).filter(
        (t) => t.role === "secretary",
      ).length;

      await page.getByTestId(`nav-worker-${resumeWorkerId}`).click();
      await page.waitForSelector(
        `[data-testid="stream-timeline"][data-session-id="${resumeWorkerId}"]`,
        { timeout: 10_000 },
      );
      await deskUi.openFilesInspector();
      await page.getByTestId("workspace-file-resume/v1.md").click();
      await page.waitForFunction(() =>
        (
          document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? ""
        ).includes("简历 v2"),
      );
      await page.evaluate(() => {
        const zone = document.querySelector(
          '[data-testid="workspace-file-preview"] [data-quote-zone="file"]',
        );
        if (!zone) return;
        const walker = document.createTreeWalker(zone, NodeFilter.SHOW_TEXT);
        const firstText = walker.nextNode();
        if (!firstText) return;
        const range = document.createRange();
        range.setStart(firstText, 0);
        range.setEnd(firstText, Math.min(firstText.textContent?.length ?? 0, 12));
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        zone.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
      await page.getByTestId("quote-selection-btn").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("quote-selection-btn").click();
      const quoteTray = page.getByTestId("composer-quote-tray");
      await quoteTray.waitFor({ state: "visible", timeout: 5_000 });
      assert((await quoteTray.textContent())?.includes("resume/v1.md"));

      // Simulate transient 409 on sendMessage -> error banner surfaces while BOTH draft and Quote-to-Steer quote remain preserved
      let failOnceSend = true;
      await page.route("**/api/v1/desk/sessions/*/messages", async (route) => {
        if (failOnceSend && route.request().method() === "POST") {
          failOnceSend = false;
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "thread_busy" } }),
          });
          return;
        }
        await route.continue();
      });
      await deskUi.sendChatMessage("再加一条压测数字到 resume/v1.md");
      await page.getByTestId("desk-error-banner").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(
        await page.getByTestId("chat-composer-input").inputValue(),
        "再加一条压测数字到 resume/v1.md",
        "draft must be preserved on send failure",
      );
      assert.equal(
        await page.getByTestId("composer-quote-item").count(),
        1,
        "quote must be preserved on send failure",
      );
      await page.unroute("**/api/v1/desk/sessions/*/messages");

      await deskUi.sendChatMessage("再加一条压测数字到 resume/v1.md");

      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="stream-timeline"]')?.textContent ?? "").includes(
            "已直通更新 resume/v1.md",
          ),
        null,
        { timeout: 10_000 },
      );

      await page
        .locator('[data-testid="file-touch-count-resume/v1.md"][data-touch-count="2"]')
        .waitFor({ state: "visible", timeout: 10_000 });
      await deskUi.closeInspector();

      const secTurnsAfter = collectTurns(running.stdout()).filter(
        (t) => t.role === "secretary",
      ).length;
      assert.equal(
        secTurnsAfter,
        secTurnsBefore,
        "long_running direct follow-up must bypass Secretary LLM completely",
      );

      const v3Content = await readFile(join(interviewDir, "resume", "v1.md"), "utf8");
      assert(
        v3Content.includes("# 简历 v3") && v3Content.includes("压测 P99 < 15ms"),
        "direct follow-up must update resume/v1.md to v3",
      );
      await snap(page, "05-long-running-direct-followup.png");

      return `worker=${resumeWorkerId} touch-count=2 + locate-turn + quote-to-steer + handoff-divider verified with 0 extra secretary turns`;
    },
  );

  // Check 4: Single-stream inline Checkpoint Rewind (files_and_context + rewound branch fold) with manual Fork UI removed.
  await runCheck(4, "单流内联存档点非破坏性回退（折叠历史旁支，手工分叉入口已砍除）", async () => {
    assert(resumeWorkerId, "resumeWorkerId required for inline checkpoint verification");
    await page.getByTestId(`nav-worker-${resumeWorkerId}`).click();
    await page.locator('[data-testid^="tool-group-"]').first().waitFor({ state: "visible" });
    assert(
      (await page.locator('[data-sender-kind="secretary"]').count()) >= 1,
      "Secretary dispatch message must render sender_kind=secretary",
    );
    assert(
      (await page.locator('[data-sender-kind="user"]').count()) >= 1,
      "Direct human follow-up message must render sender_kind=user",
    );
    assert(
      (await page.locator('[data-sender-kind="coworker"]').count()) >= 1,
      "Coworker reply must render sender_kind=coworker",
    );

    // Locate the v2 Checkpoint anchor directly inline on the v2 assistant turn block
    const v2TurnBlock = page
      .locator(".desk-smb--assistant", { hasText: "已完成 resume/v1.md 优化" })
      .first();
    const v2Anchor = v2TurnBlock.locator('[data-testid^="checkpoint-anchor-"]').first();
    await v2Anchor.waitFor({ state: "visible", timeout: 10_000 });
    const anchorAttr = await v2Anchor.getAttribute("data-testid");
    assert(anchorAttr, "inline v2 checkpoint anchor must exist");
    const v2CpId = anchorAttr.replace("checkpoint-anchor-", "");

    const rewindResPromise = page.waitForResponse((res) => {
      if (!res.url().includes("/api/v1/desk/actions") || res.request().method() !== "POST") {
        return false;
      }
      const postData = res.request().postData() ?? "";
      return postData.includes('"rewind_checkpoint"') && !postData.includes('"dryRun":true');
    });

    await deskUi.rewindInlineCheckpoint(v2CpId, {
      mode: "files_and_context",
      beforeConfirm: async () => {
        await snap(page, "06-inline-rewind-panel.png");
      },
    });

    const rewindRes = await rewindResPromise;
    assert.equal(rewindRes.status(), 200, "rewind checkpoint API must return 200");
    const rewindBody = await rewindRes.json();
    assert.equal(rewindBody.mode, "files_and_context", "rewind mode must be files_and_context");
    assert(
      (rewindBody.excludedMessageCount ?? 0) >= 1,
      `synchronized rewind must exclude post-checkpoint context messages, got ${rewindBody.excludedMessageCount}`,
    );

    // Cut v3 turns fold non-destructively into expandable rewound-history-branch in stream
    const rewoundFold = page.getByTestId("rewound-history-branch");
    await rewoundFold.waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("toggle-rewound-branch-btn").click();
    assert(
      (await rewoundFold.locator('[data-rewound="true"]').count()) >= 1,
      "expanded rewound history branch must reveal cut messages non-destructively",
    );

    const restored = await readFile(join(interviewDir, "resume", "v1.md"), "utf8");
    assert(
      restored.includes("# 简历 v2") && !restored.includes("压测 P99 < 15ms"),
      `expected resume/v1.md restored to v2, got: ${restored}`,
    );

    assert.equal(
      await page.getByTestId(`checkpoint-fork-btn-${v2CpId}`).count(),
      0,
      "manual inline checkpoint fork button must be removed",
    );
    assert.equal(
      await page.getByTestId("active-fork-banner").count(),
      0,
      "legacy ForkSandboxBanner must not exist",
    );

    return `inline rewind (${rewindBody.excludedMessageCount} msgs folded, v3->v2) + fork UI cleanly removed`;
  });

  // Runtime live-mode + 3-layer static-prompt telemetry invariants across the full journey.
  const allTurns = collectTurns(running.stdout());
  assert(allTurns.length >= 9, `expected >= 9 live desk_turn logs, got ${allTurns.length}`);
  assert(
    allTurns.every((t) => t.mode === "live" && t.paidLlmCalls > 0),
    "all turns must run exclusively in live mode against loopback OpenAI fixture",
  );
  const secTurns = allTurns.filter((t) => t.role === "secretary");
  const workerTurns = allTurns.filter((t) => t.role === "worker");
  assert(secTurns.length >= 6, `expected >= 6 secretary turns, got ${secTurns.length}`);
  assert(workerTurns.length >= 4, `expected >= 4 worker turns, got ${workerTurns.length}`);
  assert.equal(
    new Set(secTurns.map((t) => t.systemPromptHash)).size,
    1,
    "secretary System Prompt hash must remain 100% static across turns",
  );
  const mainSecTurns =
    mainSecretaryTurnCount > 0 ? secTurns.slice(0, mainSecretaryTurnCount) : secTurns;
  assert(
    mainSecTurns.length >= 6,
    `expected >= 6 main secretary turns before rolling handoff, got ${mainSecTurns.length}`,
  );
  assert(
    mainSecTurns.slice(1).every((t) => t.historyIncluded >= 1 && t.hasDynamicSituation === true),
    "main secretary turns after turn 1 must load committed history and Layer 2 situation",
  );
  assert(
    secTurns.every((t) => t.hasDynamicSituation === true),
    "all secretary turns must include Layer 2 dynamic situation",
  );
  assert(
    secTurns.some((t) => t.isUpdatesTurn && t.hasUntrustedWrapper),
    "callback turns must wrap downstream summaries in <untrusted-content>",
  );
  assert(
    secTurns.some((t) => (t.blockedCount ?? 0) >= 2),
    "secretary forbidden tool attempt must record blockedCount >= 2",
  );
  assert(
    fixture.getRequestCount() >= 9,
    `expected >= 9 loopback HTTP requests, got ${fixture.getRequestCount()}`,
  );
} finally {
  if (sseCollector) sseCollector.stop();
  if (browser) await browser.close().catch(() => {});
  if (running) await stopChild(running.child).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  if (searchFixture) await searchFixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
    () => {},
  );
}

printSummary();

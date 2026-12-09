import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  extractTopicWorkerId,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";
import { createStageDrawerActions } from "./verify/ui-actions.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const results = [];
const suiteStartedAt = Date.now();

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
  const res = await fetch(`${origin}${path}`, {
    ...init,
    headers: { ...headers, ...init?.headers },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  return { status: res.status, data };
}

function startSseCollector(origin, token) {
  const events = [];
  const abort = new AbortController();
  const ready = (async () => {
    const res = await fetch(`${origin}/api/v1/desk/events`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
      signal: abort.signal,
    });
    assert.equal(res.status, 200, "SSE endpoint must return 200");
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let eventName = "";
    let eventId = "";
    let dataLines = [];
    void (async () => {
      try {
        while (!abort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += value;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line === "") {
              if (eventName && dataLines.length > 0) {
                events.push({
                  id: eventId,
                  event: eventName,
                  data: JSON.parse(dataLines.join("\n")),
                  ts: Date.now(),
                });
              }
              eventName = "";
              eventId = "";
              dataLines = [];
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("id:")) {
              eventId = line.slice(3).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
        }
      } catch {
        // Stream aborted cleanly on teardown.
      }
    })();
  })();
  return { events, ready, stop: () => abort.abort() };
}

function collectTurns(stdoutText) {
  return stdoutText
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
}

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

async function resolveAllOpenReviews(page) {
  for (let i = 0; i < 6; i += 1) {
    const btn = page.locator('[data-testid^="rail-resolve-"]').first();
    if ((await btn.count()) === 0) break;
    await btn.click();
    await page.waitForTimeout(150);
  }
}

ensureDistBuilt({ rootDir, force: Boolean(cli.build) });

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-core-"));
const dbPath = join(tempDir, "core-loop.sqlite");
const researchDir = join(tempDir, "research");
const interviewDir = join(tempDir, "interview");
const token = `core-token-${randomUUID().slice(0, 8)}`;

await mkdir(researchDir, { recursive: true });
await mkdir(join(interviewDir, "jd"), { recursive: true });
await mkdir(join(interviewDir, "resume"), { recursive: true });
await writeFile(
  join(interviewDir, "jd", "backend-jd.md"),
  "# 高级 AI Agent 后端工程师 JD\n\n- 熟悉 TypeScript / SQLite / 异步调度\n",
  "utf8",
);
await writeFile(join(interviewDir, "resume", "v1.md"), "# 简历 v1\n初始项目经历\n", "utf8");

{
  const seedDb = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
        workspacePath: researchDir,
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "重点对比本地持久化方案与边缘缓存架构一致性。",
      });
      store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        workspacePath: interviewDir,
        stages: ["JD", "简历", "一面", "复盘", "终面", "Offer"],
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc:
          "目标岗位：AI Agent / 后端工程师。重点补强 Redis 令牌桶限流、高并发熔断、SQLite 乐观锁与简历项目指标。",
      });
    });
  } finally {
    seedDb.close();
  }
}

let running;
let browser;
let fixture;
let searchFixture;
let sseCollector;

let sawSecretaryTakeoverBackoff = false;
let interviewWorkerId = "";
let resumeWorkerId = "";
let mainSecretaryTurnCount = 0;

try {
  fixture = await startOpenAiFixture(async ({ res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        const toolText = extractToolText(lastMsg);
        if (toolText.includes("worker_human_taken_over")) {
          sawSecretaryTakeoverBackoff = true;
          await sseText(res, "当前该主题 Worker 处于人工接管状态，已强制退避并暂停自动派发。");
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
          await sseText(res, "后台任务已完成，notes/storage.md 已更新并可供验收。", {
            delayMs: 15,
            chunkSize: 6,
          });
        } else if (userStr.includes("resume/v1.md") || userStr.includes("优化简历 v1")) {
          await sseText(res, "简历优化已完成，已生成阶段进度与 Checkpoint。");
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
      } else if (toolText.includes('"stage":"简历"') && !userStr.includes("再加一条压测数字")) {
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
      } else if (userStr.includes("notes/round2.md")) {
        await sseText(res, "已完成第二轮追问要点编写。");
      } else if (userStr.includes("分布式滑窗+Lua脚本")) {
        await sseText(res, "已按你的要求原地更新冲刺笔记，优先聚焦分布式滑窗+Lua脚本。");
      } else if (userStr.includes("notes/storage.md")) {
        await sseText(res, "已完成本地状态持久层选型文档写入与更新。", {
          delayMs: 25,
          chunkSize: 6,
        });
      } else if (userStr.includes("resume/v1.md")) {
        await sseText(res, "已完成 resume/v1.md 优化与「简历」阶段推进。");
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
          name: "update_task_progress",
          arguments: {
            stage: "简历",
            todos: [{ id: "todo-resume-1", text: "重写多 Agent 项目指标", status: "done" }],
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

  searchFixture = await startDelayedSearchFixture(650);
  running = await startChild(dbPath, token, {
    ...fixture.env,
    WEB_SEARCH_ENDPOINT: searchFixture.endpoint,
    DESK_OPEN_DRY_RUN: "1",
  });

  sseCollector = startSseCollector(running.origin, token);
  await sseCollector.ready;

  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Check 1: Quiet rail, <500ms async send, live SSE streaming & approval dispatch golden loop.
  await runCheck(1, "安静右栏、<500ms 异步受理、实时 SSE 流式直播与派发审批闭环", async () => {
    await page.goto(running.origin, { waitUntil: "networkidle" });
    await page.fill("#access-token", token);
    await page.click('button[type="submit"]');

    await page.getByTestId("desk-sidebar").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("desk-center").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("desk-right-rail").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("topic-item-topic-research").waitFor({ state: "visible" });
    await page.getByTestId("topic-item-topic-interview").waitFor({ state: "visible" });

    const emptyRail = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="desk-right-rail"]');
      return {
        dataEmpty: el?.getAttribute("data-empty"),
        children: el?.children.length ?? -1,
        text: el?.textContent?.trim() ?? "ERR",
      };
    });
    assert.equal(emptyRail.dataEmpty, "true");
    assert.equal(emptyRail.children, 0, "right rail must render 0 child nodes when idle");
    assert.equal(emptyRail.text, "", "right rail must render empty text when idle");
    await snap(page, "01-quiet-empty-rail.png");

    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-research").click();
    await page
      .getByTestId("desk-input")
      .fill("请先发确认卡再派发：调研本地状态持久层选型并写入 notes/storage.md");

    const postPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/desk/sessions/secretary/messages") &&
        res.request().method() === "POST",
    );
    const t0 = Date.now();
    await page.getByTestId("desk-send-btn").click();
    const postRes = await postPromise;
    const postMs = Date.now() - t0;
    assert.equal(postRes.status(), 200, "POST sendMessage must return 200");
    assert(postMs < 500, `POST sendMessage should return in <500ms, got ${postMs}ms`);

    const approvalCard = page.locator('[data-testid^="approval-card-"]').first();
    await approvalCard.waitFor({ state: "visible", timeout: 10_000 });
    const approvalCardAttr = await approvalCard.getAttribute("data-testid");
    assert(approvalCardAttr, "approval card testid must be present");
    const dispatchCardId = approvalCardAttr.replace("approval-card-", "");

    const railItem = page.getByTestId(`attention-item-${dispatchCardId}`);
    await railItem.waitFor({ state: "visible" });
    assert.equal(await railItem.getAttribute("data-attention-type"), "APPROVAL_DISPATCH");

    // Approve via right rail button [data-testid^="rail-approve-"]
    await page.getByTestId(`rail-approve-${dispatchCardId}`).click();
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    // Live Worker progress indicator while tools are running
    const liveIndicator = page.getByTestId("live-activity-indicator").first();
    await liveIndicator.waitFor({ state: "visible", timeout: 8_000 });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('[data-testid="live-activity-indicator"]')].some(
          (el) => (el.textContent?.trim().length ?? 0) > 0,
        ),
      null,
      { timeout: 8_000 },
    );
    await snap(page, "02-live-progress-and-stream.png");

    // Wait for Worker completion, collapsed <desk-updates> bar, and Secretary summary
    const doneCapsule = page.locator('[data-testid^="worker-capsule-"][data-state="done"]').first();
    await doneCapsule.waitFor({ state: "visible", timeout: 15_000 });

    const updatesBar = page.locator('[data-testid^="desk-updates-bar-"]').first();
    await updatesBar.waitFor({ state: "visible", timeout: 15_000 });
    const updatesAttr = await updatesBar.getAttribute("data-testid");
    const updatesMsgId = updatesAttr?.replace("desk-updates-bar-", "") ?? "";
    assert.equal(
      await page.locator(`[data-testid="desk-updates-detail-${updatesMsgId}"]`).count(),
      0,
      "desk-updates detail must stay collapsed by default",
    );

    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "").includes(
          "notes/storage.md 已更新并可供验收",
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

    // Resolve READY_FOR_REVIEW card -> rail returns empty
    const readyReview = page.locator('[data-attention-type="READY_FOR_REVIEW"]').first();
    await readyReview.waitFor({ state: "visible", timeout: 10_000 });
    const reviewId = (await readyReview.getAttribute("data-testid"))?.replace(
      "attention-item-",
      "",
    );
    assert(reviewId, "READY_FOR_REVIEW attention item id must exist");
    await page.getByTestId(`rail-resolve-${reviewId}`).click();
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    sseCollector.stop();
    return `send=${postMs}ms, SSE tool_activity=${startedTools}/${finishedTools}, wrote notes/storage.md, rail restored empty`;
  });

  // Check 2: Two-layer dispatch prompt, silent cancel, bypass takeover & handback.
  await runCheck(2, "两层直派指令、静默取消确认卡、旁路接管退避与交回续接", async () => {
    // 2a) Multi-turn setup + direct dispatch bar carrying both turns' constraints
    const dispatchCountBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();
    const updatesCountBefore = await page.locator('[data-testid^="desk-updates-bar-"]').count();

    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-interview").click();
    await page
      .getByTestId("desk-input")
      .fill("下周二后端面试重点考 Redis 令牌桶限流和高并发熔断，先同步背景");
    await page.getByTestId("desk-send-btn").click();
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "").includes(
        "已记下这部分背景",
      ),
    );
    assert.equal(await page.locator('[data-testid^="dispatch-bar-"]').count(), dispatchCountBefore);

    await page.getByTestId("desk-input").fill("行，加上 SQLite 乐观锁对比，帮我产出冲刺笔记");
    await page.getByTestId("desk-send-btn").click();

    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-testid^="dispatch-bar-"]').length >= expected,
      dispatchCountBefore + 1,
      { timeout: 10_000 },
    );
    const dispatchBar = page.locator('[data-testid^="dispatch-bar-"]').last();
    const dispatchAttr = await dispatchBar.getAttribute("data-testid");
    assert(dispatchAttr, "dispatch bar must render");
    const dispatchBarMsgId = dispatchAttr.replace("dispatch-bar-", "");
    interviewWorkerId = (await dispatchBar.getAttribute("data-worker-id")) ?? "";
    assert(interviewWorkerId, "dispatch bar must carry workerSessionId");

    // Prompt panel collapsed by default -> expand and verify multi-turn constraints
    assert.equal(
      await page.locator(`[data-testid="dispatch-prompt-panel-${dispatchBarMsgId}"]`).count(),
      0,
      "dispatch prompt panel must start collapsed",
    );
    await page.getByTestId(`dispatch-toggle-prompt-${dispatchBarMsgId}`).click();
    const promptPanel = page.getByTestId(`dispatch-prompt-panel-${dispatchBarMsgId}`);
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
      .locator(`[data-testid="worker-capsule-${interviewWorkerId}"][data-state="done"]`)
      .waitFor({ state: "visible", timeout: 12_000 });
    await page.waitForFunction(
      (expected) =>
        document.querySelectorAll('[data-testid^="desk-updates-bar-"]').length >= expected,
      updatesCountBefore + 1,
      { timeout: 10_000 },
    );
    await resolveAllOpenReviews(page);
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

    // 2b) Silent cancel of APPROVAL_DISPATCH without timeline spam
    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-research").click();
    await page.getByTestId("desk-input").fill("请先发确认卡再派发：调研边缘缓存架构");
    await page.getByTestId("desk-send-btn").click();

    const cancelCard = page.locator('[data-testid^="approval-card-"]').first();
    await cancelCard.waitFor({ state: "visible", timeout: 10_000 });
    const cancelCardId = (await cancelCard.getAttribute("data-testid"))?.replace(
      "approval-card-",
      "",
    );
    assert(cancelCardId, "approval card for cancel flow must exist");
    const countBeforeCancel = await page
      .locator('[data-testid="secretary-timeline"] ol > li')
      .count();

    await page.getByTestId(`rail-cancel-${cancelCardId}`).click();
    await cancelCard.waitFor({ state: "detached", timeout: 8_000 });
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');
    await page.waitForTimeout(350);
    assert.equal(
      await page.locator('[data-testid="secretary-timeline"] ol > li').count(),
      countBeforeCancel,
      "canceled approval card must stay silent with zero extra timeline bubbles",
    );

    // 2b-ii) Secretary iron-rule UI banner: forbidden direct tool attempt surfaces tool-gate-blocked-banner
    await page
      .getByTestId("desk-input")
      .fill("别派 Worker，请你亲自用 web_search 搜索并直接 write_project_file 写结果");
    await page.getByTestId("desk-send-btn").click();
    const blockedBanner = page.getByTestId("tool-gate-blocked-banner");
    await blockedBanner.waitFor({ state: "visible", timeout: 10_000 });
    const blockedText = (await blockedBanner.textContent()) ?? "";
    assert(
      blockedText.includes("secretary_tool_forbidden"),
      `expected secretary_tool_forbidden in tool-gate-blocked-banner, got: ${blockedText}`,
    );
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "").includes(
        "已遵守秘书只调度不直操工具的铁律",
      ),
    );

    // 2c) Bypass takeover into Worker -> human_taken_over -> Secretary & schedule backoff
    await page.getByTestId(`nav-worker-${interviewWorkerId}`).click();
    await page.getByTestId("worker-control-bar").waitFor({ state: "visible" });
    await page
      .getByTestId("desk-input")
      .fill("我自己来补充：把限流方案改成优先讲分布式滑窗+Lua脚本，并更新 notes/sprint.md");
    await page.getByTestId("desk-send-btn").click();

    await page.waitForSelector(
      '[data-testid="worker-control-bar"][data-worker-state="human_taken_over"]',
    );
    await page.getByTestId("hand-back-btn").waitFor({ state: "visible" });
    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="worker-timeline"]')?.textContent ?? "").includes(
        "分布式滑窗+Lua脚本",
      ),
    );
    await snap(page, "03-human-takeover.png");

    const dbTakeover = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = dbTakeover
        .prepare("SELECT worker_state FROM threads WHERE id = ?")
        .get(interviewWorkerId);
      assert.equal(row?.worker_state, "human_taken_over");
    } finally {
      dbTakeover.close();
    }

    // Schedule dispatch backoff while worker is human_taken_over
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
    const schedRun = await apiJson(running.origin, token, "/api/v1/desk/schedules", {
      method: "POST",
      body: JSON.stringify({ action: "run", scheduleId }),
    });
    assert.equal(schedRun.status, 200);
    assert.equal(schedRun.data.executed, false, "schedule must back off during human takeover");
    assert.equal(
      schedRun.data.reason,
      "worker_human_taken_over",
      "schedule backoff reason must be worker_human_taken_over",
    );
    await apiJson(running.origin, token, "/api/v1/desk/schedules", {
      method: "POST",
      body: JSON.stringify({ action: "delete", scheduleId }),
    });

    // Secretary dispatch backoff while worker is human_taken_over
    await page.getByTestId("back-to-secretary-btn").click();
    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-interview").click();
    const dispatchesBeforeBackoff = await page.locator('[data-testid^="dispatch-bar-"]').count();
    await page.getByTestId("desk-input").fill("继续帮我追加一版系统设计题库");
    await page.getByTestId("desk-send-btn").click();

    await page.waitForFunction(() =>
      (document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "").includes(
        "已强制退避",
      ),
    );
    assert.equal(
      sawSecretaryTakeoverBackoff,
      true,
      "server dispatch_worker must return worker_human_taken_over to Secretary",
    );
    assert.equal(
      await page.locator('[data-testid^="dispatch-bar-"]').count(),
      dispatchesBeforeBackoff,
      "secretary must emit 0 new dispatch bars during human takeover",
    );
    assert.equal(
      await page.locator('[data-testid^="approval-card-"]').count(),
      0,
      "secretary must emit 0 approval cards during human takeover",
    );

    // 2d) Explicit handback -> Secretary receives handback context & resumes cleanly
    const updatesBeforeHandback = await page.locator('[data-testid^="desk-updates-bar-"]').count();
    await page.getByTestId(`nav-worker-${interviewWorkerId}`).click();
    await page.getByTestId("hand-back-btn").click();
    await page.waitForSelector('[data-testid="worker-control-bar"][data-worker-state="idle"]');

    const dbIdle = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = dbIdle
        .prepare("SELECT worker_state FROM threads WHERE id = ?")
        .get(interviewWorkerId);
      assert.equal(row?.worker_state, "idle");
    } finally {
      dbIdle.close();
    }

    await page.getByTestId("back-to-secretary-btn").click();
    await page.waitForFunction(
      (expectedBars) => {
        const bars = document.querySelectorAll('[data-testid^="desk-updates-bar-"]');
        if (bars.length < expectedBars) return false;
        const text =
          document.querySelector('[data-testid="secretary-timeline"]')?.textContent ?? "";
        return text.includes("旁路交回同步") && text.includes("分布式滑窗+Lua脚本");
      },
      updatesBeforeHandback + 1,
      { timeout: 10_000 },
    );

    const dispatchesBeforeResume = await page.locator('[data-testid^="dispatch-bar-"]').count();
    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-interview").click();
    await page.getByTestId("desk-input").fill("已交回，结合刚才旁路调整继续整理第二轮追问要点");
    await page.getByTestId("desk-send-btn").click();

    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-testid^="dispatch-bar-"]').length >= expected,
      dispatchesBeforeResume + 1,
      { timeout: 10_000 },
    );
    await page
      .locator(`[data-testid="worker-capsule-${interviewWorkerId}"][data-state="done"]`)
      .waitFor({ state: "visible", timeout: 12_000 });
    assert(
      existsSync(join(interviewDir, "notes", "round2.md")),
      "resumed worker after handback must write notes/round2.md",
    );
    await resolveAllOpenReviews(page);

    return "expanded multi-turn prompt -> silent cancel -> tool-gate blocked banner -> takeover backoff (secretary+schedule) -> handback resumed notes/round2.md";
  });

  // Check 3: Auto Checkpoint Explain provenance & Standalone Session rolling handoff.
  await runCheck(3, "自动 Checkpoint Explain 溯源、独立会话滚动交接与长线直通续跑", async () => {
    const dispatchCountBefore = await page.locator('[data-testid^="dispatch-bar-"]').count();
    const updatesCountBefore = await page.locator('[data-testid^="desk-updates-bar-"]').count();

    await page.getByTestId("topic-selector").click();
    await page.getByTestId("topic-option-topic-interview").click();
    await page.getByTestId("desk-input").fill("优化简历 v1，对照 JD 重写并进入简历阶段");
    await page.getByTestId("desk-send-btn").click();

    await page.waitForFunction(
      (expected) => document.querySelectorAll('[data-testid^="dispatch-bar-"]').length >= expected,
      dispatchCountBefore + 1,
      { timeout: 10_000 },
    );
    const bar = page.locator('[data-testid^="dispatch-bar-"]').last();
    resumeWorkerId = (await bar.getAttribute("data-worker-id")) ?? "";
    assert(resumeWorkerId, "long-running dispatch bar must expose workerSessionId");

    await page
      .locator(`[data-testid="worker-capsule-${resumeWorkerId}"][data-state="done"]`)
      .waitFor({ state: "visible", timeout: 12_000 });
    await page.waitForFunction(
      (expected) =>
        document.querySelectorAll('[data-testid^="desk-updates-bar-"]').length >= expected,
      updatesCountBefore + 1,
      { timeout: 10_000 },
    );

    // Open workspace sidebar -> preview resume/v1.md v2 -> verify Checkpoint Explain provenance
    await page.getByTestId("toggle-workspace-panel-btn").click();
    await page.getByTestId("workspace-sidebar").waitFor({ state: "visible", timeout: 10_000 });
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
    await snap(page, "04-checkpoint-explain.png");
    await page.getByTestId("close-workspace-sidebar-btn").click();

    // Snapshot main secretary turn count before switching into a fresh standalone session.
    mainSecretaryTurnCount = collectTurns(running.stdout()).filter(
      (t) => t.role === "secretary",
    ).length;

    // Standalone Session + Rolling Handoff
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

    // Long-running task direct follow-up bypasses Secretary LLM completely
    const secTurnsBefore = collectTurns(running.stdout()).filter(
      (t) => t.role === "secretary",
    ).length;

    await page.getByTestId(`nav-worker-${resumeWorkerId}`).click();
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

    const v3Content = await readFile(join(interviewDir, "resume", "v1.md"), "utf8");
    assert(
      v3Content.includes("# 简历 v3") && v3Content.includes("压测 P99 < 15ms"),
      "direct follow-up must update resume/v1.md to v3",
    );
    await snap(page, "05-long-running-direct-followup.png");

    return `worker=${resumeWorkerId} auto checkpoint explained; standalone handoff active; v3 updated with 0 extra secretary turns`;
  });

  // Check 4: Stage Loop closure ledger, "你的原话 ↗" jump-back & synchronized Rewind.
  await runCheck(4, "阶段闭环台账、「你的原话 ↗」跳回与同步 Rewind（文件+上下文）", async () => {
    assert(resumeWorkerId, "resumeWorkerId required for Stage Loop verification");
    const stageUi = createStageDrawerActions(page);
    await stageUi.openStageLoop();
    await stageUi.filterBy("done");

    const stageRow = page.getByTestId(`stage-row-${resumeWorkerId}`);
    await stageRow.waitFor({ state: "visible", timeout: 10_000 });

    await stageUi.search("简历");
    await stageRow.waitFor({ state: "visible" });

    await stageUi.openNode(resumeWorkerId, "简历");
    await snap(page, "06-stage-loop-and-drawer.png");

    // Jump back to original user utterance
    await stageUi.jumpToOrigin();
    await page.waitForFunction(() => {
      const msgs = [...document.querySelectorAll("[data-message-id]")];
      return msgs.some(
        (el) =>
          (el.textContent ?? "").includes("优化简历 v1") && Boolean(el.querySelector(".ring-2")),
      );
    });

    // Re-open stage drawer & trigger synchronized files_and_context Rewind (v3 -> v2)
    await stageUi.openStageLoop();
    await stageUi.openNode(resumeWorkerId, "简历");

    const rewindResPromise = page.waitForResponse((res) => {
      if (!res.url().includes("/api/v1/desk/actions") || res.request().method() !== "POST") {
        return false;
      }
      const postData = res.request().postData() ?? "";
      return postData.includes('"rewind_checkpoint"') && !postData.includes('"dryRun":true');
    });
    await stageUi.rewindFirstCheckpoint({
      mode: "files_and_context",
      beforeConfirm: () => snap(page, "07-rewind-confirm-panel.png"),
    });
    const rewindRes = await rewindResPromise;
    assert.equal(rewindRes.status(), 200, "rewind checkpoint API must return 200");
    const rewindBody = await rewindRes.json();
    assert.equal(rewindBody.mode, "files_and_context", "rewind mode must be files_and_context");
    assert(
      (rewindBody.excludedMessageCount ?? 0) >= 1,
      `synchronized rewind must exclude post-checkpoint context messages, got ${rewindBody.excludedMessageCount}`,
    );

    const restored = await readFile(join(interviewDir, "resume", "v1.md"), "utf8");
    assert(
      restored.includes("# 简历 v2") && !restored.includes("压测 P99 < 15ms"),
      `expected resume/v1.md restored to v2, got: ${restored}`,
    );
    return `stage drawer -> origin jump-back highlighted -> synchronized rewind (${rewindBody.excludedMessageCount} context msgs excluded, resume/v1.md v3->v2)`;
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
    `expected >= 6 main secretary turns before standalone session, got ${mainSecTurns.length}`,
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
    secTurns.some((t) => t.isCallbackTurn && t.hasUntrustedWrapper),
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
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

const totalMs = Date.now() - suiteStartedAt;
console.log(`\n=== E2E Core Loop Summary (${totalMs}ms) ===`);
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"} [${r.id}/4] ${r.name} (${r.ms}ms) — ${r.detail}`);
}

if (results.some((r) => !r.ok) || results.length !== 4) {
  process.exitCode = 1;
}

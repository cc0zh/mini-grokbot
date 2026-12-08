import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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

const screenshotDir = resolve(rootDir, cli.screenshots ?? "docs/screenshots/p5");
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
    console.log(`PASS [${id}/2] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/2] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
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

runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

function seedDeskDb(pathToDb, researchDir) {
  const seedDb = openDatabase(pathToDb);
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
        memoryDoc: "重点对比本地持久化方案与并发写一致性，回答保持结构化、可核验。",
      });
      store.createTopic({
        id: "topic-interview",
        title: "岗位面试准备",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "目标岗位：后端与 AI Agent 工程师。",
      });
    });
  } finally {
    seedDb.close();
  }
}

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p5-"));
const dbMain = join(tempDir, "p5-main.sqlite");
const dbSteer = join(tempDir, "p5-steer.sqlite");
const researchDir = join(tempDir, "research");
await mkdir(researchDir, { recursive: true });
const token = `p5-token-${randomUUID().slice(0, 8)}`;

seedDeskDb(dbMain, researchDir);
seedDeskDb(dbSteer, researchDir);

let runningMain;
let runningSteer;
let browser;
let fixtureMain;
let fixtureSteer;

try {
  fixtureMain = await startOpenAiFixture(async ({ res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已派发后台 Worker 执行。", { delayMs: 20, chunkSize: 6 });
      } else if (userStr.includes("<desk-updates")) {
        await sseText(res, "后台任务已完成，notes/storage.md 已更新。", {
          delayMs: 20,
          chunkSize: 6,
        });
      } else {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-research",
              brief: "调研本地状态持久层选型",
              prompt: "帮我调研本地状态持久层选型并写入 notes/storage.md",
              requiresApproval: false,
            },
          },
        ]);
      }
      return;
    }

    // Worker turns
    if (lastMsg?.role === "tool") {
      const rawTool = Array.isArray(lastMsg.content)
        ? lastMsg.content.map((p) => p.text ?? "").join("")
        : String(lastMsg.content);
      if (rawTool.includes("memoryDoc")) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: {
                path: "notes/storage.md",
                content:
                  "# 个人项目调研 · 持久层选型\nSQLite WAL 与边缘缓存一致性对比总结。\n\n核心结论：单机高并发读优先采用 SQLite WAL + 乐观锁。\n- [ ] 验证 SQLite WAL 写入并发表现",
              },
            },
          ],
          { delayMs: 350 },
        );
      } else {
        await sseText(res, "已完成个人项目调研文档写入与更新。", { delayMs: 35, chunkSize: 6 });
      }
      return;
    }

    await sseToolCalls(
      res,
      [
        {
          name: "read_topic_memory",
          arguments: { topicId: "topic-research" },
        },
      ],
      { delayMs: 350 },
    );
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

  runningMain = await startChild(dbMain, token, fixtureMain.env);

  const sseMain = startSseCollector(runningMain.origin, token);
  await sseMain.ready;

  browser = await chromium.launch({
    headless: true,
    executablePath: resolveChromiumExecutable(),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  await page.goto(runningMain.origin, { waitUntil: "networkidle" });
  await page.fill('input[type="password"]', token);
  await page.click('button[type="submit"]');
  await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

  // Check 1: Sub-500ms async sendMessage + live streaming + zero-blackbox Worker tool progress.
  await runCheck(
    1,
    "秒级受理与零黑盒直播（<500ms 响应 + live tool_activity + 流式文本）",
    async () => {
      await page.click('[data-testid="topic-selector"]');
      await page.click('[data-testid="topic-option-topic-research"]');
      await page.fill(
        '[data-testid="desk-input"]',
        "帮我调研本地状态持久层选型并写入 notes/storage.md",
      );

      const postPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/v1/desk/sessions/secretary/messages") &&
          res.request().method() === "POST",
      );
      const t0 = Date.now();
      await page.click('[data-testid="desk-send-btn"]');
      const postRes = await postPromise;
      const postMs = Date.now() - t0;
      assert.equal(postRes.status(), 200, "POST sendMessage must succeed");
      assert(postMs < 500, `POST sendMessage should return in <500ms, got ${postMs}ms`);

      // Wait until dispatch bar & live Worker tool progress indicator become visible in browser.
      await page.waitForSelector('[data-testid="live-activity-indicator"]', { timeout: 8_000 });
      await page.waitForFunction(
        () => {
          const text =
            document.querySelector('[data-testid="live-activity-indicator"]')?.textContent ?? "";
          return /正在/.test(text);
        },
        null,
        { timeout: 8_000 },
      );
      await snap(page, "01-live-progress-and-stream.png");

      await page.waitForSelector('[data-testid^="desk-updates-bar-"]', { timeout: 15_000 });
      const resolveBtn = page.locator('[data-testid^="rail-resolve-"]').first();
      await resolveBtn.waitFor({ state: "visible", timeout: 10_000 });
      assert(
        existsSync(join(researchDir, "notes", "storage.md")),
        "notes/storage.md must be written to disk",
      );

      // Verify SSE telemetry captured fine-grained lifecycle + tool activity + text deltas.
      const eventTypes = new Set(sseMain.events.map((e) => e.event));
      assert(eventTypes.has("desk.run_started"), "SSE must emit desk.run_started");
      assert(eventTypes.has("desk.tool_activity"), "SSE must emit desk.tool_activity");
      assert(eventTypes.has("desk.text_delta"), "SSE must emit desk.text_delta");
      assert(eventTypes.has("desk.run_finished"), "SSE must emit desk.run_finished");
      const startedCount = sseMain.events.filter(
        (e) => e.event === "desk.tool_activity" && e.data.phase === "started",
      ).length;
      const finishedCount = sseMain.events.filter(
        (e) => e.event === "desk.tool_activity" && e.data.phase === "finished",
      ).length;
      assert(startedCount >= 2 && finishedCount >= 2, "SSE must stream tool started & finished");

      // Accept the READY_FOR_REVIEW item so rail returns empty.
      await resolveBtn.click();
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

      return `send=${postMs}ms, live progress captured, SSE tool_activity (${startedCount} start / ${finishedCount} finish), wrote notes/storage.md`;
    },
  );
  sseMain.stop();

  // Check 2: Mid-flight steer + callback preemption never blocks user input.
  await runCheck(
    2,
    "中场 steer 插话与回调不堵人（并发 sendMessage 0 409 + 抢占耗时 <500ms）",
    async () => {
      runningSteer = await startChild(dbSteer, token, fixtureSteer.env);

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
      assert.equal(first.status, 200);
      assert(first.ms < 500, `first async send took ${first.ms}ms`);

      await new Promise((r) => setTimeout(r, 150));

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
      assert(steered.ms < 500, `mid-flight steer took ${steered.ms}ms`);

      // Wait until Secretary completes foreground turn.
      await new Promise((r) => setTimeout(r, 1_500));
      const sessionSnap = await apiJson(
        runningSteer.origin,
        token,
        "/api/v1/desk/sessions/secretary",
      );
      const msgs = sessionSnap.data.messages ?? [];
      assert(
        msgs.some((m) => m.author === "user" && m.text.includes("中途插话补充")),
        "steered user message must persist in secretary timeline",
      );
      assert(
        msgs.some((m) => m.author === "bot" && m.text.includes("中途插话")),
        "secretary must emit steer acknowledgment without failing",
      );

      // Now dispatch a Worker whose callback turn streams slowly, and verify user message preempts immediately.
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
      assert.equal(triggerWork.status, 200);

      // Wait until callback turn begins streaming (<desk-updates> appears).
      const deadline = Date.now() + 8_000;
      let sawUpdatesMsg = false;
      while (Date.now() < deadline) {
        const s = await apiJson(runningSteer.origin, token, "/api/v1/desk/sessions/secretary");
        if ((s.data.messages ?? []).some((m) => m.text.includes("<desk-updates"))) {
          sawUpdatesMsg = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert(sawUpdatesMsg, "callback turn must start after worker finishes");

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
      assert(preempt.ms < 500, `callback preemption send took ${preempt.ms}ms`);

      await stopChild(runningSteer.child);
      runningSteer = null;
      return `mid-flight steer=${steered.ms}ms (0 409), callback preempt=${preempt.ms}ms`;
    },
  );

  const turns = collectTurns(runningMain.stdout());
  assert(turns.length > 0, "verify-p5 must record live turn telemetry");
  assert(
    turns.every((t) => t.mode === "live"),
    "verify-p5 turns must run in live mode",
  );
  assert(fixtureMain.getRequestCount() > 0, "verify-p5 must call local OpenAI SSE HTTP fixture");
} finally {
  if (browser) await browser.close().catch(() => {});
  if (runningSteer) await stopChild(runningSteer.child).catch(() => {});
  if (runningMain) await stopChild(runningMain.child).catch(() => {});
  if (fixtureSteer) await fixtureSteer.close().catch(() => {});
  if (fixtureMain) await fixtureMain.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

console.log("\n=== P5 核心闭环极限重构体检单（Live · Local OpenAI Fixture） ===");
for (const r of results) {
  console.log(`${r.ok ? "🟢" : "🔴"} [${r.id}/2] ${r.name} — ${r.detail}`);
}

if (results.some((r) => !r.ok) || results.length !== 2) {
  process.exitCode = 1;
}

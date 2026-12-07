import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";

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
    console.log(`PASS [${id}/4] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/4] ${name}: ${message}`);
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

function collectToolGates(stdoutText) {
  return stdoutText
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"tool_gate"'))
    .map((line) => JSON.parse(line));
}

runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runNode(["node_modules/typescript/bin/tsc"], "tsc");
runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
runNode(["scripts/arch-check.mjs"], "arch:check");
runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { readPageDetail } = await import("../dist/state/pages.js");
const { DeskCoordinator } = await import("../dist/orchestration/desk-coordinator.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

function seedDeskDb(pathToDb) {
  const seedDb = openDatabase(pathToDb);
  try {
    const store = new CommandDeskStore(seedDb);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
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
const dbRyow = join(tempDir, "p5-ryow.sqlite");
const token = `p5-token-${randomUUID().slice(0, 8)}`;

seedDeskDb(dbMain);
seedDeskDb(dbSteer);
seedDeskDb(dbRyow);

let runningMain;
let runningSteer;
let browser;
let researchPageId = null;
let fixtureMain;
let fixtureSteer;
let p5SavedPageId = "";
let p5ProseBlockId = "";

try {
  fixtureMain = await startOpenAiFixture(async ({ res, body }) => {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已派发后台 Worker 执行。", { delayMs: 20, chunkSize: 6 });
      } else if (userStr.includes("<desk-updates")) {
        if (userStr.includes("missing_page_artifact")) {
          await sseText(res, "后台任务未落地活 Page，已拦截假绿灯完成状态，请重试或接管。");
        } else {
          await sseText(res, "后台任务已完成，活 Page 已更新。", { delayMs: 20, chunkSize: 6 });
        }
      } else if (userStr.includes("验证无写页拦截")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "整理面试复盘活页",
              prompt: "请整理面试复盘活页（验证无写页拦截）",
              requiresApproval: false,
            },
          },
        ]);
      } else {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-research",
              brief: "调研本地状态持久层选型",
              prompt: "帮我调研本地状态持久层选型并生成个人项目调研活页",
              requiresApproval: false,
            },
          },
        ]);
      }
      return;
    }

    // Worker turns
    if (userStr.includes("验证无写页拦截")) {
      await sseText(res, "已梳理面试复盘思路，暂未调用写页工具。");
      return;
    }

    if (lastMsg?.role === "tool") {
      const rawTool = Array.isArray(lastMsg.content)
        ? lastMsg.content.map((p) => p.text ?? "").join("")
        : String(lastMsg.content);
      try {
        const parsed = JSON.parse(rawTool);
        if (parsed?.accepted && parsed?.pageId) {
          p5SavedPageId = parsed.pageId;
          p5ProseBlockId = parsed.blockIds?.[1] ?? parsed.blockIds?.[0] ?? "";
        }
      } catch {
        // Ignore non-JSON tool payload.
      }
      if (rawTool.includes("memoryDoc")) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_page",
              arguments: {
                topicId: "topic-research",
                change: {
                  operation: "create",
                  blocks: [
                    "个人项目调研 · 持久层选型\nSQLite WAL 与边缘缓存一致性对比总结。",
                    "核心结论：单机高并发读优先采用 SQLite WAL + 乐观锁。",
                    "- [ ] 验证 SQLite WAL 写入并发表现",
                  ],
                },
              },
            },
          ],
          { delayMs: 350 },
        );
      } else {
        await sseText(res, "已完成个人项目调研活页写入与更新。", { delayMs: 35, chunkSize: 6 });
      }
      return;
    }

    if (userStr.includes("补充本地 SQLite WAL 与边缘缓存一致性压测数字")) {
      const blockMatch = userStr.match(/blockId="([^"]+)"/);
      const targetBlockId = blockMatch?.[1] ?? p5ProseBlockId;
      await sseToolCalls(res, [
        {
          name: "write_page",
          arguments: {
            topicId: "topic-research",
            pageId: p5SavedPageId,
            change: {
              operation: "replace_block",
              expectedVersion: 1,
              blockId: targetBlockId,
              text: "已按批注补充：SQLite WAL 与边缘缓存一致性压测 QPS=12k，P99=4.2ms。",
            },
          },
        },
      ]);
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
        await sseText(res, "后台本地持久化对比活页已完成，已同步至主时间线供你审阅。", {
          delayMs: 120,
          chunkSize: 4,
        });
      } else if (userStr.includes("中途插话补充")) {
        await sseText(res, "收到中途插话补充，已把 SQLite WAL 写入并发纳入技术选型报告考量。");
      } else if (userStr.includes("帮我整理本地持久化对比活页")) {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-research",
              brief: "整理本地持久化对比活页",
              prompt: "帮我整理本地持久化对比活页",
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
      await sseText(res, "已完成持久化对比活页。");
    } else {
      await sseToolCalls(res, [
        {
          name: "write_page",
          arguments: {
            topicId: "topic-research",
            change: {
              operation: "create",
              blocks: ["本地持久化对比活页\nSQLite WAL 并发性能对比。", "- [ ] 核对并发写入表现"],
            },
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
        "帮我调研本地状态持久层选型并生成个人项目调研活页",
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

      await page.waitForSelector('[data-testid^="callback-page-link-"]', { timeout: 15_000 });
      const cardEl = page.locator('[data-testid^="page-card-"]').first();
      await cardEl.waitFor({ state: "visible", timeout: 10_000 });
      const cardAttr = await cardEl.getAttribute("data-testid");
      researchPageId = cardAttr?.replace("page-card-", "") ?? null;
      assert(researchPageId, "research living Page must be created");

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

      // Accept the READY_FOR_REVIEW item so rail returns empty before split check.
      const resolveBtn = page.locator('[data-testid^="rail-resolve-"]').first();
      await resolveBtn.click();
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

      return `send=${postMs}ms, live progress captured, SSE tool_activity (${startedCount} start / ${finishedCount} finish), Page=${researchPageId}`;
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
            text: "帮我整理本地持久化对比活页",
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

  // Check 3: In-place split living Page + fullscreen toggle + fast-lane annotation submit (<500ms, 0 Secretary LLM turns, full 36-char blockId).
  await runCheck(
    3,
    "原地分屏协作与批注快车道（分屏/全屏切换 + 快车道 <500ms 零额外秘书 LLM + 完整 blockId）",
    async () => {
      assert(researchPageId, "researchPageId must exist from Check 1");
      await page.click(`[data-testid="page-card-${researchPageId}"]`);
      await page.waitForSelector('[data-testid="fullwidth-page-reader"][data-layout-mode="split"]');

      // Verify both Secretary timeline and Split Page are visible side-by-side without zero width.
      const centerBox = await page.locator('[data-testid="secretary-timeline"]').boundingBox();
      const splitBox = await page.locator('[data-testid="fullwidth-page-reader"]').boundingBox();
      assert(centerBox && centerBox.width > 300, "center timeline must stay visible in split mode");
      assert(splitBox && splitBox.width > 350, "split page must render with real width");
      assert(
        splitBox.x >= centerBox.x + centerBox.width - 2,
        "split page must sit beside center column rather than covering it",
      );
      await snap(page, "02-split-living-workspace.png");

      // Toggle fullscreen and back to split.
      await page.click('[data-testid="toggle-page-fullscreen-btn"]');
      await page.waitForSelector(
        '[data-testid="fullwidth-page-reader"][data-layout-mode="fullscreen"]',
      );
      await page.click('[data-testid="toggle-page-fullscreen-btn"]');
      await page.waitForSelector('[data-testid="fullwidth-page-reader"][data-layout-mode="split"]');

      // Check a checklist item so we prove preservation across v1 -> v2 fast-lane revision.
      const firstCheckbox = page.locator('[data-testid^="block-checkbox-"]').first();
      await firstCheckbox.waitFor({ state: "visible" });
      const checkboxAttr = await firstCheckbox.getAttribute("data-testid");
      const checkedBlockId = checkboxAttr?.replace("block-checkbox-", "") ?? "";
      assert(checkedBlockId, "checklist blockId required");
      await firstCheckbox.click();
      await page.waitForFunction((id) => {
        const el = document.querySelector(`[data-testid="block-checkbox-${id}"]`);
        return Boolean(el?.checked || el?.getAttribute("aria-checked") === "true");
      }, checkedBlockId);

      // Add an annotation on the first prose block.
      const pageDetailBefore = await apiJson(
        runningMain.origin,
        token,
        `/api/v1/desk/pages/${researchPageId}`,
      );
      const proseBlock = pageDetailBefore.data.blocks[1] ?? pageDetailBefore.data.blocks[0];
      assert(proseBlock, "prose block required");

      await page.click(`[data-testid="open-annotate-${proseBlock.id}"]`);
      const annText = "补充本地 SQLite WAL 与边缘缓存一致性压测数字";
      await page.fill(`[data-testid="annotation-input-${proseBlock.id}"]`, annText);
      await page.click(`[data-testid="save-annotation-${proseBlock.id}"]`);
      await page.waitForSelector('[data-testid="submit-annotations-btn"]');

      const secTurnsBefore = collectTurns(runningMain.stdout()).filter(
        (t) => t.role === "secretary",
      ).length;
      const submitPromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/v1/desk/pages/${researchPageId}/annotations/submit`) &&
          res.request().method() === "POST",
      );
      const subT0 = Date.now();
      await page.click('[data-testid="submit-annotations-btn"]');
      const subRes = await submitPromise;
      const subMs = Date.now() - subT0;
      assert.equal(subRes.status(), 200);
      assert(subMs < 500, `fast-lane annotation submit should take <500ms, got ${subMs}ms`);

      const secTurnsImmediatelyAfter = collectTurns(runningMain.stdout()).filter(
        (t) => t.role === "secretary",
      ).length;
      assert.equal(
        secTurnsImmediatelyAfter,
        secTurnsBefore,
        "fast-lane annotation submit must invoke 0 Secretary LLM turns on dispatch",
      );

      await page.waitForSelector('[data-testid="fullwidth-page-reader"][data-page-version="2"]', {
        timeout: 10_000,
      });
      const stillChecked = await page.isChecked(`[data-testid="block-checkbox-${checkedBlockId}"]`);
      assert.equal(stillChecked, true, "checklist state must remain checked at v2");

      // Inspect SQLite secretary prompt to confirm FULL 36-char blockId was dispatched.
      const secSnap = await apiJson(runningMain.origin, token, "/api/v1/desk/sessions/secretary");
      const dispatchMsg = [...(secSnap.data.messages ?? [])]
        .reverse()
        .find((m) => m.text.includes(`blockId="${proseBlock.id}"`));
      assert(dispatchMsg, "fast-lane dispatch must carry full 36-char blockId");

      const secGates = collectToolGates(runningMain.stdout()).filter(
        (g) =>
          g.botId === "desk-secretary" &&
          g.toolName === "dispatch_worker" &&
          g.decision === "allow",
      );
      assert(secGates.length >= 2, "fast-lane dispatch must log desk-secretary tool_gate allow");

      await page
        .locator(`[data-testid="block-checkbox-${checkedBlockId}"]`)
        .scrollIntoViewIfNeeded();
      await snap(page, "03-fastlane-annotation-v2.png");
      await page.click('[data-testid="close-page-btn"]');
      const resolveAfterV2 = page.locator('[data-testid^="rail-resolve-"]').first();
      if ((await resolveAfterV2.count()) > 0) {
        await resolveAfterV2.click();
      }
      await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');

      return `split+fullscreen ok, fast-lane submit=${subMs}ms (0 secretary LLM), full 36-char blockId verified, v2 preserved checks`;
    },
  );

  // Check 4: RYOW virtualPage (write_page -> read_page -> insert_block) & deterministic missing-page gate (blocks fake-green done).
  await runCheck(
    4,
    "写后即读一致性与物理验收门禁（同轮写后可读追写 + 无产物严禁假绿灯 done）",
    async () => {
      // Part A: Prove RYOW inside real DeskCoordinator.executeWorkerTurn -> SQLite commit.
      const ryowDb = openDatabase(dbRyow);
      let ryowPageId = "";
      let ryowBlockIds = [];
      try {
        let sawCreatedPageInSameTurn = false;
        const fakeRunner = {
          getPaidLlmCallCount: () => 0,
          formatDeskUpdates: () => "<desk-updates />",
          formatDeskDispatch: () => "<desk-dispatch />",
          async runSecretaryTurn() {
            throw new Error("unused");
          },
          async runWorkerTurn(input) {
            const createRes = input.writePage({
              operation: "create",
              blocks: ["RYOW 实证活页\n初始正文块", "- [ ] 待验证清单项"],
            });
            assert.equal(createRes.accepted, true);
            assert(createRes.pageId, "write_page(create) must return pageId");
            assert.equal(createRes.blockIds?.length, 2, "write_page(create) must return blockIds");
            ryowPageId = createRes.pageId;

            const readBack = input.readPage({ topicId: input.topic.id, pageId: ryowPageId });
            assert.equal(readBack?.ok, true);
            assert.equal(
              readBack?.page?.id,
              ryowPageId,
              "same-turn read_page must return created page",
            );
            assert.equal(readBack?.page?.blocks?.length, 2);
            sawCreatedPageInSameTurn = true;

            const insertRes = input.writePage({
              operation: "insert_block",
              expectedVersion: 1,
              afterBlockId: createRes.blockIds[1],
              text: "同轮追加的第 3 个区块",
            });
            assert.equal(insertRes.accepted, true);
            assert(insertRes.blockId, "insert_block must return new blockId");
            assert.equal(insertRes.blockIds?.length, 3);
            ryowBlockIds = insertRes.blockIds;

            return {
              replyText: "已完成 RYOW 3 块写入。",
              receipt: { status: "done", summary: "已完成 RYOW 3 块写入。", page_id: ryowPageId },
              blockedToolAttempts: [],
              pageId: ryowPageId,
              blockCount: 3,
            };
          },
        };

        const coord = new DeskCoordinator(ryowDb, fakeRunner, TEST_LIVE_ENV);
        try {
          coord.store.transaction(() => {
            coord.store.ensureSystemBot({
              id: "desk-worker",
              name: "DeskWorker",
              color: "teal",
              roleSummary: "worker",
              instructions: "worker",
              allowedTools: ["write_page", "write_memory"],
            });
          });
          const disp = coord.desk.dispatchWorker({
            topicId: "topic-research",
            task: "RYOW verify",
            prompt: "RYOW verify",
            requestedBy: "secretary",
            approvalConfirmed: true,
          });
          assert.equal(disp.accepted, true);
          const worker = coord.store.getWorkerSession(disp.workerSessionId);
          const topic = coord.store.getTopic("topic-research");
          assert(worker && topic);
          const run = coord.store.transaction(() =>
            coord.store.startDeskRun({
              threadId: worker.id,
              botId: "desk-worker",
              submissionId: randomUUID(),
              userText: "RYOW verify",
            }),
          );
          await coord.executeWorkerTurn(
            worker,
            topic,
            run.runId,
            "RYOW verify",
            new AbortController().signal,
            false,
          );
          assert.equal(sawCreatedPageInSameTurn, true);
          const persisted = readPageDetail(ryowDb, ryowPageId);
          assert(persisted, "RYOW preset page must persist in SQLite");
          assert.deepEqual(
            persisted.blocks.map((b) => b.id),
            ryowBlockIds,
            "persisted block IDs must match in-turn returned blockIds 1:1",
          );
        } finally {
          coord.stop();
        }
      } finally {
        ryowDb.close();
      }

      // Part B: Verify missing page artifact fails physical gate instead of faking green done.
      const missingSend = await apiJson(
        runningMain.origin,
        token,
        "/api/v1/desk/sessions/secretary/messages",
        {
          method: "POST",
          body: JSON.stringify({
            submissionId: randomUUID(),
            topicId: "topic-interview",
            text: "请整理面试复盘活页（验证无写页拦截）",
          }),
        },
      );
      assert.equal(missingSend.status, 200);

      const deadline = Date.now() + 10_000;
      let missingOutcome = null;
      while (Date.now() < deadline) {
        const snapRes = await apiJson(runningMain.origin, token, "/api/v1/desk");
        const topic = snapRes.data.topics.find((t) => t.id === "topic-interview");
        const w = topic?.workers?.[0];
        if (w && w.workerState !== "running") {
          missingOutcome = { worker: w, attentionItems: snapRes.data.attentionItems };
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert(missingOutcome, "missing-page worker must settle");
      assert.notEqual(
        missingOutcome.worker.workerState,
        "done",
        "worker without required Page must NEVER be marked done",
      );
      assert.equal(missingOutcome.worker.lastReceipt?.status, "error");
      assert.equal(missingOutcome.worker.lastReceipt?.blocker, "missing_page_artifact");
      assert(
        missingOutcome.attentionItems.some(
          (item) =>
            item.workerSessionId === missingOutcome.worker.id && item.type === "STALLED_OR_ERROR",
        ),
        "missing-page failure must emit STALLED_OR_ERROR instead of READY_FOR_REVIEW",
      );

      return "RYOW 3-block preset IDs 1:1 persisted; missing-page blocked from fake done -> blocker=missing_page_artifact";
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
  console.log(`${r.ok ? "🟢" : "🔴"} [${r.id}/4] ${r.name} — ${r.detail}`);
}

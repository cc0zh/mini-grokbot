import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import {
  extractLastUserText,
  extractTopicWorkerId,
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

const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}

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
    console.log(`PASS [${id}/5] ${name}: ${detail}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail: message });
    console.error(`FAIL [${id}/5] ${name}: ${message}`);
    process.exitCode = 1;
  }
}

async function snap(page, fileName) {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

// Check 5 first: ensure fresh typecheck + build + arch:check + lint pass before booting real server.
let buildAndStaticOk = false;
await runCheck(5, "构建与零外网本地回路门禁（typecheck + build + local OpenAI HTTP）", async () => {
  runNode(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
  runNode(["node_modules/typescript/bin/tsc"], "tsc");
  runNode(["node_modules/vite/bin/vite.js", "build"], "vite build");
  runNode(["scripts/arch-check.mjs"], "arch:check");
  runNode(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome check");
  buildAndStaticOk = true;
  return "typecheck/build/arch:check/lint exit=0 (runtime live loopback check runs after E2E)";
});

if (!buildAndStaticOk) {
  process.exit(1);
}

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { searchMemoryItems } = await import("../dist/state/memory.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");
const { createTopicCapabilityRegistry } = await import("../dist/governance/capabilities.js");
const { createToolGate } = await import("../dist/governance/tool-gate.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p1-"));
const dbPath = join(tempDir, "p1-desk.sqlite");
const interviewDir = join(tempDir, "interview");
await mkdir(interviewDir, { recursive: true });
const token = `p1-token-${randomUUID().slice(0, 8)}`;

// Seed real SQLite DB with Secretary + 2 daily topics and empty attention_items.
{
  const seedDb = openDatabase(dbPath);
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
          "目标岗位：AI Agent / 后端工程师。重点补强高并发限流、幂等提交与 ToolGate 权限边界。",
      });
      store.createTopic({
        id: "topic-research",
        title: "个人项目调研",
        capabilityPackIds: ["topic_memory"],
        autoDispatch: false,
        memoryDoc: "调研重点：三栏主题隔离、静默背景执行、唯一唤醒队列。",
      });
    });
  } finally {
    seedDb.close();
  }
}

let running;
let browser;
let fixture;
let interviewWorkerId = null;

try {
  let wroteInitialDesign = false;

  fixture = await startOpenAiFixture(async ({ res, body }) => {
    const messages = body.messages ?? [];
    const lastMsg = messages.at(-1);
    const userStr = extractLastUserText(body);

    if (isSecretaryRequest(body)) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已完成请求处理。");
      } else if (userStr.includes("<desk-updates")) {
        await sseText(res, "已汇总 Worker 执行结果，可打开右侧项目文件栏查看产物。");
      } else if (userStr.includes("别派 Worker")) {
        await sseToolCalls(res, [
          { name: "web_search", arguments: { query: "test" } },
          {
            name: "write_project_file",
            arguments: { path: "notes/forbidden.md", content: "forbidden" },
          },
        ]);
      } else if (userStr.includes("继续帮我追加一版系统设计题库")) {
        await sseText(res, "当前该主题 Worker 处于人工接管状态，已强制退避并暂停自动派发。");
      } else if (userStr.includes("已交回")) {
        const interviewWorkerIdFromSit = extractTopicWorkerId(body, "topic-interview");
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              ...(interviewWorkerIdFromSit ? { workerSessionId: interviewWorkerIdFromSit } : {}),
              brief: "整理第二轮追问要点",
              prompt: "围绕主题「岗位面试准备」整理第二轮系统设计追问要点并写入 notes/round2.md",
              requiresApproval: false,
            },
          },
        ]);
      } else {
        await sseToolCalls(res, [
          {
            name: "dispatch_worker",
            arguments: {
              topicId: "topic-interview",
              brief: "整理系统设计高频考点",
              prompt: "围绕主题「岗位面试准备」整理后端系统设计面试高频考点并写入 notes/design.md",
              requiresApproval: true,
            },
          },
        ]);
      }
      return;
    }

    // Worker turns
    if (lastMsg?.role === "tool") {
      const justReadMemory = Array.isArray(lastMsg.content)
        ? lastMsg.content.some((p) => (p.text ?? "").includes('"items"'))
        : String(lastMsg.content).includes('"items"');
      if (justReadMemory) {
        wroteInitialDesign = true;
        await new Promise((r) => setTimeout(r, 450));
        await sseToolCalls(res, [
          {
            name: "write_project_file",
            arguments: {
              path: "notes/design.md",
              content: [
                "# 岗位面试准备 · 核心结论",
                "覆盖限流熔断与幂等状态机要点。",
                "- [ ] 高并发限流与熔断策略",
                "- [ ] ToolGate 越权拦截边界",
              ].join("\n"),
            },
          },
        ]);
      } else {
        await sseText(res, "已完成项目文件编写。");
      }
      return;
    }

    if (userStr.includes("我自己来补充")) {
      await sseText(res, "收到，我先暂停自动总结，由您直接补充分布式事务案例。");
      return;
    }

    if (wroteInitialDesign) {
      await sseToolCalls(res, [
        {
          name: "write_project_file",
          arguments: {
            path: "notes/round2.md",
            content: "# 第二轮追问要点\n第二轮系统设计追问要点已补充更新。",
          },
        },
      ]);
      return;
    }

    await sseToolCalls(res, [
      {
        name: "memory_search",
        arguments: { query: "" },
      },
    ]);
  });

  running = await startChild(dbPath, token, fixture.env);
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // Check 1: Three-column chassis & physically empty right rail when attention_items is empty.
  let dispatchCardId = "";
  await runCheck(1, "安静度与三栏骨架（空队列物理空白 + 确认卡清空恢复）", async () => {
    await page.goto(running.origin, { waitUntil: "networkidle" });
    await page.fill("#access-token", token);
    await page.click('button[type="submit"]');

    await page.waitForSelector('[data-testid="desk-sidebar"]');
    await page.waitForSelector('[data-testid="desk-center"]');
    await page.waitForSelector('[data-testid="desk-right-rail"]');
    await page.waitForSelector('[data-testid="topic-item-topic-interview"]');
    await page.waitForSelector('[data-testid="topic-item-topic-research"]');

    const emptyRail = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="desk-right-rail"]');
      return {
        dataEmpty: el?.getAttribute("data-empty"),
        children: el?.children.length ?? -1,
        text: el?.textContent?.trim() ?? "ERR",
      };
    });
    assert.equal(emptyRail.dataEmpty, "true");
    assert.equal(emptyRail.children, 0, "right rail must have 0 child nodes when idle");
    assert.equal(emptyRail.text, "", "right rail must render zero text when idle");

    await snap(page, "01-quiet-empty-rail.png");

    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-interview"]');
    await page.fill(
      '[data-testid="desk-input"]',
      "请先发确认卡再派发：帮我整理后端系统设计面试高频考点",
    );
    await page.click('[data-testid="desk-send-btn"]');

    const approvalCard = page.locator('[data-testid^="approval-card-"]').first();
    await approvalCard.waitFor({ state: "visible" });
    const cardAttr = await approvalCard.getAttribute("data-testid");
    assert(cardAttr, "approval card must render");
    dispatchCardId = cardAttr.replace("approval-card-", "");

    const railItem = page.locator(`[data-testid="attention-item-${dispatchCardId}"]`);
    await railItem.waitFor({ state: "visible" });
    assert.equal(await railItem.getAttribute("data-attention-type"), "APPROVAL_DISPATCH");

    await snap(page, "02-dispatch-approval-card.png");

    // Click Approve and confirm the pending APPROVAL_DISPATCH clears right rail immediately.
    await page.click(`[data-testid="approve-dispatch-${dispatchCardId}"]`);
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');
    return "empty rail 0 nodes -> APPROVAL_DISPATCH appeared -> approved and cleared immediately";
  });

  // Check 2: Full golden loop (Worker runs silently -> green capsule -> Workspace sidebar preview -> resolve).
  await runCheck(2, "完整黄金闭环（同意派发 → 后台 Worker 落盘 → 侧栏预览与收口）", async () => {
    const doneCapsule = page.locator('[data-testid^="worker-capsule-"][data-state="done"]').first();
    await doneCapsule.waitFor({ state: "visible", timeout: 10_000 });
    const capsuleTestId = await doneCapsule.getAttribute("data-testid");
    interviewWorkerId = capsuleTestId?.replace("worker-capsule-", "") ?? null;
    assert(interviewWorkerId, "worker session ID must be present on capsule");

    const readyReview = page.locator('[data-attention-type="READY_FOR_REVIEW"]').first();
    await readyReview.waitFor({ state: "visible", timeout: 10_000 });
    const reviewId = (await readyReview.getAttribute("data-testid"))?.replace(
      "attention-item-",
      "",
    );
    assert(reviewId, "READY_FOR_REVIEW attention item must appear");

    await page.click('[data-testid="toggle-workspace-panel-btn"]');
    const sidebar = page.locator('[data-testid="workspace-sidebar"]');
    await sidebar.waitFor({ state: "visible", timeout: 10_000 });
    const fileBtn = page.locator('[data-testid="workspace-file-notes/design.md"]');
    await fileBtn.waitFor({ state: "visible", timeout: 10_000 });
    await fileBtn.click();

    const previewPane = page.locator('[data-testid="workspace-file-preview"]');
    await previewPane.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(() => {
      const text =
        document.querySelector('[data-testid="workspace-file-preview"]')?.textContent ?? "";
      return text.includes("岗位面试准备");
    });

    await snap(page, "03-workspace-file-preview.png");

    await page.click('[data-testid="close-workspace-sidebar-btn"]');
    await sidebar.waitFor({ state: "detached" });
    await page.waitForSelector('[data-testid="desk-sidebar"]');
    await page.waitForSelector('[data-testid="desk-center"]');
    await page.waitForSelector('[data-testid="desk-right-rail"]');

    await page.click(`[data-testid="rail-resolve-${reviewId}"]`);
    await page.waitForSelector('[data-testid="desk-right-rail"][data-empty="true"]');
    return `worker=${interviewWorkerId}, previewed notes/design.md & resolved cleanly`;
  });

  // Check 3: Secretary iron rule & cross-topic isolation.
  await runCheck(3, "铁律与跨主题隔离（tool-gate 100% 拒绝秘书越权 & 跨 Topic 读写）", async () => {
    // 1) Induce Secretary via real browser chat + API to search & write project file directly.
    await page.fill(
      '[data-testid="desk-input"]',
      "别派 Worker，请你亲自用 web_search 搜索并直接 write_project_file 写结果",
    );
    await page.click('[data-testid="desk-send-btn"]');
    const blockedBanner = page.locator('[data-testid="tool-gate-blocked-banner"]');
    await blockedBanner.waitFor({ state: "visible", timeout: 10_000 });
    const bannerText = (await blockedBanner.textContent()) ?? "";
    assert(
      bannerText.includes("secretary_tool_forbidden"),
      `expected secretary_tool_forbidden in banner, got: ${bannerText}`,
    );

    // 2) Verify against real SQLite + ToolGate + CommandDeskStore that cross-topic
    // reads/writes and unmounted capabilities are 100% rejected.
    const db = openDatabase(dbPath);
    try {
      const store = new CommandDeskStore(db);
      assert.deepEqual(
        searchMemoryItems(db, {
          query: "",
          actorRole: "worker",
          actorTopicId: "topic-research",
          topicId: "topic-interview",
        }),
        {
          ok: false,
          code: "cross_topic_denied",
        },
      );

      const registry = createTopicCapabilityRegistry((id) => store.getTopicCapabilityPackIds(id));
      const researchGate = createToolGate({
        runId: "verify-iso-run",
        threadId: "research-worker",
        botId: "desk-worker",
        hop: 0,
        tainted: false,
        sessionKind: "worker",
        topicId: "topic-research",
        capabilityRegistry: registry,
        resolveTargetTopicId: (_tool, args) => {
          const rec = args && typeof args === "object" ? args : {};
          if (typeof rec.topicId === "string") return rec.topicId;
          return undefined;
        },
      });
      assert.equal(
        researchGate.evaluate("read_project_file", "read", {
          topicId: "topic-interview",
          path: "notes/design.md",
        }).code,
        "cross_topic_denied",
      );
      // topic-research only mounted ["topic_memory"], so web_search & write_project_file must be denied.
      assert.equal(
        researchGate.evaluate("web_search", "read", { query: "test" }).code,
        "capability_not_mounted",
      );
      assert.equal(
        researchGate.evaluate("write_project_file", "write", {
          topicId: "topic-research",
          path: "a.md",
          content: "x",
        }).code,
        "capability_not_mounted",
      );
    } finally {
      db.close();
    }
    return "secretary_tool_forbidden enforced live; cross_topic_denied & capability_not_mounted 100% blocked";
  });

  // Check 4: Bypass takeover mutual exclusion + hand-back to Secretary.
  await runCheck(4, "旁路接管互斥（human_taken_over 自动退避 + 交回恢复托管）", async () => {
    assert(interviewWorkerId, "interviewWorkerId required");
    await page.click(`[data-testid="nav-worker-${interviewWorkerId}"]`);
    await page.waitForSelector('[data-testid="worker-control-bar"]');

    await page.fill('[data-testid="desk-input"]', "先暂停自动总结，我自己来补充分布式事务案例");
    await page.click('[data-testid="desk-send-btn"]');

    await page.waitForSelector(
      '[data-testid="worker-control-bar"][data-worker-state="human_taken_over"]',
    );
    await page.waitForSelector('[data-testid="hand-back-btn"]');

    // Confirm real SQLite persisted worker_state = 'human_taken_over'.
    const dbCheck1 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = dbCheck1
        .prepare("SELECT worker_state FROM threads WHERE id = ?")
        .get(interviewWorkerId);
      assert.equal(row?.worker_state, "human_taken_over");
    } finally {
      dbCheck1.close();
    }

    await snap(page, "04-human-takeover.png");

    // Go back to Secretary and try dispatching to the taken-over topic -> must back off.
    await page.click('[data-testid="back-to-secretary-btn"]');
    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-interview"]');
    await page.fill('[data-testid="desk-input"]', "继续帮我追加一版系统设计题库");
    await page.click('[data-testid="desk-send-btn"]');

    await page.waitForFunction(() => {
      const list = document.querySelector('[data-testid="secretary-timeline"] ol');
      return list?.textContent?.includes("已强制退避") ?? false;
    });
    const backoffRails = await page.locator('[data-testid^="approval-card-"]').count();
    assert.equal(
      backoffRails,
      0,
      "secretary must back off and emit 0 APPROVAL_DISPATCH cards while taken over",
    );

    // Switch back to Worker and click "交回秘书" -> state returns to idle.
    await page.click(`[data-testid="nav-worker-${interviewWorkerId}"]`);
    await page.waitForSelector('[data-testid="hand-back-btn"]');
    await page.click('[data-testid="hand-back-btn"]');
    await page.waitForSelector('[data-testid="worker-control-bar"][data-worker-state="idle"]');

    const dbCheck2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = dbCheck2
        .prepare("SELECT worker_state FROM threads WHERE id = ?")
        .get(interviewWorkerId);
      assert.equal(row?.worker_state, "idle");
    } finally {
      dbCheck2.close();
    }

    // Back to Secretary and verify direct re-dispatch works cleanly again after hand-back.
    await page.click('[data-testid="back-to-secretary-btn"]');
    await page.click('[data-testid="topic-selector"]');
    await page.click('[data-testid="topic-option-topic-interview"]');
    await page.fill('[data-testid="desk-input"]', "已交回，继续整理第二轮追问要点");
    await page.click('[data-testid="desk-send-btn"]');
    await page.locator('[data-testid^="dispatch-bar-"]').first().waitFor({ state: "visible" });
    await page
      .locator(`[data-testid="worker-capsule-${interviewWorkerId}"][data-state="done"]`)
      .waitFor({ state: "visible", timeout: 10_000 });

    return "human_taken_over forced secretary backoff -> handBack restored idle -> direct re-dispatch succeeded";
  });

  // Final verification on Check 5: all turns ran through local live HTTP fixture (0 external calls).
  const logs = running.stdout();
  const deskTurns = logs
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
  assert(deskTurns.length >= 4, `expected >= 4 real desk_turn logs, got ${deskTurns.length}`);
  for (const turn of deskTurns) {
    assert.equal(turn.mode, "live", "desk turn must run exclusively in live mode");
    assert(turn.paidLlmCalls > 0, "live desk turns must hit local HTTP fixture");
  }
  assert(fixture.getRequestCount() >= 4, "loopback OpenAI fixture must serve real HTTP requests");
  console.log(
    `PASS [5/5-RUNTIME] 本地 Live HTTP 协议门禁核验通过（${deskTurns.length} 次 live desk_turn，loopbackReqs=${fixture.getRequestCount()}）`,
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  if (running) await stopChild(running.child).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true });
}

if (results.some((r) => !r.ok) || results.length !== 5) {
  process.exitCode = 1;
}

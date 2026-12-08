import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { values: cli } = parseArgs({
  options: {
    screenshots: { type: "string" },
  },
});
const screenshotDir = cli.screenshots ? resolve(rootDir, cli.screenshots) : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}
async function snap(page, fileName) {
  if (!screenshotDir) return;
  await page.screenshot({ path: join(screenshotDir, fileName), fullPage: false });
}

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { createTopicPageByUser } = await import("../dist/state/pages.js");
const { readTopicSurface, upsertTopicClaim, upsertTopicDecision, upsertTopicTrack } = await import(
  "../dist/state/topic-surface.js"
);
const { DeskCoordinator } = await import("../dist/orchestration/desk-coordinator.js");
const { createTopicCapabilityRegistry } = await import("../dist/governance/capabilities.js");
const { createDeskAgentRunner } = await import("../dist/runtime/command-desk-agent.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p9-"));
const dbPath = join(tempDir, "p9-surface.sqlite");
const token = `p9-token-${randomUUID().slice(0, 8)}`;

const topicId = "topic-p9";
let deliverablePageId = "";

{
  const db = openDatabase(dbPath);
  try {
    const store = new CommandDeskStore(db);
    store.transaction(() => {
      store.ensureSecretarySession();
      store.createTopic({
        id: topicId,
        title: "Q3 产品上线作战",
        capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "面向专业用户的高密度工作台发布准备。",
      });

      // 5 pinned decisions + 1 superseded decision
      const pinnedList = [
        ["dec-p1", "数据库选型", "直接采用 node:sqlite STRICT 表"],
        ["dec-p2", "前端交互范式", "右侧默认展示作战态，文档收进次级 Tab"],
        ["dec-p3", "测试策略", "不写单元测试，只用黑盒 E2E 门禁"],
        ["dec-p4", "上下文预算", "控制面摘要严格控制在 500 tokens 内"],
        ["dec-p5", "发布节奏", "拆分后端与前端两个小 PR 落地"],
      ];
      for (const [id, q, d] of pinnedList) {
        upsertTopicDecision(db, {
          id,
          topicId,
          status: "pinned",
          question: q,
          decisionText: d,
        });
      }
      upsertTopicDecision(db, {
        id: "dec-old",
        topicId,
        status: "superseded",
        question: "旧架构方案",
        decisionText: "继续把全部状态塞进 Markdown 段落（已废止）",
        supersededById: "dec-p2",
      });

      // 3 open decisions (with 2 options each)
      upsertTopicDecision(db, {
        id: "dec-open-1",
        topicId,
        status: "open",
        question: "首版导出格式优先级？",
        options: [
          { id: "opt-md", label: "纯 Markdown", tradeoff: "零依赖、即导即用" },
          { id: "opt-pdf", label: "排版 PDF", tradeoff: "需额外渲染管线" },
        ],
      });
      upsertTopicDecision(db, {
        id: "dec-open-2",
        topicId,
        status: "open",
        question: "存疑论断默认提醒方式？",
        options: [
          { id: "opt-inline", label: "右栏高亮", tradeoff: "低打扰" },
          { id: "opt-push", label: "弹窗提示", tradeoff: "强提醒" },
        ],
      });
      upsertTopicDecision(db, {
        id: "dec-open-3",
        topicId,
        status: "open",
        question: "定时巡检默认间隔？",
        options: [
          { id: "opt-daily", label: "每日一次", tradeoff: "省额度" },
          { id: "opt-hourly", label: "每小时", tradeoff: "时效高" },
        ],
      });

      // 5 tracks (1 blocked, 1 running, 1 todo, 2 done)
      upsertTopicTrack(db, {
        id: "trk-1",
        topicId,
        title: "核对竞品定价与免费额度",
        status: "blocked",
        blockerReason: "官网定价页需确认是否含企业版",
        nextAction: "人工或联网复核企业版条款",
      });
      upsertTopicTrack(db, {
        id: "trk-2",
        topicId,
        title: "打通控制面结构化状态头",
        status: "running",
        nextAction: "校验 XML 序列化长度",
      });
      upsertTopicTrack(db, {
        id: "trk-3",
        topicId,
        title: "准备首版发布说明",
        status: "todo",
        nextAction: "汇总已锁决策与核心亮点",
      });
      upsertTopicTrack(db, {
        id: "trk-4",
        topicId,
        title: "完成 SQLite v16 表结构迁移",
        status: "done",
      });
      upsertTopicTrack(db, {
        id: "trk-5",
        topicId,
        title: "补齐 AST 不变量审计规则",
        status: "done",
      });

      // 12 claims (3 flagged: 2 unverified + 1 stale; 9 verified)
      upsertTopicClaim(db, {
        id: "clm-f1",
        topicId,
        statement: "免费版 API 每分钟限流 60 次",
        sourceUrl: "https://example.com/limits",
        sourceLabel: "官方文档",
        status: "unverified",
      });
      upsertTopicClaim(db, {
        id: "clm-f2",
        topicId,
        statement: "Q3 移动端用户占比预计超过 35%",
        status: "unverified",
      });
      upsertTopicClaim(db, {
        id: "clm-f3",
        topicId,
        statement: "竞品上月已下线基础版月付套餐",
        sourceUrl: "https://example.com/pricing",
        sourceLabel: "定价页存档",
        status: "stale",
      });
      for (let i = 1; i <= 9; i++) {
        upsertTopicClaim(db, {
          id: `clm-v${i}`,
          topicId,
          statement: `已核验关键事实 #${i}：核心链路延迟稳定在 120ms 内`,
          sourceUrl: `https://example.com/fact-${i}`,
          sourceLabel: `核验报告 #${i}`,
          status: "verified",
        });
      }
    });

    const createdPage = createTopicPageByUser(db, {
      topicId,
      kind: "hub",
      title: "Q3 上线成品方案",
      blocks: [
        "# Q3 上线成品方案",
        "本方案面向专业个人用户，提供高信息密度、低认知摩擦的长期事务推进体验。",
        "核心里程碑：完成后端契约升级与前端作战面交付。",
      ],
    });
    assert.equal(createdPage.ok, true);
    deliverablePageId = createdPage.page.id;
  } finally {
    db.close();
  }
}

const gates = [];

async function checkGate(label, fn) {
  try {
    await fn();
    gates.push({ ok: true, line: `[PASS] ${label}` });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    gates.push({ ok: false, line: `[FAIL] ${label} (${msg})` });
    process.exitCode = 1;
  }
}

// Gate 1: Control-Plane Visibility == 100%
await checkGate("Control-Plane Visibility == 100%", async () => {
  const db = openDatabase(dbPath);
  const env = { ...TEST_LIVE_ENV, DESK_DISABLE_SCHEDULE_RUNNER: "1" };
  const store = new CommandDeskStore(db);
  const registry = createTopicCapabilityRegistry((tid) => store.getTopicCapabilityPackIds(tid));
  const runner = createDeskAgentRunner({ env, capabilityRegistry: registry });
  const coordinator = new DeskCoordinator(db, runner, env);
  try {
    const snap = coordinator.getSituationSnapshot();
    const topicSnap = snap.topics.find((t) => t.topicId === topicId);
    assert(topicSnap, "missing topic in situation snapshot");
    const active = topicSnap.activeSurface;
    assert.equal(active.pinnedDecisions.length, 5, "expected 5 pinned decisions");
    assert.equal(active.openQuestions.length, 3, "expected 3 open questions");
    assert.equal(
      active.pinnedDecisions.some((d) => d.id === "dec-old"),
      false,
      "superseded decision leaked into pinnedDecisions",
    );
    assert.equal(
      active.openQuestions.some((d) => d.id === "dec-old"),
      false,
      "superseded decision leaked into openQuestions",
    );
    assert.equal(active.flaggedClaims.length, 3, "expected 3 flagged claims (verified filtered)");
    const serialized = JSON.stringify(active);
    assert(
      serialized.length < 1000,
      `activeSurface serialized length ${serialized.length} >= 1000`,
    );
  } finally {
    coordinator.stop();
    db.close();
  }
});

let running;
let browser;

try {
  running = await startChild(dbPath, token, TEST_LIVE_ENV);
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();

  await page.goto(`${running.origin}/`, { waitUntil: "domcontentloaded" });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
  await page.getByTestId("topic-surface-panel").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("open-decision-dec-open-1").waitFor({ state: "visible", timeout: 10_000 });

  // Gate 2: 3-Second Scan Load <= 900 chars
  await checkGate("3-Second Scan Load <= 900 chars", async () => {
    for (const decId of ["dec-open-1", "dec-open-2", "dec-open-3"]) {
      const box = await page.getByTestId(`open-decision-${decId}`).boundingBox();
      assert(box, `missing boundingBox for ${decId}`);
      assert(box.y >= 0 && box.y + box.height <= 900, `${decId} not visible without scroll`);
    }
    const blockedBox = await page.getByTestId("track-row-trk-1").boundingBox();
    assert(blockedBox, "missing boundingBox for blocked track trk-1");
    assert(
      blockedBox.y >= 0 && blockedBox.y + blockedBox.height <= 900,
      "blocked track trk-1 not visible without scroll",
    );

    const renderedText = await page
      .getByTestId("topic-surface-panel")
      .evaluate((el) => (el.textContent || "").replace(/\s+/g, " ").trim());
    assert(
      renderedText.length <= 900,
      `first-screen rendered text length ${renderedText.length} > 900`,
    );
    await snap(page, "01-state-surface-first-screen.png");
  });

  // Gate 4 (checked before mutating all open decisions, plus export check)
  const hasThreeControls = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="topic-surface-panel"]');
    if (!panel) return false;
    return (
      panel.querySelectorAll('[data-action="decide"]').length > 0 &&
      panel.querySelectorAll('[data-action="rerun-track"]').length > 0 &&
      panel.querySelectorAll('[data-action="reverify-claim"]').length > 0
    );
  });

  // Gate 3: Zero-Typing Drive == 1 click
  await checkGate("Zero-Typing Drive == 1 click", async () => {
    const resolvePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/v1/desk/topics/${topicId}/decisions/dec-open-1/resolve`) &&
        res.request().method() === "POST",
    );
    await page
      .locator('[data-action="decide"][data-decision-id="dec-open-1"][data-option-id="opt-md"]')
      .click();
    const resolveRes = await resolvePromise;
    assert.equal(resolveRes.status(), 200, `resolve returned HTTP ${resolveRes.status()}`);
    const payload = await resolveRes.json();
    assert.equal(payload.decision.status, "pinned");
    assert(payload.dispatchedWorkerSessionId, "expected worker dispatch on 1-click decide");

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const surfaceAfter = readTopicSurface(verifyDb, topicId);
      const updated = surfaceAfter.decisions.find((d) => d.id === "dec-open-1");
      assert.equal(updated?.status, "pinned", "DB decision status was not pinned");
      assert.equal(updated?.chosenOptionId, "opt-md", "DB chosenOptionId mismatch");
      const store = new CommandDeskStore(verifyDb);
      const workers = store.listWorkerSessions(topicId);
      assert(
        workers.some((w) => w.id === payload.dispatchedWorkerSessionId),
        "dispatched worker session not found in DB",
      );
    } finally {
      verifyDb.close();
    }
    await page
      .getByTestId("open-decision-dec-open-1")
      .waitFor({ state: "detached", timeout: 5_000 });
    await snap(page, "02-zero-typing-decide-pinned.png");
  });

  // Gate 4: Typora Non-Replaceability == PASS
  await checkGate("Typora Non-Replaceability == PASS", async () => {
    assert.equal(hasThreeControls, true, "missing live controls on State surface");

    await page.getByTestId("right-tab-deliverable").click();
    await page.getByTestId("fullwidth-page-reader").waitFor({ state: "visible", timeout: 10_000 });
    await snap(page, "03-deliverable-tab-clean-doc.png");

    const exportRes = await fetch(
      `${running.origin}/api/v1/desk/pages/${encodeURIComponent(deliverablePageId)}/export`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(exportRes.status, 200, `export returned HTTP ${exportRes.status}`);
    const exported = await exportRes.json();
    const md = String(exported.markdown ?? "");
    assert(md.includes("Q3 上线成品方案"), "exported markdown missing deliverable content");
    for (const noise of ["superseded", "dec-old", "blockerReason", "unverified", "clm-f1"]) {
      assert.equal(md.includes(noise), false, `exported markdown leaked internal noise: ${noise}`);
    }
  });
} finally {
  await browser?.close();
  if (running) await stopChild(running.child);
  await rm(tempDir, { recursive: true, force: true });
}

for (const gate of gates) {
  console.log(gate.line);
}

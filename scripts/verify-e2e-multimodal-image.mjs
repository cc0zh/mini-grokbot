import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { createE2eContext, loginDeskPage } from "./verify/e2e-harness.mjs";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const { buildRequested, runCheck, snap, printSummary, hasFailures } = await createE2eContext({
  rootDir,
  totalChecks: 5,
  title: "E2E Multimodal Image Loop Summary",
});

ensureDistBuilt({ rootDir, force: buildRequested });

const { createService } = await import("../dist/transport/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/contracts/agent-primitives.js");

function makeWorkspacePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height, 0);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowBytes;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = 32;
      raw[off + 2 + x * 3] = 136;
      raw[off + 3 + x * 3] = 228;
    }
  }
  const idat = deflateSync(raw);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(crc32(td), 4 + td.length);
    return out;
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function collectImageUrls(messages) {
  const urls = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "image_url" && typeof part?.image_url?.url === "string") {
        urls.push(part.image_url.url);
      }
    }
  }
  return urls;
}

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-e2e-mm-"));
const dbPath = join(tempDir, "mm.sqlite");
const wsDir = join(tempDir, "ui-project");
const sandboxRoot = join(tempDir, "sandboxes");
const token = `mm-e2e-${randomUUID().slice(0, 8)}`;
const EXPECTED_DISABLED_TIP =
  "当前模型未开启视觉输入，可配置视觉模型或设置 OPENAI_SUPPORTS_VISION=true";

await mkdir(wsDir, { recursive: true });
await mkdir(sandboxRoot, { recursive: true });
await writeFile(join(wsDir, "ui-card.png"), makeWorkspacePng(48, 36));

const fixture = await startOpenAiFixture(async ({ res, body }) => {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastUser = extractLastUserText(body);
  let lastRealUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const isSynth =
      Array.isArray(m.content) &&
      m.content.some((p) => p?.text === "Attached image(s) from tool result:");
    if (!isSynth) {
      lastRealUserIdx = i;
      break;
    }
  }
  const sawTool = messages.slice(lastRealUserIdx + 1).some((m) => m?.role === "tool");

  if (isSecretaryRequest(body)) {
    if (lastUser.includes("<desk-updates")) {
      await sseText(res, "已完成按钮配色对比与工作区 ui-card.png 视觉自检，间距与圆角均符合规范。");
      return;
    }
    if (!sawTool) {
      const attMatch = /\[attachment:\s*([0-9a-f]{64})\s*\]/i.exec(lastUser);
      await sseToolCalls(res, [
        {
          name: "dispatch_worker",
          arguments: {
            topicId: "topic-ui-vision",
            brief: "对照贴图检查按钮配色与卡片截图",
            prompt: "请对照用户上传截图与工作区 ui-card.png 完成视觉核验",
            attachments: attMatch?.[1] ? [attMatch[1], "invalid-id-ignored"] : [],
          },
        },
      ]);
      return;
    }
    await sseText(res, "已将截图原图透传给前端项目同事核查。");
    return;
  }

  if (!sawTool) {
    await sseToolCalls(res, [{ name: "read_project_file", arguments: { path: "ui-card.png" } }]);
    return;
  }
  await sseText(res, "已比对用户贴图与工作区 ui-card.png，色值 #2088E4 与布局一致。");
});

{
  const seed = createService({
    dbPath,
    accessToken: token,
    env: {
      ...fixture.env,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    seed.desk.store.transaction(() => {
      seed.desk.store.ensureSecretarySession();
      seed.desk.store.createTopic({
        id: "topic-ui-vision",
        title: "前端视觉走查",
        workspacePath: wsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "组件圆角 10px，主按钮色 #2088E4。",
      });
    });
  } finally {
    seed.close();
  }
}

let running = null;
let browser = null;

try {
  browser = await chromium.launch({
    executablePath: resolveChromiumExecutable(),
    headless: true,
  });

  // ===========================================================================
  // Check 1: Non-vision model disables composer image entry + shows exact tooltip
  // ===========================================================================
  running = await startChild(dbPath, token, {
    ...fixture.env,
    // default local-test-model => supportsVision: false
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
  });

  const ctxDisabled = await browser.newContext({ viewport: { width: 1380, height: 860 } });
  const pageDisabled = await ctxDisabled.newPage();
  await runCheck("1", "Pure-text model disables image button with hover hint", async () => {
    await loginDeskPage(pageDisabled, running.origin, token);
    await pageDisabled
      .getByTestId("nav-topic-topic-ui-vision")
      .waitFor({ state: "visible", timeout: 10_000 });
    const btn = pageDisabled.getByTestId("composer-attach-image-btn");
    await btn.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await btn.isDisabled(), true);
    assert.equal(await btn.getAttribute("data-vision-enabled"), "false");
    assert.equal(await btn.getAttribute("title"), EXPECTED_DISABLED_TIP);

    // Attempt clipboard image paste while vision is disabled -> blocked with inline hint
    await pageDisabled.evaluate(() => {
      const input = document.querySelector('[data-testid="chat-composer-input"]');
      const dt = new DataTransfer();
      dt.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }),
      );
      const evt = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      input?.dispatchEvent(evt);
    });
    const errBanner = pageDisabled.getByTestId("composer-attachment-error");
    await errBanner.waitFor({ state: "visible", timeout: 5_000 });
    assert.equal((await errBanner.textContent())?.trim(), EXPECTED_DISABLED_TIP);
    assert.equal(await pageDisabled.getByTestId("composer-attachment-slot").count(), 0);
    await snap(pageDisabled, "01-vision-disabled-guard.png");
    return "attach button disabled + exact tooltip & paste guard verified";
  });
  await pageDisabled.goto("about:blank");
  await ctxDisabled.close();
  await stopChild(running.child);
  running = null;

  // ===========================================================================
  // Restart server with OPENAI_SUPPORTS_VISION=true for full visual loop
  // ===========================================================================
  running = await startChild(dbPath, token, {
    ...fixture.env,
    OPENAI_SUPPORTS_VISION: "true",
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_DISABLE_MEMORY_COMPACTION: "1",
  });

  const ctxVision = await browser.newContext({ viewport: { width: 1380, height: 860 } });
  const page = await ctxVision.newPage();
  await loginDeskPage(page, running.origin, token);
  await page
    .getByTestId("nav-topic-topic-ui-vision")
    .waitFor({ state: "visible", timeout: 10_000 });

  let uploadedSha = "";

  await runCheck(
    "2",
    "SVG routes to text & 2400x1350 paste pre-scales via <canvas> to 2000x1125",
    async () => {
      const btn = page.getByTestId("composer-attach-image-btn");
      await btn.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await btn.isDisabled(), false);
      assert.equal(await btn.getAttribute("data-vision-enabled"), "true");

      // Drop an .svg file -> must insert UTF-8 SVG source text, 0 raster attachment slots
      await page.evaluate(() => {
        const box = document.querySelector("form.desk-cmp__box");
        const dt = new DataTransfer();
        dt.items.add(
          new File(['<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>'], "icon.svg", {
            type: "image/svg+xml",
          }),
        );
        box?.dispatchEvent(
          new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }),
        );
      });
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="chat-composer-input"]');
          return el instanceof HTMLTextAreaElement && el.value.includes("<svg viewBox=");
        },
        null,
        { timeout: 5_000 },
      );
      assert.equal(await page.getByTestId("composer-attachment-slot").count(), 0);
      await page.getByTestId("chat-composer-input").fill("");

      // Synthesize a 2400x1350 (>2000px) image on canvas and paste it into DeskComposer
      await page.evaluate(async () => {
        const c = document.createElement("canvas");
        c.width = 2400;
        c.height = 1350;
        const g = c.getContext("2d");
        if (!g) throw new Error("no 2d context");
        const grad = g.createLinearGradient(0, 0, 2400, 1350);
        grad.addColorStop(0, "#102a43");
        grad.addColorStop(1, "#2088e4");
        g.fillStyle = grad;
        g.fillRect(0, 0, 2400, 1350);
        g.fillStyle = "#ffffff";
        g.fillRect(180, 200, 680, 260);
        const blob = await new Promise((r) => c.toBlob(r, "image/png"));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], "hi-dpi-mockup.png", { type: "image/png" }));
        const input = document.querySelector('[data-testid="chat-composer-input"]');
        input?.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
        );
      });

      const readySlot = page.locator(
        '[data-testid="composer-attachment-slot"][data-status="ready"]',
      );
      await readySlot.waitFor({ state: "visible", timeout: 10_000 });
      const dimsText = (await readySlot.locator(".desk-att-slot__dims").textContent())?.trim();
      assert.equal(
        dimsText,
        "2000×1125",
        `Expected 2400x1350 downscaled to 2000×1125, got ${dimsText}`,
      );
      uploadedSha = (await readySlot.getAttribute("data-sha256")) ?? "";
      assert.match(uploadedSha, /^[0-9a-f]{64}$/);
      await snap(page, "02-composer-pending-scaled-attachment.png");
      return `downscaled 2400x1350 -> ${dimsText}, uploaded CAS sha256=${uploadedSha.slice(0, 12)}…`;
    },
  );

  await runCheck(
    "3",
    "Send attachment -> Secretary -> Worker passthrough + read_project_file vision",
    async () => {
      await page
        .getByTestId("chat-composer-input")
        .fill("请根据贴图检查按钮配色并核对工作区 ui-card.png");
      await page.getByTestId("chat-send-btn").click();

      // Pending tray clears after submission
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="composer-attachment-slot"]').length === 0,
        null,
        { timeout: 10_000 },
      );

      // Wait for user message thumbnail card & Secretary final callback summary
      const thumbCard = page.getByTestId("message-attachment-card").first();
      await thumbCard.waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForFunction(
        () =>
          (document.body.textContent ?? "").includes(
            "已完成按钮配色对比与工作区 ui-card.png 视觉自检",
          ),
        null,
        { timeout: 15_000 },
      );

      // Raw [attachment: <sha256>] tag MUST be hidden from rendered stream text
      const streamText = (await page.getByTestId("stream-timeline").textContent()) ?? "";
      assert.equal(
        streamText.includes("[attachment:"),
        false,
        "Raw [attachment: ...] tag leaked into UI",
      );

      // Verify actual LLM payloads at openai-fixture /__requests
      const reqs = (await (await fetch(`${fixture.origin}/__requests`)).json()).requests;
      const secReqs = reqs.filter((r) => isSecretaryRequest(r.body));
      const workerReqs = reqs.filter((r) => !isSecretaryRequest(r.body));
      assert(secReqs.length >= 1 && workerReqs.length >= 2);
      assert(
        collectImageUrls(secReqs[0].body.messages).length >= 1,
        "Secretary received image_url",
      );
      assert(
        collectImageUrls(workerReqs[0].body.messages).length >= 1,
        "Worker Turn 1 received passthrough image_url",
      );
      assert(
        collectImageUrls(workerReqs[1].body.messages).length >= 2,
        "Worker post-read_project_file call received both passthrough + workspace image_url",
      );

      await snap(page, "03-stream-thumbnail-and-passthrough.png");
      return `Secretary + Worker received image_url blocks (requests=${reqs.length}), raw tag hidden`;
    },
  );

  await runCheck(
    "4",
    "Thumbnail click opens Lightbox zoom & SQLite tool_receipts stays Base64-free",
    async () => {
      const thumbImg = page.locator('[data-testid="message-attachment-card"] img').first();
      await thumbImg.waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("message-attachment-card").first().click();

      const lightbox = page.getByTestId("attachment-lightbox");
      await lightbox.waitFor({ state: "visible", timeout: 5_000 });
      const naturalDims = await page.getByTestId("attachment-lightbox-img").evaluate((el) => ({
        w: el instanceof HTMLImageElement ? el.naturalWidth : 0,
        h: el instanceof HTMLImageElement ? el.naturalHeight : 0,
      }));
      assert.deepEqual(naturalDims, { w: 2000, h: 1125 });
      await snap(page, "04-attachment-lightbox-zoom.png");

      await page.getByTestId("attachment-lightbox-close").click();
      await lightbox.waitFor({ state: "hidden", timeout: 5_000 });

      // Jump into Coworker thread and verify passthrough thumbnail renders there too
      const jumpBtn = page.locator('[data-testid^="exec-jump-worker-"]').first();
      await jumpBtn.click();
      const workerDispatchCard = page.getByTestId("worker-opening-dispatch-card");
      await workerDispatchCard.waitFor({ state: "visible", timeout: 10_000 });
      await workerDispatchCard
        .getByTestId("message-attachment-card")
        .waitFor({ state: "visible", timeout: 10_000 });

      // Direct SQLite check: tool_receipts has cas:<sha256> and zero Base64
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = roDb
          .prepare(
            "SELECT byte_len, replay_text FROM tool_receipts WHERE tool_name = 'read_project_file'",
          )
          .all();
        assert.equal(rows.length, 1);
        const text = Buffer.isBuffer(rows[0].replay_text)
          ? rows[0].replay_text.toString("utf8")
          : String(rows[0].replay_text);
        assert(text.includes("cas:"), "Expected cas:<sha256> in tool_receipts");
        assert(
          Number(rows[0].byte_len) < 512,
          `Expected slim receipt, got ${rows[0].byte_len} bytes`,
        );
      } finally {
        roDb.close();
      }
      return `lightbox natural 2000x1125 verified + coworker card + slim SQLite receipt (<512B)`;
    },
  );

  await runCheck(
    "5",
    "Multi-image batch (4 unique + CAS duplicate) preserves order, deduplicates, and enforces cap=4",
    async () => {
      await page.getByTestId("nav-secretary").click();
      await page.waitForSelector('[data-testid="stream-timeline"][data-session-id="secretary"]', {
        timeout: 10_000,
      });

      // Synthesize 5 files: [largeA(2200x1200), dupA(2200x1200), smallB(48x48), smallC(64x64), smallD(80x80)]
      // Expected after CAS dedup & order preservation: 4 unique slots in order [2000×1091, 48×48, 64×64, 80×80]
      await page.evaluate(async () => {
        const makePngFile = async (w, h, color, name) => {
          const c = document.createElement("canvas");
          c.width = w;
          c.height = h;
          const g = c.getContext("2d");
          if (!g) throw new Error("no 2d context");
          g.fillStyle = color;
          g.fillRect(0, 0, w, h);
          g.fillStyle = "#ffffff";
          g.fillRect(4, 4, Math.max(4, Math.floor(w / 4)), Math.max(4, Math.floor(h / 4)));
          const blob = await new Promise((r) => c.toBlob(r, "image/png"));
          return new File([blob], name, { type: "image/png" });
        };
        const largeA = await makePngFile(2200, 1200, "#1d4ed8", "01-large.png");
        const dupBytes = new Uint8Array(await largeA.arrayBuffer());
        const dupA = new File([dupBytes], "02-large-dup.png", { type: "image/png" });
        const smallB = await makePngFile(48, 48, "#dc2626", "03-small-b.png");
        const smallC = await makePngFile(64, 64, "#16a34a", "04-small-c.png");
        const smallD = await makePngFile(80, 80, "#9333ea", "05-small-d.png");

        const dt = new DataTransfer();
        for (const f of [largeA, dupA, smallB, smallC, smallD]) dt.items.add(f);
        const box = document.querySelector("form.desk-cmp__box");
        box?.dispatchEvent(
          new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }),
        );
      });

      await page.waitForFunction(
        () => {
          const slots = [...document.querySelectorAll('[data-testid="composer-attachment-slot"]')];
          return (
            slots.length === 4 &&
            slots.every(
              (s) => s.getAttribute("data-status") === "ready" && s.getAttribute("data-sha256"),
            )
          );
        },
        null,
        { timeout: 15_000 },
      );

      const slotInfo = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="composer-attachment-slot"]')].map((el) => ({
          dims: el.querySelector(".desk-att-slot__dims")?.textContent?.trim() ?? "",
          sha: el.getAttribute("data-sha256") ?? "",
        })),
      );
      assert.equal(slotInfo.length, 4, `expected 4 slots, got ${slotInfo.length}`);
      assert.equal(
        new Set(slotInfo.map((s) => s.sha)).size,
        4,
        `expected 4 distinct CAS sha256s, got ${JSON.stringify(slotInfo)}`,
      );
      assert.deepEqual(
        slotInfo.map((s) => s.dims),
        ["2000×1091", "48×48", "64×64", "80×80"],
        `expected exact input order [2000×1091, 48×48, 64×64, 80×80], got ${JSON.stringify(slotInfo)}`,
      );

      // Dropping a 5th distinct image when 4 are attached must show limit notice and keep 4 slots
      await page.evaluate(async () => {
        const c = document.createElement("canvas");
        c.width = 96;
        c.height = 96;
        const g = c.getContext("2d");
        if (!g) throw new Error("no 2d context");
        g.fillStyle = "#ea580c";
        g.fillRect(0, 0, 96, 96);
        const blob = await new Promise((r) => c.toBlob(r, "image/png"));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], "06-extra.png", { type: "image/png" }));
        const box = document.querySelector("form.desk-cmp__box");
        box?.dispatchEvent(
          new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }),
        );
      });
      const errBanner = page.getByTestId("composer-attachment-error");
      await errBanner.waitFor({ state: "visible", timeout: 5_000 });
      assert((await errBanner.textContent())?.includes("最多附带 4 张图片"));
      assert.equal(await page.getByTestId("composer-attachment-slot").count(), 4);

      return "4 unique CAS slots preserved exact order [2000×1091, 48×48, 64×64, 80×80] + CAS dedup + 5th rejected";
    },
  );

  await ctxVision.close();
} finally {
  if (browser) await browser.close().catch(() => {});
  if (running) await stopChild(running.child).catch(() => {});
  await fixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
    () => {},
  );
}

printSummary();
if (hasFailures()) process.exit(1);

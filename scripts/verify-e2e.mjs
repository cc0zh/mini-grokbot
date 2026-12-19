import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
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
const DESKTOP = { width: 1440, height: 900 };
const TOPIC_TITLE = "主链路连通性项目";
const USER_PROMPT = "请核对 README.md 并写入 notes/smoke-check.md 主链路回执";
const GENERATED_REL_PATH = "notes/smoke-check.md";
const GENERATED_MARKER = "Loopback SSE + SQLite WAL + Workspace verified.";
const RECEIPT_SUMMARY = "驻场同事已完成回执：notes/smoke-check.md 已落盘可查。";

function extractTopicIdByTitle(body, expectedTitle) {
  for (const msg of [...(Array.isArray(body?.messages) ? body.messages : [])].reverse()) {
    const raw = Array.isArray(msg?.content)
      ? msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
      : String(msg?.content ?? "");
    for (const match of raw.matchAll(/<topic\s+id="([^"]+)"\s+title="([^"]+)"/g)) {
      if (match[2] === expectedTitle) return match[1];
    }
  }
  return "";
}

async function handleSmokeCompletion({ res, body }) {
  const lastMsg = (Array.isArray(body?.messages) ? body.messages : []).at(-1);
  const userStr = extractLastUserText(body);

  if (isSecretaryRequest(body)) {
    if (lastMsg?.role === "tool") {
      await sseText(res, "已派发驻场同事执行工作区核对与写入。", { delayMs: 12, chunkSize: 6 });
      return;
    }
    if (userStr.includes("<desk-updates")) {
      await sseText(res, RECEIPT_SUMMARY, { delayMs: 12, chunkSize: 6 });
      return;
    }
    const topicId = extractTopicIdByTitle(body, TOPIC_TITLE);
    assert(topicId, `Secretary prompt must expose created topic "${TOPIC_TITLE}"`);
    await sseToolCalls(res, [
      {
        name: "dispatch_worker",
        arguments: {
          topicId,
          brief: "核对 README 并写入连通性回执",
          prompt: "读取 README.md 并写入 notes/smoke-check.md",
          requiresApproval: false,
        },
      },
    ]);
    return;
  }

  if (lastMsg?.role !== "tool") {
    await sseToolCalls(
      res,
      [
        { name: "read_project_file", arguments: { path: "README.md" } },
        {
          name: "write_project_file",
          arguments: {
            path: GENERATED_REL_PATH,
            content: `# E2E Smoke Receipt\n${GENERATED_MARKER}\n`,
          },
        },
      ],
      { delayMs: 25 },
    );
    return;
  }
  await sseText(res, "已完成工作区核对与写入。", { delayMs: 12, chunkSize: 6 });
}

async function verifyBuiltApp(origin, token) {
  const { httpEndpoints } = await import("../dist/shared/http.js");
  const { deskSnapshot, deskListMemory } = httpEndpoints;
  const request = (url, headers) =>
    fetch(origin + url, { headers, signal: AbortSignal.timeout(5_000) });
  const index = await request("/?fixture=timeout");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /^text\/html\b/);
  const html = await index.text();
  const ui = path.join(rootDir, "dist/web-ui");
  assert.equal(html, await readFile(path.join(ui, "index.html"), "utf8"));
  assert(html.includes('<div id="root"></div>'));
  assert.match(html, /<link\b[^>]*rel=["']icon["'][^>]*data:image\/svg\+xml/i);
  const entry = html.match(/<script\b[^>]*\bsrc="\/assets\/([^"/]+\.js)"/)?.[1];
  const assetsDir = path.join(ui, "assets");
  const assets = await readdir(assetsDir);
  assert(assets.includes(entry), "HTML must reference a built entry point");
  const stylesheet = html.match(/<link\b[^>]*\bhref="\/assets\/([^"/]+\.css)"/)?.[1];
  assert(assets.includes(stylesheet), "HTML must reference a built stylesheet");
  for (const name of ["LICENSE", "NOTICE"]) {
    const response = await request(`/${name}`);
    assert.equal(response.status, 200);
    const original = await readFile(path.join(rootDir, name));
    assert.deepEqual(await readFile(path.join(ui, name)), original);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
  }
  for (const name of assets.filter((n) => /\.(js|css)$/.test(n))) {
    const asset = await request(`/assets/${encodeURIComponent(name)}`);
    assert.equal(asset.status, 200);
    const mime = name.endsWith(".js") ? /^(text|application)\/javascript\b/ : /^text\/css\b/;
    assert.match(asset.headers.get("content-type"), mime);
    const contents = await asset.text();
    assert.equal(contents, await readFile(path.join(assetsDir, name), "utf8"));
    assert.doesNotMatch(
      contents,
      /weekly-workspace\.fixture\.|https?:\/\/fixture\.local|inproc-openai-compat\.local|https?:\/\/(?:trace|model)\.invalid/,
    );
  }
  for (const headers of [{}, { Authorization: "Bearer wrong-credential" }]) {
    for (const url of [deskSnapshot.path, `${deskListMemory.path}?scope=global`]) {
      const response = await request(url, headers);
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { error: { code: "unauthorized" } });
    }
  }
  const snapshot = await request(deskSnapshot.path, { Authorization: `Bearer ${token}` });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers.get("cache-control"), "no-store");
  assert.deepEqual(deskSnapshot.json[200].parse(await snapshot.json()).topics, []);
  console.log("PASS built UI assets, authentication and no-store");
}

function assertInViewport(rect, name) {
  const { width, height, top, bottom, left, right } = rect;
  assert(width > 0 && height > 0, `${name} has no area: ${JSON.stringify(rect)}`);
  assert(
    left >= 0 && top >= 0 && right <= DESKTOP.width && bottom <= DESKTOP.height,
    `${name} extends outside the viewport: ${JSON.stringify(rect)}`,
  );
}

async function verifyDesktopColumns(page) {
  await page.getByTestId("workspace-sidebar").waitFor({ state: "visible", timeout: 10_000 });
  const { viewport, scrollWidth, sidebar, timeline, workspace } = await page.evaluate(() => {
    const rect = (id) => {
      const element = document.querySelector(`[data-testid="${id}"]`);
      if (!element) throw new Error(`Missing column: ${id}`);
      return element.getBoundingClientRect().toJSON();
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      sidebar: rect("desk-left-sidebar"),
      timeline: rect("stream-timeline"),
      workspace: rect("workspace-sidebar"),
    };
  });
  assert.deepEqual(viewport, DESKTOP);
  assert(
    scrollWidth <= viewport.width,
    `Horizontal overflow: ${scrollWidth}px > ${viewport.width}px`,
  );
  assertInViewport(sidebar, "sidebar");
  assertInViewport(timeline, "timeline");
  assertInViewport(workspace, "workspace");
  assert(
    sidebar.right <= timeline.left,
    `Sidebar overlaps timeline: ${sidebar.right} > ${timeline.left}`,
  );
  assert(
    timeline.right <= workspace.left,
    `Timeline overlaps workspace: ${timeline.right} > ${workspace.left}`,
  );
  return [sidebar, timeline, workspace].map((rect) => `${rect.width}×${rect.height}`).join(", ");
}

// A visible bounding box alone can be clipped by a scroller or covered by an overlay.
async function verifyVisibleCenter(locator, name, timeout = 10_000) {
  await locator.waitFor({ state: "visible", timeout });
  const { rect, visible, hit, target } = await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const top = document.elementFromPoint(x, y);
    return {
      rect: box.toJSON(),
      visible: element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      hit: element.contains(top),
      target: top?.getAttribute("data-testid") ?? top?.tagName ?? "outside the viewport",
    };
  });
  assertInViewport(rect, name);
  assert(visible, `${name} is hidden`);
  assert(hit, `${name} center hit ${target} instead`);
}

async function createTopic(page, workspaceDir) {
  await page.getByTestId("new-topic-btn").click();
  const dialog = page.getByTestId("create-topic-dialog");
  await dialog.waitFor({ state: "visible" });
  const title = dialog.getByTestId("create-topic-title-input");
  // Check focus before fill() can move it.
  await page.waitForFunction(
    () => document.activeElement?.matches('input[data-testid="create-topic-title-input"]'),
    undefined,
    { timeout: 3_000 },
  );
  await title.fill(TOPIC_TITLE);
  await dialog.getByTestId("create-topic-workspace-input").fill(workspaceDir);
  const submit = dialog.getByTestId("create-topic-submit-btn");
  await verifyVisibleCenter(submit, "create topic submit button");
  await submit.click();
  await dialog.waitFor({ state: "hidden" });
  await page
    .locator('[data-testid^="sidebar-topic-"]', { hasText: TOPIC_TITLE })
    .first()
    .waitFor({ state: "visible" });
}

async function verifyDeskInChromium({ running, token, fixture, workspaceDir, screenshotDir }) {
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({ executablePath, headless: true });
  const runtimeErrors = [];
  try {
    const context = await browser.newContext({ viewport: DESKTOP });
    const page = await context.newPage();
    let sawSseStream = false;
    let rejectFatal;
    const fatalFailure = new Promise((_, reject) => {
      rejectFatal = reject;
    });
    const recordFatal = (detail) => {
      runtimeErrors.push(detail);
      rejectFatal(new Error(`Fatal browser/network failure: ${detail}`));
    };

    page.on("console", (message) => {
      if (message.type() === "error") recordFatal(`console.error: ${message.text()}`);
    });
    page.on("pageerror", (err) =>
      recordFatal(`pageerror: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`),
    );
    page.on("crash", () => recordFatal("browser page crashed"));
    page.on("requestfailed", (req) => {
      const errText = req.failure()?.errorText ?? "unknown";
      if (errText !== "net::ERR_ABORTED") {
        recordFatal(`requestfailed: ${req.method()} ${req.url()} (${errText})`);
      }
    });
    page.on("response", (res) => {
      if (
        res.url().includes("/api/v1/desk/events") &&
        res.status() === 200 &&
        (res.headers()["content-type"] ?? "").includes("text/event-stream")
      ) {
        sawSseStream = true;
      }
      if (res.status() >= 500) {
        recordFatal(`http ${res.status()}: ${res.request().method()} ${res.url()}`);
      }
    });

    await Promise.race([
      fatalFailure,
      (async () => {
        await page.goto(running.origin, { waitUntil: "domcontentloaded" });
        await page.fill("#access-token", token);
        await page.click('button[type="submit"]');

        await page.getByTestId("command-desk-shell").waitFor({ state: "visible", timeout: 10_000 });
        await page.getByTestId("desk-left-sidebar").waitFor({ state: "visible", timeout: 10_000 });
        const modelBadge = page.getByTestId("runtime-model-badge");
        await modelBadge.waitFor({ state: "visible", timeout: 10_000 });
        const badgeText = (await modelBadge.textContent()) ?? "";
        assert(/live/i.test(badgeText) && badgeText.includes(fixture.model));
        assert(!badgeText.includes(token) && !badgeText.includes(fixture.apiKey));
        await createTopic(page, workspaceDir);

        await page.getByTestId("toggle-workspace-btn").click();
        await page.getByTestId("workspace-file-README.md").waitFor({ state: "visible" });
        await verifyDesktopColumns(page);

        await page.getByTestId("chat-composer-input").fill(USER_PROMPT);
        const [post] = await Promise.all([
          page.waitForResponse(
            (res) =>
              res.url().includes("/api/v1/desk/sessions/secretary/messages") &&
              res.request().method() === "POST",
          ),
          page.getByTestId("chat-send-btn").click(),
        ]);
        assert.equal(post.status(), 200);

        await page
          .locator('[data-testid^="nav-worker-"][data-worker-state="done"]')
          .first()
          .waitFor({ state: "visible", timeout: 15_000 });
        const summary = page.getByTestId("stream-timeline").getByText(RECEIPT_SUMMARY);
        await verifyVisibleCenter(summary, "live receipt", 15_000);
        assert(sawSseStream, "Browser must establish live /api/v1/desk/events SSE stream");

        const writtenPath = path.join(workspaceDir, "notes", "smoke-check.md");
        assert(existsSync(writtenPath), "Worker tool must write notes/smoke-check.md to disk");
        assert((await readFile(writtenPath, "utf8")).includes(GENERATED_MARKER));

        const generatedNode = page.getByTestId(`workspace-file-${GENERATED_REL_PATH}`);
        await generatedNode.waitFor({ state: "visible", timeout: 10_000 });
        await generatedNode.click();
        const preview = page.getByTestId("workspace-file-preview");
        await verifyVisibleCenter(preview.getByText(GENERATED_MARKER), "file contents");
        await verifyVisibleCenter(preview, "file preview");
        const columns = await verifyDesktopColumns(page);
        console.log(
          `PASS 1440×900 columns (${columns}), dialog focus and hit-test, live receipt and preview`,
        );

        await page.reload({ waitUntil: "domcontentloaded" });
        await verifyVisibleCenter(summary, "reloaded receipt");
        await verifyDesktopColumns(page);

        if (screenshotDir) {
          await page.screenshot({ path: path.join(screenshotDir, "01-desk-e2e-smoke.png") });
        }
      })(),
    ]);
  } finally {
    await browser.close();
  }
  assert.deepEqual(runtimeErrors, []);
  console.log("PASS reloaded receipt, no console.error or pageerror");
}

async function runBrowserSmoke({ screenshotDir }) {
  const tempDir = await mkdtemp(path.join(tmpdir(), "mini-grokbot-e2e-smoke-"));
  const dbPath = path.join(tempDir, "desk-smoke.sqlite");
  const workspaceDir = path.join(tempDir, "workspace");
  const sandboxRoot = path.join(tempDir, "sandboxes");
  const token = `e2e-smoke-${randomUUID().slice(0, 8)}`;

  await mkdir(workspaceDir, { recursive: true });
  await mkdir(sandboxRoot, { recursive: true });
  await writeFile(path.join(workspaceDir, "README.md"), "# Smoke Workspace\nBaseline.\n", "utf8");
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

  let fixture;
  let running;

  try {
    fixture = await startOpenAiFixture(handleSmokeCompletion);
    running = await startChild(dbPath, token, {
      ...fixture.env,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_BROWSE_ROOTS: workspaceDir,
      DESK_OPEN_DRY_RUN: "1",
    });

    const startup = running.stdout() + running.stderr();
    assert(!startup.includes(token) && !startup.includes(fixture.apiKey));
    await verifyBuiltApp(running.origin, token);
    await verifyDeskInChromium({ running, token, fixture, workspaceDir, screenshotDir });
    assert.equal(running.child.exitCode, null, "backend exited before shutdown");
    assert.equal(running.child.signalCode, null, "backend was killed before shutdown");
    assert(existsSync(`${dbPath}-wal`), "live service should have an open SQLite WAL");
  } finally {
    try {
      if (running) {
        const exit = await stopChild(running.child);
        assert.deepEqual(
          exit,
          { code: 0, signal: null },
          "backend must exit cleanly after shutdown",
        );
        assert(!existsSync(`${dbPath}-wal`), "backend left the SQLite WAL open");
        assert(!existsSync(`${dbPath}-shm`), "backend left SQLite shared memory open");
      }
    } finally {
      await fixture?.close();
      await rm(tempDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
  console.log(
    "PASS backend shutdown with default watchdog and schedule runner (exit 0, no signal)",
  );
}

try {
  const startedAt = performance.now();
  const rawArgs = process.argv.slice(2);
  const { values } = parseArgs({
    args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
    options: { screenshots: { type: "string" } },
  });
  const screenshotDir = values.screenshots ? path.resolve(rootDir, values.screenshots) : null;

  await runBrowserSmoke({ screenshotDir });

  const durationMs = Math.round(performance.now() - startedAt);
  console.log(`PASS verify-e2e headless Chromium main-chain smoke (${durationMs}ms)`);
} catch (error) {
  console.error("FAIL verify-e2e:", error);
  process.exitCode = 1;
}

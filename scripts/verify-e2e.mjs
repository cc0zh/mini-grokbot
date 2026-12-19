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
  let browser;

  try {
    fixture = await startOpenAiFixture(handleSmokeCompletion);
    running = await startChild(dbPath, token, {
      ...fixture.env,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_BROWSE_ROOTS: workspaceDir,
      DESK_OPEN_DRY_RUN: "1",
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    });

    const startup = running.stdout() + running.stderr();
    assert(!startup.includes(token) && !startup.includes(fixture.apiKey));
    await verifyBuiltApp(running.origin, token);
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
    ).newPage();

    const runtimeErrors = [];
    let sawSseStream = false;
    let rejectFatal;
    const fatalFailure = new Promise((_, reject) => {
      rejectFatal = reject;
    });
    const recordFatal = (detail) => {
      runtimeErrors.push(detail);
      rejectFatal(new Error(`Fatal browser/network failure: ${detail}`));
    };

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

        await page.getByTestId("new-topic-btn").click();
        await page.getByTestId("create-topic-dialog").waitFor({ state: "visible" });
        await page.getByTestId("create-topic-title-input").fill(TOPIC_TITLE);
        await page.getByTestId("create-topic-workspace-input").fill(workspaceDir);
        await page.getByTestId("create-topic-submit-btn").click();
        await page.getByTestId("create-topic-dialog").waitFor({ state: "hidden" });
        await page
          .locator('[data-testid^="sidebar-topic-"]', { hasText: TOPIC_TITLE })
          .first()
          .waitFor({ state: "visible" });

        await page.getByTestId("toggle-workspace-btn").click();
        await page.getByTestId("workspace-sidebar").waitFor({ state: "visible", timeout: 10_000 });
        await page.getByTestId("workspace-file-README.md").waitFor({ state: "visible" });

        await page.getByTestId("chat-composer-input").fill(USER_PROMPT);
        const postPromise = page.waitForResponse(
          (res) =>
            res.url().includes("/api/v1/desk/sessions/secretary/messages") &&
            res.request().method() === "POST",
        );
        await page.getByTestId("chat-send-btn").click();
        assert.equal((await postPromise).status(), 200);

        await page
          .locator('[data-testid^="nav-worker-"][data-worker-state="done"]')
          .first()
          .waitFor({ state: "visible", timeout: 15_000 });
        await page
          .getByTestId("stream-timeline")
          .getByText(RECEIPT_SUMMARY)
          .waitFor({ state: "visible", timeout: 15_000 });
        assert(sawSseStream, "Browser must establish live /api/v1/desk/events SSE stream");

        const writtenPath = path.join(workspaceDir, "notes", "smoke-check.md");
        assert(existsSync(writtenPath), "Worker tool must write notes/smoke-check.md to disk");
        assert((await readFile(writtenPath, "utf8")).includes(GENERATED_MARKER));

        const generatedNode = page.getByTestId(`workspace-file-${GENERATED_REL_PATH}`);
        await generatedNode.waitFor({ state: "visible", timeout: 10_000 });
        await generatedNode.click();
        await page
          .getByTestId("workspace-file-preview")
          .getByText(GENERATED_MARKER)
          .waitFor({ state: "visible", timeout: 10_000 });

        await page.reload({ waitUntil: "domcontentloaded" });
        await page
          .getByTestId("stream-timeline")
          .getByText(RECEIPT_SUMMARY)
          .waitFor({ state: "visible", timeout: 10_000 });

        if (screenshotDir) {
          await page.screenshot({ path: path.join(screenshotDir, "01-desk-e2e-smoke.png") });
        }
        assert.equal(runtimeErrors.length, 0);
      })(),
    ]);
  } finally {
    await browser?.close();
    if (running) await stopChild(running.child);
    await fixture?.close();
    await rm(tempDir, { recursive: true, force: true });
  }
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

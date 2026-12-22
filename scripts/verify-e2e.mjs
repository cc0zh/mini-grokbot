import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveChromiumExecutable } from "./verify/chromium.mjs";
import { sseText, sseToolCalls, startOpenAiFixture } from "./verify/openai-fixture.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const DESKTOP = { width: 1440, height: 900 };
const TOPIC_TITLE = "M5 主链路项目";
const TOPIC_RENAMED = "M5 主链路项目-已重命名";
const GENERATED_REL_PATH = "notes/smoke-check.md";
const GENERATED_MARKER = "FP Core M5 SSE + SQLite WAL + Workspace verified.";
const LONG_TOOL_TAIL = "END_OF_LONG_TOOL_OUTPUT_MARKER_7890";

async function handleE2eCompletion({ res, body }) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const lastMsg = messages.at(-1);
  const allText = messages
    .map((m) =>
      Array.isArray(m?.content)
        ? m.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
        : String(m?.content ?? ""),
    )
    .join("\n");

  if (allText.includes("TRIGGER_DECISION_CARD")) {
    if (lastMsg?.role === "tool") {
      await sseText(res, "已收到人类决策：继续执行。", { delayMs: 5, chunkSize: 8 });
      return;
    }
    await sseToolCalls(
      res,
      [
        {
          name: "ask_user",
          arguments: {
            title: "请选择下一步方案",
            markdown: "请确认是否继续采纳 **方案 A**。",
            diff: "@@ -1,2 +1,2 @@\n-old line\n+new line\n",
            options: [
              { id: "opt-a", label: "采纳方案 A" },
              { id: "opt-b", label: "暂缓执行" },
            ],
            allowFreeText: true,
          },
        },
      ],
      { delayMs: 5 },
    );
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
      { delayMs: 10 },
    );
    return;
  }

  await sseText(res, "已完成工作区核对与文件写入。\n\n```ts\nexport const ok = true;\n```\n", {
    delayMs: 5,
    chunkSize: 10,
    usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
  });
}

async function verifyBuiltApp(origin, token) {
  const request = (url, headers) =>
    fetch(origin + url, { headers, signal: AbortSignal.timeout(5_000) });

  const index = await request("/");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /^text\/html\b/);
  const html = await index.text();
  const ui = path.join(rootDir, "dist/web-ui");
  assert.equal(html, await readFile(path.join(ui, "index.html"), "utf8"));

  const assetsDir = path.join(ui, "assets");
  const assets = await readdir(assetsDir);
  const entry = html.match(/<script\b[^>]*\bsrc="\/assets\/([^"/]+\.js)"/)?.[1];
  const stylesheet = html.match(/<link\b[^>]*\bhref="\/assets\/([^"/]+\.css)"/)?.[1];
  assert(entry && assets.includes(entry), "HTML must reference built JS bundle");
  assert(stylesheet && assets.includes(stylesheet), "HTML must reference built CSS bundle");

  for (const name of ["LICENSE", "NOTICE"]) {
    const res = await request(`/${name}`);
    assert.equal(res.status, 200);
    assert.deepEqual(
      Buffer.from(await res.arrayBuffer()),
      await readFile(path.join(rootDir, name)),
    );
  }

  for (const headers of [{}, { Authorization: "Bearer wrong-token" }]) {
    const res = await request("/api/state", headers);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }

  const authed = await request("/api/state", { Authorization: `Bearer ${token}` });
  assert.equal(authed.status, 200);
  assert.equal(authed.headers.get("cache-control"), "no-store");
  const state = await authed.json();
  assert.deepEqual(state.topics, []);
  assert.equal(state.modelInfo?.model, "gpt-e2e-fixture");
  console.log("PASS built UI assets, auth 401, modelInfo, and no-store");
}

async function verifyWorkbenchInChromium({ origin, token, workspaceDir }) {
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const context = await browser.newContext({
      viewport: DESKTOP,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const page = await context.newPage();
    let sawSse = false;
    let rejectFatal;
    const fatal = new Promise((_, reject) => {
      rejectFatal = reject;
    });
    const fail = (msg) => rejectFatal(new Error(`Fatal browser/network failure: ${msg}`));

    page.on("console", (msg) => {
      if (msg.type() === "error") fail(`console.error: ${msg.text()}`);
    });
    page.on("pageerror", (err) => fail(`pageerror: ${err.message}`));
    page.on("crash", () => fail("browser page crashed"));
    page.on("response", (res) => {
      if (
        res.url().includes("/api/events") &&
        res.status() === 200 &&
        (res.headers()["content-type"] ?? "").includes("text/event-stream")
      ) {
        sawSse = true;
      }
      if (res.status() >= 500) fail(`http ${res.status()}: ${res.request().method()} ${res.url()}`);
    });

    await Promise.race([
      fatal,
      (async () => {
        await page.goto(origin, { waitUntil: "domcontentloaded" });
        await page.getByTestId("token-input").fill(token);
        await page.getByTestId("token-submit").click();

        await page.getByTestId("new-topic-btn").waitFor({ state: "visible", timeout: 10_000 });
        for (let i = 0; i < 40 && !sawSse; i++) {
          await page.waitForTimeout(50);
        }
        assert(sawSse, "Entity-incremental SSE stream /api/events must connect with 200");
        console.log("PASS login & SSE /api/events connected");

        // 1. Model badge & vision badge
        const modelBarText = await page.getByTestId("model-info-bar").innerText();
        assert.match(modelBarText, /gpt-e2e-fixture/);
        await page.getByTestId("vision-badge").waitFor({ state: "visible" });
        console.log("PASS model info bar & vision badge");

        // 2. Theme toggle persisted to localStorage
        const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme);
        assert.equal(initialTheme, "dark");
        await page.getByTestId("theme-toggle-btn").click();
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
        assert.equal(await page.evaluate(() => localStorage.getItem("fp_core_theme")), "light");
        await page.getByTestId("theme-toggle-btn").click();
        console.log("PASS dual theme toggle & localStorage persistence");

        // 3. Left/Right sidebar collapse & expand
        await page.getByTestId("collapse-left-btn").click();
        await page.getByTestId("expand-left-btn").waitFor({ state: "visible" });
        await page.getByTestId("expand-left-btn").click();
        await page.getByTestId("collapse-right-btn").click();
        await page.getByTestId("expand-right-btn").waitFor({ state: "visible" });
        await page.getByTestId("expand-right-btn").click();
        console.log("PASS left/right sidebar collapse & expand");

        // 4. Create topic, inline rename, and throwaway topic inline-confirm delete
        await page.getByTestId("new-topic-btn").click();
        await page.getByTestId("new-topic-title").fill(TOPIC_TITLE);
        await page.getByTestId("new-topic-path").fill(workspaceDir);
        await page.getByTestId("create-topic-submit").click();
        await page.getByText(TOPIC_TITLE).first().waitFor({ state: "visible", timeout: 10_000 });

        const topicId = await page.evaluate(() => {
          const el = document.querySelector('[data-testid^="topic-title-"]');
          return el?.getAttribute("data-testid")?.replace("topic-title-", "") ?? "";
        });
        assert(topicId, "Topic ID must exist");
        await page.getByTestId(`rename-topic-${topicId}`).click();
        await page.getByTestId(`rename-input-topic-${topicId}`).fill(TOPIC_RENAMED);
        await page.getByTestId(`rename-input-topic-${topicId}`).press("Enter");
        await page.getByText(TOPIC_RENAMED).first().waitFor({ state: "visible", timeout: 5_000 });

        // Create & delete throwaway topic via inline confirm
        await page.getByTestId("new-topic-btn").click();
        await page.getByTestId("new-topic-title").fill("TEMP_DELETE_ME");
        await page.getByTestId("create-topic-submit").click();
        await page
          .getByText("TEMP_DELETE_ME")
          .first()
          .waitFor({ state: "visible", timeout: 5_000 });
        const tempTopicId = await page.evaluate(() => {
          const nodes = [...document.querySelectorAll('[data-testid^="topic-title-"]')];
          const match = nodes.find((n) => n.textContent?.includes("TEMP_DELETE_ME"));
          return match?.getAttribute("data-testid")?.replace("topic-title-", "") ?? "";
        });
        assert(tempTopicId, "Temp topic ID must exist");
        await page.getByTestId(`delete-topic-${tempTopicId}`).click();
        await page.getByTestId(`confirm-delete-topic-${tempTopicId}`).click();
        await page.waitForFunction(
          (id) => !document.querySelector(`[data-testid="topic-${id}"]`),
          tempTopicId,
          { timeout: 5_000 },
        );
        // Switch back to main topic thread
        await page
          .getByTestId(`topic-${topicId}`)
          .locator('[data-testid^="thread-"]')
          .first()
          .click();
        console.log("PASS topic create, inline rename, and inline-confirm delete");

        // 5. Per-thread draft isolation
        await page.getByTestId("composer-input").fill("TOPIC_DRAFT_TEXT");
        await page.getByTestId("thread-global").click();
        await page.waitForFunction(
          () => document.querySelector('[data-testid="composer-input"]')?.value === "",
          undefined,
          { timeout: 5_000 },
        );
        await page
          .getByTestId(`topic-${topicId}`)
          .locator('[data-testid^="thread-"]')
          .first()
          .click();
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="composer-input"]')?.value === "TOPIC_DRAFT_TEXT",
          undefined,
          { timeout: 5_000 },
        );
        await page.getByTestId("composer-input").fill("");
        console.log("PASS per-thread draft isolation in localStorage");

        // 6. SVG upload rejection (client-side)
        const fileInput = page.getByTestId("composer-file-input");
        await fileInput.setInputFiles({
          name: "bad.svg",
          mimeType: "image/svg+xml",
          buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        });
        await page.getByTestId("upload-error").waitFor({ state: "visible", timeout: 5_000 });
        assert.match(await page.getByTestId("upload-error").innerText(), /SVG/);
        console.log("PASS client-side SVG upload rejection");

        // 7. RULES.md & MEMORY.md dirty state + disabled Save when clean + persistence
        await page.getByTestId("tab-memory").click();
        assert.equal(await page.getByTestId("save-rules-btn").isDisabled(), true);
        await page.getByTestId("rules-editor").fill("Always keep changes minimal.");
        await page.getByTestId("rules-dirty").waitFor({ state: "visible" });
        assert.equal(await page.getByTestId("save-rules-btn").isDisabled(), false);
        await page.getByTestId("save-rules-btn").click();
        await page.getByTestId("rules-dirty").waitFor({ state: "hidden", timeout: 5_000 });

        await page.getByTestId("memory-editor").fill("Verified memory note.");
        await page.getByTestId("memory-dirty").waitFor({ state: "visible" });
        await page.getByTestId("save-memory-btn").click();
        await page.getByTestId("memory-dirty").waitFor({ state: "hidden", timeout: 5_000 });

        const rulesDisk = await readFile(path.join(workspaceDir, ".desk/RULES.md"), "utf8");
        const memoryDisk = await readFile(path.join(workspaceDir, ".desk/MEMORY.md"), "utf8");
        assert.match(rulesDisk, /Always keep changes minimal\./);
        assert.match(memoryDisk, /Verified memory note\./);
        console.log("PASS RULES.md & MEMORY.md dirty marker & persistence");

        // 8. Send message -> read_file (long output > 400 chars) + write_file -> Markdown + code copy + full tool output
        await page.getByTestId("tab-files").click();
        await page.getByTestId("composer-input").fill("请核对 README.md 并写入回执");
        await page.getByTestId("send-btn").click();
        await page
          .getByText("已完成工作区核对与文件写入。")
          .waitFor({ state: "visible", timeout: 15_000 });
        const generated = await readFile(path.join(workspaceDir, GENERATED_REL_PATH), "utf8");
        assert(generated.includes(GENERATED_MARKER));
        await page.getByTestId("usage-badge").waitFor({ state: "visible", timeout: 5_000 });

        // Markdown fenced code block + copy button
        const copyBtn = page.getByTestId("code-copy-btn").first();
        await copyBtn.waitFor({ state: "visible", timeout: 5_000 });
        await copyBtn.click();
        await copyBtn.getByText("已复制").waitFor({ state: "visible", timeout: 5_000 });

        // Full tool output expansion (no 400-char truncation)
        const firstToolResult = page.getByTestId("tool-result-block").first();
        await firstToolResult.locator("summary").click();
        const toolContent = await firstToolResult.getByTestId("tool-result-content").innerText();
        assert(
          toolContent.includes(LONG_TOOL_TAIL),
          `Tool output must NOT be truncated at 400 chars; got len=${toolContent.length}`,
        );
        console.log("PASS Markdown code copy button & full non-truncated tool output");

        // 9. Collapsible folder tree & file preview
        await page.getByTestId("file-tree").waitFor({ state: "visible", timeout: 5_000 });
        await page.getByTestId(`dir-notes`).waitFor({ state: "visible", timeout: 5_000 });
        await page.getByTestId(`file-${GENERATED_REL_PATH}`).click();
        await page.waitForFunction(
          (marker) =>
            document.querySelector('[data-testid="file-preview"]')?.textContent?.includes(marker),
          GENERATED_MARKER,
          { timeout: 5_000 },
        );
        console.log("PASS collapsible folder tree & file preview");

        // 10. Universal DecisionCard flow (ask_user -> pending -> resolve)
        await page.getByTestId("composer-input").fill("TRIGGER_DECISION_CARD");
        await page.getByTestId("send-btn").click();
        const card = page.getByTestId("decision-card").first();
        await card.waitFor({ state: "visible", timeout: 15_000 });
        assert.equal(await card.getAttribute("data-status"), "pending");
        await card.getByRole("button", { name: /采纳方案 A/ }).click();
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="decision-card"]')?.getAttribute("data-status") ===
            "resolved",
          undefined,
          { timeout: 10_000 },
        );
        await card.getByText("已决：采纳方案 A").waitFor({ state: "visible", timeout: 5_000 });
        console.log("PASS universal DecisionCard pending -> resolved lifecycle");

        // 11. Inline two-step confirm checkpoint rewind (no window.confirm)
        const rewindBtn = page.locator('[data-testid^="rewind-files-"]').first();
        await rewindBtn.waitFor({ state: "visible", timeout: 5_000 });
        const rewindTestId = (await rewindBtn.getAttribute("data-testid")) ?? "";
        const msgId = rewindTestId.replace("rewind-files-", "");
        await rewindBtn.click();
        await page.getByTestId(`confirm-rewind-${msgId}`).click();
        console.log("PASS inline two-step confirm checkpoint rewind");
      })(),
    ]);
  } finally {
    await browser.close();
  }
}

async function main() {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "fp-core-e2e-"));
  const workspaceDir = path.join(tempRoot, "workspace");
  const dbPath = path.join(tempRoot, "desk.sqlite");
  const token = `e2e-${randomUUID()}`;
  await mkdir(workspaceDir, { recursive: true });
  await writeFile(
    path.join(workspaceDir, "README.md"),
    `# E2E Workspace\n${"x".repeat(600)}\n${LONG_TOOL_TAIL}\n`,
    "utf8",
  );

  const fixture = await startOpenAiFixture(handleE2eCompletion);
  const running = await startChild(dbPath, token, {
    OPENAI_BASE_URL: fixture.baseUrl,
    OPENAI_API_KEY: "e2e-fixture-key",
    OPENAI_MODEL: "gpt-e2e-fixture",
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
  });

  try {
    await verifyBuiltApp(running.origin, token);
    await verifyWorkbenchInChromium({ origin: running.origin, token, workspaceDir });
    console.log("PASS full M5 Chromium E2E");
  } finally {
    await stopChild(running.child).catch(() => {});
    await fixture.close().catch(() => {});
    if (existsSync(tempRoot)) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
}

await main();

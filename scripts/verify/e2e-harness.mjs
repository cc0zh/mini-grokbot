import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export function parseE2eCli(rootDir) {
  const { values: cli } = parseArgs({
    options: {
      screenshots: { type: "string" },
      build: { type: "boolean", default: false },
    },
  });
  return {
    screenshotDir: cli.screenshots ? resolve(rootDir, cli.screenshots) : null,
    buildRequested: Boolean(cli.build),
  };
}

export async function createE2eContext({ rootDir, totalChecks = 4, title }) {
  const { screenshotDir, buildRequested } = parseE2eCli(rootDir);
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }
  const results = [];
  const startedAt = Date.now();

  async function runCheck(id, name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - t0;
      results.push({ id, name, ok: true, detail, ms });
      console.log(`PASS [${id}/${totalChecks}] ${name} (${ms}ms): ${detail}`);
    } catch (error) {
      const ms = Date.now() - t0;
      const message = error instanceof Error ? error.message : String(error);
      results.push({ id, name, ok: false, detail: message, ms });
      console.error(`FAIL [${id}/${totalChecks}] ${name} (${ms}ms): ${message}`);
      process.exitCode = 1;
    }
  }

  async function snap(page, fileName) {
    if (!screenshotDir) return;
    await page.screenshot({
      path: join(screenshotDir, fileName),
      fullPage: false,
    });
  }

  function hasFailures() {
    return results.some((r) => !r.ok) || results.length !== totalChecks;
  }

  function printSummary({ passIcon = "PASS", failIcon = "FAIL" } = {}) {
    const totalMs = Date.now() - startedAt;
    console.log(`\n=== ${title} (${totalMs}ms) ===`);
    for (const r of results) {
      console.log(
        `${r.ok ? passIcon : failIcon} [${r.id}/${totalChecks}] ${r.name} (${r.ms}ms) — ${r.detail}`,
      );
    }
    if (hasFailures()) {
      process.exitCode = 1;
    }
  }

  return {
    screenshotDir,
    buildRequested,
    results,
    runCheck,
    snap,
    hasFailures,
    printSummary,
  };
}

export async function apiJson(origin, token, urlPath, init) {
  const headers = { Authorization: `Bearer ${token}` };
  if (init?.body) headers["Content-Type"] = "application/json";
  const t0 = Date.now();
  const res = await fetch(`${origin}${urlPath}`, {
    ...init,
    headers: { ...headers, ...init?.headers },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  return { status: res.status, data, ms: Date.now() - t0 };
}

export function openSseCollector(origin, token) {
  const events = [];
  const abort = new AbortController();
  const ready = (async () => {
    const res = await fetch(`${origin}/api/v1/desk/events`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "text/event-stream",
      },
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

export function collectTurns(stdoutText) {
  return stdoutText
    .split(/\r?\n/)
    .filter((line) => line.includes('"type":"desk_turn"'))
    .map((line) => JSON.parse(line));
}

export async function loginDeskPage(page, origin, token, { waitUntil = "networkidle" } = {}) {
  await page.goto(origin, { waitUntil });
  await page.fill("#access-token", token);
  await page.click('button[type="submit"]');
}

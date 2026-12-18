import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { ensureDistBuilt } from "./ensure-build.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "./server-process.mjs";

const rootDir = resolve(import.meta.dirname, "../..");

beforeAll(() => {
  if (process.env.MGB_DIST_BUILT !== "1") ensureDistBuilt({ rootDir, force: true });
}, 120_000);

function temporaryDirectory() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-dist-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function failedBoot(dbPath, env) {
  try {
    const running = await startChild(dbPath, randomUUID(), env);
    await stopChild(running.child);
  } catch (error) {
    expect(Number.isInteger(error.code)).toBe(true);
    expect(error.code).not.toBe(0);
    return error;
  }
  throw new Error("The compiled service unexpectedly started");
}

it("exits on an invalid model URL without logging credentials, path or query", async () => {
  const error = await failedBoot(join(temporaryDirectory(), "desk.sqlite"), {
    ...TEST_LIVE_ENV,
    OPENAI_BASE_URL:
      "http://user-canary:password-canary@127.0.0.1:1/root-canary/v1?token=query-canary",
    OPENAI_API_KEY: "fixture-key-canary",
  });
  expect(error.stderr).toContain("OPENAI_BASE_URL");
  expect(error.stdout + error.stderr).not.toContain("-canary");
});

it("rejects incompatible SQLite before altering a single byte", async () => {
  const dbPath = join(temporaryDirectory(), "desk.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE external_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
      INSERT INTO external_notes (text) VALUES ('记录 📌');
      PRAGMA user_version = 2;
    `);
  } finally {
    db.close();
  }
  const before = readFileSync(dbPath);
  const error = await failedBoot(dbPath, TEST_LIVE_ENV);
  expect(error.stdout).toBe("");
  expect(error.stderr).toContain("删除数据库文件");
  expect(error.stderr).toContain("数据库版本 2 不兼容（需要 1）");
  expect(readFileSync(dbPath)).toEqual(before);
});

it("serves the built UI and its assets intact without test transports or unauthenticated data", async () => {
  const { httpEndpoints } = await import(pathToFileURL(join(rootDir, "dist/shared/http.js")).href);
  const { deskSnapshot, deskListMemory } = httpEndpoints;
  const token = randomUUID();
  const running = await startChild(join(temporaryDirectory(), "desk.sqlite"), token, TEST_LIVE_ENV);
  onTestFinished(() => stopChild(running.child));
  const request = (path, headers) =>
    fetch(running.origin + path, { headers, signal: AbortSignal.timeout(5_000) });
  const index = await request("/?fixture=timeout");
  expect(index.status).toBe(200);
  expect(index.headers.get("content-type")).toMatch(/^text\/html\b/);
  const html = await index.text();
  expect(html).toContain('<div id="root"></div>');
  expect(html).toBe(readFileSync(join(rootDir, "dist/web-ui/index.html"), "utf8"));
  for (const page of [html, readFileSync(join(rootDir, "src/web/index.html"), "utf8")]) {
    expect(page).toMatch(/<link\b[^>]*rel=["']icon["'][^>]*data:image\/svg\+xml/i);
  }
  const entry = html.match(/<script\b[^>]*\bsrc="\/assets\/([^"/]+\.js)"/)?.[1];
  const assetsDir = join(rootDir, "dist/web-ui/assets");
  const assets = readdirSync(assetsDir);
  expect(assets).toContain(entry);
  for (const name of assets.filter((n) => /\.(js|css)$/.test(n))) {
    const asset = await request(`/assets/${encodeURIComponent(name)}`);
    expect(asset.status).toBe(200);
    const contents = await asset.text();
    expect(contents).toBe(readFileSync(join(assetsDir, name), "utf8"));
    expect(contents).not.toMatch(
      /weekly-workspace\.fixture\.|https?:\/\/fixture\.local|inproc-openai-compat\.local/,
    );
  }
  for (const headers of [{}, { Authorization: "Bearer wrong-credential" }]) {
    for (const path of [deskSnapshot.path, `${deskListMemory.path}?scope=global`]) {
      const response = await request(path, headers);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe('{"error":{"code":"unauthorized"}}');
    }
  }
  const snapshot = await request(deskSnapshot.path, { Authorization: `Bearer ${token}` });
  expect(snapshot.status).toBe(200);
  expect(snapshot.headers.get("cache-control")).toBe("no-store");
  expect(deskSnapshot.json[200].parse(await snapshot.json()).topics).toEqual([]);
});

it("cold-starts the trace CLI for listing, inspection and missing promotion names", () => {
  const trace = (...args) =>
    spawnSync(process.execPath, ["scripts/replay-trace.mjs", ...args], {
      cwd: rootDir,
      encoding: "utf8",
      timeout: 15_000,
    });
  const dir = temporaryDirectory();
  mkdirSync(join(dir, "recent"));
  const file = join(dir, "recent", "worker-file-edit.trace.json");
  copyFileSync(join(import.meta.dirname, "traces", "worker-file-edit.trace.json"), file);
  const list = trace("list", "--dir", dir);
  expect(list.status).toBe(0);
  expect(list.stdout).toContain("Trace directory:");
  expect(list.stdout).toContain("[RECENT]");
  const inspect = trace("inspect", file);
  expect(inspect.status).toBe(0);
  expect(inspect.stdout).toContain("=== Trace Inspect: worker-file-edit.trace.json ===");
  const missing = trace("--", "promote", file, "--name");
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim()).toBe(
    "trace error: Provide --name <case-slug> (alphanumeric, hyphens, underscores)",
  );
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { httpEndpoints } from "../../../dist/contracts/http.js";
import { ensureDistBuilt } from "../ensure-build.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "../server-process.mjs";

export default async function verifyServerStaticAndAuth() {
  const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
  ensureDistBuilt({ rootDir });

  for (const rel of ["src/web/index.html", "dist/web-ui/index.html"]) {
    const htmlFile = await readFile(join(rootDir, rel), "utf8");
    assert.match(
      htmlFile,
      /<link\b[^>]*rel=["']icon["'][^>]*data:image\/svg\+xml/i,
      `${rel} must contain inline SVG favicon`,
    );
  }

  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-static-auth-"));
  const token = `smoke-${randomUUID()}`;
  let running;
  try {
    running = await startChild(join(dir, "workspace.sqlite"), token, TEST_LIVE_ENV);
    const request = (reqPath, options = {}) =>
      fetch(running.origin + reqPath, { ...options, signal: AbortSignal.timeout(5_000) });

    const index = await request("/?fixture=timeout");
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /^text\/html\b/);
    const html = await index.text();
    assert.match(html, /<div id="root"><\/div>/);
    const entry = html.match(/<script\b[^>]*\bsrc="\/assets\/([^"/]+\.js)"/)?.[1];
    assert(entry, "HTML loads a built JS module");

    const assets = await readdir(new URL("../../../dist/web-ui/assets/", import.meta.url));
    assert(assets.includes(entry));
    for (const name of assets.filter((n) => n.endsWith(".js"))) {
      const asset = await request(`/assets/${encodeURIComponent(name)}`);
      assert.equal(asset.status, 200);
      assert(
        !/weekly-workspace\.fixture\.|https?:\/\/fixture\.local/.test(await asset.text()),
        `production asset ${name} must not ship browser fixture transport`,
      );
    }

    const { deskSnapshot, deskListMemory } = httpEndpoints;
    const globalMemoryPath = `${deskListMemory.path}?scope=global`;
    for (const headers of [{}, { Authorization: "Bearer wrong-credential" }]) {
      for (const apiPath of [deskSnapshot.path, globalMemoryPath]) {
        const unauth = await request(apiPath, { headers });
        assert.equal(unauth.status, 401);
        assert.equal(unauth.headers.get("cache-control"), "no-store");
        assert.equal(await unauth.text(), '{"error":{"code":"unauthorized"}}');
      }
    }

    const okSnap = await request(deskSnapshot.path, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(okSnap.status, 200);
    assert.equal(okSnap.headers.get("cache-control"), "no-store");
    assert(Array.isArray(deskSnapshot.json[200].parse(await okSnap.json()).topics));
  } finally {
    try {
      if (running) await stopChild(running.child);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

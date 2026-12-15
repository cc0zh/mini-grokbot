import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { httpEndpoints } from "../../../dist/contracts/index.js";
import { ensureDistBuilt } from "../ensure-build.mjs";
import { startChild, stopChild, TEST_LIVE_ENV } from "../server-process.mjs";

export default async function verifyServerStatic() {
  ensureDistBuilt({ rootDir: fileURLToPath(new URL("../../../", import.meta.url)) });
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-static-"));
  const token = randomUUID();
  let running;
  try {
    running = await startChild(join(dir, "workspace.sqlite"), token, TEST_LIVE_ENV);
    const get = (path, options) =>
      fetch(`${running.origin}${path}`, { ...options, signal: AbortSignal.timeout(5_000) });

    const index = await get("/?fixture=timeout");
    assert.equal(index.status, 200, "HTML is available from the real server without a token");
    assert.match(index.headers.get("content-type") ?? "", /^text\/html\b/);
    const html = await index.text();
    assert.match(html, /<div id="root"><\/div>/, "application mount point");
    const entry = html.match(/<script\b[^>]*\bsrc="\/assets\/([^"/]+\.js)"/)?.[1];
    assert(entry, "HTML loads a built module rather than a TypeScript source file");

    const assets = await readdir(new URL("../../../dist/web-ui/assets/", import.meta.url));
    assert(assets.includes(entry));
    for (const name of assets.filter((name) => name.endsWith(".js"))) {
      const asset = await get(`/assets/${encodeURIComponent(name)}`);
      assert.equal(asset.status, 200, `production asset ${name} is served`);
      // Inspect all JS chunks, not just the entry.
      assert(
        !/weekly-workspace\.fixture\.|https?:\/\/fixture\.local/.test(await asset.text()),
        `production asset ${name} must not ship the browser fixture transport`,
      );
    }

    const { deskSnapshot } = httpEndpoints;
    const response = await get(deskSnapshot.path, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200, "static middleware does not intercept the API");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert(Array.isArray(deskSnapshot.json[200].parse(await response.json()).topics));
    console.log("server-static: built mount and JavaScript served; desk JSON; no fixture code");
  } finally {
    try {
      if (running) await stopChild(running.child);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

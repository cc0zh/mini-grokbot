import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { httpEndpoints } from "../../../dist/contracts/http.js";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";

export default async function verifyAuthEntry() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-auth-"));
  const dbPath = join(dir, "auth.sqlite");
  const token = `auth-${randomUUID()}`;
  const privateText = "只给授权人员的内部纪要：核对口令 🚀";

  const service = createService({ dbPath, accessToken: token });
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const addr = server.address();
    const origin = `http://127.0.0.1:${addr.port}`;
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const { createTopic, deskSnapshot, deskListMemory, deskMutateMemory } = httpEndpoints;

    const createdTopicRes = await fetch(`${origin}${createTopic.path}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "私有鉴权主题",
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(createdTopicRes.status, 201);
    const createdTopic = createTopic.json[201].parse(await createdTopicRes.json());

    const createdMemoryRes = await fetch(`${origin}${deskMutateMemory.path}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "create",
        scope: "topic",
        topicId: createdTopic.id,
        kind: "rule",
        summary: privateText,
        detail: privateText,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(createdMemoryRes.status, 201);

    const topicMemoryPath = `${deskListMemory.path}?scope=topic&topicId=${encodeURIComponent(createdTopic.id)}`;

    for (const headers of [{}, { Authorization: "Bearer local-wrong-credential" }]) {
      for (const path of [deskSnapshot.path, topicMemoryPath]) {
        const res = await fetch(`${origin}${path}`, {
          headers,
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(res.status, 401, `unauthorized request to ${path} must return 401`);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(await res.text(), '{"error":{"code":"unauthorized"}}');
      }
    }

    const okSnap = await fetch(`${origin}${deskSnapshot.path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(okSnap.status, 200);
    const snap = deskSnapshot.json[200].parse(await okSnap.json());
    assert(snap.topics.some((t) => t.id === createdTopic.id));

    const okMemory = await fetch(`${origin}${topicMemoryPath}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(okMemory.status, 200);
    const mem = deskListMemory.json[200].parse(await okMemory.json());
    assert(mem.items.some((m) => m.summary === privateText));

    console.log("auth-entry: incorrect/missing Bearer 401 on desk & memory; valid Bearer 200");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    service.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

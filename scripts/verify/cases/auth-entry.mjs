import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { httpEndpoints, V1_CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { createService } from "../../../dist/transport/service.js";

export default async function verifyAuthEntry() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-auth-"));
  const dbPath = join(dir, "auth.sqlite");
  const token = `auth-${randomUUID()}`;
  const privateText = "只给授权人员的内部纪要：核对口令 🚀";

  {
    const seedDb = openDatabase(dbPath);
    try {
      const store = new CommandDeskStore(seedDb);
      store.transaction(() => {
        store.ensureSecretarySession();
        store.ensureSystemBot({
          id: "desk-worker",
          name: "DeskWorker",
          color: "teal",
          roleSummary: "Theme worker",
          instructions: "Handle private topic work.",
          allowedTools: ["memory_upsert"],
        });
        store.createTopic({
          id: "topic-auth",
          title: "私有鉴权主题",
          capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
          autoDispatch: false,
          memoryDoc: "",
        });
        const worker = store.createWorkerSession({
          id: "worker-auth",
          topicId: "topic-auth",
          name: "AuthWorker",
          parentThreadId: "secretary",
          workerState: "done",
        });
        const started = store.startDeskRun({
          threadId: worker.id,
          botId: "desk-worker",
          submissionId: "auth-seed-run",
          userText: "生成私密纪要",
        });
        store.completeDeskRun({
          threadId: worker.id,
          runId: started.runId,
          botId: "desk-worker",
          replyText: privateText,
        });
      });
    } finally {
      seedDb.close();
    }
  }

  const service = createService({ dbPath, accessToken: token });
  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await once(server, "listening");
    const addr = server.address();
    const origin = `http://127.0.0.1:${addr.port}`;
    const { deskSnapshot, deskSession } = httpEndpoints;
    const workerSessionPath = deskSession.path.replace(
      ":threadId",
      encodeURIComponent("worker-auth"),
    );

    for (const headers of [{}, { Authorization: "Bearer local-wrong-credential" }]) {
      for (const path of [deskSnapshot.path, workerSessionPath]) {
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
    assert(snap.topics.some((t) => t.id === "topic-auth"));

    const okSession = await fetch(`${origin}${workerSessionPath}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(okSession.status, 200);
    const detail = deskSession.json[200].parse(await okSession.json());
    assert(detail.messages.some((m) => m.text === privateText));

    console.log("auth-entry: incorrect/missing Bearer 401 on desk & session; valid Bearer 200");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    service.close();
    await rm(dir, { recursive: true, force: true });
  }
}

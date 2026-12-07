import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { commitPageBatch } from "../../../dist/state/pages.js";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "daily-crud-test-token";

async function api(app, method, path, body) {
  const res = await app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() };
}

export default async function verifyDailyCrud() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-m2-"));
  const dbPath = join(dir, "desk.sqlite");
  const service = createService({ dbPath, accessToken: TOKEN, env: TEST_LIVE_ENV });

  try {
    // 1. Runtime badge metadata strips secrets & surfaces aiMode=live + modelId
    const snap0 = await api(service.app, "GET", "/api/v1/desk");
    assert.equal(snap0.status, 200);
    assert.deepEqual(snap0.json.runtime, { aiMode: "live", modelId: TEST_LIVE_ENV.OPENAI_MODEL });
    assert.equal("apiKey" in snap0.json.runtime, false);
    assert.equal("baseUrl" in snap0.json.runtime, false);

    // 2. Create topic, rename, edit memoryDoc with CJK/quotes/newlines, reject surrogate & NUL
    const createdTopic = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "初始主题",
      memoryDoc: "初始记忆",
    });
    assert.equal(createdTopic.status, 201);
    const topicId = createdTopic.json.id;
    assert.equal(createdTopic.json.archivedAt, null);

    const updatedMemory = '核心约定：\n- 第一条 "严格不丢勾选"\n- 第二条 📌 仅做本地私有部署';
    const patched = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      title: "重构后主题 📌",
      memoryDoc: updatedMemory,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.title, "重构后主题 📌");
    assert.equal(patched.json.memoryDoc, updatedMemory);
    assert.equal(patched.json.archivedAt, null);

    const nulRejected = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      memoryDoc: "bad\u0000text",
    });
    assert.equal(nulRejected.status, 400);
    assert.equal(nulRejected.json.error.code, "invalid_request");

    const surrogateRejected = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      title: "bad-\ud800-surrogate",
    });
    assert.equal(surrogateRejected.status, 400);
    assert.equal(surrogateRejected.json.error.code, "invalid_request");

    // 3. Archive & restore topic
    const archived = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      archived: true,
    });
    assert.equal(archived.status, 200);
    assert(typeof archived.json.archivedAt === "string" && archived.json.archivedAt.length > 0);

    const restored = await api(service.app, "PATCH", `/api/v1/desk/topics/${topicId}`, {
      archived: false,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.archivedAt, null);

    // 4. Hub protection on DELETE + live checkstate Markdown export + Subpage delete FK cleanliness
    const hub = await api(service.app, "POST", `/api/v1/desk/topics/${topicId}/pages`, {
      kind: "hub",
      title: "总览活页",
      blocks: ["# 总览活页", "- [ ] 未勾事项", "- [ ] 已勾事项"],
    });
    assert.equal(hub.status, 201);
    const hubId = hub.json.id;
    const uncheckedBlockId = hub.json.blocks[1].id;
    const checkedBlockId = hub.json.blocks[2].id;

    const checkRes = await api(
      service.app,
      "PUT",
      `/api/v1/desk/pages/${hubId}/checkstates/${checkedBlockId}`,
      { checked: true },
    );
    assert.equal(checkRes.status, 200);

    const exported = await api(service.app, "GET", `/api/v1/desk/pages/${hubId}/export`);
    assert.equal(exported.status, 200);
    assert.equal(exported.json.filename, "总览活页.md");
    assert(exported.json.markdown.includes("- [ ] 未勾事项"));
    assert(exported.json.markdown.includes("- [x] 已勾事项"));
    assert(exported.json.markdown.includes("# 总览活页"));
    assert(!exported.json.markdown.includes(`- [x] ${uncheckedBlockId}`));

    const hubDel = await api(service.app, "DELETE", `/api/v1/desk/pages/${hubId}`);
    assert.equal(hubDel.status, 409);
    assert.equal(hubDel.json.error.code, "cannot_delete_hub_page");

    const sub = await api(service.app, "POST", `/api/v1/desk/topics/${topicId}/pages`, {
      kind: "subpage",
      title: "临时调研子页",
      blocks: ["# 临时调研子页", "- [ ] 子页任务"],
    });
    assert.equal(sub.status, 201);
    const subId = sub.json.id;
    const subBlockId = sub.json.blocks[1].id;

    // Populate checkstate, annotation, revision, and coworker suggestion before deleting subpage
    await api(service.app, "PUT", `/api/v1/desk/pages/${subId}/checkstates/${subBlockId}`, {
      checked: true,
    });
    await api(service.app, "POST", `/api/v1/desk/pages/${subId}/annotations`, {
      blockId: subBlockId,
      body: "待删子页的批注",
    });
    await api(service.app, "PATCH", `/api/v1/desk/pages/${subId}/blocks/${subBlockId}`, {
      text: "- [ ] 子页任务（已手工改写）",
      expectedBlockVersion: 1,
    });
    service.desk.store.transaction(() => {
      commitPageBatch(service.desk.db, {
        pageId: subId,
        expectedVersion: 1,
        changes: [
          {
            operation: "replace_block",
            blockId: subBlockId,
            expectedVersion: 1,
            text: "建议稿",
          },
        ],
      });
    });

    const subDel = await api(service.app, "DELETE", `/api/v1/desk/pages/${subId}`);
    assert.equal(subDel.status, 200);
    assert.equal(subDel.json.deleted, true);
    assert.equal(subDel.json.pageId, subId);

    const subAfter = await api(service.app, "GET", `/api/v1/desk/pages/${subId}`);
    assert.equal(subAfter.status, 404);
  } finally {
    service.close();
  }

  // Verify live mode snapshot strips secrets & surfaces only aiMode/modelId + DB FKs remain clean
  const liveDbPath = join(dir, "live-meta.sqlite");
  const liveService = createService({
    dbPath: liveDbPath,
    accessToken: TOKEN,
    env: {
      AI_MODE: "live",
      OPENAI_API_KEY: "secret-key-must-never-leak",
      OPENAI_BASE_URL: "https://example.invalid/v1",
      OPENAI_MODEL: "gpt-showcase-test",
    },
  });
  try {
    const snap = await api(liveService.app, "GET", "/api/v1/desk");
    assert.equal(snap.status, 200);
    assert.deepEqual(snap.json.runtime, { aiMode: "live", modelId: "gpt-showcase-test" });
    assert.equal(JSON.stringify(snap.json).includes("secret-key-must-never-leak"), false);
  } finally {
    liveService.close();
  }

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    checkDb.close();
  }

  await rm(dir, { recursive: true, force: true });
}

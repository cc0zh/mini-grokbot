import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitPageBatch } from "../../../dist/state/pages.js";
import { createService } from "../../../dist/transport/service.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "living-page-v13-token";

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

export default async function verifyLivingPageV13() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-v13-"));
  const dbPath = join(dir, "desk.sqlite");
  const service = createService({ dbPath, accessToken: TOKEN, env: TEST_LIVE_ENV });
  try {
    // 1. Create a Topic, then create 1 Hub + 2 Subpages (and assert 2nd Hub returns 409)
    const createdTopic = await api(service.app, "POST", "/api/v1/desk/topics", {
      title: "架构演进",
    });
    assert.equal(createdTopic.status, 201);
    const topicId = createdTopic.json.id;

    const hubRes = await api(service.app, "POST", `/api/v1/desk/topics/${topicId}/pages`, {
      kind: "hub",
      title: "架构演进总览",
      blocks: ["# 架构演进总览", "初版结论段落", "- [ ] 核对 SQLite 选型"],
    });
    assert.equal(hubRes.status, 201);
    assert.equal(hubRes.json.kind, "hub");
    assert.equal(hubRes.json.blocks.length, 3);
    const pageId = hubRes.json.id;
    const blockA = hubRes.json.blocks[1];
    const blockB = hubRes.json.blocks[2];

    const dupHub = await api(service.app, "POST", `/api/v1/desk/topics/${topicId}/pages`, {
      kind: "hub",
      title: "重复总览",
    });
    assert.equal(dupHub.status, 409);
    assert.equal(dupHub.json.error.code, "hub_page_exists");

    const sub1 = await api(service.app, "POST", `/api/v1/desk/topics/${topicId}/pages`, {
      kind: "subpage",
      title: "数据库调研子页",
      blocks: ["# 数据库调研子页", "SQLite STRICT 压测结果"],
    });
    assert.equal(sub1.status, 201);
    assert.equal(sub1.json.kind, "subpage");

    // 2. Human direct edit on blockA bumps blockVersion and marks lastEditedBy = "user"
    const userEdit = await api(
      service.app,
      "PATCH",
      `/api/v1/desk/pages/${pageId}/blocks/${blockA.id}`,
      { text: "用户亲手定稿的核心结论", expectedBlockVersion: blockA.blockVersion },
    );
    assert.equal(userEdit.status, 200);
    const editedBlockA = userEdit.json.blocks.find((b) => b.id === blockA.id);
    assert.equal(editedBlockA.text, "用户亲手定稿的核心结论");
    assert.equal(editedBlockA.blockVersion, 2);
    assert.equal(editedBlockA.lastEditedBy, "user");
    assert(userEdit.json.revisions.length >= 1, "human edit records a revision");

    // Stale blockVersion rejected with 409
    const staleEdit = await api(
      service.app,
      "PATCH",
      `/api/v1/desk/pages/${pageId}/blocks/${blockA.id}`,
      { text: "过期写入", expectedBlockVersion: 1 },
    );
    assert.equal(staleEdit.status, 409);
    assert.equal(staleEdit.json.error.code, "stale_block_version");

    // 3. Human insert & delete block
    const inserted = await api(service.app, "POST", `/api/v1/desk/pages/${pageId}/blocks`, {
      operation: "insert_block",
      afterBlockId: blockB.id,
      text: "临时补充块",
    });
    assert.equal(inserted.status, 200);
    assert.equal(inserted.json.blocks.length, 4);
    const tempBlock = inserted.json.blocks[3];
    const deleted = await api(service.app, "POST", `/api/v1/desk/pages/${pageId}/blocks`, {
      operation: "delete_block",
      blockId: tempBlock.id,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.blocks.length, 3);

    // 4. Coworker async batch: colliding/user-owned blockA -> Suggestion; non-colliding blockB -> direct patch + revision
    const db = service.desk.store.db ?? null;
    assert(db === null || typeof db === "object");
    // Use commitPageBatch via a second service? No, test through deskApplyPageChange + direct coworker revision
    const worker = service.desk.store.createWorkerSession({
      topicId,
      name: "架构搭档",
    });
    const detailBefore = await api(service.app, "GET", `/api/v1/desk/pages/${pageId}`);
    const pageVersionBefore = detailBefore.json.version;

    // Coworker tries to replace user-edited blockA -> protected, turns into open suggestion!
    const coworkerTouchA = await api(service.app, "POST", `/api/v1/desk/pages/${pageId}/changes`, {
      workerSessionId: worker.id,
      change: {
        operation: "replace_block",
        expectedVersion: pageVersionBefore,
        blockId: blockA.id,
        text: "Coworker 提议的新结论",
      },
    });
    assert.equal(coworkerTouchA.status, 200);
    const blockAAfter = coworkerTouchA.json.blocks.find((b) => b.id === blockA.id);
    assert.equal(
      blockAAfter.text,
      "用户亲手定稿的核心结论",
      "user-edited block must NOT be overwritten silently",
    );
    const openSuggestions = coworkerTouchA.json.suggestions.filter((s) => s.status === "open");
    assert.equal(openSuggestions.length, 1, "coworker edit became an open suggestion");
    assert.equal(openSuggestions[0].proposedText, "Coworker 提议的新结论");

    // Accept the suggestion -> applies text & records revision
    const accepted = await api(
      service.app,
      "POST",
      `/api/v1/desk/pages/${pageId}/suggestions/${openSuggestions[0].id}/resolve`,
      { decision: "accept" },
    );
    assert.equal(accepted.status, 200);
    assert.equal(
      accepted.json.blocks.find((b) => b.id === blockA.id).text,
      "Coworker 提议的新结论",
    );

    // 5. 1-click Undo restores previous text
    const reverted = await api(
      service.app,
      "POST",
      `/api/v1/desk/pages/${pageId}/blocks/${blockA.id}/revert`,
      {},
    );
    assert.equal(reverted.status, 200);
    assert.equal(
      reverted.json.blocks.find((b) => b.id === blockA.id).text,
      "用户亲手定稿的核心结论",
    );

    // 6. Verify commitPageBatch block-level non-colliding merge directly on SQLite
    const { openDatabase } = await import("../../../dist/state/db.js");
    const rawDb = openDatabase(dbPath);
    try {
      // Mark blockB as coworker-owned so Coworker can update it while page.version moved ahead
      rawDb
        .prepare("UPDATE page_blocks SET last_edited_by = 'coworker' WHERE page_id = ? AND id = ?")
        .run(pageId, blockB.id);
      const batch = commitPageBatch(rawDb, {
        pageId,
        expectedVersion: 1, // intentionally stale page version!
        expectedBlockVersions: { [blockB.id]: blockB.blockVersion },
        changes: [
          {
            operation: "replace_block",
            expectedVersion: 1,
            blockId: blockB.id,
            text: "- [ ] 已由 Coworker 异步补全 SQLite 压测",
          },
        ],
        reason: "后台调研补全",
      });
      assert.equal(batch.ok, true, "non-colliding block merges even when page.version advanced");
      assert.deepEqual(batch.changedBlockIds, [blockB.id]);
      assert.deepEqual(batch.suggestedBlockIds, []);

      // 7. Review fixes verification:
      // 7a. Toggling lock/unlock on a coworker block preserves lastEditedBy = "coworker"
      const lockedB = await api(
        service.app,
        "PATCH",
        `/api/v1/desk/pages/${pageId}/blocks/${blockB.id}`,
        { locked: true },
      );
      assert.equal(lockedB.status, 200);
      assert.equal(lockedB.json.blocks.find((b) => b.id === blockB.id).locked, true);
      assert.equal(lockedB.json.blocks.find((b) => b.id === blockB.id).lastEditedBy, "coworker");

      // 7b. Coworker delete_block on a locked block is intercepted -> turned into suggestion, NOT deleted
      const delLocked = commitPageBatch(rawDb, {
        pageId,
        expectedVersion: lockedB.json.version,
        changes: [
          {
            operation: "delete_block",
            expectedVersion: lockedB.json.version,
            blockId: blockB.id,
          },
        ],
      });
      assert.equal(delLocked.ok, true);
      assert.deepEqual(delLocked.suggestedBlockIds, [blockB.id]);
      assert(
        delLocked.page.blocks.some((b) => b.id === blockB.id),
        "locked block must survive coworker delete_block",
      );

      // Unlocking blockB still keeps lastEditedBy = "coworker"
      const unlockedB = await api(
        service.app,
        "PATCH",
        `/api/v1/desk/pages/${pageId}/blocks/${blockB.id}`,
        { locked: false },
      );
      assert.equal(unlockedB.status, 200);
      assert.equal(unlockedB.json.blocks.find((b) => b.id === blockB.id).lastEditedBy, "coworker");

      // 7c. Editing block 0 updates pages.title in sync
      const block0 = unlockedB.json.blocks[0];
      const renamed = await api(
        service.app,
        "PATCH",
        `/api/v1/desk/pages/${pageId}/blocks/${block0.id}`,
        { text: "# 架构演进总览（修订版）" },
      );
      assert.equal(renamed.status, 200);
      assert.equal(renamed.json.title, "架构演进总览（修订版）");
    } finally {
      rawDb.close();
    }

    console.log(
      "living-page-v13: hub/subpage, human edit, suggestion protection, undo, and block-level merge PASS",
    );
  } finally {
    service.close();
    await rm(dir, { recursive: true, force: true });
  }
}

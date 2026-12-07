import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { V1_CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { createToolGate } from "../../../dist/governance/tool-gate.js";
import { CommandDeskStore } from "../../../dist/state/command-desk.js";
import { openDatabase } from "../../../dist/state/db.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractPageRefIds,
  linkifyPageRefsForMarkdown,
  markdownToInitialHtml,
} from "../../../dist/web/desk/rich-markdown.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const TOKEN = "living-page-v14-token";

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

export default async function verifyLivingPageV14() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-v14-"));
  const dbPath = join(dir, "desk.sqlite");

  {
    const seedDb = openDatabase(dbPath);
    try {
      const store = new CommandDeskStore(seedDb);
      store.transaction(() => {
        store.ensureSecretarySession();
        store.createTopic({
          id: "topic-a",
          title: "主题 Alpha",
          capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
          autoDispatch: false,
        });
        store.createTopic({
          id: "topic-b",
          title: "主题 Beta",
          capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
          autoDispatch: false,
        });
        store.createWorkerSession({
          id: "worker-alpha",
          topicId: "topic-a",
          name: "Alpha 助手",
          workerState: "idle",
        });
      });
    } finally {
      seedDb.close();
    }
  }

  const service = createService({ dbPath, accessToken: TOKEN, env: TEST_LIVE_ENV });

  try {
    // 1. Subpage tree & meta: rename + promote Hub swap + lone surrogate rejection
    const hubRes = await api(service.app, "POST", "/api/v1/desk/topics/topic-a/pages", {
      kind: "hub",
      title: "Alpha 总览",
      blocks: ["# Alpha 总览", "- [ ] 初始核对项", "总结结论段落"],
    });
    assert.equal(hubRes.status, 201);
    const hubId = hubRes.json.id;

    const subRes = await api(service.app, "POST", "/api/v1/desk/topics/topic-a/pages", {
      kind: "subpage",
      title: "子活页初稿",
      blocks: ["# 子活页初稿", "子页研究内容"],
    });
    assert.equal(subRes.status, 201);
    const subId = subRes.json.id;

    const renamed = await api(service.app, "PATCH", `/api/v1/desk/pages/${subId}`, {
      title: "深度子活页 📌",
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.title, "深度子活页 📌");

    const badSurrogate = await api(service.app, "PATCH", `/api/v1/desk/pages/${subId}`, {
      title: "bad-\ud800-title",
    });
    assert.equal(badSurrogate.status, 400);
    assert.equal(badSurrogate.json.error.code, "invalid_request");

    const promoted = await api(service.app, "PATCH", `/api/v1/desk/pages/${subId}`, {
      makeHub: true,
    });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.json.kind, "hub");

    const oldHubAfter = await api(service.app, "GET", `/api/v1/desk/pages/${hubId}`);
    assert.equal(oldHubAfter.status, 200);
    assert.equal(oldHubAfter.json.kind, "subpage");

    const deleteNewHubDenied = await api(service.app, "DELETE", `/api/v1/desk/pages/${subId}`);
    assert.equal(deleteNewHubDenied.status, 409);
    assert.equal(deleteNewHubDenied.json.error.code, "cannot_delete_hub_page");

    // Promote original hub back so both pages remain in clean Hub + Subpage roles
    const restoreHub = await api(service.app, "PATCH", `/api/v1/desk/pages/${hubId}`, {
      makeHub: true,
    });
    assert.equal(restoreHub.status, 200);
    assert.equal(restoreHub.json.kind, "hub");

    // 2. Block reordering preserves 100% checkStates & annotations + 409 on bad permutation
    const [b0, b1, b2] = hubRes.json.blocks.map((b) => b.id);
    const checkedRes = await api(
      service.app,
      "PUT",
      `/api/v1/desk/pages/${hubId}/checkstates/${b1}`,
      {
        checked: true,
      },
    );
    assert.equal(checkedRes.status, 200);

    const annRes = await api(service.app, "POST", `/api/v1/desk/pages/${hubId}/annotations`, {
      blockId: b1,
      body: "拖拽重排后必须保留此批注",
    });
    assert.equal(annRes.status, 201);

    for (const invalidOrder of [
      [b0, b1],
      [b0, b0, b1],
      [b0, b1, "non-existent-block"],
    ]) {
      const badReorder = await api(service.app, "POST", `/api/v1/desk/pages/${hubId}/blocks`, {
        operation: "reorder_blocks",
        orderedBlockIds: invalidOrder,
      });
      assert.equal(badReorder.status, 409);
      assert.equal(badReorder.json.error.code, "invalid_block_order");
    }

    const reordered = await api(service.app, "POST", `/api/v1/desk/pages/${hubId}/blocks`, {
      operation: "reorder_blocks",
      orderedBlockIds: [b2, b0, b1],
    });
    assert.equal(reordered.status, 200);
    assert.deepEqual(
      reordered.json.blocks.map((b) => b.id),
      [b2, b0, b1],
    );
    assert.equal(reordered.json.checkStates.find((c) => c.blockId === b1)?.checked, true);
    assert.equal(
      reordered.json.annotations.find((a) => a.blockId === b1)?.body,
      "拖拽重排后必须保留此批注",
    );

    // 3. Cross-topic page ref isolation: ToolGate 100% block + worker /changes 403 + token helpers
    const pageBRes = await api(service.app, "POST", "/api/v1/desk/topics/topic-b/pages", {
      kind: "hub",
      title: "Beta 私密活页",
      blocks: ["# Beta 私密活页", "仅 Beta 主题可见"],
    });
    assert.equal(pageBRes.status, 201);
    const pageBId = pageBRes.json.id;

    const refSample = `参考 [[${subId}|深度子活页]]，屏蔽 \`[[${pageBId}|代码块内不链接]]\``;
    assert.deepEqual(extractPageRefIds(refSample), [subId, pageBId]);
    const linkified = linkifyPageRefsForMarkdown(refSample);
    assert.equal(linkified.includes(`[深度子活页](#page-ref=${subId})`), true);
    assert.equal(linkified.includes(`\`[[${pageBId}|代码块内不链接]]\``), true);

    const registry = createTopicCapabilityRegistry(() => [...V1_CAPABILITY_PACK_IDS]);
    const workerGate = createToolGate({
      runId: "run-v14-gate",
      threadId: "worker-alpha",
      botId: "researcher",
      hop: 1,
      sessionKind: "worker",
      topicId: "topic-a",
      capabilityRegistry: registry,
      resolveTargetTopicId: (_toolName, args) =>
        args && typeof args === "object" && "targetTopicId" in args
          ? String(args.targetTopicId)
          : undefined,
    });
    const gateCrossDeny = workerGate.evaluate("read_page", "read", {
      pageId: pageBId,
      targetTopicId: "topic-b",
    });
    assert.equal(gateCrossDeny.allowed, false);
    assert.equal(gateCrossDeny.code, "cross_topic_denied");

    const apiCrossDeny = await api(service.app, "POST", `/api/v1/desk/pages/${pageBId}/changes`, {
      workerSessionId: "worker-alpha",
      change: {
        operation: "replace_block",
        expectedVersion: pageBRes.json.version,
        blockId: pageBRes.json.blocks[0].id,
        text: "越权改写",
      },
    });
    assert.equal(apiCrossDeny.status, 403);
    assert.equal(apiCrossDeny.json.error.code, "cross_topic_denied");

    // 4. Six-type rich-text lossless round-trip (HTML preview + block storage + live Markdown export)
    const richBlocks = [
      "## 二级小节标题",
      "这里包含 **重点加粗结论** 与普通文本",
      "执行验证命令 `pnpm run check` 门禁",
      "- 无序条目甲\n- 无序条目乙",
      "- [ ] 待勾选题项",
      "> 第一行引用结论\n> 第二行补充依据",
    ];
    const htmlJoined = richBlocks.map((item) => markdownToInitialHtml(item)).join("\n");
    assert.equal(htmlJoined.includes("<h2>二级小节标题</h2>"), true);
    assert.equal(htmlJoined.includes("<strong>重点加粗结论</strong>"), true);
    assert.equal(htmlJoined.includes("<code>pnpm run check</code>"), true);
    assert.equal(htmlJoined.includes("<ul><li><p>无序条目甲</p></li>"), true);
    assert.equal(htmlJoined.includes("<p>- [ ] 待勾选题项</p>"), true);
    assert.equal(
      htmlJoined.includes("<blockquote><p>第一行引用结论</p><p>第二行补充依据</p></blockquote>"),
      true,
    );

    const richPageRes = await api(service.app, "POST", "/api/v1/desk/topics/topic-a/pages", {
      kind: "subpage",
      title: "六类富文本活页",
      blocks: ["# 六类富文本活页", ...richBlocks],
    });
    assert.equal(richPageRes.status, 201);
    const richPage = richPageRes.json;
    const checklistBlock = richPage.blocks[5];
    assert.equal(checklistBlock.text, "- [ ] 待勾选题项");

    const checkSix = await api(
      service.app,
      "PUT",
      `/api/v1/desk/pages/${richPage.id}/checkstates/${checklistBlock.id}`,
      { checked: true },
    );
    assert.equal(checkSix.status, 200);

    // Edit block with page ref token & verify lossless round-trip in read & export
    const codeBlock = richPage.blocks[3];
    const updatedWithRef = `${codeBlock.text} · 见 [[${subId}|深度子活页]]`;
    const patchRich = await api(
      service.app,
      "PATCH",
      `/api/v1/desk/pages/${richPage.id}/blocks/${codeBlock.id}`,
      { text: updatedWithRef, expectedBlockVersion: codeBlock.blockVersion },
    );
    assert.equal(patchRich.status, 200);
    assert.equal(patchRich.json.blocks[3].text, updatedWithRef);

    const exportRes = await api(service.app, "GET", `/api/v1/desk/pages/${richPage.id}/export`);
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.json.markdown.includes("## 二级小节标题"), true);
    assert.equal(exportRes.json.markdown.includes("**重点加粗结论**"), true);
    assert.equal(exportRes.json.markdown.includes("`pnpm run check`"), true);
    assert.equal(exportRes.json.markdown.includes("- 无序条目甲\n- 无序条目乙"), true);
    assert.equal(exportRes.json.markdown.includes("- [x] 待勾选题项"), true);
    assert.equal(exportRes.json.markdown.includes("> 第一行引用结论\n> 第二行补充依据"), true);
    assert.equal(exportRes.json.markdown.includes(`[[${subId}|深度子活页]]`), true);
  } finally {
    service.close();
  }

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    checkDb.close();
  }

  await rm(dir, { recursive: true, force: true });
}

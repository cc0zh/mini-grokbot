import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createApi } from "../../../dist/web/api.js";
import { createWorkbench } from "../../../dist/web/workbench.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

export default async function verifyContextPreflight() {
  await withT2Service(async (api) => {
    let calls = 0;
    await api.startRelay(
      await createRelay({
        env: { AI_MODE: "mock", OPENAI_CONTEXT_WINDOW: "128" },
        mockScript: () => [
          () => {
            calls++;
            return fauxAssistantMessage("此回复不应出现。");
          },
        ],
      }),
    );

    const before = await api.snapshot();
    const text = "@统筹 帮我整理这次提交的材料。";
    const { run } = await expectT2Json(await api.submit({ submissionId: "overflow", text }), 202);
    const { terminal } = await finishT2Run(api, before.eventCursor, run.id, "run.failed").catch(
      (error) => {
        assert.equal(calls, 0, "preflight must not call the model");
        throw error;
      },
    );
    assert.equal(calls, 0, "preflight must not call the model");
    assert.equal(terminal.reason, "context_overflow");
    assert.equal(terminal.status, "failed");

    const after = await api.snapshot();
    assert.deepEqual(after.latestRun, terminal, "failure is committed, not stuck running");
    assert.deepEqual(after.drafts, []);
    assert.deepEqual(
      after.messages.map(({ id, author, text }) => ({ id, author, text })),
      [{ id: run.inputMessageId, author: "user", text }],
    );

    const workbench = createWorkbench(createApi(api.request));
    try {
      await workbench.open();
      const view = workbench.getSnapshot();
      assert.equal(view.notice.style, "failed");
      assert.equal(view.notice.detail, "这个对话太长了，装不下这次请求。材料已保留。");
      assert.equal(view.locked, false, "the user can submit again");
    } finally {
      workbench.close();
    }
  });

  await withT2Service(async (api) => {
    let calls = 0;
    await api.startRelay(
      await createRelay({
        env: { AI_MODE: "mock", OPENAI_CONTEXT_WINDOW: "5200" },
        mockScript: () => [
          () => {
            calls++;
            return fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["材料".repeat(450)] },
              }),
            );
          },
          () => {
            calls++;
            return fauxAssistantMessage("此回复不应出现。");
          },
        ],
      }),
    );
    const before = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "tool-overflow", text: "@简报整理 创建简报" }),
      202,
    );
    const { terminal } = await finishT2Run(api, before.eventCursor, run.id, "run.failed");
    assert.equal(calls, 1, "the initial call fits, but the post-tool call must be blocked");
    assert.equal(terminal.reason, "context_overflow");
    assert.equal((await api.snapshot()).page, null, "the staged Page is not committed on failure");
  });
}

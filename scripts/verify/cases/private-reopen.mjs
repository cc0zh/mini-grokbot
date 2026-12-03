import assert from "node:assert/strict";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

export default async function verifyT2PrivateReopen() {
  await withT2Service(async (api) => {
    const privateText = "私有-简报-🚀\r\n本周确认 \t";
    await api.start(async ({ startBot }) => {
      const turn = startBot("briefing-analyst");
      const result = turn.writePage({ operation: "create", blocks: [privateText] });
      assert.deepEqual(result, { accepted: true });
      turn.appendText("简报已保存");
      turn.commitMessage();
    });
    const { eventCursor } = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "private", text: "@简报整理 保存" }),
      202,
    );
    await finishT2Run(api, eventCursor, run.id);
    const before = await api.snapshot();
    assert.equal(before.page.blocks[0].text, privateText);
    await api.stop();
    await api.start(async ({ startBot }) => {
      const turn = startBot("briefing-analyst");
      turn.appendText("新一轮，无 Page 改动");
      turn.commitMessage();
    });
    const after = await api.snapshot();
    assert.deepEqual(after, before, "one restart preserves the committed snapshot");
    assert.deepEqual(
      Buffer.from(JSON.stringify(after.page)),
      Buffer.from(JSON.stringify(before.page)),
    );

    const denied = [];
    for (const credential of [null, "wrong-T2-token"]) {
      const response = await api.read(credential);
      assert.equal(response.status, 401);
      const body = await response.text();
      assert.equal(body, '{"error":{"code":"unauthorized"}}', "no Page bytes in the response");
      denied.push(response.status);
    }
    const fresh = await expectT2Json(
      await api.submit({ submissionId: "after-restart", text: "@简报整理 仅回复" }),
      202,
    );
    const { events } = await finishT2Run(api, 0, fresh.run.id);
    assert.equal(
      events[0].event,
      "run.accepted",
      "cursor 0 after restart has no historical frames",
    );
    assert(events[0].id > before.eventCursor, "cursor remains monotonic after restart");
    console.log(
      `A2-2 expected/got: restarts 1/1; Page byte diff 0/0; missing/wrong token status 401+401/${denied.join("+")}; denied Page bytes 0+0/0+0`,
    );
  });
}

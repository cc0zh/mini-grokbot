import assert from "node:assert/strict";
import { httpEndpoints } from "../../../dist/contracts/index.js";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

export default async function verifyAuthEntry() {
  await withT2Service(async (api) => {
    const privateText = "只给授权人员的简报：内部核对 🔐";
    await api.start(async ({ startBot }) => {
      const turn = startBot("briefing-analyst");
      assert.deepEqual(turn.writePage({ operation: "create", blocks: [privateText] }), {
        accepted: true,
      });
      turn.appendText("已保存");
      turn.commitMessage();
    });
    const { eventCursor } = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "auth-case", text: "@简报整理 保存内部简报" }),
      202,
    );
    await finishT2Run(api, eventCursor, run.id);
    assert.equal((await api.snapshot()).page.blocks[0].text, privateText, "the Page is committed");

    const { workspace } = httpEndpoints;
    const wrong = "local-wrong-credential";
    for (const response of [await api.request(workspace.path, {}, wrong), await api.read(wrong)]) {
      assert.equal(response.status, 401, "incorrect Bearer is rejected at workspace and thread");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), '{"error":{"code":"unauthorized"}}', "no Page bytes");
    }
    const allowed = await api.request(workspace.path);
    assert.equal(allowed.status, 200);
    assert(workspace.json[200].parse(await allowed.json()).groups.length > 0);
    console.log("auth-entry: incorrect Bearer 401 with only unauthorized; correct Bearer 200");
  });
}

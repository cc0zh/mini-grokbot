import assert from "node:assert/strict";
import { expectT2Json, takeT2Events, waitForT2Fixture, withT2Service } from "../service.mjs";

export default async function verifyT2Reconnect() {
  await withT2Service(async (api) => {
    const chunks = ["进展 ", "🚀\n", "第二行\r\n", "\t方案 e\u0301", "\n✅ 完成 "];
    const allow = chunks.map(() => Promise.withResolvers());
    const emitted = chunks.map(() => Promise.withResolvers());
    await api.start(async ({ startBot, signal }) => {
      const turn = startBot("briefing-analyst");
      for (const [i, piece] of chunks.entries()) {
        await waitForT2Fixture(allow[i].promise, signal);
        turn.appendText(piece);
        emitted[i].resolve();
      }
      turn.commitMessage();
    });
    const before = await api.snapshot();
    const { run } = await expectT2Json(
      await api.submit({ submissionId: "reconnect", text: "@简报整理 流式回复" }),
      202,
    );
    let changes = [];
    let cuts = 0;
    let stream = await api.openEvents(before.eventCursor);
    try {
      for (const [i, piece] of chunks.entries()) {
        allow[i].resolve();
        const events = await takeT2Events(stream, ({ event }) => event === "run.text_delta");
        changes.push(...events);
        const last = events.at(-1);
        assert.equal(last.data.text, piece, `delta ${i + 1}`);
        if (i >= 3) continue;
        await stream.close();
        cuts += 1;
        const snapshot = await api.snapshot();
        assert.equal(snapshot.latestRun.id, run.id);
        assert.equal(snapshot.latestRun.status, "running", "cut must not cancel the Run");
        assert.equal(snapshot.eventCursor, last.id, "draft and cursor cover the same events");
        assert.deepEqual(snapshot.drafts, [
          {
            runId: run.id,
            botId: "briefing-analyst",
            text: chunks.slice(0, i + 1).join(""),
          },
        ]);
        // Force one delta into the snapshot-to-subscribe gap: it must be caught up exactly once.
        if (i === 2) {
          allow[3].resolve();
          await waitForT2Fixture(emitted[3].promise, AbortSignal.timeout(8_000));
        }
        stream = await api.openEvents(snapshot.eventCursor);
      }
      changes = changes.concat(
        await takeT2Events(stream, ({ event }) => event === "run.completed"),
      );
    } finally {
      await stream.close();
    }
    const final = await api.snapshot();
    const expected = Buffer.from(chunks.join(""));
    const streamed = Buffer.from(
      changes
        .filter(({ event }) => event === "run.text_delta")
        .map(({ data }) => data.text)
        .join(""),
    );
    assert.deepEqual(streamed, expected, "reconstructed SSE output is byte-identical");
    assert.equal(cuts, 3);
    assert.deepEqual(
      changes.filter(({ event }) => event === "run.accepted").map(({ data }) => data.run.id),
      [run.id],
    );
    assert.equal(new Set(changes.map(({ id }) => id)).size, changes.length, "no repeated SSE IDs");
    const replies = final.messages.filter(({ author }) => author === "bot");
    assert.equal(replies.length, 1, "one formal reply in the snapshot");
    assert.deepEqual(Buffer.from(replies[0].text), expected, "formal reply is byte-identical");
    assert.deepEqual(
      changes.filter(({ event }) => event === "message.committed").map(({ data }) => data),
      replies,
    );
    assert.equal(final.messages.length, before.messages.length + 2);
    assert.equal(final.latestRun.id, run.id);
    assert.equal(final.latestRun.status, "completed");
    assert.deepEqual(final.drafts, []);
    console.log(
      `A1-4 expected/got: cuts 3/${cuts}; output bytes ${expected.length}/${streamed.length}; lost 0/0, duplicated 0/0; formal replies 1/${replies.length}; new Runs on reconnect 0/0`,
    );
  });
}

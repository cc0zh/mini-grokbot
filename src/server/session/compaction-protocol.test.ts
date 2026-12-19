import { expect, it } from "vitest";
import { parseSegmentCheckpoint, resolveMessageReferences } from "./compaction-protocol.js";

it("drops an out-of-range ordinal even when its digits occur in a valid message ID", () => {
  const id = "f01ae687-da14-4e71-8885-027dcea48411";
  expect(resolveMessageReferences("消息 1 已核对，消息 888 不存在。", [id])).toBe(
    `[msg:${id}] 已核对， 不存在。`,
  );
});

it("resolves only this index across summary, text and close notes while preserving original correction wording and operation slots", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `row-${i + 1}`);
  const summary = "消息 3–5、9 #12 message 7, #999 [msg:previous] #r_receipt";
  expect(resolveMessageReferences(summary, ids)).toBe(
    "[msg:row-3] [msg:row-4] [msg:row-5] [msg:row-9] [msg:row-12] [msg:row-7] [msg:previous] #r_receipt",
  );
  const parsed = parseSegmentCheckpoint(
    JSON.stringify({
      summary,
      ledger_delta: [
        { op: "add", kind: "constraint", source: 99, text: "bad" },
        null,
        { op: "add", kind: "correction", source: 1, text: "消息 2 优先", replaces: "旧原话 #1" },
        {
          op: "close",
          entryId: "w",
          reason: "answered",
          source: 7,
          close_note: "message #7 已答 #0",
        },
      ],
    }),
    ids,
  );
  expect(parsed?.operations).toHaveLength(4);
  expect(parsed?.operations[0]).toMatchObject({ sourceMessageId: undefined });
  expect(parsed?.operations[2]).toMatchObject({
    text: "[msg:row-2] 优先",
    replaces: "旧原话 #1",
    sourceMessageId: "row-1",
  });
  expect(parsed?.operations[3]).toMatchObject({
    note: "[msg:row-7] 已答 ",
    sourceMessageId: "row-7",
  });
  expect(resolveMessageReferences("#1–99999999999999999", ids)).toEqual("[msg:row-1]");
  for (const malformed of [
    "plain text",
    '{"summary":"missing ledger"}',
    '{"summary":"","ledger_delta":[]}',
    "{}",
  ])
    expect(parseSegmentCheckpoint(malformed, ids)).toBeNull();
});

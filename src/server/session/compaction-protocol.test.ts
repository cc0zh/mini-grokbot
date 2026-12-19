import { expect, it } from "vitest";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { checkpointText } from "./checkpoint-fixture.js";
import {
  parseSegmentCheckpoint,
  resolveMessageReferences,
  SEGMENT_SUMMARY_HEADINGS,
  SegmentCheckpointFormatError,
} from "./compaction-protocol.js";
import { fitSummary } from "./segment-rebuild.js";

it("rewrites ranges, ledger text and notes without rewriting receipts, rejected quotes or stable IDs", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `row-${i + 1}`);
  const summary = "消息 3–5、9 #12 message 7, #999 [msg:previous] #r_receipt";
  expect(resolveMessageReferences(summary, ids)).toBe(
    "[msg:row-3] [msg:row-4] [msg:row-5] [msg:row-9] [msg:row-12] [msg:row-7] [msg:previous] #r_receipt",
  );
  const raw = checkpointText(
    summary,
    [
      { op: "add", kind: "constraint", source: 99, text: "out of range" },
      { op: "update", id: "q", text: "消息 #1-2", source: 1 },
      { op: "add", kind: "correction", source: 1, text: "消息 2 优先", replaces: "旧原话 #1" },
      { op: "close", id: "q", reason: "answered", source: 7, note: "message #7 已答 #0" },
    ],
    [{ asset: "picture", source: 1, description: "没有看过内容，需复查", seen: false }],
  );
  const parsed = parseSegmentCheckpoint(raw, ids);
  expect(parsed.sections.map((section) => section.heading)).toEqual(SEGMENT_SUMMARY_HEADINGS);
  expect(parsed.operations).toMatchObject([
    { sourceMessageId: undefined },
    { text: "[msg:row-1] [msg:row-2]" },
    { text: "[msg:row-2] 优先", replaces: "旧原话 #1", sourceMessageId: "row-1" },
    { note: "[msg:row-7] 已答 ", sourceMessageId: "row-7" },
  ]);
  expect(parsed.media).toMatchObject([{ asset: "picture", sourceMessageId: "row-1", seen: false }]);
  expect(resolveMessageReferences("#1–99999999999999999", ids)).toEqual("[msg:row-1]");
  expect(
    resolveMessageReferences("消息 1 已核对，消息 888 不存在。", [
      "f01ae687-da14-4e71-8885-027dcea48411",
    ]),
  ).toBe("[msg:f01ae687-da14-4e71-8885-027dcea48411] 已核对， 不存在。");
});

it("repairs only an empty final media opener and never echoes malformed model output", () => {
  const valid = checkpointText("first");
  const ids = ["x"];
  expect(parseSegmentCheckpoint(valid.replace("</media>", ""), ids).media).toEqual([]);
  const secret = "private-malformed-response";
  for (const malformed of [
    secret,
    valid.replace("## 检索线索", secret),
    valid.replace("first", ""),
    valid + secret,
    secret + valid,
    valid.replace("<ledger>", `<ledger>\n${secret}`),
    valid.replace("<media>", ""),
    checkpointText("first", [
      { op: "add", kind: "constraint", source: 1, text: secret, scope: "topic:abc" },
    ]),
    checkpointText("first", [
      { op: "add", kind: "open_question", source: 1, text: secret, replaces: "invalid" },
    ]),
    checkpointText("first", [{ op: "close", id: "a", reason: "answered", source: 1 }]),
    checkpointText("first", [], [{ asset: secret, source: 1, description: "unseen", seen: false }]),
    checkpointText(
      "first",
      [],
      [{ asset: secret, source: 1, description: "seen", seen: true }],
    ).replace("</media>", ""),
  ]) {
    expect(() => parseSegmentCheckpoint(malformed, ids)).toThrow(SegmentCheckpointFormatError);
    expect(() => parseSegmentCheckpoint(malformed, ids)).not.toThrow(secret);
  }
});

it("reserves the last section under overflow and keeps retrieval anchors whole", () => {
  const { sections } = parseSegmentCheckpoint(
    checkpointText("大".repeat(10000), [], [], "特征词 bridge.ts #1"),
    ["id"],
  );
  const text = fitSummary(sections, 360);
  expect(estimateTextTokens(text)).toBeLessThanOrEqual(360);
  for (const heading of SEGMENT_SUMMARY_HEADINGS) expect(text).toContain(`## ${heading}`);
  expect(text).toContain("特征词 bridge.ts [msg:id]");
});

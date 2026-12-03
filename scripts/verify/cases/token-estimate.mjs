import assert from "node:assert/strict";
import { estimateTextTokens } from "../../../dist/runtime/token-estimate.js";

export default function verifyTokenEstimate() {
  const chinese = "这是中文材料。".repeat(10);
  const english = "Report ".repeat(10);
  assert.equal(chinese.length, english.length);
  assert(
    estimateTextTokens(chinese) > 3 * estimateTextTokens(english),
    "same-length Chinese must cost substantially more than English",
  );

  for (const [label, text, min, max] of [
    ["Chinese", chinese, 80, 95],
    ["English", english, 18, 25],
    ["mixed", "HTTP 材料 ready", 5, 8],
    ["emoji", "📌🚀🙂", 3, 8],
    ["empty", "", 0, 0],
  ]) {
    const tokens = estimateTextTokens(text);
    assert(Number.isInteger(tokens) && tokens >= min && tokens <= max, `${label}: ${tokens}`);
    assert(tokens <= Buffer.byteLength(text, "utf8"), `${label}: exceeds UTF-8 byte count`);
  }
}

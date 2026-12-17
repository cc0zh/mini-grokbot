import { describe, expect, it } from "vitest";
import { utf8ByteLength } from "../../shared/domain.js";
import {
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  truncateToolOutputText,
} from "./tool-output.js";
import { createToolPolicyRegistryView } from "./tool-spec.js";

const utf8Encoder = new TextEncoder();
const byteLen = (s: string): number => utf8Encoder.encode(s).length;

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("server/tools/tool-spec & tool-output invariants", () => {
  it("truncates tool output within UTF-8 byte & line budgets without splitting surrogate pairs", () => {
    const rng = makeRng(0x51a7e001);
    for (let i = 0; i < 32; i += 1) {
      const lineCount = 5 + Math.floor(rng() * 140);
      const mode = i % 2 === 0 ? "head" : "head_tail";
      const maxLines = 12 + Math.floor(rng() * 30);
      const maxBytes = 600 + Math.floor(rng() * 1600);
      const lines = Array.from(
        { length: lineCount },
        (_, idx) => `L${idx}-中文🚀-𐍈-${"x".repeat(Math.floor(rng() * 60))}`,
      );
      const input = lines.join(i % 3 === 0 ? "\r\n" : "\n");
      const res = truncateToolOutputText(input, {
        mode,
        maxLines,
        maxBytes,
        ...(i % 4 === 0 ? { spillRelPath: ".mgb-tmp/tool-outputs/out.txt" } : {}),
        captureTruncated: i % 5 === 0,
        spillFailed: i % 7 === 0,
      });

      expect(res.totalLines).toBe(lineCount);
      expect(res.totalBytes).toBe(byteLen(input));
      for (let c = 0; c < res.text.length; c += 1) {
        const code = res.text.charCodeAt(c);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = res.text.charCodeAt(c + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
          c += 1;
        } else {
          expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
        }
      }
      if (res.truncated) {
        expect(res.text.includes("...[truncated:")).toBe(true);
        expect(byteLen(res.text)).toBeLessThanOrEqual(maxBytes + 256);
      } else {
        expect(res.text).toBe(input);
      }
    }
    expect(TOOL_OUTPUT_MAX_LINES).toBe(2000);
    expect(TOOL_OUTPUT_MAX_BYTES).toBe(51200);
    for (const sample of ["", "ascii", "中文🚀𐍈", "lone-\ud800-\udfff-end\ud800"]) {
      expect(utf8ByteLength(sample)).toBe(byteLen(sample));
    }
  });

  it("derives frozen control/worker tool sets via createToolPolicyRegistryView", () => {
    const view = createToolPolicyRegistryView([
      {
        id: "dispatch_worker",
        label: "派发",
        progressPhrase: "派发",
        risk: "control",
        controlPlaneGroup: "control",
      },
      {
        id: "memory_search",
        label: "检索",
        progressPhrase: "检索",
        risk: "read",
        controlPlaneGroup: "shared",
        capabilityPack: "topic_memory",
      },
      {
        id: "ask",
        label: "提问",
        progressPhrase: "提问",
        risk: "control",
        workerBuiltIn: true,
        maxCallerDepth: 1,
      },
    ]);
    expect([...view.secretaryControlToolIds]).toEqual(["dispatch_worker"]);
    expect([...view.secretaryToolIds]).toEqual(["dispatch_worker", "memory_search"]);
    expect([...view.workerToolIds]).toEqual(["memory_search", "ask"]);
    expect(view.isAllowedAtDepth("ask", 1)).toBe(true);
    expect(view.isAllowedAtDepth("ask", 2)).toBe(false);
  });
});

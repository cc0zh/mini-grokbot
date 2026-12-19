import type { Message } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { measurePair } from "./context-footprint.js";
import {
  checkSegmentSize,
  fitsFinalRequest,
  overSoftLineOnlyByTail,
  prefixConflict,
  type SegmentHistory,
  segmentPrefixDigest,
} from "./segment-checks.js";

it("explores strict net gain with a ledger reserve, the 80% boundary and newly appended tail", () => {
  const size = [0, 1, 20, 77, 78, 79, 80, 81, 99, 100, 101, 200];
  for (const currentTokens of size)
    for (const prefixTokens of size)
      for (const tail of [0, 1, 2, 10, 22, 99])
        for (const ledgerGrowth of [0, 1, 2, 20]) {
          const afterTokens = prefixTokens + tail;
          const input = { softLine: 101, afterTokens, currentTokens, prefixTokens, ledgerGrowth };
          const capped = afterTokens + ledgerGrowth <= 80;
          const smaller = afterTokens + ledgerGrowth < currentTokens;
          const onlyTail = tail > 0 && prefixTokens + ledgerGrowth <= 80 && smaller;
          expect(overSoftLineOnlyByTail(input)).toBe(onlyTail);
          expect(checkSegmentSize(input)).toBe(
            !smaller ? "not_smaller" : capped || onlyTail ? "fits" : "over_soft_line",
          );
        }
});

it("admits append-only growth, rejects ABA epochs, truncations, edits and changed handoff boundaries", () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    author: "user" as const,
    id: String(i),
    senderKind: "user" as const,
    text: String(i),
    createdAt: "2026-12-19T00:00:00.000Z",
  }));
  const history: SegmentHistory = {
    messages: rows,
    receipts: [],
    handoffSummary: null,
    boundaryMsgId: null,
  };
  for (let n = 1; n <= rows.length; n++) {
    const fence = { runEpoch: 5, coveredCount: n, prefixDigest: segmentPrefixDigest(history, n) };
    for (const epoch of [4, 5, 6]) {
      for (let len = 0; len <= rows.length; len++) {
        for (let edit = -1; edit <= rows.length; edit++) {
          const messages = rows
            .slice(0, len)
            .map((row, i) => (i === edit ? { ...row, text: "updated" } : row));
          const valid = epoch === 5 && len >= n && (edit < 0 || edit >= n);
          expect(prefixConflict(fence, epoch, { ...history, messages }) === null).toBe(valid);
        }
      }
    }
    for (const patch of [{ boundaryMsgId: "new" }, { handoffSummary: "changed" }])
      expect(prefixConflict(fence, 5, { ...history, ...patch })).toBe("prefix_changed");
  }
});

it("rejects a locally shorter but larger serialized replacement or one token over the final request limit", () => {
  const message = (content: string): Message => ({ role: "user", content, timestamp: 0 });
  const pair = measurePair([message("中".repeat(100))], [message("x".repeat(320))]);
  expect(pair.after.inputTokens).toBeLessThan(pair.before.inputTokens);
  expect(pair.after.serializedBytes).toBeGreaterThan(pair.before.serializedBytes);
  expect(fitsFinalRequest(pair, 1000)).toBe(false);
  const fits = measurePair([message("中".repeat(100))], [message("x".repeat(240))]);
  expect(fitsFinalRequest(fits, fits.after.inputTokens - 1)).toBe(false);
  expect(fitsFinalRequest(fits, fits.after.inputTokens)).toBe(true);
});

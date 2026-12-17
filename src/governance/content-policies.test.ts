import { describe, expect, it } from "vitest";
import {
  CompactionPolicy,
  clampBrief,
  ReceiptSynthesisPolicy,
  RewindPolicy,
  sanitizePlainText,
} from "./content-policies.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("governance/content-policies invariants", () => {
  it("resolves exact RewindPolicy matrix across files_only, files_and_context, and full modes", () => {
    const filesOnly = RewindPolicy.resolvePlan("files_only");
    expect(filesOnly).toEqual({
      mode: "files_only",
      restoreFiles: true,
      cutContext: false,
      resetWorkerState: false,
      dismissReview: false,
      bounceTaskMeta: false,
      appendRewindNotice: true,
      clearHandoffPastCut: false,
    });

    for (const mode of ["files_and_context", "full"] as const) {
      expect(RewindPolicy.resolvePlan(mode)).toEqual({
        mode,
        restoreFiles: true,
        cutContext: true,
        resetWorkerState: true,
        dismissReview: true,
        bounceTaskMeta: true,
        appendRewindNotice: true,
        clearHandoffPastCut: true,
      });
    }
  });

  it("enforces CompactionPolicy 120K roll threshold, 20K tail cut on user boundaries, and native toolResult pairing", () => {
    expect(CompactionPolicy.DEFAULT_SESSION_ROLL_TOKENS).toBe(120_000);
    expect(CompactionPolicy.DEFAULT_KEEP_RECENT_TOKENS).toBe(20_000);

    expect(CompactionPolicy.resolveEffectiveRollThreshold({ contextWindow: 64_000 })).toBe(51_200);
    expect(
      CompactionPolicy.resolveEffectiveRollThreshold({
        contextWindow: 200_000,
      }),
    ).toBe(120_000);
    expect(
      CompactionPolicy.resolveEffectiveRollThreshold({
        configuredThreshold: 80_000,
        contextWindow: 200_000,
      }),
    ).toBe(80_000);

    expect(CompactionPolicy.shouldRollHandoff({ estimatedTokens: 119_999 })).toBe(false);
    expect(CompactionPolicy.shouldRollHandoff({ estimatedTokens: 120_000 })).toBe(true);
    expect(
      CompactionPolicy.shouldRollHandoff({
        estimatedTokens: 100,
        contextOverflow: true,
      }),
    ).toBe(true);

    // Randomized handoff cut index must always cut on a user message boundary (or 0/total)
    const rng = makeRng(0xc09ac701);
    for (let trial = 0; trial < 32; trial += 1) {
      const turnCount = 3 + Math.floor(rng() * 8);
      const messages: Array<{ author: "user" | "assistant" }> = [];
      const tokens: number[] = [];
      for (let t = 0; t < turnCount; t += 1) {
        messages.push({ author: "user" });
        tokens.push(2_000 + Math.floor(rng() * 6_000));
        messages.push({ author: "assistant" });
        tokens.push(2_000 + Math.floor(rng() * 8_000));
      }
      const cut = CompactionPolicy.selectHandoffCutIndex({
        messages,
        tokensPerMessage: tokens,
        keepRecentTokens: 20_000,
      });
      expect(cut).toBeGreaterThanOrEqual(0);
      expect(cut).toBeLessThan(messages.length);
      expect(messages[cut]?.author).toBe("user");
    }

    // Native message tail cut must never start on a bare toolResult message
    const nativeMsgs = [
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult" },
      { role: "toolResult" },
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult" },
    ];
    const nativeCosts = [8000, 8000, 8000, 8000, 4000, 4000, 4000];
    const tailStart = CompactionPolicy.selectNativeMessageTailStart(
      nativeMsgs,
      nativeCosts,
      15_000,
    );
    expect(tailStart).toBe(4);
    expect(nativeMsgs[tailStart]?.role).not.toBe("toolResult");

    // Chunk-aligned eviction (multiples of 8 when < totalMessages)
    const chunkCosts = Array.from({ length: 24 }, () => 1000);
    const aligned = CompactionPolicy.selectChunkAlignedHistoryStart(chunkCosts, 10_000, 8);
    expect(aligned % 8).toBe(0);
    expect(aligned).toBe(16);
  });

  it("sanitizes plain text, strips HTML/code fences, clamps briefs, and synthesizes receipts", () => {
    const dirty = "### 结论\n```ts\nconst x = 1;\n```\n<script>alert(1)</script>完成 **修复**";
    const clean = sanitizePlainText(dirty, 120);
    expect(clean).not.toContain("<script>");
    expect(clean).not.toContain("```");
    expect(clean).toContain("结论");
    expect(clean).toContain("完成 修复");

    expect(clampBrief("好的，请帮我重构登录状态机并跑通测试。后续说明", 20)).toBe(
      "重构登录状态机并跑通测试",
    );

    const waiting = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
      topicTitle: "认证重构",
      status: "completed",
      finalTurnText: "",
      lastAnyTurnText: "",
      errorMessage: null,
      evidence: {
        changedFiles: ["README.md"],
        fileMutations: [],
        scriptRuns: [],
        verificationNotes: [],
        currentTreeSha256: null,
        dispatchedWorkers: [],
        askRequest: {
          question: "使用哪种会话存储？",
          options: ["SQLite", "Memory"],
          receiptIds: [],
          mustAskHuman: true,
        },
      },
    });
    expect(waiting.escalated).toBe(true);
    expect(waiting.receipt.status).toBe("waiting_user");
    expect(waiting.decisionOptions).toEqual(["SQLite", "Memory"]);

    const truncated = ReceiptSynthesisPolicy.synthesizeWorkerReceipt({
      topicTitle: "认证重构",
      status: "truncated",
      finalTurnText: "已完成前半部分",
      lastAnyTurnText: "",
      errorMessage: "llm_turn_budget_exceeded",
      evidence: {
        changedFiles: ["src/auth.ts"],
        fileMutations: [{ seq: 1, path: "src/auth.ts" }],
        scriptRuns: [],
        verificationNotes: [],
        currentTreeSha256: null,
        dispatchedWorkers: [],
        askRequest: null,
      },
    });
    expect(truncated.receipt.status).toBe("error");
    expect(truncated.receipt.blocker).toBe("llm_turn_budget_exceeded");

    expect(() =>
      ReceiptSynthesisPolicy.finalizeControlReply({
        status: "completed",
        finalTurnText: "",
        lastAnyTurnText: "",
        errorMessage: null,
        dispatchedWorkers: [],
      }),
    ).toThrow(/empty_model_response/);
  });
});

import { describe, expect, it } from "vitest";
import { attentionItemSchema } from "./attention-protocol.js";
import { httpEndpoints } from "./http.js";
import { workerReceiptSchema } from "./session-protocol.js";
import { estimateTextTokens } from "./text-tokens.js";
import { normalizeWorkspaceRelPath } from "./workspace-path.js";

const utf8Encoder = new TextEncoder();
const byteLen = (s: string): number => utf8Encoder.encode(s).length;

describe("shared wire protocol invariants", () => {
  it("normalizes safe workspace relative paths and blocks traversal, absolute, drive, NUL, .desk, and .traces", () => {
    expect(normalizeWorkspaceRelPath("./src/state/db.ts")).toEqual({
      ok: true,
      relPath: "src/state/db.ts",
    });
    expect(normalizeWorkspaceRelPath("src\\runtime\\tools.ts/")).toEqual({
      ok: true,
      relPath: "src/runtime/tools.ts",
    });
    expect(normalizeWorkspaceRelPath("../outside.ts")).toEqual({
      ok: false,
      code: "invalid_path",
    });
    expect(normalizeWorkspaceRelPath("src/../../secret.ts")).toEqual({
      ok: false,
      code: "invalid_path",
    });
    expect(normalizeWorkspaceRelPath("/etc/passwd")).toEqual({
      ok: false,
      code: "invalid_path",
    });
    expect(normalizeWorkspaceRelPath("C:/Windows/win.ini")).toEqual({
      ok: false,
      code: "invalid_path",
    });
    expect(normalizeWorkspaceRelPath("src/bad\0file.ts")).toEqual({
      ok: false,
      code: "invalid_path",
    });
    expect(normalizeWorkspaceRelPath(".desk/memory/RULES.md")).toEqual({
      ok: false,
      code: "desk_meta_forbidden",
    });
    expect(normalizeWorkspaceRelPath("logs/turn.traces/01.json")).toEqual({
      ok: false,
      code: "desk_meta_forbidden",
    });
  });

  it("estimates text tokens monotonically across scripts", () => {
    const samples = [
      "",
      "ASCII",
      "ASCII and a little more",
      "const x = 42; // 中文注释增加长度",
      "文🌐\u0301".repeat(10),
    ];
    let previous = 0;
    for (const text of samples) {
      const tokens = estimateTextTokens(text);
      expect(Number.isInteger(tokens)).toBe(true);
      expect(tokens).toBeGreaterThanOrEqual(previous);
      expect(tokens).toBeLessThanOrEqual(byteLen(text));
      previous = tokens;
    }
    expect(estimateTextTokens("x".repeat(10_000))).toBeGreaterThan(0);
  });

  it("enforces strict z.strictObject rejection on unknown keys in attentionItemSchema", () => {
    const valid = {
      id: "att-1",
      type: "NEED_DECISION",
      status: "open",
      topicId: "topic-1",
      workerSessionId: "worker-1",
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
      resolvedAt: null,
      payload: {
        question: "Pick one?",
        options: ["A", "B"],
      },
    };
    expect(attentionItemSchema.safeParse(valid).success).toBe(true);
    expect(
      attentionItemSchema.safeParse({
        ...valid,
        extraRootKey: true,
      }).success,
    ).toBe(false);
    expect(
      attentionItemSchema.safeParse({
        ...valid,
        payload: { ...valid.payload, unexpectedField: "nope" },
      }).success,
    ).toBe(false);
  });

  it("enforces strict workerReceiptSchema boundaries and legacy stages rejection", () => {
    expect(() =>
      workerReceiptSchema.parse({
        status: "done",
        summary: "ok",
        raw_tool_output: "secret",
      }),
    ).toThrow();
    expect(() =>
      workerReceiptSchema.parse({
        status: "done",
        summary: "<b>injected</b>",
      }),
    ).toThrow();
    expect(() =>
      workerReceiptSchema.parse({
        status: "done",
        summary: "字".repeat(1201),
      }),
    ).toThrow();
    expect(
      workerReceiptSchema.parse({
        status: "done",
        summary: "已完成主题调研并汇报结构化结论。",
      }).status,
    ).toBe("done");

    expect(
      httpEndpoints.createTopic.request.body.safeParse({ title: "旧阶段字段拒绝验证", stages: [] })
        .success,
    ).toBe(false);
    const zeroCfg = httpEndpoints.createTopic.request.body.parse({ title: "零配置项目" });
    expect("stages" in zeroCfg).toBe(false);
  });
});

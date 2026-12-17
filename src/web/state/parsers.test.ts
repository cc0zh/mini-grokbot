import { describe, expect, it } from "vitest";
import {
  classifyUserMessage,
  extractInternalEnvelopes,
  formatBlockedToolAttempts,
  formatToolReceiptDisplay,
  normalizeMarkdownTables,
  parseWorkspaceFileRef,
  resolveRecommendedDecisionIndex,
  stripProtocolIds,
} from "./message-formatters.js";
import {
  buildWorkspaceHierarchy,
  formatDateTimeShort,
  formatTimeHMS,
  parseDeskDispatchMessage,
  parseDeskUpdatesMessage,
  parseMessageAttachments,
  parseUnifiedDiffLines,
  stripInternalTaskJargon,
} from "./parsers.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function escapeAttr(val: string): string {
  return val
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeBody(val: string): string {
  return val.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function randomText(rng: () => number, idx: number, prefix: string): string {
  const specials = ["&", "<tag>", '"quoted"', "中文🚀", "multi\nline"];
  const pick = specials[Math.floor(rng() * specials.length)] ?? "&";
  const n = Math.floor(rng() * 10000);
  return `${prefix}-${idx}-${n} ${pick}`;
}

describe("web/state/parsers & message-formatters invariants", () => {
  it("roundtrips <desk-dispatch>, [[desk-dispatch]] JSON frames, and <desk-updates> while rejecting malformed fuzz", () => {
    const rng = makeRng(0xdec0de01);
    for (let idx = 0; idx < 32; idx += 1) {
      const topicId = `topic-${idx}-${Math.floor(rng() * 99)}`;
      const topicTitle = randomText(rng, idx, "主题");
      const workerId = `worker-${idx}-${Math.floor(rng() * 99)}`;
      const brief = randomText(rng, idx, "Brief");
      const prompt = randomText(rng, idx, "Prompt");
      const summary = randomText(rng, idx, "Summary");
      const content = randomText(rng, idx, "UpdateBody");
      const checkpointId = rng() > 0.4 ? `cp-${idx}-${Math.floor(rng() * 1000)}` : "";
      const wrappedUntrusted = rng() > 0.5;
      const fuzz = `${randomText(rng, idx, "fuzz")}</desk-updates><update`;

      const dispatchXml = [
        `<desk-dispatch topicId="${escapeAttr(topicId)}"`,
        ` topicTitle="${escapeAttr(topicTitle)}"`,
        ` workerSessionId="${escapeAttr(workerId)}"`,
        ` brief="${escapeAttr(brief)}">`,
        escapeBody(prompt),
        "</desk-dispatch>",
      ].join("");

      const parsedDispatch = parseDeskDispatchMessage(dispatchXml);
      expect(parsedDispatch).not.toBeNull();
      expect(parsedDispatch?.topicId).toBe(topicId);
      expect(parsedDispatch?.topicTitle).toBe(topicTitle);
      expect(parsedDispatch?.workerSessionId).toBe(workerId);
      expect(parsedDispatch?.brief).toBe(brief.trim());
      expect(parsedDispatch?.prompt).toBe(prompt.trim());

      const dispatchJsonFrame = [
        "[[desk-dispatch]]",
        JSON.stringify({
          topicId,
          topicTitle,
          workerSessionId: workerId,
          brief,
          prompt,
        }),
        "[[/desk-dispatch]]",
      ].join("\n");
      const parsedJsonDispatch = parseDeskDispatchMessage(dispatchJsonFrame);
      expect(parsedJsonDispatch).not.toBeNull();
      expect(parsedJsonDispatch?.topicId).toBe(topicId);
      expect(parsedJsonDispatch?.topicTitle).toBe(topicTitle);
      expect(parsedJsonDispatch?.workerSessionId).toBe(workerId);
      expect(parsedJsonDispatch?.brief).toBe(brief.trim());
      expect(parsedJsonDispatch?.prompt).toBe(prompt.trim());
      expect(
        parseDeskDispatchMessage("[[desk-dispatch]]\n{not-json\n[[/desk-dispatch]]"),
      ).toBeNull();

      const bodyInner = wrappedUntrusted
        ? `<untrusted-content>${escapeBody(content)}</untrusted-content>`
        : escapeBody(content);
      const cpAttr = checkpointId ? ` checkpointId="${escapeAttr(checkpointId)}"` : "";
      const updatesXml = [
        `<desk-updates count="1" summary="${escapeAttr(summary)}">`,
        `<update kind="worker_done" topicId="${escapeAttr(topicId)}"`,
        ` topicTitle="${escapeAttr(topicTitle)}"`,
        ` workerSessionId="${escapeAttr(workerId)}"${cpAttr}>`,
        bodyInner,
        "</update></desk-updates>",
      ].join("");

      const parsedUpdates = parseDeskUpdatesMessage(updatesXml);
      expect(parsedUpdates).not.toBeNull();
      expect(parsedUpdates?.count).toBe(1);
      expect(parsedUpdates?.summary).toBe(summary);
      expect(parsedUpdates?.items).toHaveLength(1);
      expect(parsedUpdates?.items[0]?.workerSessionId).toBe(workerId);
      expect(parsedUpdates?.items[0]?.content).toBe(content.trim());
      expect(parsedUpdates?.items[0]?.checkpointId).toBe(checkpointId || undefined);

      expect(parseDeskDispatchMessage(fuzz)).toBeNull();
      expect(parseDeskUpdatesMessage(fuzz)).toBeNull();
    }
  });

  it("parses unified diffs, workspace trees, timestamps, attachments, and safe workspace file refs", () => {
    const diffLines = parseUnifiedDiffLines(
      "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -10,3 +10,4 @@\n         const a = 1;\n-        const b = 2;\n+            const b = 3;\n+        const c = 4;",
    );
    expect(diffLines.filter((l) => l.kind === "add")).toHaveLength(2);
    expect(diffLines.filter((l) => l.kind === "del")).toHaveLength(1);
    expect(diffLines[3]?.text).toBe("const a = 1;");
    expect(diffLines[5]?.text).toBe("    const b = 3;");

    const tree = buildWorkspaceHierarchy([
      { path: "src", name: "src", kind: "dir", size: 0, mtimeMs: 1, ext: "" },
      {
        path: "src/app.ts",
        name: "app.ts",
        kind: "file",
        size: 42,
        mtimeMs: 1,
        ext: ".ts",
      },
    ]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]?.children?.[0]?.path).toBe("src/app.ts");

    const iso = "2026-06-15T09:15:00.000Z";
    expect(formatTimeHMS(iso)).toMatch(/^\d{2}:\d{2}$/);
    expect(formatDateTimeShort(iso)).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);

    expect(parseWorkspaceFileRef("../secret.ts")).toBeNull();
    expect(parseWorkspaceFileRef("src/../../secret.ts")).toBeNull();
    expect(parseWorkspaceFileRef("/etc/passwd")).toBeNull();
    expect(parseWorkspaceFileRef("https://example.com/a.ts")).toBeNull();
    expect(parseWorkspaceFileRef(".desk/memory/RULES.md")).toBeNull();
    expect(parseWorkspaceFileRef("./src/../notes/plan.md#L10-20")).toEqual({
      path: "notes/plan.md",
      startLine: 10,
      endLine: 20,
    });

    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const parsedAtt = parseMessageAttachments(
      `请看截图 [attachment: ${shaA}] [attachment: ${shaB}]`,
    );
    expect(parsedAtt.cleanText).toBe("请看截图");
    expect(parsedAtt.attachments).toEqual([shaA, shaB]);
  });

  it("cleans envelopes, protocol IDs, blocked tool codes, tool receipts, decisions, and GFM tables idempotently", () => {
    const envParsed = extractInternalEnvelopes(
      '<inherited-file-reads><file path="src/a.ts">body</file></inherited-file-reads>正文',
    );
    expect(envParsed.mainText).toBe("正文");
    expect(envParsed.envelopes).toHaveLength(1);
    expect(envParsed.envelopes[0]?.label).toContain("1 个文件");

    const iso = "2026-12-15T00:00:00.000Z";
    const userDecision = classifyUserMessage({
      id: "ud-1",
      author: "user",
      senderKind: "secretary",
      text: "【用户拍板决定】采用方案 A",
      createdAt: iso,
    });
    expect(userDecision.kind).toBe("user_decision");
    expect(userDecision.text).toBe("采用方案 A");

    const sysNotice = classifyUserMessage({
      id: "sn-1",
      author: "user",
      senderKind: "secretary",
      text: "[系统实证收口提示] 你已修改可执行源码（src/app.ts），请运行 run_project_script。",
      createdAt: iso,
    });
    expect(sysNotice.kind).toBe("system_notice");
    expect(sysNotice.text.includes("run_project_script")).toBe(false);

    const sha = "c".repeat(64);
    const classifiedWithAtt = classifyUserMessage({
      id: "m-att",
      author: "user",
      senderKind: "user",
      text: `检查边距\n[attachment: ${sha}]`,
      createdAt: iso,
    });
    expect(classifiedWithAtt.text).toBe("检查边距");
    expect(classifiedWithAtt.attachments).toEqual([sha]);

    const blocked = formatBlockedToolAttempts([
      { toolName: "web_search", code: "secretary_tool_forbidden" },
      { toolName: "todo_write", code: "coworker_only_tool_forbidden" },
      { toolName: "ask", code: "duplicate_mutation_blocked" },
      { toolName: "write_project_file", code: "mutation_budget_exceeded" },
    ]);
    expect(blocked.text.includes("secretary_tool_forbidden")).toBe(false);
    expect(blocked.text.includes("duplicate_mutation_blocked")).toBe(false);
    expect(blocked.text).toContain("常驻秘书不可直接执行项目工具");
    expect(blocked.text).toContain("仅限驻场同事调用");
    expect(blocked.text).toContain("同一回合重复变更已拦截");
    expect(blocked.text).toContain("超出单轮受托变更次数上限");

    const skillDisp = formatToolReceiptDisplay({
      toolName: "activate_skill",
      argsSummary: '{"name":"formal-ask-relay"}',
      argsJson: '{"name":"formal-ask-relay","resourcePath":"SKILL.md"}',
      targetPath: "",
    });
    expect(skillDisp.label).toBe("加载技能指令");
    expect(skillDisp.summary.startsWith("{")).toBe(false);
    expect(skillDisp.summary).toContain("formal-ask-relay");

    const fetchDisp = formatToolReceiptDisplay({
      toolName: "web_fetch",
      argsSummary: "",
      argsJson: '{"url":"https://example.com/docs/api"}',
      targetPath: "",
    });
    expect(fetchDisp.label).toBe("读取网页");
    expect(fetchDisp.summary).toBe("example.com/docs/api");

    expect(resolveRecommendedDecisionIndex(["方案 A", "方案 B"])).toBe(-1);
    expect(resolveRecommendedDecisionIndex(["方案 A", "方案 B（推荐）"])).toBe(1);
    expect(resolveRecommendedDecisionIndex(["方案 A", "方案 B"], "方案 B")).toBe(1);
    expect(
      resolveRecommendedDecisionIndex(["方案 A", "方案 A（增量迁移）"], "方案 A（增量迁移）"),
    ).toBe(1);

    const rawMd = [
      "对比结论 [TaskID: t_99]",
      "| 字段 | 类型 |",
      "| --- | --- |",
      '| status | `"running" | "failed"` |',
      "",
      "```ts",
      'type Raw = "x" | "y";',
      "| not | table |",
      "```",
    ].join("\n");
    const cleaned = normalizeMarkdownTables(stripProtocolIds(stripInternalTaskJargon(rawMd)));
    expect(cleaned).toContain("对比结论\n\n| 字段 | 类型 |");
    expect(cleaned).toContain('| status | `"running" \\| "failed"` |');
    expect(cleaned).toContain('type Raw = "x" | "y";\n| not | table |');
    expect(normalizeMarkdownTables(cleaned)).toBe(cleaned);
  });
});

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import {
  extractLastUserDecoded,
  modelTransport,
  sseText,
  sseToolCall,
} from "../http/openai-stream-fixture.js";
import { createTurnService } from "../http/turn-service-fixture.js";

it("keeps review, bounce notes and rewind history on one task across a real redispatch", async ({
  onTestFinished,
}) => {
  const workspacePath = mkdtempSync(join(tmpdir(), "mgb-review-"));
  onTestFinished(() => rmSync(workspacePath, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(workspacePath, "doc.md"), "# Draft v0\n");
  const draft = "# Draft v1\n初版方案\n";
  const final = "# Draft v2\n已补齐压测指标 P99 < 15ms\n";
  const prompts: string[] = [];
  let topicId = "",
    secondTopic = "";
  const fx = createTurnService(
    modelTransport(({ secretary, messages, results }) => {
      const text = extractLastUserDecoded(messages);
      if (secretary) {
        if (results.length || text.includes("<desk-updates")) return sseText("收到。");
        const first = text.includes("<request>起草方案");
        return sseToolCall("dispatch_worker", {
          topicId: first ? topicId : secondTopic,
          brief: first ? "起草方案" : "口头调研",
          prompt: first ? "更新 doc.md 产出第一版方案" : "整理项目B要点",
        });
      }
      if (text.includes("整理项目B要点")) return sseText("已完成口头调研。");
      const revision = text.includes("缺少压测指标");
      if (results.length)
        return sseText(
          revision ? "已按打回意见补齐压测指标并产出 v2。" : "已完成初版方案 doc.md。",
        );
      prompts.push(text);
      return sseToolCall("write_project_file", {
        path: "doc.md",
        content: revision ? final : draft,
      });
    }),
  );
  onTestFinished(fx.close);
  topicId = (
    await fx.createTopic({
      title: "核心方案项目",
      workspacePath,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
      autoDispatch: true,
    })
  ).id;
  secondTopic = (await fx.createTopic({ title: "项目B调研", autoDispatch: true })).id;
  const board = (id = topicId) => fx.projectView(id, "stage-loop");
  async function review(id: string, previous?: string) {
    await fx.wait(
      () =>
        !fx.store.getActiveRunId("secretary") &&
        fx.store
          .listAttentionItems({ topicId: id, status: "open" })
          .some((a) => a.type === "READY_FOR_REVIEW" && a.id !== previous),
    );
    const view = await board(id);
    expect(view.counts.pendingReview).toBe(1);
    const item = view.items[0];
    if (!item?.pendingReviewAttentionId) throw new Error(JSON.stringify(view));
    expect(item.reviewState).toBe("pending_review");
    return { item, attentionId: item.pendingReviewAttentionId };
  }
  await fx.sendAndWait("secretary", "起草方案并提交审核");
  const initial = await review(topicId);
  expect(initial.item.bounceCount).toBe(0);
  expect(readFileSync(join(workspacePath, "doc.md"), "utf8")).toBe(draft);
  const firstHistory = await fx.projectView(topicId, "explain", { path: "doc.md" });
  expect(firstHistory.history.map((h) => h.originText)).toEqual(["起草方案并提交审核"]);
  await fx.perform("resolve_attention", {
    attentionId: initial.attentionId,
    decision: "reject",
    note: "缺少压测指标",
  });
  const revised = await review(topicId, initial.attentionId);
  expect(revised.item.taskId).toBe(initial.item.taskId);
  expect(revised.item.bounceCount).toBe(1);
  expect(
    revised.item.nodes
      .flatMap((n) => n.notes.map((x) => x.note))
      .some((n) => n.includes("缺少压测指标")),
  ).toBe(true);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("【用户打回重做】缺少压测指标");
  expect(readFileSync(join(workspacePath, "doc.md"), "utf8")).toBe(final);
  await fx.perform("resolve_attention", { attentionId: revised.attentionId, decision: "resolve" });
  const approved = await board();
  expect(approved.counts.pendingReview).toBe(0);
  expect(approved.items[0]).toMatchObject({
    reviewState: "approved",
    pendingReviewAttentionId: null,
  });
  const cps = revised.item.checkpoints;
  expect(cps.map((cp) => cp.decisionNotes)).toEqual([
    "已完成初版方案 doc.md。",
    "已按打回意见补齐压测指标并产出 v2。",
  ]);
  const explained = await fx.projectView(topicId, "explain", { path: "doc.md" });
  expect(explained.history).toHaveLength(2);
  expect(explained.history.map((h) => h.checkpointId).sort()).toEqual(cps.map((c) => c.id).sort());
  expect(explained.history[0]?.originText).toContain("缺少压测指标");
  const checkpointId = cps[0]?.id ?? "";
  const preview = await fx.perform("rewind_checkpoint", { checkpointId, dryRun: true });
  if (!("dryRun" in preview)) throw new Error("Expected a preview");
  expect(preview.fileChanges.map((f) => f.path)).toContain("doc.md");
  expect(preview.excludedMessageCount).toBeGreaterThan(0);
  expect(preview.agentMemoriesToRevert).toEqual([]);
  expect(readFileSync(join(workspacePath, "doc.md"), "utf8")).toBe(final);
  const rewind = await fx.perform("rewind_checkpoint", {
    checkpointId,
    mode: "files_and_context",
    note: "回退对照初版",
  });
  if ("dryRun" in rewind) throw new Error("Expected a rewind");
  expect(rewind.excludedMessageCount).toBeGreaterThan(0);
  expect(rewind.revertedMemoryIds).toEqual([]);
  expect((await board()).items[0]?.bounceCount).toBe(2);
  expect(readFileSync(join(workspacePath, "doc.md"), "utf8")).toBe(draft);
  await fx.perform("rewind_checkpoint", {
    checkpointId: rewind.backupCheckpoint.id,
    mode: "files_and_context",
    note: "撤销误回退",
  });
  expect(readFileSync(join(workspacePath, "doc.md"), "utf8")).toBe(final);
  expect(fx.store.tasks.get(initial.item.taskId)?.rewoundMessageGroups).toEqual([]);

  await fx.sendAndWait("secretary", "口头调研项目B");
  const {
    item: { taskId },
  } = await review(secondTopic);
  const global = await board("__all__");
  expect(global.projectId).toBe("__all__");
  expect(global.items.find((i) => i.topicId === topicId)?.checkpoints.slice(0, 2)).toEqual(cps);
  expect(global.items.find((i) => i.topicId === secondTopic)).toMatchObject({
    topicTitle: "项目B调研",
    checkpoints: [],
  });
  expect(
    (
      await fx.action({
        action: "update_task_meta",
        taskId,
        stage: "不存在的超长句子阶段名称：超出十六字限制",
      })
    ).status,
  ).toBe(400);
  await fx.perform("update_task_meta", { taskId, stage: "动态阶段" });
  const dynamic = await board(secondTopic);
  expect(dynamic.stages).toContain("动态阶段");
  expect(dynamic.stageCounts.动态阶段).toBe(1);
});

it("provisions a managed workspace, records the Markdown conclusion and omits empty checkpoints", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "mgb-managed-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const fx = createTurnService(
    modelTransport(({ secretary, user, results }) => {
      if (secretary || user.includes("仅口头")) return sseText("口头对比完成。");
      if (!results.length)
        return sseToolCall("write_project_file", {
          path: "notes/xhs.md",
          content: "# 小红书分析\n首行钩子对比。\n",
        });
      return sseText(
        "| 维度 | 结论 |\n|---|---|\n| 选题 | 痛点前置 |\n\n**核心结论**：已完成选题分析。",
      );
    }),
    { env: { DESK_WORKSPACES_DIR: join(root, "managed") } },
  );
  onTestFinished(fx.close);
  const topic = await fx.createTopic({ title: "小红书调研", capabilityPackIds: ["project_fs"] });
  expect(statSync(topic.workspacePath ?? "").isDirectory()).toBe(true);
  const worker = await fx.createWorker({ topicId: topic.id, name: "小红书同事" });
  await fx.sendAndWait(worker.id, "写分析笔记");
  await fx.sendAndWait(worker.id, "请仅口头对比两套策略");
  const { checkpoints } = await fx.projectView(topic.id, "checkpoints");
  expect(checkpoints).toHaveLength(1);
  expect(checkpoints[0]?.intentSummary).not.toContain("|---|");
  expect(checkpoints[0]?.intentSummary).toContain("核心结论");
});

it("surfaces an unbound workspace as one decision without publishing a completion", async ({
  onTestFinished,
}) => {
  const fx = createTurnService(
    modelTransport(({ secretary, results }) => {
      if (secretary || results.length) return sseText("目录缺失，等待重新绑定。");
      return sseToolCall("ask", {
        question: "工作目录不存在，请重新绑定有效目录",
        must_ask_human: true,
      });
    }),
  );
  onTestFinished(fx.close);
  const { id: topicId } = await fx.createTopic({
    title: "目录失效项目",
    workspacePath: null,
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
  });
  const { id } = await fx.createWorker({ topicId, name: "BrokenDirWorker" });
  await fx.sendAndWait(id, "检查目录");
  expect(fx.store.getWorkerSession(id)).toMatchObject({
    workerState: "waiting_user",
    lastReceipt: { status: "waiting_user" },
  });
  expect(fx.store.listAttentionItems({ topicId, status: "open" }).map((i) => i.type)).toEqual([
    "NEED_DECISION",
  ]);
  expect((await fx.projectView(topicId, "checkpoints")).checkpoints).toEqual([]);
  expect(fx.store.tasks.listUndeliveredCompleted()).toEqual([]);
});

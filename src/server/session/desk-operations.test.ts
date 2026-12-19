import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import {
  extractLastUserDecoded,
  modelTransport,
  sseText,
  sseToolCall,
} from "../http/openai-stream-fixture.js";
import {
  createTurnProject,
  createTurnService,
  createTurnTempDir,
} from "../http/turn-service-fixture.js";

const draft = "# Draft v1\n初版方案\n";
const final = "# Draft v2\n已补齐压测指标 P99 < 15ms\n";

async function createReviewDesk() {
  const prompts: string[] = [];
  const fx = await createTurnProject(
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
    { files: { "doc.md": "# Draft v0\n" }, topicTitle: "核心方案项目" },
  );
  const { topicId } = fx;
  let secondTopic: string;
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
  async function research() {
    secondTopic = (await fx.createTopic({ title: "项目B调研", autoDispatch: true })).id;
    await fx.sendAndWait("secretary", "口头调研项目B");
    const { item } = await review(secondTopic);
    return { secondTopic, taskId: item.taskId };
  }
  return { fx, topicId, prompts, board, review, research };
}

async function submitDraft() {
  const desk = await createReviewDesk();
  await desk.fx.sendAndWait("secretary", "起草方案并提交审核");
  const initial = await desk.review(desk.topicId);
  return { ...desk, initial };
}

async function reviseDraft() {
  const desk = await submitDraft();
  const { fx, topicId, review, initial } = desk;
  await fx.perform("resolve_attention", {
    attentionId: initial.attentionId,
    decision: "reject",
    note: "缺少压测指标",
  });
  const revised = await review(topicId, initial.attentionId);
  return { ...desk, revised };
}

async function approveRevision() {
  const desk = await reviseDraft();
  await desk.fx.perform("resolve_attention", {
    attentionId: desk.revised.attentionId,
    decision: "resolve",
  });
  return desk;
}

it.concurrent("records the initial request and draft on the first pending review", async () => {
  const { fx, topicId, initial } = await submitDraft();
  expect(initial.item.bounceCount).toBe(0);
  expect(readFileSync(join(fx.workspace, "doc.md"), "utf8")).toBe(draft);
  const firstHistory = await fx.projectView(topicId, "explain", { path: "doc.md" });
  expect(firstHistory.history.map((h) => h.originText)).toEqual(["起草方案并提交审核"]);
});

it.concurrent("redispatches the same task with the reviewer's bounce note and writes the revision", async () => {
  const { fx, initial, revised, prompts } = await reviseDraft();
  expect(revised.attentionId).not.toBe(initial.attentionId);
  expect(revised.item.taskId).toBe(initial.item.taskId);
  expect(revised.item.bounceCount).toBe(1);
  expect(
    revised.item.nodes
      .flatMap((n) => n.notes.map((x) => x.note))
      .some((n) => n.includes("缺少压测指标")),
  ).toBe(true);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("【用户打回重做】缺少压测指标");
  expect(readFileSync(join(fx.workspace, "doc.md"), "utf8")).toBe(final);
});

it.concurrent("clears the pending review when the revision is approved", async () => {
  const { board, initial } = await approveRevision();
  const approved = await board();
  expect(approved.counts.pendingReview).toBe(0);
  expect(approved.items[0]).toMatchObject({
    taskId: initial.item.taskId,
    reviewState: "approved",
    pendingReviewAttentionId: null,
  });
});

it.concurrent("explains both approved file revisions using the original checkpoints and decision notes", async () => {
  const { fx, topicId, revised } = await approveRevision();
  const cps = revised.item.checkpoints;
  expect(cps.map((cp) => cp.decisionNotes)).toEqual([
    "已完成初版方案 doc.md。",
    "已按打回意见补齐压测指标并产出 v2。",
  ]);
  const explained = await fx.projectView(topicId, "explain", { path: "doc.md" });
  expect(explained.history).toHaveLength(2);
  expect(explained.history.map((h) => h.checkpointId).sort()).toEqual(cps.map((c) => c.id).sort());
  expect(explained.history[0]?.originText).toContain("缺少压测指标");
});

it.concurrent("previews a context rewind without changing the approved file or messages", async () => {
  const { fx, revised } = await approveRevision();
  const checkpointId = revised.item.checkpoints[0]?.id ?? "";
  const before = fx.store.listMessages(revised.item.taskId);
  expect(before.length).toBeGreaterThan(0);
  const preview = await fx.perform("rewind_checkpoint", { checkpointId, dryRun: true });
  if (!("dryRun" in preview)) throw new Error("Expected a preview");
  expect(preview.fileChanges.map((f) => f.path)).toContain("doc.md");
  expect(preview.excludedMessageCount).toBeGreaterThan(0);
  expect(preview.agentMemoriesToRevert).toEqual([]);
  expect(readFileSync(join(fx.workspace, "doc.md"), "utf8")).toBe(final);
  expect(fx.store.listMessages(revised.item.taskId)).toEqual(before);
});

it.concurrent("rewinds files and context to the first draft and restores both from its backup", async () => {
  const { fx, board, initial, revised } = await approveRevision();
  const checkpointId = revised.item.checkpoints[0]?.id ?? "";
  const rewind = await fx.perform("rewind_checkpoint", {
    checkpointId,
    mode: "files_and_context",
    note: "回退对照初版",
  });
  if ("dryRun" in rewind) throw new Error("Expected a rewind");
  expect(rewind.excludedMessageCount).toBeGreaterThan(0);
  expect(rewind.revertedMemoryIds).toEqual([]);
  expect(fx.store.tasks.get(initial.item.taskId)?.rewoundMessageGroups.length).toBeGreaterThan(0);
  expect((await board()).items[0]?.bounceCount).toBe(2);
  expect(readFileSync(join(fx.workspace, "doc.md"), "utf8")).toBe(draft);
  await fx.perform("rewind_checkpoint", {
    checkpointId: rewind.backupCheckpoint.id,
    mode: "files_and_context",
    note: "撤销误回退",
  });
  expect(readFileSync(join(fx.workspace, "doc.md"), "utf8")).toBe(final);
  expect(fx.store.tasks.get(initial.item.taskId)?.rewoundMessageGroups).toEqual([]);
  const global = await board("__all__");
  const restored = global.items.find((item) => item.taskId === initial.item.taskId);
  expect(restored?.checkpoints.slice(0, 2)).toEqual(revised.item.checkpoints);
});

it.concurrent("keeps project checkpoints separate from a verbal review on the global board", async () => {
  const { topicId, board, revised, research } = await approveRevision();
  const cps = revised.item.checkpoints;
  expect(cps).toHaveLength(2);
  const { secondTopic } = await research();
  const global = await board("__all__");
  expect(global.projectId).toBe("__all__");
  expect(global.items.find((i) => i.topicId === topicId)?.checkpoints.slice(0, 2)).toEqual(cps);
  expect(global.items.find((i) => i.topicId === secondTopic)).toMatchObject({
    topicTitle: "项目B调研",
    checkpoints: [],
  });
});

it.concurrent("rejects an overlong stage and counts a valid dynamic stage on the correct project", async () => {
  const { fx, board, research } = await createReviewDesk();
  const { taskId, secondTopic } = await research();
  expect(
    (
      await fx.action({
        action: "update_task_meta",
        taskId,
        stage: "不存在的超长句子阶段名称：超出十六字限制",
      })
    ).status,
  ).toBe(400);
  expect((await board(secondTopic)).stages).not.toContain(
    "不存在的超长句子阶段名称：超出十六字限制",
  );
  await fx.perform("update_task_meta", { taskId, stage: "动态阶段" });
  const dynamic = await board(secondTopic);
  expect(dynamic.stages).toContain("动态阶段");
  expect(dynamic.stageCounts.动态阶段).toBe(1);
  expect((await board()).stages).not.toContain("动态阶段");
});

async function managedProject() {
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
    { env: { DESK_WORKSPACES_DIR: join(createTurnTempDir(), "managed") } },
  );
  const topic = await fx.createTopic({ title: "小红书调研", capabilityPackIds: ["project_fs"] });
  return { fx, topic };
}

it.concurrent("provisions a managed workspace for a topic with project_fs", async () => {
  const { topic } = await managedProject();
  expect(statSync(topic.workspacePath ?? "").isDirectory()).toBe(true);
});

it.concurrent("uses the Markdown conclusion for the checkpoint summary without table separators", async () => {
  const { fx, topic } = await managedProject();
  const worker = await fx.createWorker({ topicId: topic.id, name: "小红书同事" });
  await fx.sendAndWait(worker.id, "写分析笔记");
  const { checkpoints } = await fx.projectView(topic.id, "checkpoints");
  expect(checkpoints).toHaveLength(1);
  expect(checkpoints[0]?.intentSummary).not.toContain("|---|");
  expect(checkpoints[0]?.intentSummary).toContain("核心结论");
});

it.concurrent("leaves the previous checkpoint intact after a verbal follow-up without file changes", async () => {
  const { fx, topic } = await managedProject();
  const worker = await fx.createWorker({ topicId: topic.id, name: "小红书同事" });
  await fx.sendAndWait(worker.id, "写分析笔记");
  const { checkpoints } = await fx.projectView(topic.id, "checkpoints");
  expect(checkpoints).toHaveLength(1);
  const followUp = await fx.sendAndWait(worker.id, "请仅口头对比两套策略");
  expect(followUp?.status).toBe("completed");
  expect((await fx.projectView(topic.id, "checkpoints")).checkpoints).toEqual(checkpoints);
});

it.concurrent("surfaces an unbound workspace as one decision without publishing a completion", async () => {
  const fx = createTurnService(
    modelTransport(({ secretary, results }) => {
      if (secretary || results.length) return sseText("目录缺失，等待重新绑定。");
      return sseToolCall("ask", {
        question: "工作目录不存在，请重新绑定有效目录",
        must_ask_human: true,
      });
    }),
  );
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

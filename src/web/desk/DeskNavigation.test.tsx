import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDeskFixture, seedFileTurn } from "../../server/http/desk-service-fixture.js";
import { seedArena } from "../../server/http/desk-workflow-fixture.js";
import { makeRealPng } from "../../server/infra/png-fixture.js";
import { httpEndpoints as ep } from "../../shared/http.js";
import { createDeskApi } from "../stores/desk-api.js";
import { mountDesk } from "./desk-fixture.js";

async function previewFile(name: string, content: string | Uint8Array) {
  const fx = createDeskFixture();
  const { id: topicId } = fx.seedTopic();
  writeFileSync(join(fx.workspace, name), content);
  const dom = await mountDesk(fx, { selectedTopicId: topicId, inspectorOpen: true });
  await dom.click(`workspace-file-${name}`);
  return { fx, preview: dom.getByTestId("workspace-file-preview") };
}

function memoryDesk() {
  const fx = createDeskFixture();
  const { id: topicId } = fx.seedTopic();
  const api = createDeskApi(fx.request, fx.token);
  const memories = async () =>
    (await api.get("deskListMemory", { topicId, scope: "topic", status: "all" })).items;
  const memory = async (id: string) => (await memories()).find((item) => item.id === id);
  const createRule = (summary: string, detail: string) =>
    api.memory("create", { scope: "topic", topicId, kind: "rule", summary, detail });
  async function openDrawer() {
    const dom = await mountDesk(fx, { selectedTopicId: topicId });
    await dom.click("open-memory-drawer-btn");
    expect(dom.queryByTestId("memory-drawer")).not.toBeNull();
    return dom;
  }
  return { fx, topicId, api, createRule, openDrawer, memory, memories };
}

describe("Desk navigation with the desk service", () => {
  it("uses the selected view's query and response without letting a query override the project", async () => {
    const fx = createDeskFixture();
    const api = createDeskApi(fx.request, fx.token);
    const { id: topicId } = fx.seedTopic();
    const path = "目录/a & b+#1.md";
    expect((await api.get("explain", { topicId, path })).path).toBe(path);
    const get = (query: string) =>
      fx.request(`/api/v1/desk/projects/${topicId}${query}`, {
        headers: { authorization: `Bearer ${fx.token}` },
      });
    expect(await (await get("?topicId=missing")).json()).toEqual(
      await api.get("tree", { topicId }),
    );
    for (const query of [
      "?view=constructor",
      "?view=snapshot-diff&snapshotId=%20",
      "?view=snapshot-diff&snapshotId=x&against=other",
    ]) {
      const response = await get(query);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "invalid_request" } });
    }
  });

  it("lists coworkers but hides subagents and internal workflow workers", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    fx.store.createWorkerSession({ id: "w-main", name: "主力同事", topicId });
    fx.store.createWorkerSession({
      id: "sub-1",
      name: "临时探路子代理",
      sessionKind: "subagent",
      parentThreadId: "w-main",
      topicId,
    });
    fx.store.createWorkerSession({
      id: "w-wf",
      name: "工作流节点代理",
      workflowRunId: "wf-1",
      workflowNodeId: "task",
      topicId,
    });
    const dom = await mountDesk(fx);
    expect(dom.queryByTestId("nav-worker-w-main")).not.toBeNull();
    expect(dom.queryByTestId("nav-worker-sub-1")).toBeNull();
    expect(dom.queryByTestId("nav-worker-w-wf")).toBeNull();
  });

  it("collapses and restores the sidebar using its buttons and Ctrl+\\", async () => {
    const dom = await mountDesk(createDeskFixture());
    await dom.click("collapse-sidebar-btn");
    expect(dom.queryByTestId("desk-left-sidebar")).toBeNull();
    await dom.click("expand-sidebar-btn");
    expect(dom.queryByTestId("desk-left-sidebar")).not.toBeNull();
    await dom.keyDown(dom.win, "\\", { ctrlKey: true });
    expect(dom.queryByTestId("desk-left-sidebar")).toBeNull();
    await dom.keyDown(dom.win, "\\", { ctrlKey: true });
    expect(dom.queryByTestId("desk-left-sidebar")).not.toBeNull();
  });

  it("clears the secretary's selected topic from the top bar", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const dom = await mountDesk(fx);
    await dom.click(`nav-topic-${topicId}`);
    expect(dom.queryByTestId("topbar-clear-topic-btn")).not.toBeNull();
    await dom.click("topbar-clear-topic-btn");
    expect(dom.queryByTestId("topbar-clear-topic-btn")).toBeNull();
  });

  it("creates a topic with the directory confirmed in the folder picker", async () => {
    const fx = createDeskFixture();
    const pkg = join(fx.root, "pkg-a");
    mkdirSync(pkg);
    const dom = await mountDesk(fx);
    await dom.click("new-topic-btn");
    expect(dom.queryByTestId("create-topic-dialog")).not.toBeNull();
    expect(dom.doc.activeElement?.getAttribute("data-testid")).toBe("create-topic-title-input");
    await dom.inputText("create-topic-title-input", "前端瘦身专项");
    await dom.click("open-folder-picker-btn");
    expect(dom.queryByTestId("folder-picker-modal")).not.toBeNull();
    await dom.click("folder-entry-pkg-a");
    await dom.click("folder-picker-confirm-btn");
    expect(dom.queryByTestId("folder-picker-modal")).toBeNull();
    expect(dom.getByTestId("create-topic-workspace-input").value).toBe(pkg);
    await dom.click("create-topic-submit-btn");
    expect(fx.posted(ep.createTopic.path)).toHaveLength(1);
    expect(fx.store.listTopics().find((t) => t.title === "前端瘦身专项")).toMatchObject({
      title: "前端瘦身专项",
      workspacePath: pkg,
    });
  });

  it("saves a renamed topic in settings", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const dom = await mountDesk(fx);
    await dom.click(`topic-settings-btn-${topicId}`);
    expect(dom.queryByTestId("topic-settings-dialog")).not.toBeNull();
    await dom.inputText("edit-topic-title-input", "核心重构V2");
    await dom.click("topic-settings-save-btn");
    expect(fx.store.getTopic(topicId)?.title).toBe("核心重构V2");
  });

  it("archives the topic and exposes the archived topics toggle", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const dom = await mountDesk(fx);
    await dom.click(`topic-settings-btn-${topicId}`);
    await dom.click("topic-toggle-archive-btn");
    expect(fx.store.getTopic(topicId)?.archivedAt).toBeTruthy();
    expect(dom.queryByTestId("toggle-archived-topics-btn")).not.toBeNull();
  });

  it("creates, runs, pauses and deletes the same recurring schedule", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const dom = await mountDesk(fx);
    await dom.click("open-schedules-btn");
    expect(dom.queryByTestId("schedules-dialog")).not.toBeNull();
    await dom.inputText("schedule-prompt-input", "每晚跑全量单测");
    await dom.click("schedule-create-btn");
    expect(fx.posted(ep.deskMutateSchedule.path)[0]).toMatchObject({
      action: "create",
      topicId,
      taskPrompt: "每晚跑全量单测",
    });

    const api = createDeskApi(fx.request, fx.token);
    const [schedule] = (await api.get("deskSnapshot", {})).schedules;
    if (!schedule) throw new Error("schedule was not persisted");
    expect(schedule.taskPrompt).toBe("每晚跑全量单测");
    await dom.click(`schedule-run-${schedule.id}`);
    await dom.click(`schedule-toggle-${schedule.id}`);
    expect((await api.get("deskSnapshot", {})).schedules).toMatchObject([
      { id: schedule.id, status: "paused" },
    ]);
    await dom.click(`schedule-delete-${schedule.id}`);
    expect((await api.get("deskSnapshot", {})).schedules).toEqual([]);
    expect(fx.posted(ep.deskMutateSchedule.path)).toMatchObject([
      { action: "create" },
      { action: "run", scheduleId: schedule.id },
      { action: "pause", scheduleId: schedule.id },
      { action: "delete", scheduleId: schedule.id },
    ]);
  });
});

describe("Workspace files", () => {
  it("shows the touch count and locates the turn that changed the selected file", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    const { reply, threadId } = seedFileTurn(fx, topicId);
    const dom = await mountDesk(fx);
    await dom.click(`nav-worker-${threadId}`);
    await dom.click("toggle-workspace-btn");
    expect(dom.queryByTestId("workspace-sidebar")).not.toBeNull();
    expect(dom.getByTestId("file-touch-count-src/app.ts").textContent).toContain("1");
    await dom.click("workspace-file-src/app.ts");
    expect(dom.getByTestId("workspace-file-preview").textContent).toContain(
      "export const value = 42;",
    );
    await dom.click("file-locate-turn-btn");
    expect(dom.doc.querySelector("[data-highlighted]")?.getAttribute("data-message-id")).toBe(
      reply.id,
    );
  });

  it("renders the Markdown heading from the selected file", async () => {
    const { preview } = await previewFile("README.md", "# 架构说明\n");
    expect(preview.querySelector("h1")?.textContent).toBe("架构说明");
  });

  it("renders CSV headers and data as separate rows", async () => {
    const { preview } = await previewFile("metrics.csv", "metric,value\ncoverage,100\n");
    expect(preview.querySelectorAll("tr")).toHaveLength(2);
    expect(preview.textContent).toContain("coverage");
  });

  it("fetches a cache-busted PNG and displays it from a blob URL", async () => {
    const { fx, preview } = await previewFile("diagram.png", makeRealPng(32, 32));
    expect(
      fx.requests.some(
        ({ url, status }) =>
          status === 200 &&
          url.searchParams.has("_ts") &&
          url.searchParams.get("path") === "diagram.png",
      ),
    ).toBe(true);
    expect(preview.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);
  });

  it("restricts the HTML preview iframe to the allow-scripts sandbox", async () => {
    const { preview } = await previewFile("report.html", "<!doctype html><h1>Report</h1>");
    const iframe = preview.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("srcdoc")).toContain("<h1>Report</h1>");
  });

  it("shows candidate diff statistics and verification, then clears the diff on promotion", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    seedFileTurn(fx, topicId);
    const { arena, workflows } = seedArena(fx, topicId);
    const dom = await mountDesk(fx);
    await dom.click(`nav-topic-${topicId}`);
    await dom.click("branch-diff-trigger-branch_1-src/app.ts");
    expect(dom.queryByTestId("branch-diff-view")).not.toBeNull();
    expect(dom.getByTestId("branch-diff-stats").textContent).toContain("+1");
    expect(dom.getByTestId("branch-diff-stats").textContent).toContain("-1");
    expect(dom.getByTestId("branch-diff-verify-receipt").textContent).toContain("PASS 12 tests");

    await dom.click("promote-branch-branch_1");
    expect(dom.queryByTestId("branch-diff-view")).toBeNull();

    expect(workflows.getById(arena.id)?.status).toBe("completed");
    expect(readFileSync(join(fx.workspace, "src/app.ts"), "utf8")).toBe(
      "export const value = 43;\n",
    );
  });
});

describe("Memory rules", () => {
  it("pins an experience as a topic rule", async () => {
    const { fx, topicId, api, openDrawer, memory } = memoryDesk();
    const experience = await api.memory("create", {
      kind: "experience",
      scope: "topic",
      topicId,
      summary: "Vitest 并发经验",
      detail: "保持同目录零 Mock",
    });
    const dom = await openDrawer();
    await dom.click(`drawer-pin-memory-${experience.id}`);
    expect(fx.posted(ep.deskMutateMemory.path)).toContainEqual({
      action: "update",
      memoryId: experience.id,
      pinAsRule: true,
    });

    expect((await memory(experience.id))?.kind).toBe("rule");
  });

  it("edits a rule summary without losing the detail", async () => {
    const { fx, createRule, openDrawer, memory } = memoryDesk();
    const rule = await createRule("禁止反向依赖", "下层不导入上层");
    const dom = await openDrawer();
    await dom.click(`drawer-edit-memory-${rule.id}`);
    await dom.inputText(`memory-edit-summary-${rule.id}`, "严禁反向依赖与循环环");
    await dom.click(`memory-edit-save-${rule.id}`);
    expect(fx.posted(ep.deskMutateMemory.path)).toContainEqual({
      action: "update",
      memoryId: rule.id,
      summary: "严禁反向依赖与循环环",
      detail: "下层不导入上层",
    });

    expect((await memory(rule.id))?.summary).toBe("严禁反向依赖与循环环");
  });

  it("creates a rule in the selected topic", async () => {
    const { fx, topicId, openDrawer, memories } = memoryDesk();
    const dom = await openDrawer();
    await dom.click("memory-open-create-btn");
    await dom.inputText("memory-create-summary", "保持单文件职责纯粹");
    await dom.inputText("memory-create-detail", "禁止拼凑杂货铺模块");
    await dom.click("memory-create-submit");
    expect(fx.posted(ep.deskMutateMemory.path)).toContainEqual({
      action: "create",
      scope: "topic",
      topicId,
      kind: "rule",
      summary: "保持单文件职责纯粹",
      detail: "禁止拼凑杂货铺模块",
    });
    expect(await memories()).toMatchObject([
      { kind: "rule", summary: "保持单文件职责纯粹", detail: "禁止拼凑杂货铺模块" },
    ]);
  });

  it("undoes deletion of the edited rule without replacing another rule", async () => {
    const { fx, api, createRule, openDrawer, memory, memories } = memoryDesk();
    const rule = await createRule("禁止反向依赖", "下层不导入上层");
    await api.memory("update", {
      memoryId: rule.id,
      summary: "严禁反向依赖与循环环",
      detail: "下层不导入上层",
    });
    await createRule("保持单文件职责纯粹", "禁止拼凑杂货铺模块");
    const dom = await openDrawer();
    await dom.click(`drawer-delete-memory-${rule.id}`);
    expect(dom.queryByTestId("undo-delete-memory-btn")).not.toBeNull();
    expect(await memory(rule.id)).toBeUndefined();
    await dom.click("undo-delete-memory-btn");
    expect(fx.posted(ep.deskMutateMemory.path).at(-1)).toMatchObject({
      action: "create",
      summary: "严禁反向依赖与循环环",
    });

    expect((await memories()).map((m) => m.summary)).toEqual(
      expect.arrayContaining(["严禁反向依赖与循环环", "保持单文件职责纯粹"]),
    );
  });

  it("previews the global RULES.md mirror verbatim and requests an external open", async () => {
    const { fx, api, openDrawer } = memoryDesk();
    await api.memory("create", {
      scope: "global",
      kind: "rule",
      summary: "全局规则",
      detail: "只读镜像保持同步",
    });
    const dom = await openDrawer();
    await dom.click("open-global-rules-mirror");
    const mirror = readFileSync(join(fx.globalMemoryDir, "RULES.md"), "utf8");
    expect(mirror).toContain("只读镜像保持同步");
    expect(dom.getByTestId("memory-mirror-preview-content").textContent).toBe(mirror);
    await dom.click("memory-mirror-open-external");
    expect(fx.actions).toContainEqual({
      action: "open_memory_mirror",
      scope: "global",
      file: "RULES.md",
      openExternal: true,
    });
  });
});

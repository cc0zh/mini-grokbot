import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDeskFixture, seedFileTurn } from "../../server/http/desk-service-fixture.js";
import { seedArena } from "../../server/http/desk-workflow-fixture.js";
import { makeRealPng } from "../../server/infra/png-fixture.js";
import { getMemoryStore } from "../../server/memory/memory.js";
import { getScheduleStore } from "../../server/schedule/schedule-runner.js";
import { httpEndpoints as ep } from "../../shared/http.js";
import { mountDesk } from "./desk-fixture.js";

describe("Desk navigation and inspector with the desk service", () => {
  it("manages SidebarNav collapse/Ctrl+\\/subagent filtering, DeskTopbar navigation, CreateTopic + FolderPickerModal, TopicSettings archive, and SchedulePanelDialog CRUD", async () => {
    const fx = createDeskFixture();
    const pkg = join(fx.root, "pkg-a");
    mkdirSync(pkg);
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
    // 1. Sidebar filters out subagents and workflow-internal workers
    expect(dom.queryByTestId("nav-worker-w-main")).not.toBeNull();
    expect(dom.queryByTestId("nav-worker-sub-1")).toBeNull();
    expect(dom.queryByTestId("nav-worker-w-wf")).toBeNull();

    // 2. Collapse & expand sidebar via button and Ctrl+\ keyboard shortcut
    await dom.click("collapse-sidebar-btn");
    expect(dom.queryByTestId("desk-left-sidebar")).toBeNull();
    await dom.click("expand-sidebar-btn");
    expect(dom.queryByTestId("desk-left-sidebar")).not.toBeNull();
    await dom.keyDown(dom.win, "\\", { ctrlKey: true });
    expect(dom.queryByTestId("desk-left-sidebar")).toBeNull();
    await dom.keyDown(dom.win, "\\", { ctrlKey: true });
    expect(dom.queryByTestId("desk-left-sidebar")).not.toBeNull();

    // 3. Select topic on secretary and clear via topbar-clear-topic-btn
    await dom.click(`nav-topic-${topicId}`);
    expect(dom.queryByTestId("topbar-clear-topic-btn")).not.toBeNull();
    await dom.click("topbar-clear-topic-btn");
    expect(dom.queryByTestId("topbar-clear-topic-btn")).toBeNull();

    // 4. CreateTopicDialog + FolderPickerModal directory browse & confirm
    await dom.click("new-topic-btn");
    expect(dom.queryByTestId("create-topic-dialog")).not.toBeNull();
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

    // 5. TopicSettingsDialog update & archive
    await dom.click(`topic-settings-btn-${topicId}`);
    expect(dom.queryByTestId("topic-settings-dialog")).not.toBeNull();
    await dom.inputText("edit-topic-title-input", "核心重构V2");
    await dom.click("topic-settings-save-btn");
    expect(fx.store.getTopic(topicId)?.title).toBe("核心重构V2");

    await dom.click(`topic-settings-btn-${topicId}`);
    await dom.click("topic-toggle-archive-btn");
    expect(fx.store.getTopic(topicId)?.archivedAt).toBeTruthy();
    expect(dom.queryByTestId("toggle-archived-topics-btn")).not.toBeNull();

    // 6. SchedulePanelDialog create, runNow, pause, and delete
    await dom.click("open-schedules-btn");
    expect(dom.queryByTestId("schedules-dialog")).not.toBeNull();
    await dom.inputText("schedule-prompt-input", "每晚跑全量单测");
    await dom.click("schedule-create-btn");
    expect(fx.posted(ep.deskMutateSchedule.path)[0]).toMatchObject({
      action: "create",
      taskPrompt: "每晚跑全量单测",
    });

    const schedules = getScheduleStore(fx.store);
    const [schedule] = schedules.list();
    if (!schedule) throw new Error("schedule was not persisted");
    expect(schedule.taskPrompt).toBe("每晚跑全量单测");
    await dom.click(`schedule-run-${schedule.id}`);
    await dom.click(`schedule-toggle-${schedule.id}`);
    expect(schedules.getById(schedule.id)?.status).toBe("paused");
    await dom.click(`schedule-delete-${schedule.id}`);
    expect(schedules.getById(schedule.id)).toBeNull();
    expect(fx.posted(ep.deskMutateSchedule.path)).toMatchObject([
      { action: "create" },
      { action: "run" },
      { action: "pause" },
      { action: "delete" },
    ]);
  });

  it("renders WorkspaceFilesPane private TreeView, touch counts, reverse turn locate, multi-format previews (Markdown/CSV/PNG/sandboxed HTML), branch diff & clear-on-promote, and MemoryRulesPane CRUD + undo + mirror", async () => {
    const fx = createDeskFixture();
    const { id: topicId } = fx.seedTopic();
    writeFileSync(join(fx.workspace, "README.md"), "# 架构说明\n");
    writeFileSync(join(fx.workspace, "metrics.csv"), "metric,value\ncoverage,100\n");
    writeFileSync(join(fx.workspace, "diagram.png"), makeRealPng(32, 32));
    writeFileSync(join(fx.workspace, "report.html"), "<!doctype html><h1>Report</h1>");
    const { reply } = seedFileTurn(fx, topicId);
    const { arena, workflows } = seedArena(fx, topicId);
    const memory = getMemoryStore(fx.db);
    const rule = memory.createOwner({
      scope: "topic",
      topicId,
      kind: "rule",
      summary: "禁止反向依赖",
      detail: "下层不导入上层",
    });
    const experience = memory.recordExperience({
      topicId,
      summary: "Vitest 并发经验",
      detail: "保持同目录零 Mock",
    });
    if (!rule.ok || !experience.ok) throw new Error("failed to store topic memories");
    memory.createOwner({
      scope: "global",
      kind: "rule",
      summary: "全局规则",
      detail: "只读镜像保持同步",
    });
    memory.syncGlobalMirrors(fx.globalMemoryDir);
    const dom = await mountDesk(fx);
    await dom.click("nav-worker-w-1");
    await dom.click("toggle-workspace-btn");
    expect(dom.queryByTestId("workspace-sidebar")).not.toBeNull();

    // 1. Touch count badge & reverse locate-turn button
    expect(dom.getByTestId("file-touch-count-src/app.ts").textContent).toContain("1");
    const findTreeRow = (label: string) => {
      const rows = Array.from(
        dom.getByTestId("workspace-sidebar").querySelectorAll("button.ui-tvc__row") ?? [],
      );
      const hit = rows.find((r) => (r.textContent ?? "").includes(label));
      if (!hit) throw new Error(`Missing tree row: ${label}`);
      return hit;
    };

    await dom.click(findTreeRow("app.ts"));
    expect(dom.getByTestId("workspace-file-preview").textContent).toContain(
      "export const value = 42;",
    );
    await dom.click("file-locate-turn-btn");
    expect(dom.doc.querySelector("[data-highlighted]")?.getAttribute("data-message-id")).toBe(
      reply.id,
    );

    // 2. Markdown, CSV table, cache-busted PNG, and sandboxed HTML iframe previews
    await dom.click(findTreeRow("README.md"));
    expect(dom.getByTestId("workspace-file-preview").querySelector("h1")?.textContent).toBe(
      "架构说明",
    );

    await dom.click(findTreeRow("metrics.csv"));
    expect(dom.getByTestId("workspace-file-preview").querySelectorAll("tr")).toHaveLength(2);

    await dom.click(findTreeRow("diagram.png"));
    expect(
      fx.requests.some(
        ({ url, status }) =>
          status === 200 &&
          url.searchParams.has("_ts") &&
          url.searchParams.get("path") === "diagram.png",
      ),
    ).toBe(true);
    expect(
      dom.getByTestId("workspace-file-preview").querySelector("img")?.getAttribute("src"),
    ).toMatch(/^blob:/);

    await dom.click(findTreeRow("report.html"));
    const iframe = dom.getByTestId("workspace-file-preview").querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("srcdoc")).toContain("<h1>Report</h1>");

    // 3. Candidate branch diff view & auto-clearing diff upon promoting branch
    await dom.click("nav-secretary");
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

    // 4. MemoryRulesPane search, create, edit, pinAsRule, delete + undo, and read-only mirror preview
    await dom.click("open-memory-drawer-btn");
    expect(dom.queryByTestId("memory-drawer")).not.toBeNull();

    await dom.click(`drawer-pin-memory-${experience.item.id}`);
    expect(fx.posted(ep.deskMutateMemory.path)).toContainEqual({
      action: "update",
      memoryId: experience.item.id,
      pinAsRule: true,
    });

    expect(memory.getById(experience.item.id)?.kind).toBe("rule");
    await dom.click(`drawer-edit-memory-${rule.item.id}`);
    await dom.inputText(`memory-edit-summary-${rule.item.id}`, "严禁反向依赖与循环环");
    await dom.click(`memory-edit-save-${rule.item.id}`);
    expect(fx.posted(ep.deskMutateMemory.path)).toContainEqual({
      action: "update",
      memoryId: rule.item.id,
      summary: "严禁反向依赖与循环环",
      detail: "下层不导入上层",
    });

    expect(memory.getById(rule.item.id)?.summary).toBe("严禁反向依赖与循环环");
    await dom.click("memory-open-create-btn");
    await dom.inputText("memory-create-summary", "保持单文件职责纯粹");
    await dom.inputText("memory-create-detail", "禁止拼凑杂货铺模块");
    await dom.click("memory-create-submit");
    expect(fx.posted(ep.deskMutateMemory.path)).toContainEqual({
      action: "create",
      scope: "topic",
      topicId: topicId,
      kind: "rule",
      summary: "保持单文件职责纯粹",
      detail: "禁止拼凑杂货铺模块",
    });

    await dom.click(`drawer-delete-memory-${rule.item.id}`);
    expect(dom.queryByTestId("undo-delete-memory-btn")).not.toBeNull();
    expect(memory.getById(rule.item.id)).toBeNull();
    await dom.click("undo-delete-memory-btn");
    expect(fx.posted(ep.deskMutateMemory.path).at(-1)).toMatchObject({
      action: "create",
      summary: "严禁反向依赖与循环环",
    });

    expect(memory.list({ topicId }).map((m) => m.summary)).toEqual(
      expect.arrayContaining(["严禁反向依赖与循环环", "保持单文件职责纯粹"]),
    );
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

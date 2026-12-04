import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRelay } from "../../../dist/runtime/relay.js";
import { toolProgressPhrase } from "../../../dist/runtime/tools.js";
import { finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";

export default async function verifyToolProgress() {
  assert.equal(toolProgressPhrase("future_tool"), "正在使用工具");
  await withT2Service(async (api) => {
    globalThis.window ??= { setTimeout, clearTimeout };
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await api.startRelay(
      await createRelay({
        beforeToolExecution: async () => {
          started.resolve();
          await release.promise;
        },
        mockScript: () => [
          fauxAssistantMessage(
            fauxToolCall("write_page", {
              change: { operation: "create", blocks: ["SECRET_ARGUMENT_MARKER"] },
            }),
          ),
          fauxAssistantMessage("SECRET_RESULT_MARKER reply"),
        ],
      }),
    );
    const before = await api.snapshot();
    const { createApi } = await import("../../../dist/web/api.js");
    const { createWorkbench } = await import("../../../dist/web/workbench.js");
    const workbench = createWorkbench(createApi(api.request));
    try {
      await workbench.open();
      workbench.edit("@简报整理 更新 Page");
      workbench.send();
      await waitForT2Fixture(started.promise, AbortSignal.timeout(8_000));
      const progressDeadline = Date.now() + 8_000;
      while (
        workbench.getSnapshot().notice.title !== "简报整理正在更新 Page…" &&
        Date.now() < progressDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(workbench.getSnapshot().notice.title, "简报整理正在更新 Page…");
      assert(
        workbench.getSnapshot().snapshot.eventCursor > before.eventCursor,
        "the live snapshot cursor includes ephemeral progress IDs for same-process resumption",
      );
      const runningRun = workbench.getSnapshot().snapshot.latestRun;
      assert.equal(runningRun?.status, "running");
      const resumeCursor = workbench.getSnapshot().snapshot.eventCursor;
      const resumedStream = await api.openEvents(resumeCursor);
      release.resolve();
      const resumedFrame = await resumedStream.next();
      assert.equal(
        resumedFrame.event,
        "run.tool_finished",
        "Last-Event-ID resumes after ephemeral start",
      );
      await resumedStream.close();
      const { events } = await finishT2Run(api, before.eventCursor, runningRun.id);
      const progress = events.filter(({ event }) => event.startsWith("run.tool_"));
      assert.deepEqual(
        progress.map(({ event }) => event),
        ["run.tool_started", "run.tool_finished"],
      );
      assert.deepEqual(
        progress.map(({ data }) => [data.botId, data.toolName]),
        [
          ["briefing-analyst", "write_page"],
          ["briefing-analyst", "write_page"],
        ],
      );
      assert.equal(progress[1].data.success, true);
      assert(!JSON.stringify(progress).includes("SECRET_ARGUMENT_MARKER"));
      assert(!JSON.stringify(progress).includes("SECRET_RESULT_MARKER"));
      const deadline = Date.now() + 8_000;
      while (workbench.getSnapshot().running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.notEqual(workbench.getSnapshot().notice.title, "简报整理正在更新 Page…");
      assert.equal(workbench.getSnapshot().draft?.text, undefined);
      assert.equal(workbench.getSnapshot().snapshot.latestRun?.status, "completed");
    } finally {
      release.resolve();
      workbench.close();
    }
  });

  await withT2Service(async (api) => {
    globalThis.window ??= { setTimeout, clearTimeout };
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await api.start(async ({ startBot, signal }) => {
      const turn = startBot("briefing-analyst");
      turn.toolStarted("fixture-call", "write_page", "正在更新 Page");
      started.resolve();
      await waitForT2Fixture(release.promise, signal);
      turn.appendText("cancelled after snapshot recovery");
      turn.commitMessage();
    });
    const { createApi } = await import("../../../dist/web/api.js");
    const { createWorkbench } = await import("../../../dist/web/workbench.js");
    const workbench = createWorkbench(createApi(api.request));
    try {
      await workbench.open();
      workbench.edit("@简报整理 更新 Page");
      workbench.send();
      await waitForT2Fixture(started.promise, AbortSignal.timeout(8_000));
      const progressDeadline = Date.now() + 8_000;
      while (
        workbench.getSnapshot().notice.title !== "简报整理正在更新 Page…" &&
        Date.now() < progressDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(workbench.getSnapshot().notice.title, "简报整理正在更新 Page…");
      await workbench.open();
      assert.equal(workbench.getSnapshot().snapshot.latestRun?.status, "running");
      assert.equal(workbench.getSnapshot().toolProgressActive, false);
      assert.notEqual(workbench.getSnapshot().notice.title, "简报整理正在更新 Page…");
      await workbench.stop();
    } finally {
      release.resolve();
      workbench.close();
    }
  });

  await withT2Service(async (api) => {
    globalThis.window ??= { setTimeout, clearTimeout };
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await api.start(async ({ startBot, signal }) => {
      const turn = startBot("briefing-analyst");
      turn.toolStarted("fixture-call", "write_page", "正在更新 Page");
      started.resolve();
      await waitForT2Fixture(release.promise, signal);
      turn.appendText("should not commit");
      turn.commitMessage();
    });
    const { createApi } = await import("../../../dist/web/api.js");
    const { createWorkbench } = await import("../../../dist/web/workbench.js");
    const workbench = createWorkbench(createApi(api.request));
    try {
      await workbench.open();
      workbench.edit("@简报整理 更新 Page");
      workbench.send();
      await waitForT2Fixture(started.promise, AbortSignal.timeout(8_000));
      const progressDeadline = Date.now() + 8_000;
      while (
        workbench.getSnapshot().notice.title !== "简报整理正在更新 Page…" &&
        Date.now() < progressDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(workbench.getSnapshot().notice.title, "简报整理正在更新 Page…");
      assert.equal(workbench.getSnapshot().toolProgressActive, true);
      const cancelledRunId = workbench.getSnapshot().snapshot.latestRun.id;
      const stopping = workbench.stop();
      assert.equal(workbench.getSnapshot().toolProgressActive, false);
      await stopping;
      const terminalDeadline = Date.now() + 8_000;
      while (
        (workbench.getSnapshot().snapshot?.latestRun?.id !== cancelledRunId ||
          workbench.getSnapshot().snapshot.latestRun.status === "running") &&
        Date.now() < terminalDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(workbench.getSnapshot().snapshot?.latestRun?.id, cancelledRunId);
      assert.equal(workbench.getSnapshot().snapshot?.latestRun?.status, "failed");
      assert.notEqual(workbench.getSnapshot().notice.title, "简报整理正在更新 Page…");
      assert.equal(workbench.getSnapshot().toolProgressActive, false);
      // A transport replacement obtains a fresh snapshot and cannot resurrect ephemeral state.
      await workbench.open();
      assert.equal(workbench.getSnapshot().toolProgressActive, false);
    } finally {
      release.resolve();
      workbench.close();
    }
  });

  await withT2Service(async (api) => {
    globalThis.window ??= { setTimeout, clearTimeout };
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await api.start(async ({ startBot, signal }) => {
      startBot("briefing-analyst").toolStarted(
        "fixture-call",
        "future_tool",
        toolProgressPhrase("future_tool"),
      );
      started.resolve();
      await waitForT2Fixture(release.promise, signal);
      return "model_error";
    });
    const { createApi } = await import("../../../dist/web/api.js");
    const { createWorkbench } = await import("../../../dist/web/workbench.js");
    const workbench = createWorkbench(createApi(api.request));
    try {
      await workbench.open();
      workbench.edit("@简报整理 运行未知工具");
      workbench.send();
      await waitForT2Fixture(started.promise, AbortSignal.timeout(8_000));
      const deadline = Date.now() + 8_000;
      while (
        workbench.getSnapshot().notice.title !== "简报整理正在使用工具…" &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(workbench.getSnapshot().notice.title, "简报整理正在使用工具…");
      release.resolve();
      const failedDeadline = Date.now() + 8_000;
      while (workbench.getSnapshot().running && Date.now() < failedDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(workbench.getSnapshot().snapshot.latestRun?.status, "failed");
      assert.notEqual(workbench.getSnapshot().notice.title, "简报整理正在使用工具…");
    } finally {
      release.resolve();
      workbench.close();
    }
  });
}

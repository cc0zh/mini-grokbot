import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MAX_HANDOFF_HOPS } from "../../../dist/contracts/index.js";
import { ThreadEvents } from "../../../dist/orchestration/events.js";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createApi } from "../../../dist/web/api.js";
import { createWorkbench } from "../../../dist/web/workbench.js";
import { expectT2Json, finishT2Run, waitForT2Fixture, withT2Service } from "../service.mjs";

const chief = "chief-of-staff";
const analyst = "briefing-analyst";
const json = (method, body) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function messageText(message) {
  const { content } = message ?? {};
  return typeof content === "string"
    ? content
    : (content?.map((part) => part.text ?? "").join("") ?? "");
}

async function waitUntil(check, message, timeoutMs = 8_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

export default async function verifySteerAndHopCap() {
  // 1. Max-hop chain (hop=0..MAX_HANDOFF_HOPS) started without @ + write_page at final hop + hop_limit_reached.
  await withT2Service(async (api) => {
    let seenFinalHopResult;
    const hopTurns = [];
    let ringBots = [analyst, chief];
    const relay = await createRelay({
      mockScript(botId) {
        const hop = hopTurns.length;
        hopTurns.push({ hop, botId });
        const peer = ringBots[(ringBots.indexOf(botId) + 1) % ringBots.length];
        if (hop < MAX_HANDOFF_HOPS) {
          return [
            fauxAssistantMessage(fauxToolCall("handoff_to_bot", { botId: peer })),
            fauxAssistantMessage(`第 ${hop} 跳交接给 ${peer}`),
          ];
        }
        return [
          fauxAssistantMessage(fauxToolCall("handoff_to_bot", { botId: peer })),
          ({ messages }) => {
            const toolResult = messages.findLast((msg) => msg.role === "toolResult");
            seenFinalHopResult = messageText(toolResult);
            return fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: [`第 ${MAX_HANDOFF_HOPS} 跳落盘简报`] },
              }),
            );
          },
          fauxAssistantMessage(`已达 ${MAX_HANDOFF_HOPS} 跳上限，就地写入 Page 并收尾。`),
        ];
      },
    });
    await api.startRelay(relay);
    const extra1 = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "复核", color: "green", instructions: "" }),
      ),
      201,
    );
    const extra2 = await expectT2Json(
      await api.request(
        "/api/v1/bots",
        json("POST", { name: "终审", color: "orange", instructions: "" }),
      ),
      201,
    );
    ringBots = [analyst, chief, extra1.id, extra2.id];
    // Reorder so briefing-analyst is first, then start with plain text (no @).
    await expectT2Json(
      await api.request("/api/v1/groups/default", json("PATCH", { botIds: ringBots })),
      200,
    );
    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    const { run: root } = await expectT2Json(
      await api.submit({ submissionId: "hop-cap-autostart", text: "无需点名直接起链到最大跳数" }),
      202,
    );
    assert.deepEqual(root.botIds, [analyst], "no-@ starts with group's first member");
    assert.equal(root.hop, 0);

    const completed = [];
    try {
      for (;;) {
        const frame = await stream.next();
        assert.notEqual(frame.event, "run.failed");
        if (frame.event === "run.completed") {
          completed.push(frame.data);
          if (frame.data.nextRun === null) break;
        }
      }
    } finally {
      await stream.close();
    }

    const expectedRuns = MAX_HANDOFF_HOPS + 1;
    assert.equal(completed.length, expectedRuns, "hop=0..MAX_HANDOFF_HOPS produces expected Runs");
    assert.deepEqual(
      completed.map(({ run }) => run.hop),
      Array.from({ length: expectedRuns }, (_, hop) => hop),
    );
    assert(seenFinalHopResult?.includes("hop_limit_reached"), "final hop sees hop_limit_reached");
    const after = await api.snapshot();
    assert.equal(after.latestRun.hop, MAX_HANDOFF_HOPS);
    assert.equal(after.latestRun.status, "completed");
    assert.equal(after.page?.blocks[0]?.text, `第 ${MAX_HANDOFF_HOPS} 跳落盘简报`);
    assert.equal(after.page?.updatedByRunId, completed[MAX_HANDOFF_HOPS].run.id);

    const db = new DatabaseSync(api.dbPath, { readOnly: true });
    try {
      const count = db
        .prepare("SELECT COUNT(*) AS count FROM runs WHERE handoff_chain_id = ?")
        .get(root.id).count;
      assert.equal(count, expectedRuns);
      assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
    } finally {
      db.close();
    }
    console.log(
      `steer-hop-cap [1/4]: no-@ autostart + ${expectedRuns} Runs (hop=0..${MAX_HANDOFF_HOPS}) + final-hop write_page`,
    );
  });

  // 2. Steer at tool boundary (escapePromptData + Pi Agent.steer) + idempotency + 409 checks.
  await withT2Service(async (api) => {
    const toolEntered = Promise.withResolvers();
    const releaseTool = Promise.withResolvers();
    let seenMessagesAfterTool;
    await api.startRelay(
      await createRelay({
        async beforeToolExecution(toolName) {
          if (toolName === "write_page") {
            toolEntered.resolve();
            await releaseTool.promise;
          }
        },
        mockScript() {
          return [
            fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["工具边界前简报"] },
              }),
            ),
            ({ messages }) => {
              seenMessagesAfterTool = messages.map((msg) => ({
                role: msg.role,
                text: messageText(msg),
              }));
              return fauxAssistantMessage("已按插话补充负责人王五。");
            },
          ];
        },
      }),
    );

    // Seed an already-completed chain first so we can verify steering an ended chain returns 409.
    const oldBefore = await api.snapshot();
    const { run: oldRun } = await expectT2Json(
      await api.submit({ submissionId: "old-chain", text: "@统筹 先跑一条旧链" }),
      202,
    );
    await finishT2Run(api, oldBefore.eventCursor, oldRun.id);

    await expectT2Json(
      await api.request("/api/v1/groups/default", json("PATCH", { botIds: [analyst, chief] })),
      200,
    );
    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    const { run: root } = await expectT2Json(
      await api.submit({ submissionId: "tool-steer-root", text: "纯文本启动工具边界测试" }),
      202,
    );
    assert.deepEqual(root.botIds, [analyst]);
    await waitForT2Fixture(toolEntered.promise, AbortSignal.timeout(8_000));

    // While running: POST /runs returns 409 thread_busy; old chain steer returns 409; unknown returns 404.
    await expectT2Json(
      await api.submit({ submissionId: "busy-check", text: "并发提交应被拒绝" }),
      409,
      "thread_busy",
    );
    await expectT2Json(
      await api.request(
        `/api/v1/threads/default/runs/${oldRun.id}/steer`,
        json("POST", { submissionId: "stale-chain", text: "旧链不应接收插话" }),
      ),
      409,
      "run_not_running",
    );
    await expectT2Json(
      await api.request(
        "/api/v1/threads/default/runs/missing-run-id/steer",
        json("POST", { submissionId: "missing-run", text: "不存在的 Run" }),
      ),
      404,
      "run_not_found",
    );
    await expectT2Json(
      await api.request(
        `/api/v1/threads/default/runs/${root.id}/steer`,
        json("POST", { submissionId: "blank-steer", text: "   " }),
      ),
      400,
      "invalid_request",
    );

    const steerPayload = {
      submissionId: "steer-tool-1",
      text: "补充：加上负责人王五 & <tag>",
    };
    const steerReceipt = await expectT2Json(
      await api.request(
        `/api/v1/threads/default/runs/${root.id}/steer`,
        json("POST", steerPayload),
      ),
      200,
    );
    assert.equal(steerReceipt.message.author, "user");
    assert.equal(steerReceipt.message.text, steerPayload.text);

    const replay = await expectT2Json(
      await api.request(
        `/api/v1/threads/default/runs/${root.id}/steer`,
        json("POST", steerPayload),
      ),
      200,
    );
    assert.deepEqual(
      replay.message,
      steerReceipt.message,
      "steer submissionId replay is idempotent",
    );
    await expectT2Json(
      await api.request(
        `/api/v1/threads/default/runs/${root.id}/steer`,
        json("POST", { submissionId: "steer-tool-1", text: "篡改内容应冲突" }),
      ),
      409,
      "submission_conflict",
    );

    // Confirm user message committed + SSE emitted before tool finishes.
    const seenEvents = [];
    for (;;) {
      const frame = await stream.next();
      seenEvents.push(frame);
      if (frame.event === "message.committed" && frame.data.author === "user") {
        assert.equal(frame.data.id, steerReceipt.message.id);
        break;
      }
    }

    releaseTool.resolve();
    for (;;) {
      const frame = await stream.next();
      seenEvents.push(frame);
      if (frame.event === "run.completed") break;
    }
    await stream.close();

    assert(
      seenMessagesAfterTool?.some(
        ({ role, text }) =>
          role === "user" && text === "<steer>补充：加上负责人王五 &amp; &lt;tag&gt;</steer>",
      ),
      `tool boundary must inject escaped <steer>; got ${JSON.stringify(seenMessagesAfterTool)}`,
    );

    const after = await api.snapshot();
    assert.equal(
      after.messages.filter((msg) => msg.id === steerReceipt.message.id).length,
      1,
      "idempotent replay does not duplicate DB message",
    );
    // Ended chain steer returns 409 without mutating DB or SSE cursor.
    await expectT2Json(
      await api.request(
        `/api/v1/threads/default/runs/${root.id}/steer`,
        json("POST", { submissionId: "after-end", text: "结束后插话" }),
      ),
      409,
      "run_not_running",
    );
    assert.deepEqual(await api.snapshot(), after, "post-completion 409 leaves snapshot untouched");
    console.log("steer-hop-cap [2/4]: tool-boundary steer + escapePromptData + idempotency + 409");
  });

  // 3. Handoff-gap pendingSteers injection into next hop + non-root runId resolution.
  await withT2Service(async (api) => {
    let hop1SeenMessages;
    const hop1Entered = Promise.withResolvers();
    const releaseHop1 = Promise.withResolvers();
    await api.startRelay(
      await createRelay({
        mockScript(botId) {
          if (botId === chief) {
            return [
              fauxAssistantMessage(fauxToolCall("handoff_to_bot", { botId: analyst })),
              fauxAssistantMessage("交给简报整理。"),
            ];
          }
          return [
            ({ messages }) => {
              hop1SeenMessages = messages.map((msg) => ({
                role: msg.role,
                text: messageText(msg),
              }));
              return fauxAssistantMessage(
                fauxToolCall("write_page", {
                  change: { operation: "create", blocks: ["交棒空窗插话已处理"] },
                }),
              );
            },
            async () => {
              hop1Entered.resolve();
              await releaseHop1.promise;
              return fauxAssistantMessage("已按交棒空窗插话处理。");
            },
            ({ messages }) => {
              const hasHop1Steer = messages.some(
                (msg) =>
                  msg.role === "user" && messageText(msg) === "<steer>按当前跳 ID 追加</steer>",
              );
              assert(hasHop1Steer, "hop 1 receives mid-hop steer by non-root runId");
              return fauxAssistantMessage("已按交棒空窗插话及跳内插话完成。");
            },
          ];
        },
      }),
    );

    const originalPublish = ThreadEvents.prototype.publish;
    const originalSetImmediate = globalThis.setImmediate;
    let holdNextLaunch = false;
    let heldLaunchCallback;
    const nextLaunchHeld = Promise.withResolvers();
    ThreadEvents.prototype.publish = function (threadId, frame) {
      if (frame.event === "run.completed" && frame.data.run.hop === 0 && frame.data.nextRun) {
        holdNextLaunch = true;
      }
      return originalPublish.call(this, threadId, frame);
    };
    globalThis.setImmediate = (fn, ...args) => {
      if (holdNextLaunch) {
        holdNextLaunch = false;
        heldLaunchCallback = () => fn(...args);
        nextLaunchHeld.resolve();
        return { unref() {} };
      }
      return originalSetImmediate(fn, ...args);
    };

    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    let root;
    try {
      ({ run: root } = await expectT2Json(
        await api.submit({ submissionId: "gap-root", text: "无艾特起链测试空窗插话" }),
        202,
      ));
      await waitForT2Fixture(nextLaunchHeld.promise, AbortSignal.timeout(8_000));
      // Restore setImmediate before running HTTP steer so hop 1 hasn't started execute() yet.
      globalThis.setImmediate = originalSetImmediate;

      const gapSteer = await expectT2Json(
        await api.request(
          `/api/v1/threads/default/runs/${root.id}/steer`,
          json("POST", { submissionId: "gap-steer", text: "交棒空窗插话：<待定>" }),
        ),
        200,
      );
      assert.equal(gapSteer.run.hop, 1, "steer during gap resolves to hop 1 active run");
      heldLaunchCallback();

      await waitForT2Fixture(hop1Entered.promise, AbortSignal.timeout(8_000));
      const midHop1 = await api.snapshot();
      assert.equal(midHop1.latestRun.hop, 1);
      // Also verify steering by the non-root hop-1 runId works.
      await expectT2Json(
        await api.request(
          `/api/v1/threads/default/runs/${midHop1.latestRun.id}/steer`,
          json("POST", { submissionId: "hop1-id-steer", text: "按当前跳 ID 追加" }),
        ),
        200,
      );
      releaseHop1.resolve();

      for (;;) {
        const frame = await stream.next();
        if (frame.event === "run.completed" && frame.data.nextRun === null) break;
      }
    } finally {
      globalThis.setImmediate = originalSetImmediate;
      ThreadEvents.prototype.publish = originalPublish;
      await stream.close();
    }

    assert(
      hop1SeenMessages?.some(
        ({ role, text }) => role === "user" && text === "<steer>交棒空窗插话：&lt;待定&gt;</steer>",
      ),
      `hop 1 must receive pendingSteers via Agent.steer; got ${JSON.stringify(hop1SeenMessages)}`,
    );
    const historyBlock = hop1SeenMessages?.find(
      ({ role, text }) => role === "user" && text.includes("<history>"),
    )?.text;
    assert(
      !historyBlock?.includes("交棒空窗插话"),
      "pendingSteers excluded from hop 1 <history> to avoid duplicate injection",
    );
    console.log("steer-hop-cap [3/4]: handoff-gap pendingSteers + non-root runId steer");
  });

  // 4. Default AI_MODE=mock (no mockScript) + dual-workbench sync + 409 draft preservation.
  await withT2Service(async (api) => {
    await api.startRelay(await createRelay());
    const wb1 = createWorkbench(createApi(api.request));
    const wb2 = createWorkbench(createApi(api.request));
    try {
      await Promise.all([wb1.open(), wb2.open()]);
      wb1.edit("无艾特纯文本起链验证");
      assert.equal(wb1.getSnapshot().hasMaterial, true);
      wb1.send();

      await waitUntil(
        () => wb1.getSnapshot().running && wb2.getSnapshot().running,
        "both workbenches observe running chain",
      );
      assert.equal(wb1.getSnapshot().locked, false, "send remains enabled during running chain");

      wb1.edit("工作台运行中插话验证");
      wb1.send();
      await waitUntil(
        () => wb1.getSnapshot().material === "",
        "sent steer text is cleared from composer",
      );

      await waitUntil(
        () =>
          !wb1.getSnapshot().running &&
          !wb2.getSnapshot().running &&
          wb1.getSnapshot().snapshot?.latestRun?.status === "completed",
        "both workbenches reach completed state",
      );
      for (const wb of [wb1, wb2]) {
        const texts = wb.getSnapshot().snapshot.messages.map((msg) => msg.text);
        assert(
          texts.includes("工作台运行中插话验证"),
          "steered user message appears in both workbenches",
        );
        assert(
          texts.some(
            (text) => text.includes("工作台运行中插话验证") && text.includes("已收到插话"),
          ),
          "mock mode acknowledges steered text without faux queue error",
        );
      }

      // Simulate stale-UI 409 race: pause wbRace SSE reconciliation until after server finishes,
      // then send from wbRace while wbRace holds an outdated running snapshot.
      const finishedBefore = await api.snapshot();
      let holdStream = true;
      const streamGate = Promise.withResolvers();
      const staleClient = createApi(async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (holdStream && url.includes("/events")) {
          await streamGate.promise;
        }
        return api.request(input, init);
      });
      const wbRace = createWorkbench(staleClient);
      try {
        await wbRace.open();
        wbRace.edit("模拟竞赛起链");
        wbRace.send();
        await waitUntil(() => wbRace.getSnapshot().running, "wbRace sees running receipt");
        let serverCompleted = false;
        for (let i = 0; i < 100; i++) {
          const snap = await api.snapshot();
          if (
            snap.eventCursor > finishedBefore.eventCursor &&
            snap.latestRun?.status === "completed"
          ) {
            serverCompleted = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(serverCompleted, true, "server completes run");
        wbRace.edit("链刚结束时的未发草稿");
        wbRace.send();
        holdStream = false;
        streamGate.resolve();
        await waitUntil(
          () => !wbRace.getSnapshot().running && wbRace.getSnapshot().note.includes("已保留"),
          "wbRace reconciles after 409 and shows preserved-draft note",
        );
        assert.equal(
          wbRace.getSnapshot().material,
          "链刚结束时的未发草稿",
          "409 preserves unsent draft",
        );
      } finally {
        holdStream = false;
        streamGate.resolve();
        wbRace.close();
      }
      console.log(
        "steer-hop-cap [4/4]: AI_MODE=mock steer + dual-workbench sync + 409 draft preservation",
      );
    } finally {
      wb1.close();
      wb2.close();
    }
  });

  // 5. Deferred-FK SQLite COMMIT failure leaves no cached steer receipt; retry succeeds cleanly once.
  await withT2Service(async (api) => {
    const turnEntered = Promise.withResolvers();
    const releaseTurn = Promise.withResolvers();
    let seenMessagesAfterFault;
    await api.startRelay(
      await createRelay({
        mockScript() {
          return [
            fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["事务故障测试"] },
              }),
            ),
            async () => {
              turnEntered.resolve();
              await releaseTurn.promise;
              return fauxAssistantMessage("等待事务重试确认。");
            },
            ({ messages }) => {
              seenMessagesAfterFault = messages.map((msg) => ({
                role: msg.role,
                text: messageText(msg),
              }));
              return fauxAssistantMessage("已确认事务故障恢复后的单次插话。");
            },
          ];
        },
      }),
    );

    const before = await api.snapshot();
    const stream = await api.openEvents(before.eventCursor);
    const seenEvents = [];
    const faultDb = new DatabaseSync(api.dbPath);
    faultDb.exec("PRAGMA busy_timeout = 5000;");
    try {
      const { run: root } = await expectT2Json(
        await api.submit({ submissionId: "fault-root", text: "事务失败回滚幂等回归" }),
        202,
      );
      await waitForT2Fixture(turnEntered.promise, AbortSignal.timeout(8_000));

      faultDb.exec(`
        CREATE TABLE _steer_fault_parent (id INTEGER PRIMARY KEY) STRICT;
        CREATE TABLE _steer_fault_child (
          pid INTEGER REFERENCES _steer_fault_parent(id) DEFERRABLE INITIALLY DEFERRED
        ) STRICT;
        CREATE TRIGGER _steer_deferred_fk AFTER INSERT ON messages WHEN NEW.bot_id IS NULL
        BEGIN
          INSERT INTO _steer_fault_child (pid) VALUES (999);
        END;
      `);

      const steerBody = { submissionId: "fault-retry-id", text: "事务失败后重试插话" };
      const failedRes = await api.request(
        `/api/v1/threads/default/runs/${root.id}/steer`,
        json("POST", steerBody),
      );
      assert.equal(failedRes.status, 500, "deferred FK failure rolls back COMMIT with 500");

      faultDb.exec(`
        DROP TRIGGER _steer_deferred_fk;
        DROP TABLE _steer_fault_child;
        DROP TABLE _steer_fault_parent;
      `);

      const afterRollback = await api.snapshot();
      assert.equal(
        afterRollback.messages.some((msg) => msg.text === steerBody.text),
        false,
        "rolled-back steer leaves no persisted user message",
      );

      const retried = await expectT2Json(
        await api.request(`/api/v1/threads/default/runs/${root.id}/steer`, json("POST", steerBody)),
        200,
      );
      assert.equal(retried.message.text, steerBody.text);

      releaseTurn.resolve();
      for (;;) {
        const frame = await stream.next();
        seenEvents.push(frame);
        if (frame.event === "run.completed" && frame.data.nextRun === null) break;
      }

      const finalSnapshot = await api.snapshot();
      const committedMsgs = finalSnapshot.messages.filter(
        (msg) => msg.author === "user" && msg.text === steerBody.text,
      );
      assert.equal(committedMsgs.length, 1, "steer message persisted exactly once after retry");

      const committedSse = seenEvents.filter(
        (frame) =>
          frame.event === "message.committed" &&
          frame.data.author === "user" &&
          frame.data.text === steerBody.text,
      );
      assert.equal(
        committedSse.length,
        1,
        "message.committed SSE emitted exactly once after retry",
      );

      const piDelivered = (seenMessagesAfterFault ?? []).filter(
        ({ role, text }) => role === "user" && text === `<steer>${steerBody.text}</steer>`,
      );
      assert.equal(piDelivered.length, 1, "Pi received steered message exactly once after retry");
      console.log(
        "steer-hop-cap [5]: COMMIT rollback leaves no receipt + same submissionId retry succeeds once",
      );
    } finally {
      try {
        faultDb.exec(`
          DROP TRIGGER IF EXISTS _steer_deferred_fk;
          DROP TABLE IF EXISTS _steer_fault_child;
          DROP TABLE IF EXISTS _steer_fault_parent;
        `);
      } finally {
        faultDb.close();
        releaseTurn.resolve();
        await stream.close();
      }
    }
  });

  // 6. Active chain retains >256 steer submissionIds so reusing #1 with altered text still returns 409.
  await withT2Service(async (api) => {
    const turnEntered = Promise.withResolvers();
    const releaseTurn = Promise.withResolvers();
    await api.startRelay(
      await createRelay({
        mockScript() {
          return [
            fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["长链插话幂等"] },
              }),
            ),
            async () => {
              turnEntered.resolve();
              await releaseTurn.promise;
              return fauxAssistantMessage("准备接收批量插话。");
            },
            () => fauxAssistantMessage("已接收全部活跃链插话。"),
          ];
        },
      }),
    );

    try {
      const { run: root } = await expectT2Json(
        await api.submit({ submissionId: "retention-root", text: "活跃链超256条插话幂等回归" }),
        202,
      );
      await waitForT2Fixture(turnEntered.promise, AbortSignal.timeout(8_000));

      const totalSteers = 260;
      let firstReceipt;
      for (let i = 1; i <= totalSteers; i += 1) {
        const receipt = await expectT2Json(
          await api.request(
            `/api/v1/threads/default/runs/${root.id}/steer`,
            json("POST", { submissionId: `steer-seq-${i}`, text: `第 ${i} 条活跃链插话` }),
          ),
          200,
        );
        if (i === 1) firstReceipt = receipt;
      }

      const replayFirst = await expectT2Json(
        await api.request(
          `/api/v1/threads/default/runs/${root.id}/steer`,
          json("POST", { submissionId: "steer-seq-1", text: "第 1 条活跃链插话" }),
        ),
        200,
      );
      assert.equal(replayFirst.message.id, firstReceipt.message.id);

      const countBeforeConflict = (await api.snapshot()).messages.length;
      await expectT2Json(
        await api.request(
          `/api/v1/threads/default/runs/${root.id}/steer`,
          json("POST", { submissionId: "steer-seq-1", text: "篡改第 1 条活跃链插话" }),
        ),
        409,
        "submission_conflict",
      );
      assert.equal(
        (await api.snapshot()).messages.length,
        countBeforeConflict,
        "409 submission_conflict after >256 steers adds no message",
      );

      const beforeRelease = await api.snapshot();
      const stream = await api.openEvents(beforeRelease.eventCursor);
      try {
        releaseTurn.resolve();
        for (;;) {
          const frame = await stream.next();
          if (frame.event === "run.completed" && frame.data.nextRun === null) break;
        }
      } finally {
        await stream.close();
      }
      const finalMessages = (await api.snapshot()).messages;
      const retainedCount = finalMessages.filter(
        (msg) => msg.author === "user" && msg.text.endsWith("条活跃链插话"),
      ).length;
      assert.equal(retainedCount, totalSteers, "exactly 260 active-chain steers committed");
      assert.equal(
        finalMessages.some((msg) => msg.text === "篡改第 1 条活跃链插话"),
        false,
        "conflicting payload is never persisted",
      );
      console.log(
        "steer-hop-cap [6]: active chain retains >256 steer submissionIds (409 submission_conflict)",
      );
    } finally {
      releaseTurn.resolve();
    }
  });

  // 7. Workbench reuses submissionId after dropped steer HTTP receipt so resending never double-writes.
  await withT2Service(async (api) => {
    const turnEntered = Promise.withResolvers();
    const releaseTurn = Promise.withResolvers();
    let seenMessagesOnDelivery;
    await api.startRelay(
      await createRelay({
        mockScript() {
          return [
            fauxAssistantMessage(
              fauxToolCall("write_page", {
                change: { operation: "create", blocks: ["丢回执重发测试"] },
              }),
            ),
            async () => {
              turnEntered.resolve();
              await releaseTurn.promise;
              return fauxAssistantMessage("等待丢回执重发完成。");
            },
            ({ messages }) => {
              seenMessagesOnDelivery = messages.map((msg) => ({
                role: msg.role,
                text: messageText(msg),
              }));
              return fauxAssistantMessage("丢回执重发只投递一次。");
            },
          ];
        },
      }),
    );

    let steerAttempts = 0;
    const sentPayloads = [];
    const flakyClient = createApi(async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith("/steer") && init?.method === "POST") {
        steerAttempts += 1;
        sentPayloads.push(JSON.parse(String(init.body)));
        const response = await api.request(input, init);
        if (steerAttempts === 1) {
          assert.equal(
            response.status,
            200,
            "server committed first steer before simulated receipt drop",
          );
          throw new Error("simulated network drop after 200 commit");
        }
        return response;
      }
      return api.request(input, init);
    });

    const wb = createWorkbench(flakyClient);
    try {
      await wb.open();
      wb.edit("丢回执重发测试起链");
      wb.send();
      await waitForT2Fixture(turnEntered.promise, AbortSignal.timeout(8_000));
      await waitUntil(
        () => wb.getSnapshot().running && !wb.getSnapshot().locked,
        "workbench observes unlocked running chain",
      );

      const draftText = "丢回执后重发插话";
      wb.edit(draftText);
      wb.send();
      await waitUntil(
        () => steerAttempts === 1 && wb.getSnapshot().note.includes("已为你保留"),
        "workbench shows failure note and keeps draft on dropped receipt",
      );
      assert.equal(wb.getSnapshot().material, draftText, "dropped receipt preserves pending draft");

      wb.send();
      await waitUntil(
        () => steerAttempts === 2 && wb.getSnapshot().material === "",
        "workbench resends pending steer and clears draft on 200 replay",
      );

      releaseTurn.resolve();
      await waitUntil(
        () =>
          !wb.getSnapshot().running && wb.getSnapshot().snapshot?.latestRun?.status === "completed",
        "workbench chain completes after resent steer",
      );

      assert.equal(sentPayloads.length, 2, "two steer HTTP attempts observed");
      assert.equal(
        sentPayloads[0].submissionId,
        sentPayloads[1].submissionId,
        "workbench reused exact same submissionId across dropped receipt retry",
      );
      assert.equal(sentPayloads[1].text, draftText);

      const dbMatches = (await api.snapshot()).messages.filter(
        (msg) => msg.author === "user" && msg.text === draftText,
      );
      assert.equal(dbMatches.length, 1, "DB recorded dropped-receipt steer exactly once");

      const piMatches = (seenMessagesOnDelivery ?? []).filter(
        ({ role, text }) => role === "user" && text === `<steer>${draftText}</steer>`,
      );
      assert.equal(piMatches.length, 1, "Pi received dropped-receipt steer exactly once");
      console.log("steer-hop-cap [7]: workbench reuses submissionId after dropped HTTP receipt");
    } finally {
      releaseTurn.resolve();
      wb.close();
    }
  });
}

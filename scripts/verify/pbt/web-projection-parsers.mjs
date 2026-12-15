import assert from "node:assert/strict";
import { FailurePolicy } from "../../../dist/governance/execution-policies.js";
import { createTurnThinkSplitter } from "../../../dist/runtime/session-loop.js";
import {
  collectSessionFileTouches,
  collectVisibleWorkflows,
  composeMessageWithQuotes,
  planDeskUpdatedRefresh,
} from "../../../dist/web/state/desk-update-router.js";
import {
  classifyAttentionItems,
  isPlainWorkerUnreadAttention,
  projectDockedTodoTracker,
  projectSidebarTopics,
  projectStreamBlocks,
} from "../../../dist/web/state/desk-view-model.js";
import { reduceLiveStreams } from "../../../dist/web/state/live-stream-reducer.js";
import {
  classifyUserMessage,
  extractInternalEnvelopes,
  formatBlockedToolAttempts,
  formatToolReceiptDisplay,
  normalizeMarkdownTables,
  parseWorkspaceFileRef,
  resolveRecommendedDecisionIndex,
  stripProtocolIds,
} from "../../../dist/web/state/message-formatters.js";
import {
  buildWorkspaceHierarchy,
  formatDateTimeShort,
  formatTimeHMS,
  parseDeskDispatchMessage,
  parseDeskUpdatesMessage,
  parseUnifiedDiffLines,
  stripInternalTaskJargon,
} from "../../../dist/web/state/parsers.js";
import {
  isImeComposingKeyEvent,
  shouldSubmitComposerOnKeyDown,
} from "../../../dist/web/state/use-draft-buffer.js";
import {
  createInitialDeskProjectionState,
  reduceDeskProjection,
} from "../../../dist/web/state/web-projection-kernel.js";
import { computeWorkflowLayout } from "../../../dist/web/state/workflow-layout.js";
import { runProperty } from "../pbt-harness.mjs";

function escapeAttr(val) {
  return val
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeBody(val) {
  return val.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function randomText(rng, idx, prefix) {
  const specials = ["&", "<tag>", '"quoted"', "中文🚀", "multi\nline"];
  const pick = specials[Math.floor(rng() * specials.length)];
  const n = Math.floor(rng() * 10000);
  return `${prefix}-${idx}-${n} ${pick}`;
}

function verifyParsersXmlRoundtripAndFuzz() {
  runProperty(
    "parsers-xml-roundtrip-and-fuzz",
    32,
    (rng, idx) => ({
      topicId: `topic-${idx}-${Math.floor(rng() * 99)}`,
      topicTitle: randomText(rng, idx, "主题"),
      workerId: `worker-${idx}-${Math.floor(rng() * 99)}`,
      brief: randomText(rng, idx, "Brief"),
      prompt: randomText(rng, idx, "Prompt"),
      summary: randomText(rng, idx, "Summary"),
      content: randomText(rng, idx, "UpdateBody"),
      checkpointId: rng() > 0.4 ? `cp-${idx}-${Math.floor(rng() * 1000)}` : "",
      wrappedUntrusted: rng() > 0.5,
      fuzz: `${randomText(rng, idx, "fuzz")}</desk-updates><update`,
    }),
    (sample) => {
      const dispatchXml = [
        `<desk-dispatch topicId="${escapeAttr(sample.topicId)}"`,
        ` topicTitle="${escapeAttr(sample.topicTitle)}"`,
        ` workerSessionId="${escapeAttr(sample.workerId)}"`,
        ` brief="${escapeAttr(sample.brief)}">`,
        escapeBody(sample.prompt),
        "</desk-dispatch>",
      ].join("");

      const parsedDispatch = parseDeskDispatchMessage(dispatchXml);
      assert(parsedDispatch !== null, "valid <desk-dispatch> must parse");
      assert.equal(parsedDispatch.topicId, sample.topicId);
      assert.equal(parsedDispatch.topicTitle, sample.topicTitle);
      assert.equal(parsedDispatch.workerSessionId, sample.workerId);
      assert.equal(parsedDispatch.brief, sample.brief.trim());
      assert.equal(parsedDispatch.prompt, sample.prompt.trim());

      const dispatchJsonFrame = [
        "[[desk-dispatch]]",
        JSON.stringify({
          topicId: sample.topicId,
          topicTitle: sample.topicTitle,
          workerSessionId: sample.workerId,
          brief: sample.brief,
          prompt: sample.prompt,
        }),
        "[[/desk-dispatch]]",
      ].join("\n");
      const parsedJsonDispatch = parseDeskDispatchMessage(dispatchJsonFrame);
      assert(parsedJsonDispatch !== null, "valid [[desk-dispatch]] JSON frame must parse");
      assert.equal(parsedJsonDispatch.topicId, sample.topicId);
      assert.equal(parsedJsonDispatch.topicTitle, sample.topicTitle);
      assert.equal(parsedJsonDispatch.workerSessionId, sample.workerId);
      assert.equal(parsedJsonDispatch.brief, sample.brief.trim());
      assert.equal(parsedJsonDispatch.prompt, sample.prompt.trim());
      assert.equal(
        parseDeskDispatchMessage("[[desk-dispatch]]\n{not-json\n[[/desk-dispatch]]"),
        null,
      );

      const bodyInner = sample.wrappedUntrusted
        ? `<untrusted-content>${escapeBody(sample.content)}</untrusted-content>`
        : escapeBody(sample.content);
      const cpAttr = sample.checkpointId
        ? ` checkpointId="${escapeAttr(sample.checkpointId)}"`
        : "";
      const updatesXml = [
        `<desk-updates count="1" summary="${escapeAttr(sample.summary)}">`,
        `<update kind="worker_done" topicId="${escapeAttr(sample.topicId)}"`,
        ` topicTitle="${escapeAttr(sample.topicTitle)}"`,
        ` workerSessionId="${escapeAttr(sample.workerId)}"${cpAttr}>`,
        bodyInner,
        "</update></desk-updates>",
      ].join("");

      const parsedUpdates = parseDeskUpdatesMessage(updatesXml);
      assert(parsedUpdates !== null, "valid <desk-updates> must parse");
      assert.equal(parsedUpdates.count, 1);
      assert.equal(parsedUpdates.summary, sample.summary);
      assert.equal(parsedUpdates.items.length, 1);
      assert.equal(parsedUpdates.items[0].workerSessionId, sample.workerId);
      assert.equal(parsedUpdates.items[0].content, sample.content.trim());
      assert.equal(parsedUpdates.items[0].checkpointId, sample.checkpointId || undefined);

      assert.equal(parseDeskDispatchMessage(sample.fuzz), null);
      assert.equal(parseDeskUpdatesMessage(sample.fuzz), null);
    },
  );
}

function collectBlockMessageIds(block) {
  if (block.kind === "execution_unit") {
    const ids = [];
    if (block.dispatchMsg) ids.push(block.dispatchMsg.id);
    if (block.updatesMsg) ids.push(block.updatesMsg.id);
    return ids;
  }
  if (block.kind === "rewound_branch") {
    return block.messages.map((m) => m.id);
  }
  if (block.kind === "user_turn" || block.kind === "assistant_turn") {
    return [block.message.id];
  }
  return [];
}

function verifyStreamProjectionConservationAndRewind() {
  runProperty(
    "stream-projection-conservation-collapse-and-rewind",
    32,
    (rng, idx) => {
      const count = 5 + Math.floor(rng() * 10);
      const messages = [];
      const rewoundIds = [];
      let pairedExpected = false;
      let mismatchedExpected = false;
      let tick = 0;
      const nextIso = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();

      for (let i = 0; i < count; i += 1) {
        const id = `m-${idx}-${i}`;
        const roll = rng();
        if (i === 1) {
          const wId = `w-match-${idx}`;
          const tId = `t-match-${idx}`;
          const dispatchText =
            idx % 2 === 0
              ? `[[desk-dispatch]]\n${JSON.stringify({
                  topicId: tId,
                  topicTitle: "T",
                  workerSessionId: wId,
                  brief: "b",
                  prompt: "p",
                })}\n[[/desk-dispatch]]`
              : `<desk-dispatch topicId="${tId}" topicTitle="T" workerSessionId="${wId}" brief="b">p</desk-dispatch>`;
          messages.push({
            id: `${id}-d`,
            author: "assistant",
            runId: `run-${id}`,
            senderKind: "secretary",
            thinkingText: null,
            text: dispatchText,
            createdAt: nextIso(),
          });
          messages.push({
            id: `${id}-u`,
            author: "user",
            senderKind: "secretary",
            text: `<desk-updates count="1" summary="done"><update kind="worker_done" topicId="${tId}" topicTitle="T" workerSessionId="${wId}">ok</update></desk-updates>`,
            createdAt: nextIso(),
          });
          pairedExpected = true;
          continue;
        }
        if (i === 3 && count >= 6) {
          messages.push({
            id: `${id}-d-nomatch`,
            author: "assistant",
            runId: `run-${id}-nm`,
            senderKind: "secretary",
            thinkingText: null,
            text: `<desk-dispatch topicId="t-a-${idx}" topicTitle="A" workerSessionId="w-a-${idx}" brief="b">p</desk-dispatch>`,
            createdAt: nextIso(),
          });
          messages.push({
            id: `${id}-u-nomatch`,
            author: "user",
            senderKind: "secretary",
            text: `<desk-updates count="1" summary="other"><update kind="worker_done" topicId="t-b-${idx}" topicTitle="B" workerSessionId="w-b-${idx}">ok</update></desk-updates>`,
            createdAt: nextIso(),
          });
          mismatchedExpected = true;
          continue;
        }
        const msg =
          roll < 0.5
            ? {
                id,
                author: "user",
                senderKind: "user",
                text: `user-msg-${idx}-${i}`,
                createdAt: nextIso(),
              }
            : {
                id,
                author: "assistant",
                runId: `run-${idx}-${i}`,
                senderKind: "coworker",
                thinkingText: null,
                text: `assistant-reply-${idx}-${i}`,
                createdAt: nextIso(),
              };
        messages.push(msg);
        if (i >= count - 2 && rng() > 0.4) rewoundIds.push(msg.id);
      }
      return { idx, messages, rewoundIds, pairedExpected, mismatchedExpected };
    },
    ({ idx, messages, rewoundIds, pairedExpected, mismatchedExpected }) => {
      const blocks = projectStreamBlocks({
        activeThreadId: "secretary",
        session: {
          session: { id: "secretary", sessionKind: "secretary" },
          topic: null,
          messages,
          runs: [],
          toolReceipts: [],
          subagents: [],
          attentionItems: [],
          latestRun: null,
          eventCursor: 1,
          eventEpoch: "ep-1",
        },
        taskMeta:
          rewoundIds.length > 0
            ? {
                rewoundMessageGroups: [
                  { checkpointId: "cp-1", anchorMessageId: null, excludedMessageIds: rewoundIds },
                ],
                todos: [],
              }
            : null,
        checkpoints: [],
        workflows: [],
        openAttentionItems: [],
        settledChoices: [],
      });

      const flattenedIds = blocks.flatMap(collectBlockMessageIds);
      assert.deepEqual(
        flattenedIds,
        messages.map((m) => m.id),
        "projected stream blocks must conserve every input message ID in chronological order",
      );

      const keys = blocks.map((b) => b.key);
      assert.equal(new Set(keys).size, keys.length, "stream block keys must be unique");

      if (pairedExpected) {
        const merged = blocks.find(
          (b) =>
            b.kind === "execution_unit" &&
            b.dispatch?.workerSessionId === `w-match-${idx}` &&
            b.updates?.items.some((u) => u.workerSessionId === `w-match-${idx}`),
        );
        assert(merged, "adjacent matching dispatch + updates must collapse into execution_unit");
      }

      if (mismatchedExpected) {
        const falseMerged = blocks.find(
          (b) =>
            b.kind === "execution_unit" &&
            b.dispatch?.workerSessionId === `w-a-${idx}` &&
            b.updates !== null,
        );
        assert.equal(falseMerged, undefined, "mismatched dispatch and updates must never merge");
      }

      if (rewoundIds.length > 0) {
        const rewoundCount = blocks
          .filter((b) => b.kind === "rewound_branch")
          .reduce((acc, b) => acc + b.messages.length, 0);
        assert.equal(rewoundCount, rewoundIds.length, "rewound turns fold into rewound_branch");
      }
    },
  );
}

function verifyDeOaAttentionAndSidebarInvariants() {
  runProperty(
    "de-oa-attention-sidebar-and-todo-invariants",
    24,
    (rng, idx) => {
      const workerA = `w-a-${idx}`;
      const workerWf = `w-wf-${idx}`;
      const subId = `sub-${idx}`;
      const activeThreadId = rng() > 0.5 ? workerA : "secretary";
      const items = [
        {
          id: `att-ready-${idx}`,
          type: "READY_FOR_REVIEW",
          status: "open",
          topicId: "t-1",
          workerSessionId: workerA,
          payload: { summary: "finished quietly" },
        },
        {
          id: `att-wf-${idx}`,
          type: "NEED_DECISION",
          status: "open",
          topicId: "t-1",
          workerSessionId: null,
          payload: { workflowRunId: `wf-${idx}`, summary: "pick branch" },
        },
        {
          id: `att-ask-${idx}`,
          type: "NEED_DECISION",
          status: "open",
          topicId: "t-1",
          workerSessionId: workerA,
          payload: { needs_user_input: "Use Redis or SQLite?", options: ["SQLite", "Redis"] },
        },
      ];
      const desk = {
        topics: [
          {
            id: "t-1",
            title: "Project 1",
            archivedAt: null,
            workflowRuns: [],
            workers: [
              {
                id: workerA,
                name: "Main Coworker",
                sessionKind: "coworker",
                workflowRunId: null,
                dismissedAt: null,
                workerState: "done",
              },
              {
                id: workerWf,
                name: "Workflow Node Worker",
                sessionKind: "coworker",
                workflowRunId: `wf-${idx}`,
                dismissedAt: null,
                workerState: "running",
              },
              {
                id: subId,
                name: "Ephemeral Scout",
                sessionKind: "subagent",
                workflowRunId: null,
                dismissedAt: null,
                workerState: "done",
              },
            ],
          },
        ],
      };
      return { idx, workerA, activeThreadId, items, desk };
    },
    ({ idx, workerA, activeThreadId, items, desk }) => {
      assert.equal(isPlainWorkerUnreadAttention(items[0]), true);
      assert.equal(isPlainWorkerUnreadAttention(items[1]), false);

      const classified = classifyAttentionItems({
        attentionItems: items,
        activeThreadId,
        effectiveTopicId: "t-1",
      });

      // Plain READY_FOR_REVIEW must NEVER appear in triage inbox or inline choice cards!
      assert(classified.unreadByWorkerId.has(workerA));
      assert(!classified.triageInboxItems.some((i) => i.id === `att-ready-${idx}`));
      assert(!classified.inlineChoiceItems.some((i) => i.id === `att-ready-${idx}`));
      const inlineIds = new Set(classified.inlineChoiceItems.map((i) => i.id));
      assert(
        classified.decisionInboxItems.every((i) => !inlineIds.has(i.id)),
        "decisionInboxItems and inlineChoiceItems must be strictly disjoint",
      );
      assert(
        classified.decisionInboxItems.some((i) => i.id === `att-wf-${idx}`),
        "workflow attention item must stay in decisionInboxItems",
      );

      if (activeThreadId === workerA) {
        assert.deepEqual(classified.autoClearUnreadIds, [`att-ready-${idx}`]);
        assert.equal(classified.composerTargetDecision?.id, `att-ask-${idx}`);
      } else {
        assert.deepEqual(classified.autoClearUnreadIds, []);
      }

      // Sidebar must exclude workflow-bound coworkers and subagents!
      const sidebar = projectSidebarTopics({
        desk,
        unreadByWorkerId: classified.unreadByWorkerId,
        triageInboxItems: classified.triageInboxItems,
      });
      assert.equal(sidebar.activeTopics.length, 1);
      assert.deepEqual(
        sidebar.activeTopics[0].coworkers.map((w) => w.id),
        [workerA],
      );
      assert.equal(sidebar.activeTopics[0].unreadCount, 1);

      // Completed todos remain visible for ProgressTracker's 2.5s settle-to-summary UX; empty todos hide it.
      const idleTodo = projectDockedTodoTracker({
        workflows: [],
        taskMeta: { todos: [{ id: "1", text: "done step", status: "done" }] },
        workerState: "done",
        subagents: [],
      });
      assert.equal(idleTodo.visible, true);
      assert.equal(idleTodo.mode, "completed");
      assert.equal(idleTodo.statusSummary, "✓ 已完成 1/1");

      const emptyTodo = projectDockedTodoTracker({
        workflows: [],
        taskMeta: { todos: [] },
        workerState: "done",
        subagents: [],
      });
      assert.equal(emptyTodo.visible, false);

      // Active workflow hides duplicate docked Todo bar (progress lives inside InlineWorkflowBlock).
      const wfTodo = projectDockedTodoTracker({
        workflows: [
          {
            id: "wf-1",
            status: "running",
            topicId: "t-1",
            blueprintId: "bp-1",
            title: "wf",
          },
        ],
        taskMeta: {
          todos: [
            { id: "1", text: "step 1", status: "in_progress" },
            { id: "2", text: "step 2", status: "pending" },
          ],
        },
        workerState: "running",
        subagents: [],
      });
      assert.equal(wfTodo.visible, false);

      // Non-workflow coworker todos still surface in docked Todo bar while running.
      const directTodo = projectDockedTodoTracker({
        workflows: [],
        taskMeta: {
          todos: [
            { id: "1", text: "direct step 1", status: "in_progress" },
            { id: "2", text: "direct step 2", status: "pending" },
          ],
        },
        workerState: "running",
        subagents: [],
      });
      assert.equal(directTodo.visible, true);
    },
  );
}

function verifyWorkflowLayoutDiffAndIme() {
  runProperty(
    "workflow-layout-diff-tree-and-ime-guards",
    16,
    (rng, idx) => ({
      idx,
      branchCount: 2 + (idx % 2),
      composing: rng() > 0.5,
      shiftKey: rng() > 0.5,
      iso: new Date(Date.UTC(2026, idx % 12, 1 + (idx % 27), idx % 24, 15, 0)).toISOString(),
    }),
    ({ idx, branchCount, composing, shiftKey, iso }) => {
      const branches = Array.from({ length: branchCount }, (_, b) => ({
        branchKey: `b${b}`,
        label: `方案 ${b}`,
        targetNodeId: `task-${b}`,
      }));
      const blueprint = {
        entryNodeId: "entry",
        nodes: [
          { nodeId: "entry", kind: "task", title: "Entry", promptTemplate: "go" },
          ...branches.map((b) => ({
            nodeId: b.targetNodeId,
            kind: "task",
            title: b.label,
            promptTemplate: "impl",
          })),
          { nodeId: "join", kind: "join", title: "Join", strategy: "human_compare_pick" },
        ],
        edges: [
          { edgeId: "e-fork", kind: "fork", fromNodeId: "entry", branches },
          ...branches.map((b, i) => ({
            edgeId: `e-join-${i}`,
            kind: "next",
            fromNodeId: b.targetNodeId,
            toNodeId: "join",
          })),
          {
            edgeId: "e-loop",
            kind: "loop",
            fromNodeId: "join",
            toNodeId: "entry",
            onCondition: "verify_failed",
            maxBounces: 2,
          },
        ],
      };

      const layout = computeWorkflowLayout(blueprint);
      assert(layout.width >= 548);
      assert.equal(layout.nodes.length, branchCount + 2);
      assert.equal(layout.loopArcs.length, 1);

      const diffLines = parseUnifiedDiffLines(
        "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -10,3 +10,4 @@\n         const a = 1;\n-        const b = 2;\n+            const b = 3;\n+        const c = 4;",
      );
      assert.equal(diffLines.filter((l) => l.kind === "add").length, 2);
      assert.equal(diffLines.filter((l) => l.kind === "del").length, 1);
      // Common 8-space indent is stripped per hunk while preserving relative 4-space nesting.
      assert.equal(diffLines[3].text, "const a = 1;");
      assert.equal(diffLines[5].text, "    const b = 3;");

      const touches = collectSessionFileTouches({
        activeThreadId: "w-1",
        streamBlocks: [
          {
            key: "b-1",
            kind: "assistant_turn",
            senderKind: "coworker",
            createdAt: "2026-01-01T00:00:00Z",
            message: { id: "m-1" },
            checkpointAnchor: {
              checkpoint: { id: "cp-1", files: [{ path: "src/a.ts" }] },
            },
            toolReceipts: [
              { id: "r1", toolName: "write_project_file", targetPath: "src/a.ts", summary: "ok" },
            ],
            touchedFiles: ["src/a.ts"],
          },
          {
            key: "b-2",
            kind: "assistant_turn",
            senderKind: "coworker",
            createdAt: "2026-01-01T00:01:00Z",
            message: { id: "m-2" },
            toolReceipts: [
              { id: "r2", toolName: "edit_project_file", targetPath: "src/a.ts", summary: "ok" },
            ],
            touchedFiles: ["src/a.ts"],
          },
        ],
        checkpoints: [
          {
            id: "cp-1",
            kind: "turn_auto",
            originMessageId: "m-1",
            taskId: "w-1",
            files: [{ path: "src/a.ts" }],
          },
          {
            id: "cp-2",
            kind: "turn_auto",
            originMessageId: "m-0",
            taskId: "w-1",
            files: [{ path: "src/b.ts" }],
          },
        ],
      });
      assert.equal(touches.get("src/a.ts")?.count, 2);
      assert.equal(touches.get("src/a.ts")?.latestBlockKey, "b-2");
      assert.equal(touches.get("src/b.ts")?.count, 1);

      const quoted = composeMessageWithQuotes(
        [
          {
            id: "q1",
            source: "file",
            label: "src/a.ts:10-12",
            excerpt: "const b = 3;\nconst c = 4;",
          },
        ],
        "请简化这里",
      );
      assert(quoted.includes("> [src/a.ts:10-12]"));
      assert(quoted.includes("> const b = 3;"));
      assert(quoted.endsWith("\n\n请简化这里"));

      const tree = buildWorkspaceHierarchy([
        { path: "src", name: "src", kind: "dir", size: 0, mtimeMs: 1, ext: "" },
        { path: "src/app.ts", name: "app.ts", kind: "file", size: 42, mtimeMs: 1, ext: ".ts" },
      ]);
      assert.equal(tree.nodes.length, 1);
      assert.equal(tree.nodes[0].children?.[0]?.path, "src/app.ts");

      const evt = {
        key: "Enter",
        shiftKey,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        keyCode: composing ? 229 : 13,
        nativeEvent: { isComposing: composing },
      };
      assert.equal(isImeComposingKeyEvent(evt, composing), composing);
      assert.equal(shouldSubmitComposerOnKeyDown(evt, composing), !composing && !shiftKey);
      assert.match(formatTimeHMS(iso), /^\d{2}:\d{2}$/);
      assert.match(formatDateTimeShort(iso), /^\d{2}-\d{2} \d{2}:\d{2}$/);

      // Protocol & envelope cleaning, tool catalog mapping, path safety, and targeted update router
      const envParsed = extractInternalEnvelopes(
        `<inherited-file-reads><file path="src/a.ts">body</file></inherited-file-reads>正文`,
      );
      assert.equal(envParsed.mainText, "正文");
      assert.equal(envParsed.envelopes.length, 1);
      assert(envParsed.envelopes[0].label.includes("1 个文件"));

      const userDecision = classifyUserMessage({
        id: `ud-${idx}`,
        author: "user",
        senderKind: "secretary",
        text: "【用户拍板决定】采用方案 A",
        createdAt: iso,
      });
      assert.equal(userDecision.kind, "user_decision");
      assert.equal(userDecision.text, "采用方案 A");

      const sysNotice = classifyUserMessage({
        id: `sn-${idx}`,
        author: "user",
        senderKind: "secretary",
        text: "[系统实证收口提示] 你已修改可执行源码（src/app.ts），请运行 run_project_script。",
        createdAt: iso,
      });
      assert.equal(sysNotice.kind, "system_notice");
      assert(!sysNotice.text.includes("run_project_script"));

      const blocked = formatBlockedToolAttempts([
        { toolName: "web_search", code: "secretary_tool_forbidden" },
      ]);
      assert(!blocked.text.includes("secretary_tool_forbidden"));
      assert(blocked.text.includes("常驻秘书不可直接执行项目工具"));
      assert.deepEqual(blocked.codes, ["secretary_tool_forbidden"]);

      const skillDisp = formatToolReceiptDisplay({
        toolName: "activate_skill",
        argsSummary: '{"name":"formal-ask-relay"}',
        argsJson: '{"name":"formal-ask-relay","resourcePath":"SKILL.md"}',
        targetPath: "",
      });
      assert.equal(skillDisp.label, "加载技能指令");
      assert(!skillDisp.summary.startsWith("{"));
      assert(skillDisp.summary.includes("formal-ask-relay"));

      const fetchDisp = formatToolReceiptDisplay({
        toolName: "web_fetch",
        argsSummary: "",
        argsJson: '{"url":"https://example.com/docs/api"}',
        targetPath: "",
      });
      assert.equal(fetchDisp.label, "读取网页");
      assert.equal(fetchDisp.summary, "example.com/docs/api");

      assert.equal(parseWorkspaceFileRef("../secret.ts"), null);
      assert.equal(parseWorkspaceFileRef("src/../../secret.ts"), null);
      assert.equal(parseWorkspaceFileRef("/etc/passwd"), null);
      assert.equal(parseWorkspaceFileRef("https://example.com/a.ts"), null);
      assert.equal(parseWorkspaceFileRef(".desk/memory/RULES.md"), null);
      assert.deepEqual(parseWorkspaceFileRef("./src/../notes/plan.md#L10-20"), {
        path: "notes/plan.md",
        startLine: 10,
        endLine: 20,
      });

      const memPlan = planDeskUpdatedRefresh(
        {
          reason: "memory_updated",
          topicId: "t-other",
          threadId: null,
          workerSessionId: null,
          attentionItemId: null,
        },
        "w-1",
        "t-1",
      );
      assert.equal(memPlan.refreshMemory, true);
      assert.equal(memPlan.refreshDesk, false);
      assert.equal(memPlan.refreshSession, false);
      assert.equal(memPlan.bumpWorkspaceTree, false);

      assert.equal(resolveRecommendedDecisionIndex(["方案 A", "方案 B"]), -1);
      assert.equal(resolveRecommendedDecisionIndex(["方案 A", "方案 B（推荐）"]), 1);
      assert.equal(resolveRecommendedDecisionIndex(["方案 A", "方案 B"], "方案 B"), 1);
      assert.equal(
        resolveRecommendedDecisionIndex(["方案 A", "方案 A（增量迁移）"], "方案 A（增量迁移）"),
        1,
      );
    },
  );
}

function verifyStreamFencingAndWorkflowVersionMerge() {
  runProperty(
    "workflow-version-merge-and-stream-run-fencing",
    16,
    (rng, idx) => ({
      idx,
      threadId: `w-fence-${idx}`,
      staleRunId: `run-old-${idx}`,
      activeRunId: `run-new-${idx}`,
      topicId: `t-wf-${idx}`,
      wfId: `wf-ver-${idx}`,
      staleDelta: `stale-delta-${Math.floor(rng() * 1000)}`,
      activeDelta: `active-delta-${Math.floor(rng() * 1000)}`,
    }),
    (s) => {
      // 1. Settled/superseded run-1 late delta must NEVER resurrect over run-2
      let streams = reduceLiveStreams(
        {},
        {
          type: "run_started",
          evt: { threadId: s.threadId, runId: s.staleRunId, role: "coworker", topicId: s.topicId },
        },
      );
      streams = reduceLiveStreams(streams, {
        type: "text_delta",
        evt: { threadId: s.threadId, runId: s.staleRunId, role: "coworker", delta: s.staleDelta },
      });
      streams = reduceLiveStreams(streams, {
        type: "clear_settled",
        threadId: s.threadId,
        runId: s.staleRunId,
      });
      streams = reduceLiveStreams(streams, {
        type: "run_started",
        evt: { threadId: s.threadId, runId: s.activeRunId, role: "coworker", topicId: s.topicId },
      });
      streams = reduceLiveStreams(streams, {
        type: "text_delta",
        evt: { threadId: s.threadId, runId: s.activeRunId, role: "coworker", delta: s.activeDelta },
      });
      // Late delta from already-settled staleRunId arrives out of order:
      streams = reduceLiveStreams(streams, {
        type: "text_delta",
        evt: { threadId: s.threadId, runId: s.staleRunId, role: "coworker", delta: s.staleDelta },
      });
      assert.equal(streams[s.threadId]?.runId, s.activeRunId);
      assert.equal(streams[s.threadId]?.text, s.activeDelta);

      // 2. Older cached workflowsByTopic must NEVER overwrite newer topic.workflowRuns
      const newerWf = {
        id: s.wfId,
        topicId: s.topicId,
        rootSnapshotId: "snap-1",
        presetId: null,
        presetSource: "builtin",
        triggerSource: "manual",
        scheduleId: null,
        stoppedByUser: false,
        title: "WF",
        status: "completed",
        blueprint: {
          title: "WF",
          entryNodeId: "n1",
          autoPromoteOnVerify: false,
          nodes: [
            {
              kind: "task",
              nodeId: "n1",
              title: "Step 1",
              agentType: "worker",
              promptTemplate: "do",
            },
          ],
          edges: [],
        },
        nodeStates: {},
        edgeBounces: {},
        branches: [],
        mergedCheckpointId: null,
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:10.000Z",
      };
      const olderWf = {
        ...newerWf,
        status: "running",
        updatedAt: "2026-12-15T00:00:01.000Z",
      };
      const topic = { id: s.topicId, archivedAt: null, workflowRuns: [newerWf] };
      const merged = collectVisibleWorkflows("secretary", [topic], topic, {
        [s.topicId]: [olderWf],
      });
      assert.equal(merged.length, 1);
      assert.equal(merged[0].status, "completed");
      assert.equal(merged[0].updatedAt, "2026-12-15T00:00:10.000Z");
    },
  );
}

function verifyRunFailureSanitizationProjectionAndLiveCleanup() {
  assert.equal(
    FailurePolicy.classify("HTTP 404 model endpoint missing").failReason,
    "model_config",
  );
  assert.equal(FailurePolicy.classify("Missing OPENAI_API_KEY in env").failReason, "model_config");
  assert.equal(FailurePolicy.classify("Invalid AI_MODE configuration").failReason, "model_config");

  const secretRaw =
    "model_error: 401 Authorization: Bearer sk-liveSecret1234567890 token=github_pat_abc123XYZ https://admin:pw99@api.local/v1?api_key=sekretKey OPENAI_API_KEY=sk-secondSecret";
  const sanitized = FailurePolicy.sanitizeFailureDetail(secretRaw);
  assert.equal(sanitized.includes("sk-liveSecret1234567890"), false);
  assert.equal(sanitized.includes("github_pat_abc123XYZ"), false);
  assert.equal(sanitized.includes("pw99"), false);
  assert.equal(sanitized.includes("sekretKey"), false);
  assert.equal(sanitized.includes("sk-secondSecret"), false);
  assert(sanitized.length > 0 && sanitized.length <= 280);

  // Non-resync session snapshot with failed latestRun clears stale liveStreams[threadId]
  let proj = createInitialDeskProjectionState({ activeThreadId: "secretary", selectedTopicId: "" });
  proj = reduceDeskProjection(proj, {
    type: "sse_run_started",
    evt: { threadId: "secretary", runId: "run-fail-1", role: "secretary", topicId: null },
  });
  proj = reduceDeskProjection(proj, {
    type: "sse_text_delta",
    evt: { threadId: "secretary", runId: "run-fail-1", role: "secretary", delta: "partial..." },
  });
  assert(Boolean(proj.liveStreams.secretary), "liveStream active before failure");

  const reqMeta = {
    gen: proj.sessionReqGen + 1,
    threadId: "secretary",
    topicId: "",
    atStreamSeq: proj.nextStreamSeq,
    isResync: false,
  };
  proj = reduceDeskProjection(proj, { type: "begin_session_sync", req: reqMeta });
  const failedSession = {
    session: { id: "secretary", sessionKind: "secretary", handoffSummary: null },
    topic: null,
    messages: [
      {
        id: "msg-u1",
        author: "user",
        senderKind: "user",
        text: "测试配置失败",
        createdAt: "2026-12-15T10:00:00.000Z",
      },
    ],
    runs: [
      {
        id: "run-fail-1",
        inputMessageId: "msg-u1",
        ownerKind: "human",
        status: "failed",
        reason: "model_config",
        detail: sanitized,
        startedAt: "2026-12-15T10:00:00.100Z",
        endedAt: "2026-12-15T10:00:00.500Z",
      },
      {
        id: "run-int-2",
        inputMessageId: "msg-u1",
        ownerKind: "human",
        status: "failed",
        reason: "interrupted",
        startedAt: "2026-12-15T10:01:00.100Z",
        endedAt: "2026-12-15T10:01:00.500Z",
      },
    ],
    toolReceipts: [],
    subagents: [],
    attentionItems: [],
    latestRun: {
      id: "run-fail-1",
      inputMessageId: "msg-u1",
      ownerKind: "human",
      status: "failed",
      reason: "model_config",
      detail: sanitized,
      startedAt: "2026-12-15T10:00:00.100Z",
      endedAt: "2026-12-15T10:00:00.500Z",
    },
    eventCursor: 2,
    eventEpoch: "ep-1",
  };
  proj = reduceDeskProjection(proj, {
    type: "receive_session_response",
    req: reqMeta,
    session: failedSession,
  });
  assert.equal(
    proj.liveStreams.secretary,
    undefined,
    "failed snapshot must clear orphan liveStream",
  );

  const blocks = projectStreamBlocks({
    activeThreadId: "secretary",
    session: failedSession,
    taskMeta: null,
    checkpoints: [],
    workflows: [],
    openAttentionItems: [],
    settledChoices: [],
  });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].kind, "user_turn");
  assert.equal(blocks[1].kind, "run_failure");
  assert.equal(blocks[1].reason, "model_config");
  assert.equal(blocks[1].detail, sanitized);
}

function verifyMultiTurnStreamResetMarkdownTablesAndTopicSelect() {
  // 1. createTurnThinkSplitter + reduceLiveStreams / reduceDeskProjection multi-turn reset
  const emitted = [];
  const splitter = createTurnThinkSplitter({
    onTextDelta: (delta, meta) => emitted.push({ delta, reset: Boolean(meta?.reset) }),
  });
  splitter.resetTurn();
  splitter.pushTextDelta("我先调用工具核查…");
  splitter.flushTurn(null);
  splitter.resetTurn();
  splitter.pushTextDelta("核查结论如下：");
  splitter.pushTextDelta("一切正常。");
  splitter.flushTurn(null);

  assert.deepEqual(emitted, [
    { delta: "我先调用工具核查…", reset: false },
    { delta: "核查结论如下：", reset: true },
    { delta: "一切正常。", reset: false },
  ]);

  let streams = reduceLiveStreams(
    {},
    {
      type: "run_started",
      evt: { threadId: "w-1", runId: "r-1", role: "coworker", topicId: "t-1" },
    },
  );
  for (const item of emitted) {
    streams = reduceLiveStreams(streams, {
      type: "text_delta",
      evt: {
        threadId: "w-1",
        runId: "r-1",
        role: "coworker",
        delta: item.delta,
        ...(item.reset ? { reset: true } : {}),
      },
    });
  }
  assert.equal(streams["w-1"]?.text, "核查结论如下：一切正常。");

  // 2. stripInternalTaskJargon / stripProtocolIds preserve newlines + normalizeMarkdownTables idempotency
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
  assert(cleaned.includes("对比结论\n\n| 字段 | 类型 |"), "must insert blank line before table");
  assert(
    cleaned.includes('| status | `"running" \\| "failed"` |'),
    "must escape pipe inside inline code within GFM table row",
  );
  assert(
    cleaned.includes('type Raw = "x" | "y";\n| not | table |'),
    "fenced code blocks must stay byte-for-byte untouched",
  );
  assert.equal(
    normalizeMarkdownTables(cleaned),
    cleaned,
    "normalizeMarkdownTables must be idempotent",
  );

  // 3. Secretary topic_created auto-select & activate_created_topic -> global unselect
  const topicPlan = planDeskUpdatedRefresh(
    { reason: "topic_created", topicId: "topic-new", threadId: null, workerSessionId: null },
    "secretary",
    "",
  );
  assert.equal(topicPlan.selectTopicId, "topic-new");
  assert.equal(topicPlan.refreshSession, true);

  const workerTopicPlan = planDeskUpdatedRefresh(
    { reason: "topic_created", topicId: "topic-new", threadId: null, workerSessionId: null },
    "worker-1",
    "topic-old",
  );
  assert.equal(workerTopicPlan.selectTopicId, null);

  let navProj = createInitialDeskProjectionState({
    activeThreadId: "secretary",
    selectedTopicId: "",
  });
  navProj = reduceDeskProjection(navProj, {
    type: "activate_created_topic",
    topic: {
      id: "topic-new",
      title: "新项目",
      capabilityPackIds: [],
      autoDispatch: true,
      workspacePath: null,
      memoryDoc: "",
      stages: [],
      archivedAt: null,
      activeCoworkerCount: 0,
      maxActiveCoworkers: 4,
      workers: [],
      workflowRuns: [],
    },
  });
  assert.equal(navProj.selectedTopicId, "topic-new");
  navProj = reduceDeskProjection(navProj, { type: "select_topic", topicId: "" });
  assert.equal(navProj.selectedTopicId, "");
}

export default function verifyWebProjectionParsersPbt() {
  verifyParsersXmlRoundtripAndFuzz();
  verifyStreamProjectionConservationAndRewind();
  verifyDeOaAttentionAndSidebarInvariants();
  verifyWorkflowLayoutDiffAndIme();
  verifyStreamFencingAndWorkflowVersionMerge();
  verifyRunFailureSanitizationProjectionAndLiveCleanup();
  verifyMultiTurnStreamResetMarkdownTablesAndTopicSelect();
}

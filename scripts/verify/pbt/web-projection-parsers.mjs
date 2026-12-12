import assert from "node:assert/strict";
import {
  classifyAttentionItems,
  isPlainWorkerUnreadAttention,
  projectDockedTodoTracker,
  projectSidebarTopics,
  projectStreamBlocks,
} from "../../../dist/web/state/desk-view-model.js";
import {
  buildWorkspaceHierarchy,
  formatDateTimeShort,
  formatTimeHMS,
  parseDeskDispatchMessage,
  parseDeskUpdatesMessage,
  parseUnifiedDiffLines,
} from "../../../dist/web/state/parsers.js";
import {
  isImeComposingKeyEvent,
  shouldSubmitComposerOnKeyDown,
} from "../../../dist/web/state/use-draft-buffer.js";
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
        memoryItems: [],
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

      // Idle single-turn session hides docked Todo bar.
      const idleTodo = projectDockedTodoTracker({
        workflows: [],
        taskMeta: { todos: [{ id: "1", text: "done step", status: "done" }] },
        workerState: "done",
        subagents: [],
      });
      assert.equal(idleTodo.visible, false);
    },
  );
}

function verifyWorkflowLayoutDiffAndIme() {
  runProperty(
    "workflow-layout-diff-tree-and-ime-guards",
    16,
    (rng, idx) => ({
      branchCount: 2 + (idx % 2),
      composing: rng() > 0.5,
      shiftKey: rng() > 0.5,
      iso: new Date(Date.UTC(2026, idx % 12, 1 + (idx % 27), idx % 24, 15, 0)).toISOString(),
    }),
    ({ branchCount, composing, shiftKey, iso }) => {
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
        "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;",
      );
      assert.equal(diffLines.filter((l) => l.kind === "add").length, 2);
      assert.equal(diffLines.filter((l) => l.kind === "del").length, 1);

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
    },
  );
}

export default function verifyWebProjectionParsersPbt() {
  verifyParsersXmlRoundtripAndFuzz();
  verifyStreamProjectionConservationAndRewind();
  verifyDeOaAttentionAndSidebarInvariants();
  verifyWorkflowLayoutDiffAndIme();
}

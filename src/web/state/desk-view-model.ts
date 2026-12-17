import type {
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
} from "../../contracts/desk-views.js";
import type {
  AssistantMessage,
  AttentionItem,
  DeskWorkerSummary,
  Message,
  Run,
  UserMessage,
} from "../../contracts/domain.js";
import type { RunFailure } from "../../contracts/session-state.js";
import type { WorkflowRunSummary } from "../../contracts/workflow-schemas.js";
import type {
  Checkpoint,
  DeskTurnToolReceipt,
  StageSubagentSummary,
  TaskMeta,
} from "../../contracts/workspace-schemas.js";
import {
  type ParsedDeskDispatch,
  type ParsedDeskUpdates,
  parseDeskDispatchMessage,
  parseDeskUpdatesMessage,
} from "./parsers.js";

export {
  type DockedTodoProjection,
  projectDockedTodoTracker,
} from "./docked-todo-projection.js";
export {
  type LiveStreamAction,
  type LiveThreadStream,
  reduceLiveStreams,
} from "./live-stream-reducer.js";

export interface CheckpointAnchorView {
  readonly checkpoint: Checkpoint;
  readonly ordinal: number;
  readonly changedFileCount: number;
}

export interface SettledChoiceRecord {
  readonly id: string;
  readonly threadId: string;
  readonly topicId: string;
  readonly label: string;
  readonly detail: string;
  readonly createdAt: string;
}

export type StreamBlock =
  | {
      readonly kind: "user_turn";
      readonly key: string;
      readonly createdAt: string;
      readonly message: UserMessage;
    }
  | {
      readonly kind: "assistant_turn";
      readonly key: string;
      readonly createdAt: string;
      readonly message: AssistantMessage;
      readonly durationMs: number | null;
      readonly toolReceipts: readonly DeskTurnToolReceipt[];
      readonly subagents: readonly StageSubagentSummary[];
      readonly checkpointAnchor: CheckpointAnchorView | null;
    }
  | {
      readonly kind: "execution_unit";
      readonly key: string;
      readonly createdAt: string;
      readonly dispatchMsg: Message | null;
      readonly dispatch: ParsedDeskDispatch | null;
      readonly updatesMsg: UserMessage | null;
      readonly updates: ParsedDeskUpdates | null;
      readonly checkpointAnchor: CheckpointAnchorView | null;
    }
  | {
      readonly kind: "workflow_run";
      readonly key: string;
      readonly createdAt: string;
      readonly run: WorkflowRunSummary;
      readonly openAttention: AttentionItem | null;
      readonly checkpointAnchor: CheckpointAnchorView | null;
    }
  | {
      readonly kind: "rewound_branch";
      readonly key: string;
      readonly createdAt: string;
      readonly messages: readonly Message[];
    }
  | {
      readonly kind: "run_failure";
      readonly key: string;
      readonly runId: string;
      readonly inputMessageId: string;
      readonly createdAt: string;
      readonly reason: RunFailure;
      readonly detail?: string | undefined;
    }
  | {
      readonly kind: "settled_choice";
      readonly key: string;
      readonly createdAt: string;
      readonly record: SettledChoiceRecord;
    };

export interface SidebarTopicEntry {
  readonly topic: DeskTopicView;
  readonly coworkers: readonly DeskWorkerSummary[];
  readonly unreadCount: number;
  readonly blockerCount: number;
}

export interface AttentionClassification {
  readonly unreadByWorkerId: ReadonlyMap<string, AttentionItem>;
  readonly autoClearUnreadIds: readonly string[];
  readonly triageInboxItems: readonly AttentionItem[];
  readonly decisionInboxItems: readonly AttentionItem[];
  readonly inlineChoiceItems: readonly AttentionItem[];
  readonly composerTargetDecision: AttentionItem | null;
}

function getWorkflowRunIdFromAttention(item: AttentionItem): string | null {
  const wfId = (item.payload as { workflowRunId?: unknown }).workflowRunId;
  return typeof wfId === "string" && wfId.length > 0 ? wfId : null;
}

export function isPlainWorkerUnreadAttention(item: AttentionItem): boolean {
  return (
    item.status === "open" &&
    item.type === "READY_FOR_REVIEW" &&
    getWorkflowRunIdFromAttention(item) === null
  );
}

function resolveComposerDecision(
  inlineItems: readonly AttentionItem[],
  activeThreadId: string,
): AttentionItem | null {
  const candidates = inlineItems.filter((item) => item.type === "NEED_DECISION");
  if (activeThreadId !== "secretary") {
    return candidates.find((d) => d.workerSessionId === activeThreadId) ?? null;
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export function classifyAttentionItems(params: {
  readonly attentionItems: readonly AttentionItem[];
  readonly activeThreadId: string;
  readonly effectiveTopicId: string;
}): AttentionClassification {
  const unreadByWorkerId = new Map<string, AttentionItem>();
  const autoClearUnreadIds: string[] = [];
  const triageInboxItems: AttentionItem[] = [];
  const decisionInboxItems: AttentionItem[] = [];
  const inlineChoiceItems: AttentionItem[] = [];
  const isSecretary = params.activeThreadId === "secretary";

  for (const item of params.attentionItems) {
    if (item.status !== "open") continue;
    if (isPlainWorkerUnreadAttention(item)) {
      if (item.workerSessionId) {
        unreadByWorkerId.set(item.workerSessionId, item);
        if (item.workerSessionId === params.activeThreadId) autoClearUnreadIds.push(item.id);
      }
      continue;
    }

    triageInboxItems.push(item);
    const hasWorkflow = getWorkflowRunIdFromAttention(item) !== null;
    const inScope = isSecretary
      ? !params.effectiveTopicId || item.topicId === params.effectiveTopicId
      : item.workerSessionId === params.activeThreadId;
    if (!hasWorkflow && inScope) {
      inlineChoiceItems.push(item);
    } else {
      decisionInboxItems.push(item);
    }
  }

  return {
    unreadByWorkerId,
    autoClearUnreadIds,
    triageInboxItems,
    decisionInboxItems,
    inlineChoiceItems,
    composerTargetDecision: resolveComposerDecision(inlineChoiceItems, params.activeThreadId),
  };
}

export function projectSidebarTopics(params: {
  readonly desk: DeskSnapshot | null;
  readonly unreadByWorkerId: ReadonlyMap<string, AttentionItem>;
  readonly triageInboxItems: readonly AttentionItem[];
}): {
  readonly activeTopics: readonly SidebarTopicEntry[];
  readonly archivedTopics: readonly SidebarTopicEntry[];
} {
  if (!params.desk) return { activeTopics: [], archivedTopics: [] };

  const blockerByTopic = new Map<string, number>();
  for (const item of params.triageInboxItems) {
    blockerByTopic.set(item.topicId, (blockerByTopic.get(item.topicId) ?? 0) + 1);
  }

  const activeTopics: SidebarTopicEntry[] = [];
  const archivedTopics: SidebarTopicEntry[] = [];

  for (const topic of params.desk.topics) {
    const coworkers = topic.workers.filter(
      (w) => w.sessionKind === "coworker" && w.workflowRunId === null && w.dismissedAt === null,
    );
    const entry: SidebarTopicEntry = {
      topic,
      coworkers,
      unreadCount: coworkers.filter((w) => params.unreadByWorkerId.has(w.id)).length,
      blockerCount: blockerByTopic.get(topic.id) ?? 0,
    };
    if (topic.archivedAt) archivedTopics.push(entry);
    else activeTopics.push(entry);
  }

  return { activeTopics, archivedTopics };
}

function buildCheckpointAnchorMap(
  checkpoints: readonly Checkpoint[],
): Map<string, CheckpointAnchorView> {
  const asc = [...checkpoints].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ordinalByTopic = new Map<string, number>();
  const out = new Map<string, CheckpointAnchorView>();
  for (const cp of asc) {
    const nextOrdinal = (ordinalByTopic.get(cp.topicId) ?? 0) + 1;
    ordinalByTopic.set(cp.topicId, nextOrdinal);
    out.set(cp.id, {
      checkpoint: cp,
      ordinal: nextOrdinal,
      changedFileCount: cp.files.length,
    });
  }
  return out;
}

function computeRunDurationMs(run: Run | undefined, fallbackEndIso: string): number | null {
  if (!run) return null;
  const startMs = Date.parse(run.startedAt);
  const endMs = Date.parse(run.status === "running" ? fallbackEndIso : run.endedAt);
  return endMs >= startMs ? endMs - startMs : null;
}

interface AssistantTurnWindow {
  readonly msgId: string;
  readonly startAt: string;
  readonly nextUserAt: string | null;
}

function buildAssistantTurnWindows(
  messages: readonly Message[],
  rewoundIds: ReadonlySet<string>,
): AssistantTurnWindow[] {
  const active = messages.filter((m) => !rewoundIds.has(m.id));
  const windows: AssistantTurnWindow[] = [];
  let turnStart = "";
  for (let i = 0; i < active.length; i += 1) {
    const m = active[i];
    if (!m) continue;
    if (m.author === "user") {
      turnStart = m.createdAt;
      continue;
    }
    let nextUserAt: string | null = null;
    for (let j = i + 1; j < active.length; j += 1) {
      const next = active[j];
      if (next?.author === "user") {
        nextUserAt = next.createdAt;
        break;
      }
    }
    windows.push({ msgId: m.id, startAt: turnStart, nextUserAt });
  }
  return windows;
}

function matchCheckpointToAssistantTurns(
  windows: readonly AssistantTurnWindow[],
  checkpoints: readonly Checkpoint[],
  anchorMap: ReadonlyMap<string, CheckpointAnchorView>,
  claimedIds: Set<string>,
): Map<string, CheckpointAnchorView> {
  const out = new Map<string, CheckpointAnchorView>();
  const asc = [...checkpoints].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const cp of asc) {
    if (claimedIds.has(cp.id) || cp.kind === "rewind_backup") continue;
    const anchor = anchorMap.get(cp.id);
    if (!anchor) continue;
    const picked =
      windows.find(
        (w) =>
          !out.has(w.msgId) &&
          cp.createdAt >= w.startAt &&
          (w.nextUserAt === null || cp.createdAt <= w.nextUserAt),
      ) ?? windows.find((w) => !out.has(w.msgId));
    if (picked) {
      out.set(picked.msgId, anchor);
      claimedIds.add(cp.id);
    }
  }
  return out;
}

function claimWorkerCheckpointAnchor(
  workerSessionId: string,
  checkpoints: readonly Checkpoint[],
  anchorMap: ReadonlyMap<string, CheckpointAnchorView>,
  claimedCheckpoints: Set<string>,
): CheckpointAnchorView | null {
  const unitCp = checkpoints.find(
    (cp) =>
      !claimedCheckpoints.has(cp.id) &&
      cp.taskId === workerSessionId &&
      cp.kind !== "rewind_backup",
  );
  const anchor = unitCp ? (anchorMap.get(unitCp.id) ?? null) : null;
  if (anchor) claimedCheckpoints.add(anchor.checkpoint.id);
  return anchor;
}

function pairNextUpdates(
  dispatch: ParsedDeskDispatch,
  nextMsg: Message | undefined,
  rewoundIds: ReadonlySet<string>,
): {
  readonly updatesMsg: UserMessage;
  readonly updates: ParsedDeskUpdates;
} | null {
  if (nextMsg?.author !== "user" || rewoundIds.has(nextMsg.id)) return null;
  const updates = parseDeskUpdatesMessage(nextMsg.text);
  if (!updates) return null;
  const matchesWorker =
    !dispatch.workerSessionId ||
    updates.items.some((u) => u.workerSessionId === dispatch.workerSessionId);
  return matchesWorker ? { updatesMsg: nextMsg, updates } : null;
}

function resolveUpdatesAnchor(
  updates: ParsedDeskUpdates | null,
  fallbackWorkerId: string,
  checkpoints: readonly Checkpoint[],
  anchorMap: ReadonlyMap<string, CheckpointAnchorView>,
  claimedCheckpoints: Set<string>,
): CheckpointAnchorView | null {
  const explicitCpId = updates?.items.find((u) => Boolean(u.checkpointId))?.checkpointId ?? "";
  let anchor: CheckpointAnchorView | null = null;
  if (explicitCpId && !claimedCheckpoints.has(explicitCpId)) {
    anchor = anchorMap.get(explicitCpId) ?? null;
    if (anchor) claimedCheckpoints.add(anchor.checkpoint.id);
  }
  if (!anchor) {
    const workerId = fallbackWorkerId || updates?.items[0]?.workerSessionId || "";
    if (workerId) {
      anchor = claimWorkerCheckpointAnchor(workerId, checkpoints, anchorMap, claimedCheckpoints);
    }
  }
  return anchor;
}

function tryConsumeDispatchOrUpdate(params: {
  readonly msg: Message;
  readonly nextMsg: Message | undefined;
  readonly rewoundIds: ReadonlySet<string>;
  readonly checkpoints: readonly Checkpoint[];
  readonly anchorMap: ReadonlyMap<string, CheckpointAnchorView>;
  readonly claimedCheckpoints: Set<string>;
}): { readonly block: StreamBlock; readonly step: number } | null {
  const { msg } = params;
  const dispatch = parseDeskDispatchMessage(msg.text);
  const paired = dispatch ? pairNextUpdates(dispatch, params.nextMsg, params.rewoundIds) : null;

  if (dispatch && paired) {
    const anchor = resolveUpdatesAnchor(
      paired.updates,
      dispatch.workerSessionId,
      params.checkpoints,
      params.anchorMap,
      params.claimedCheckpoints,
    );
    return {
      step: 2,
      block: {
        kind: "execution_unit",
        key: `exec-${msg.id}-${paired.updatesMsg.id}`,
        createdAt: paired.updatesMsg.createdAt,
        dispatchMsg: msg,
        dispatch,
        updatesMsg: paired.updatesMsg,
        updates: paired.updates,
        checkpointAnchor: anchor,
      },
    };
  }

  const soloUpdates = !dispatch && msg.author === "user" ? parseDeskUpdatesMessage(msg.text) : null;
  if (!dispatch && !soloUpdates) return null;
  const soloAnchor = soloUpdates
    ? resolveUpdatesAnchor(
        soloUpdates,
        "",
        params.checkpoints,
        params.anchorMap,
        params.claimedCheckpoints,
      )
    : null;
  return {
    step: 1,
    block: {
      kind: "execution_unit",
      key: `exec-${msg.id}`,
      createdAt: msg.createdAt,
      dispatchMsg: dispatch ? msg : null,
      dispatch,
      updatesMsg: soloUpdates && msg.author === "user" ? msg : null,
      updates: soloUpdates,
      checkpointAnchor: soloAnchor,
    },
  };
}

function findFailedRunAnchorIndex(
  messageBlocks: readonly StreamBlock[],
  failedRun: Extract<Run, { status: "failed" }>,
): number {
  for (let i = messageBlocks.length - 1; i >= 0; i -= 1) {
    const b = messageBlocks[i];
    if (b?.kind === "assistant_turn" && b.message.runId === failedRun.id) {
      return i;
    }
  }
  return messageBlocks.findIndex(
    (b) =>
      (b.kind === "user_turn" && b.message.id === failedRun.inputMessageId) ||
      (b.kind === "execution_unit" &&
        (b.dispatchMsg?.id === failedRun.inputMessageId ||
          b.updatesMsg?.id === failedRun.inputMessageId)),
  );
}

function attachFailedRunBlocks(
  messageBlocks: StreamBlock[],
  runs: readonly Run[],
  rewoundIds: ReadonlySet<string>,
): void {
  const failedRunsChronological = [...runs]
    .reverse()
    .filter(
      (r): r is Extract<Run, { status: "failed" }> =>
        r.status === "failed" && r.reason !== "interrupted" && !rewoundIds.has(r.inputMessageId),
    );
  for (const failedRun of failedRunsChronological) {
    const targetIdx = findFailedRunAnchorIndex(messageBlocks, failedRun);
    const anchorBlock = targetIdx >= 0 ? messageBlocks[targetIdx] : undefined;
    const failureBlock: StreamBlock = {
      kind: "run_failure",
      key: `run-fail-${failedRun.id}`,
      runId: failedRun.id,
      inputMessageId: failedRun.inputMessageId,
      createdAt: anchorBlock ? anchorBlock.createdAt : failedRun.endedAt || failedRun.startedAt,
      reason: failedRun.reason,
      ...(failedRun.detail ? { detail: failedRun.detail } : {}),
    };
    if (targetIdx >= 0) {
      messageBlocks.splice(targetIdx + 1, 0, failureBlock);
    } else {
      messageBlocks.push(failureBlock);
    }
  }
}

export function projectStreamBlocks(params: {
  readonly activeThreadId: string;
  readonly session: DeskSessionSnapshot | null;
  readonly taskMeta?: TaskMeta | null | undefined;
  readonly checkpoints: readonly Checkpoint[];
  readonly workflows: readonly WorkflowRunSummary[];
  readonly openAttentionItems: readonly AttentionItem[];
  readonly settledChoices: readonly SettledChoiceRecord[];
}): readonly StreamBlock[] {
  const { session } = params;
  if (!session || session.session.id !== params.activeThreadId) return [];

  const anchorMap = buildCheckpointAnchorMap(params.checkpoints);
  const claimedCheckpoints = new Set<string>();
  const rewoundIds = new Set(
    (params.taskMeta?.rewoundMessageGroups ?? []).flatMap((g) => g.excludedMessageIds),
  );
  const runById = new Map(session.runs.map((r) => [r.id, r]));

  const workflowBlocks: StreamBlock[] = params.workflows.map((wf) => {
    const mergedAnchor = wf.mergedCheckpointId
      ? (anchorMap.get(wf.mergedCheckpointId) ?? null)
      : null;
    if (mergedAnchor) claimedCheckpoints.add(mergedAnchor.checkpoint.id);
    const openAtt =
      params.openAttentionItems.find(
        (a) => a.status === "open" && getWorkflowRunIdFromAttention(a) === wf.id,
      ) ?? null;
    return {
      kind: "workflow_run",
      key: `workflow-${wf.id}`,
      createdAt: wf.createdAt,
      run: wf,
      openAttention: openAtt,
      checkpointAnchor: mergedAnchor,
    };
  });

  const sessionCps = params.checkpoints.filter((c) =>
    params.activeThreadId === "secretary"
      ? c.parentSessionId === "secretary"
      : c.taskId === params.activeThreadId,
  );
  const assistantWindows = buildAssistantTurnWindows(session.messages, rewoundIds);
  const assistantAnchors = matchCheckpointToAssistantTurns(
    assistantWindows,
    sessionCps,
    anchorMap,
    claimedCheckpoints,
  );

  const subagentsAssigned = new Set<string>();
  const messageBlocks: StreamBlock[] = [];
  const msgs = session.messages;
  let idx = 0;

  while (idx < msgs.length) {
    const msg = msgs[idx];
    if (!msg) break;
    if (rewoundIds.has(msg.id)) {
      const group: Message[] = [msg];
      let nextIdx = idx + 1;
      while (nextIdx < msgs.length) {
        const candidate = msgs[nextIdx];
        if (!candidate || !rewoundIds.has(candidate.id)) break;
        group.push(candidate);
        nextIdx += 1;
      }
      messageBlocks.push({
        kind: "rewound_branch",
        key: `rewound-${msg.id}`,
        createdAt: msg.createdAt,
        messages: group,
      });
      idx = nextIdx;
    } else {
      const envelope = tryConsumeDispatchOrUpdate({
        msg,
        nextMsg: msgs[idx + 1],
        rewoundIds,
        checkpoints: params.checkpoints,
        anchorMap,
        claimedCheckpoints,
      });
      if (envelope) {
        messageBlocks.push(envelope.block);
        idx += envelope.step;
        continue;
      }
      if (msg.author === "user") {
        messageBlocks.push({
          kind: "user_turn",
          key: `msg-${msg.id}`,
          createdAt: msg.createdAt,
          message: msg,
        });
        idx += 1;
        continue;
      }
      const run = runById.get(msg.runId);
      const anchor = assistantAnchors.get(msg.id) ?? null;
      const turnSubagents = run
        ? session.subagents.filter((sub) => {
            if (subagentsAssigned.has(sub.threadId)) return false;
            const inWin = sub.createdAt >= run.startedAt && sub.createdAt <= msg.createdAt;
            if (inWin) subagentsAssigned.add(sub.threadId);
            return inWin;
          })
        : [];
      messageBlocks.push({
        kind: "assistant_turn",
        key: `msg-${msg.id}`,
        createdAt: msg.createdAt,
        message: msg,
        durationMs: computeRunDurationMs(run, msg.createdAt),
        toolReceipts: session.toolReceipts.filter((r) => r.runId === msg.runId),
        subagents: turnSubagents,
        checkpointAnchor: anchor,
      });
      idx += 1;
    }
  }

  attachFailedRunBlocks(messageBlocks, session.runs, rewoundIds);

  const settledBlocks: StreamBlock[] = params.settledChoices
    .filter((c) => params.activeThreadId === "secretary" || c.threadId === params.activeThreadId)
    .map((record) => ({
      kind: "settled_choice",
      key: `settled-${record.id}`,
      createdAt: record.createdAt,
      record,
    }));

  return [...messageBlocks, ...workflowBlocks, ...settledBlocks].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
}

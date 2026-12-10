import type { DatabaseSync } from "node:sqlite";
import type {
  MemoryItem,
  MemorySummaryItem,
  Message,
  Topic,
  WorkerSession,
} from "../contracts/index.js";
import { listRecentCheckpointSummariesForRelay } from "../state/checkpoints.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import {
  listActiveExperienceIndexForPrompt,
  listActiveRulesForPrompt,
  listMemoryItems,
} from "../state/memory.js";
import {
  getStandaloneSessionRow,
  getThreadHandoffContext,
  listMessagesSinceHandoffBoundary,
  listStandaloneSessionRows,
} from "../state/standalone-sessions.js";
import { getTaskMeta, isMessageExcludedByRewind } from "../state/task-meta.js";
import type { DeskSituationSnapshot } from "./desk-types.js";
import { resolveSessionRollThreshold } from "./session-handoff.js";

export interface RawCheckpointRelay {
  id: string;
  stage: string | null;
  kind: string;
  intentSummary: string;
  decisionNotes: string;
  files: string[];
  createdAt: string;
}

export interface RawDispatcherContextData {
  kind: "dispatcher";
  threadId: string;
  name: string;
  sessionKind: "secretary" | "standalone";
  topicId: string | null;
  topicTitle: string | null;
  history: readonly Message[];
  handoffSummary: string | null;
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  situation: DeskSituationSnapshot;
  hasActiveRun: boolean;
  rollThresholdTokens: number;
}

export interface RawWorkerContextData {
  kind: "worker";
  threadId: string;
  name: string;
  sessionKind: "worker";
  topic: Topic;
  worker: WorkerSession;
  history: readonly Message[];
  hardRules: { global: readonly MemoryItem[]; topic: readonly MemoryItem[] };
  memoryIndex: readonly MemorySummaryItem[];
  recentCheckpoints: readonly RawCheckpointRelay[];
  hasActiveRun: boolean;
  isHumanTakeover: boolean;
}

export type RawSessionContextData = RawDispatcherContextData | RawWorkerContextData;

export interface CollectedSessionContextData {
  current: RawSessionContextData;
  peers: RawSessionContextData[];
}

const ACTIVE_WORKER_PRIORITY: Record<string, number> = {
  running: 0,
  waiting_user: 1,
  human_taken_over: 2,
  stalled: 3,
  paused: 4,
  idle: 5,
  done: 6,
};

function buildDispatcherData(
  db: DatabaseSync,
  store: CommandDeskStore,
  env: NodeJS.ProcessEnv,
  input: {
    threadId: string;
    name: string;
    sessionKind: "secretary" | "standalone";
    topicId: string | null;
    topicTitle: string | null;
    activeTopicIds: ReadonlySet<string>;
    situation: DeskSituationSnapshot;
    preferredTopicId?: string;
  },
): RawDispatcherContextData {
  const history = listMessagesSinceHandoffBoundary(db, input.threadId);
  const handoff = getThreadHandoffContext(db, input.threadId);
  const scopedTopicId = input.preferredTopicId || input.topicId || null;
  const rules = listActiveRulesForPrompt(db, scopedTopicId);
  const topicRules = scopedTopicId
    ? rules.topicRules
    : listMemoryItems(db, {
        scope: "topic",
        kind: "rule",
        status: "active",
        limit: 20,
      }).filter((item) => item.topicId !== null && input.activeTopicIds.has(item.topicId));

  return {
    kind: "dispatcher",
    threadId: input.threadId,
    name: input.name,
    sessionKind: input.sessionKind,
    topicId: input.topicId,
    topicTitle: input.topicTitle,
    history,
    handoffSummary: handoff.handoffSummary,
    hardRules: {
      global: rules.globalRules,
      topic: topicRules,
    },
    situation: input.situation,
    hasActiveRun: Boolean(store.getActiveRunId(input.threadId)),
    rollThresholdTokens: resolveSessionRollThreshold(env),
  };
}

function buildWorkerData(
  db: DatabaseSync,
  store: CommandDeskStore,
  worker: WorkerSession,
  topic: Topic,
): RawWorkerContextData {
  const taskMeta = getTaskMeta(db, worker.id);
  const history = listMessagesSinceHandoffBoundary(db, worker.id).filter(
    (m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups),
  );
  const rules = listActiveRulesForPrompt(db, topic.id);
  const memoryIndex = listActiveExperienceIndexForPrompt(db, topic.id, 12);
  const recentCheckpoints = listRecentCheckpointSummariesForRelay(db, topic.id, 5);
  return {
    kind: "worker",
    threadId: worker.id,
    name: worker.name,
    sessionKind: "worker",
    topic,
    worker,
    history,
    hardRules: {
      global: rules.globalRules,
      topic: rules.topicRules,
    },
    memoryIndex,
    recentCheckpoints,
    hasActiveRun: Boolean(store.getActiveRunId(worker.id)),
    isHumanTakeover: worker.workerState === "human_taken_over",
  };
}

/**
 * Collects raw prompt-assembly state for the active session and its peer sessions
 * inside a single read transaction so runtime can compute exact context telemetry.
 */
export function collectSessionContextData(
  db: DatabaseSync,
  store: CommandDeskStore,
  env: NodeJS.ProcessEnv,
  threadId: string,
  preferredTopicId?: string,
  options?: { includePeers?: boolean },
): CollectedSessionContextData | null {
  return store.transaction(() => {
    const allTopics = store.listTopics();
    const activeTopics = allTopics.filter((t) => !t.archivedAt);
    const topicMap = new Map(allTopics.map((t) => [t.id, t]));
    const activeTopicIds = new Set(activeTopics.map((t) => t.id));
    const openItems = store.listAttentionItems({ status: "open" });

    const workersByTopic = new Map<string, WorkerSession[]>();
    for (const topic of activeTopics) {
      workersByTopic.set(topic.id, store.listWorkerSessions(topic.id));
    }

    const situation: DeskSituationSnapshot = {
      openAttentionCount: openItems.length,
      topics: activeTopics.map((topic) => {
        const workers = workersByTopic.get(topic.id) ?? [];
        return {
          topicId: topic.id,
          title: topic.title,
          openAttentionCount: openItems.filter((item) => item.topicId === topic.id).length,
          workers: workers.map((w) => ({
            workerSessionId: w.id,
            name: w.name,
            state: w.workerState,
            latestReceiptOneLiner: w.lastReceipt?.summary ?? null,
          })),
        };
      }),
    };

    const secretarySession = store.ensureSecretarySession();
    let current: RawSessionContextData | null = null;
    let focusTopicId: string | null = preferredTopicId || null;

    if (threadId === "secretary") {
      current = buildDispatcherData(db, store, env, {
        threadId: secretarySession.id,
        name: "常驻秘书",
        sessionKind: "secretary",
        topicId: null,
        topicTitle: null,
        activeTopicIds,
        situation,
        ...(preferredTopicId ? { preferredTopicId } : {}),
      });
    } else {
      const standalone = getStandaloneSessionRow(db, threadId);
      if (standalone) {
        const topic = standalone.topicId ? (topicMap.get(standalone.topicId) ?? null) : null;
        focusTopicId = preferredTopicId || standalone.topicId || focusTopicId;
        current = buildDispatcherData(db, store, env, {
          threadId: standalone.id,
          name: standalone.name,
          sessionKind: "standalone",
          topicId: standalone.topicId,
          topicTitle: topic?.title ?? null,
          activeTopicIds,
          situation,
          ...(focusTopicId ? { preferredTopicId: focusTopicId } : {}),
        });
      } else {
        const worker = store.getWorkerSession(threadId);
        if (!worker) return null;
        const topic = topicMap.get(worker.topicId) ?? store.getTopic(worker.topicId);
        if (!topic) return null;
        focusTopicId = worker.topicId;
        current = buildWorkerData(db, store, worker, topic);
      }
    }

    if (options?.includePeers === false) {
      return { current, peers: [] };
    }

    const standaloneRows = listStandaloneSessionRows(db);

    const peers: RawSessionContextData[] = [];
    const seenIds = new Set<string>();
    const addPeer = (item: RawSessionContextData) => {
      if (seenIds.has(item.threadId)) return;
      seenIds.add(item.threadId);
      peers.push(item);
    };

    if (current.threadId === "secretary") {
      addPeer(current);
    } else {
      addPeer(
        buildDispatcherData(db, store, env, {
          threadId: secretarySession.id,
          name: "常驻秘书",
          sessionKind: "secretary",
          topicId: null,
          topicTitle: null,
          activeTopicIds,
          situation,
          ...(focusTopicId ? { preferredTopicId: focusTopicId } : {}),
        }),
      );
    }

    const standaloneCandidates = [
      ...(current.sessionKind === "standalone"
        ? standaloneRows.filter((s) => s.id === current.threadId)
        : []),
      ...standaloneRows.filter((s) => s.id !== current.threadId),
    ].slice(0, 2);

    for (const st of standaloneCandidates) {
      if (st.id === current.threadId) {
        addPeer(current);
      } else {
        const stTopic = st.topicId ? (topicMap.get(st.topicId) ?? null) : null;
        addPeer(
          buildDispatcherData(db, store, env, {
            threadId: st.id,
            name: st.name,
            sessionKind: "standalone",
            topicId: st.topicId,
            topicTitle: stTopic?.title ?? null,
            activeTopicIds,
            situation,
            ...(st.topicId ? { preferredTopicId: st.topicId } : {}),
          }),
        );
      }
    }

    const allActiveWorkers: Array<{ worker: WorkerSession; topic: Topic }> = [];
    for (const topic of activeTopics) {
      for (const worker of workersByTopic.get(topic.id) ?? []) {
        allActiveWorkers.push({ worker, topic });
      }
    }
    allActiveWorkers.sort((a, b) => {
      const aCurrent = a.worker.id === current.threadId ? 0 : 1;
      const bCurrent = b.worker.id === current.threadId ? 0 : 1;
      if (aCurrent !== bCurrent) return aCurrent - bCurrent;
      const aFocus = focusTopicId && a.topic.id === focusTopicId ? 0 : 1;
      const bFocus = focusTopicId && b.topic.id === focusTopicId ? 0 : 1;
      if (aFocus !== bFocus) return aFocus - bFocus;
      const aPrio = ACTIVE_WORKER_PRIORITY[a.worker.workerState] ?? 9;
      const bPrio = ACTIVE_WORKER_PRIORITY[b.worker.workerState] ?? 9;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return b.worker.updatedAt.localeCompare(a.worker.updatedAt);
    });

    for (const { worker, topic } of allActiveWorkers.slice(0, 6)) {
      if (worker.id === current.threadId) {
        addPeer(current);
      } else {
        addPeer(buildWorkerData(db, store, worker, topic));
      }
    }

    if (current.sessionKind === "worker" && !seenIds.has(current.threadId)) {
      addPeer(current);
    }

    return { current, peers };
  }, "BEGIN");
}

import type { Topic, WorkerSession } from "../../shared/session-protocol.js";
import type { MemoryStore } from "../memory/memory.js";
import type { WorkspaceEngine } from "../workspace/workspace-engine.js";
import type {
  CollectedSessionContextData,
  DeskSituationSnapshot,
  RawDispatcherContextData,
  RawSessionContextData,
  RawWorkerContextData,
} from "./driver-port.js";
import { resolveSessionRollThreshold } from "./session-handoff.js";
import type { SessionStore } from "./session-store.js";
import { isMessageExcludedByRewind } from "./task-meta.js";

const ACTIVE_WORKER_PRIORITY: Record<string, number> = {
  running: 0,
  waiting_user: 1,
  stalled: 2,
  paused: 3,
  idle: 4,
  done: 5,
};

function buildDispatcherData(
  store: SessionStore,
  env: NodeJS.ProcessEnv,
  input: {
    threadId: string;
    name: string;
    sessionKind: "secretary";
    topicId: string | null;
    topicTitle: string | null;
    activeTopicIds: ReadonlySet<string>;
    situation: DeskSituationSnapshot;
    preferredTopicId?: string;
    memory?: MemoryStore | undefined;
  },
): RawDispatcherContextData {
  const history = store.sessions.listMessagesSinceHandoffBoundary(input.threadId);
  const handoff = store.sessions.getHandoffContext(input.threadId);
  const scopedTopicId = input.preferredTopicId || input.topicId || null;
  const rules = input.memory?.listActiveRulesForPrompt(scopedTopicId);
  const topicRules = scopedTopicId
    ? (rules?.topicRules ?? [])
    : (rules?.topicRules ?? []).slice(0, 20);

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
      global: rules?.globalRules ?? [],
      topic: topicRules,
    },
    situation: input.situation,
    hasActiveRun: Boolean(store.getActiveRunId(input.threadId)),
    rollThresholdTokens: resolveSessionRollThreshold(env),
  };
}

function buildWorkerData(
  store: SessionStore,
  worker: WorkerSession,
  topic: Topic,
  memory?: MemoryStore,
  workspace?: WorkspaceEngine,
): RawWorkerContextData {
  const taskMeta = store.tasks.get(worker.id);
  const history = store.sessions
    .listMessagesSinceHandoffBoundary(worker.id)
    .filter((m) => !isMessageExcludedByRewind(m.id, taskMeta?.rewoundMessageGroups));
  const l1 = memory
    ? memory.resolveWorkerL1InTx(store, {
        threadId: worker.id,
        topicId: topic.id,
        workspacePath: topic.workspacePath,
        freeze: false,
      })
    : {
        hardRules: { global: [], topic: [] },
        memoryIndex: [],
        l2RemainingCount: 0,
      };
  const recentCheckpoints = workspace ? workspace.listRecentCheckpointSummaries(topic.id, 5) : [];
  return {
    kind: "worker",
    threadId: worker.id,
    name: worker.name,
    sessionKind: worker.sessionKind,
    agentType: worker.agentType,
    topic,
    worker,
    history,
    hardRules: l1.hardRules,
    memoryIndex: l1.memoryIndex,
    l2RemainingCount: l1.l2RemainingCount,
    recentCheckpoints,
    hasActiveRun: Boolean(store.getActiveRunId(worker.id)),
    isHumanTurn: store.isHumanRunning(worker.id),
  };
}

function resolveCurrentSessionContext(params: {
  store: SessionStore;
  env: NodeJS.ProcessEnv;
  threadId: string;
  secretaryId: string;
  preferredTopicId: string | undefined;
  topicMap: Map<string, Topic>;
  activeTopicIds: Set<string>;
  situation: DeskSituationSnapshot;
  memory?: MemoryStore | undefined;
  workspace?: WorkspaceEngine | undefined;
}): { current: RawSessionContextData; focusTopicId: string | null } | null {
  const {
    store,
    env,
    threadId,
    secretaryId,
    preferredTopicId,
    topicMap,
    activeTopicIds,
    situation,
    memory,
    workspace,
  } = params;
  if (threadId === "secretary") {
    return {
      focusTopicId: preferredTopicId || null,
      current: buildDispatcherData(store, env, {
        threadId: secretaryId,
        name: "常驻秘书",
        sessionKind: "secretary",
        topicId: null,
        topicTitle: null,
        activeTopicIds,
        situation,
        ...(preferredTopicId ? { preferredTopicId } : {}),
        memory,
      }),
    };
  }
  const worker = store.getWorkerSession(threadId);
  if (!worker) return null;
  const topic = topicMap.get(worker.topicId) ?? store.getTopic(worker.topicId);
  if (!topic) return null;
  return {
    focusTopicId: worker.topicId,
    current: buildWorkerData(store, worker, topic, memory, workspace),
  };
}

export function collectSessionContextData(
  store: SessionStore,
  env: NodeJS.ProcessEnv,
  threadId: string,
  preferredTopicId?: string,
  options?: {
    includePeers?: boolean;
    memory?: MemoryStore | undefined;
    workspace?: WorkspaceEngine | undefined;
  },
): CollectedSessionContextData | null {
  return store.transaction(() => {
    const allTopics = store.listTopics();
    const activeTopics = allTopics.filter((t) => !t.archivedAt);
    const topicMap = new Map(allTopics.map((t) => [t.id, t]));
    const activeTopicIds = new Set(activeTopics.map((t) => t.id));
    const openItems = store.listAttentionItems({ status: "open" });

    const workersByTopic = new Map<string, WorkerSession[]>();
    for (const topic of activeTopics) {
      workersByTopic.set(
        topic.id,
        store
          .listWorkerSessions(topic.id)
          .filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null),
      );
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
            ...(w.lastReceipt?.verificationStatus
              ? { verificationStatus: w.lastReceipt.verificationStatus }
              : {}),
            ...(w.lastReceipt?.treeVerified !== undefined
              ? { treeVerified: w.lastReceipt.treeVerified }
              : {}),
            latestReceiptOneLiner: w.lastReceipt?.summary ?? null,
          })),
        };
      }),
    };

    const secretarySession = store.ensureSecretarySession();
    const resolved = resolveCurrentSessionContext({
      store,
      env,
      threadId,
      secretaryId: secretarySession.id,
      preferredTopicId,
      topicMap,
      activeTopicIds,
      situation,
      memory: options?.memory,
      workspace: options?.workspace,
    });
    if (!resolved) return null;
    const { current, focusTopicId } = resolved;

    if (options?.includePeers === false) {
      return { current, peers: [] };
    }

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
        buildDispatcherData(store, env, {
          threadId: secretarySession.id,
          name: "常驻秘书",
          sessionKind: "secretary",
          topicId: null,
          topicTitle: null,
          activeTopicIds,
          situation,
          ...(focusTopicId ? { preferredTopicId: focusTopicId } : {}),
          memory: options?.memory,
        }),
      );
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
        addPeer(buildWorkerData(store, worker, topic, options?.memory));
      }
    }

    if (current.sessionKind !== "secretary" && !seenIds.has(current.threadId)) {
      addPeer(current);
    }

    return { current, peers };
  }, "BEGIN");
}

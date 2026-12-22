import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Run } from "../shared/protocol.js";
import { createApiClient, type MemoryResponse, type SkillEntry } from "./api.js";
import { INITIAL_STATE, reduceSseEvent, type WorkbenchState } from "./store.js";

export function useWorkbench(token: string, fetchImpl?: typeof fetch) {
  const [authError, setAuthError] = useState<string | null>(null);
  const [state, setState] = useState<WorkbenchState>(INITIAL_STATE);
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [memory, setMemory] = useState<MemoryResponse | null>(null);
  const messagesReqGenRef = useRef(0);

  const api = useMemo(() => (token ? createApiClient(token, fetchImpl) : null), [token, fetchImpl]);

  const loadBootstrap = useCallback(async () => {
    if (!api) return;
    try {
      const data = await api.getState();
      setAuthError(null);
      const runsById: Record<string, Run> = {};
      for (const r of data.activeRuns) runsById[r.id] = r;
      setState((prev) => ({
        ...prev,
        topics: data.topics,
        threads: data.threads,
        schedules: data.schedules,
        modelInfo: data.modelInfo ?? prev.modelInfo,
        runsById: { ...prev.runsById, ...runsById },
        activeThreadId: data.threads.some((t) => t.id === prev.activeThreadId)
          ? prev.activeThreadId
          : (data.threads[0]?.id ?? "global"),
      }));
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void loadBootstrap();
    return api.subscribeEvents(
      (event) => {
        setState((prev) => reduceSseEvent(prev, event));
      },
      () => {
        void loadBootstrap();
      },
    );
  }, [api, loadBootstrap]);

  const activeThread = state.threads.find((t) => t.id === state.activeThreadId);
  const activeTopicId = activeThread?.topicId ?? null;

  useEffect(() => {
    if (!api || !state.activeThreadId) return;
    const reqGen = ++messagesReqGenRef.current;
    const targetThreadId = state.activeThreadId;
    void api
      .getMessages(targetThreadId)
      .then(({ messages, runs }) => {
        if (messagesReqGenRef.current !== reqGen) return;
        setState((prev) => {
          const nextRuns = { ...prev.runsById };
          for (const r of runs) nextRuns[r.id] = r;
          return {
            ...prev,
            runsById: nextRuns,
            messagesByThread: { ...prev.messagesByThread, [targetThreadId]: messages },
          };
        });
      })
      .catch(() => {
        // Ignore transient message load errors; SSE/next switch will recover.
      });
  }, [api, state.activeThreadId]);

  const refreshTopicPanel = useCallback(async () => {
    if (!api) return;
    try {
      const sk = await api.listSkills(activeTopicId);
      setSkills(sk.skills);
      if (!activeTopicId) {
        setFiles([]);
        setMemory(null);
        return;
      }
      const [fRes, mRes] = await Promise.all([
        api.listFiles(activeTopicId),
        api.getMemory(activeTopicId),
      ]);
      setFiles(fRes.files);
      setMemory(mRes);
    } catch {
      // ignore panel refresh errors
    }
  }, [api, activeTopicId]);

  useEffect(() => {
    void refreshTopicPanel();
  }, [refreshTopicPanel]);

  const pendingCountByThread = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const run of Object.values(state.runsById)) {
      if (run.status === "waiting_decision") {
        counts[run.threadId] = (counts[run.threadId] ?? 0) + 1;
      }
    }
    return counts;
  }, [state.runsById]);

  const threadRuns = useMemo(
    () =>
      Object.values(state.runsById)
        .filter((r) => r.threadId === state.activeThreadId)
        .sort((a, b) => a.startedAt - b.startedAt),
    [state.runsById, state.activeThreadId],
  );

  const activeMessages = state.messagesByThread[state.activeThreadId] ?? [];

  const handleRetryLastUser = useCallback(async () => {
    if (!api) return;
    const lastUser = [...activeMessages].reverse().find((m) => m.role === "user");
    const text =
      typeof lastUser?.content.text === "string" && lastUser.content.text.trim()
        ? lastUser.content.text.trim()
        : null;
    if (!text) return;
    await api.sendMessage(state.activeThreadId, text);
    void refreshTopicPanel();
  }, [api, activeMessages, state.activeThreadId, refreshTopicPanel]);

  return {
    api,
    authError,
    setAuthError,
    state,
    setState,
    skills,
    files,
    memory,
    setMemory,
    activeThread,
    activeTopicId,
    pendingCountByThread,
    threadRuns,
    activeMessages,
    refreshTopicPanel,
    handleRetryLastUser,
  };
}

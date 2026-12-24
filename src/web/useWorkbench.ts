import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient, type MemoryResponse, type SkillEntry } from "./api.js";
import {
  INITIAL_STATE,
  reconcileBootstrapState,
  reconcileThreadMessages,
  reduceSseEvent,
  resolveFallbackThreadId,
  type WorkbenchState,
} from "./store.js";

export function useWorkbench(token: string, fetchImpl?: typeof fetch) {
  const [authError, setAuthError] = useState<string | null>(null);
  const [state, setState] = useState<WorkbenchState>(INITIAL_STATE);
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [memory, setMemory] = useState<MemoryResponse | null>(null);
  const messagesReqGenRef = useRef(0);
  const activeThreadIdRef = useRef(state.activeThreadId);
  activeThreadIdRef.current = state.activeThreadId;

  const api = useMemo(() => (token ? createApiClient(token, fetchImpl) : null), [token, fetchImpl]);

  const loadThreadMessages = useCallback(
    async (targetThreadId: string) => {
      if (!api || !targetThreadId) return;
      const reqGen = ++messagesReqGenRef.current;
      try {
        const { messages, runs } = await api.getMessages(targetThreadId);
        if (messagesReqGenRef.current !== reqGen) return;
        setState((prev) => reconcileThreadMessages(prev, targetThreadId, messages, runs));
      } catch {
        // Ignore transient message load errors; SSE/next switch will recover.
      }
    },
    [api],
  );

  const loadBootstrap = useCallback(
    async (opts?: { refetchMessages?: boolean }) => {
      if (!api) return;
      try {
        const data = await api.getState();
        setAuthError(null);
        const currentActiveId = activeThreadIdRef.current;
        const resolvedActiveId = data.threads.some((t) => t.id === currentActiveId)
          ? currentActiveId
          : resolveFallbackThreadId(data.threads, data.defaultThreadId ?? null);
        setState((prev) => reconcileBootstrapState(prev, data));
        if (opts?.refetchMessages && resolvedActiveId) {
          void loadThreadMessages(resolvedActiveId);
        }
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : String(err));
      }
    },
    [api, loadThreadMessages],
  );

  useEffect(() => {
    if (!api) return;
    void loadBootstrap();
    return api.subscribeEvents(
      (event) => {
        setState((prev) => reduceSseEvent(prev, event));
      },
      () => {
        void loadBootstrap({ refetchMessages: true });
      },
    );
  }, [api, loadBootstrap]);

  const activeThread = state.threads.find((t) => t.id === state.activeThreadId);
  const activeTopicId = activeThread?.topicId ?? null;

  useEffect(() => {
    if (!api || !state.activeThreadId) return;
    void loadThreadMessages(state.activeThreadId);
  }, [api, state.activeThreadId, loadThreadMessages]);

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

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MessageAttachmentRef,
  RewindMode,
  Run,
  RunPolicy,
  ScheduleKind,
} from "../shared/protocol.js";
import { createApiClient, type MemoryResponse, type SkillEntry } from "./api.js";
import { Composer } from "./Composer.js";
import { Inspector } from "./Inspector.js";
import { Sidebar } from "./Sidebar.js";
import { INITIAL_STATE, reduceSseEvent, type WorkbenchState } from "./store.js";
import { Timeline } from "./Timeline.js";

const TOKEN_STORAGE_KEY = "fp_core_access_token";
const THEME_STORAGE_KEY = "fp_core_theme";

type Theme = "dark" | "light";

function readInitialTheme(): Theme {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function App({ fetchImpl }: { fetchImpl?: typeof fetch } = {}) {
  const [token, setToken] = useState<string>(() => localStorage.getItem(TOKEN_STORAGE_KEY) ?? "");
  const [tokenDraft, setTokenDraft] = useState(token);
  const [authError, setAuthError] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>(readInitialTheme);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [state, setState] = useState<WorkbenchState>(INITIAL_STATE);
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [memory, setMemory] = useState<MemoryResponse | null>(null);
  const [showSchedules, setShowSchedules] = useState(false);
  const [schedTitle, setSchedTitle] = useState("");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [schedKind, setSchedKind] = useState<ScheduleKind>("interval");
  const [schedInterval, setSchedInterval] = useState("60000");
  const [schedCronExpr, setSchedCronExpr] = useState("0 9 * * *");
  const [schedRunAt, setSchedRunAt] = useState("");
  const [schedOnlyOnChange, setSchedOnlyOnChange] = useState(false);
  const [schedError, setSchedError] = useState<string | null>(null);
  const messagesReqGenRef = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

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

  if (!token || authError) {
    return (
      <div className="modal-backdrop">
        <form
          className="modal"
          onSubmit={(e) => {
            e.preventDefault();
            const clean = tokenDraft.trim();
            if (!clean) return;
            localStorage.setItem(TOKEN_STORAGE_KEY, clean);
            setAuthError(null);
            setToken(clean);
          }}
        >
          <h3 style={{ marginTop: 0 }}>FP Core 工作台登录</h3>
          <p style={{ color: "var(--muted)" }}>请输入服务端 `ACCESS_TOKEN`。</p>
          {authError ? <p style={{ color: "var(--danger)" }}>{authError}</p> : null}
          <input
            type="password"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            placeholder="Bearer Token"
            data-testid="token-input"
            style={{ width: "100%", padding: "8px", marginBottom: 10 }}
          />
          <button type="submit" className="primary" data-testid="token-submit">
            进入工作台
          </button>
        </form>
      </div>
    );
  }

  const workbenchClass = [
    "workbench",
    leftCollapsed ? "left-collapsed" : "",
    rightCollapsed ? "right-collapsed" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={workbenchClass} data-testid="workbench">
      {!leftCollapsed ? (
        <Sidebar
          topics={state.topics}
          threads={state.threads}
          schedules={state.schedules}
          activeThreadId={state.activeThreadId}
          modelInfo={state.modelInfo}
          pendingCountByThread={pendingCountByThread}
          onSelectThread={(threadId) => setState((prev) => ({ ...prev, activeThreadId: threadId }))}
          onCreateTopic={async (title, workspacePath) => {
            if (!api) return;
            const res = await api.createTopic(title, workspacePath);
            setState((prev) => ({ ...prev, activeThreadId: res.thread.id }));
          }}
          onRenameTopic={async (topicId, title) => {
            if (!api) return;
            await api.renameTopic(topicId, title);
          }}
          onDeleteTopic={async (topicId) => {
            if (!api) return;
            await api.deleteTopic(topicId);
            setState((prev) => {
              const activeTh = prev.threads.find((t) => t.id === prev.activeThreadId);
              return {
                ...prev,
                topics: prev.topics.filter((t) => t.id !== topicId),
                threads: prev.threads.filter((th) => th.topicId !== topicId),
                activeThreadId: activeTh?.topicId === topicId ? "global" : prev.activeThreadId,
              };
            });
          }}
          onCreateThread={async (title, topicId) => {
            if (!api) return;
            const res = await api.createThread(title, topicId);
            setState((prev) => ({ ...prev, activeThreadId: res.thread.id }));
          }}
          onRenameThread={async (threadId, title) => {
            if (!api) return;
            await api.renameThread(threadId, title);
          }}
          onDeleteThread={async (threadId) => {
            if (!api) return;
            await api.deleteThread(threadId);
            setState((prev) => ({
              ...prev,
              threads: prev.threads.filter((th) => th.id !== threadId),
              activeThreadId: prev.activeThreadId === threadId ? "global" : prev.activeThreadId,
            }));
          }}
          onOpenSchedules={() => {
            setSchedError(null);
            setShowSchedules(true);
          }}
          onCollapse={() => setLeftCollapsed(true)}
        />
      ) : null}

      <main className="col" style={{ minHeight: 0 }}>
        <div className="top-utility-bar">
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {leftCollapsed ? (
              <button
                type="button"
                className="mini-btn"
                onClick={() => setLeftCollapsed(false)}
                data-testid="expand-left-btn"
              >
                » 导航
              </button>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <button
              type="button"
              className="mini-btn"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
              data-testid="theme-toggle-btn"
            >
              {theme === "dark" ? "浅色主题" : "深色主题"}
            </button>
            {rightCollapsed ? (
              <button
                type="button"
                className="mini-btn"
                onClick={() => setRightCollapsed(false)}
                data-testid="expand-right-btn"
              >
                检视器 «
              </button>
            ) : null}
          </div>
        </div>

        <Timeline
          topicId={activeTopicId}
          token={token}
          thread={activeThread}
          messages={activeMessages}
          runs={threadRuns}
          streamingTextByRun={state.streamingTextByRun}
          activeToolsByRun={state.activeToolsByRun}
          onReset={async () => {
            if (!api) return;
            await api.resetThread(state.activeThreadId);
            setState((prev) => ({
              ...prev,
              messagesByThread: { ...prev.messagesByThread, [state.activeThreadId]: [] },
            }));
          }}
          onRewind={async (messageId: number, mode: RewindMode) => {
            if (!api) return;
            await api.rewindThread(state.activeThreadId, messageId, mode);
            void refreshTopicPanel();
          }}
          onRetry={handleRetryLastUser}
          onResolveDecision={async (runId, payload) => {
            if (!api) return;
            await api.resolveDecision(runId, payload);
            void refreshTopicPanel();
          }}
        />
        <Composer
          threadId={state.activeThreadId}
          disabled={!api || !activeThread}
          isRunning={threadRuns.some((r) => r.status === "running")}
          hasTopic={activeTopicId !== null}
          supportsVision={state.modelInfo?.supportsVision ?? true}
          skills={skills}
          onSend={async (
            text: string,
            policy?: RunPolicy,
            attachments?: MessageAttachmentRef[],
          ) => {
            if (!api) return;
            await api.sendMessage(state.activeThreadId, text, policy, attachments);
            void refreshTopicPanel();
          }}
          onStop={async () => {
            if (!api) return;
            await api.stopThread(state.activeThreadId);
          }}
          onUploadAttachment={async (file) => {
            if (!api || !activeTopicId) return null;
            const res = await api.uploadAttachment(activeTopicId, file);
            return res.attachment;
          }}
        />
      </main>

      {!rightCollapsed ? (
        <Inspector
          topicId={activeTopicId}
          files={files}
          memory={memory}
          onReadFile={async (relPath) => {
            if (!api || !activeTopicId) return { path: relPath, content: "" };
            return await api.readFile(activeTopicId, relPath);
          }}
          onRefreshFiles={refreshTopicPanel}
          onSaveRules={async (scope, content) => {
            if (!api || !activeTopicId) return;
            setMemory(await api.saveRules(activeTopicId, scope, content));
          }}
          onSaveMemory={async (scope, content) => {
            if (!api || !activeTopicId) return;
            setMemory(await api.saveMemory(activeTopicId, scope, content));
          }}
          onLoadDiff={async (baseRef) => {
            if (!api || !activeTopicId) {
              return {
                diff: "",
                stats: { files: 0, insertions: 0, deletions: 0 },
                changedFiles: [],
              };
            }
            return await api.getTopicDiff(activeTopicId, baseRef);
          }}
          onLoadCheckpoints={async () => {
            if (!api || !activeTopicId) return [];
            const res = await api.listTopicCheckpoints(activeTopicId);
            return res.checkpoints;
          }}
          onRewindCheckpoint={async (threadId, messageId, mode) => {
            if (!api) return;
            await api.rewindThread(threadId, messageId, mode);
            void refreshTopicPanel();
          }}
          onCollapse={() => setRightCollapsed(true)}
        />
      ) : null}

      {showSchedules ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="定时任务"
          onKeyDown={(e) => {
            if (e.key === "Escape") setShowSchedules(false);
          }}
        >
          <div className="modal">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ margin: 0 }}>定时任务</h3>
              <button type="button" onClick={() => setShowSchedules(false)}>
                关闭
              </button>
            </div>
            {schedError ? (
              <div className="inline-error" role="alert" style={{ marginTop: 8 }}>
                {schedError}
              </div>
            ) : null}
            {activeTopicId ? (
              <form
                style={{ display: "flex", flexDirection: "column", gap: 6, margin: "12px 0" }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!api || !schedTitle.trim() || !schedPrompt.trim()) return;
                  setSchedError(null);
                  try {
                    const parsedRunAt =
                      schedKind === "once" && schedRunAt ? Date.parse(schedRunAt) : undefined;
                    await api.createSchedule({
                      topicId: activeTopicId,
                      title: schedTitle.trim(),
                      prompt: schedPrompt.trim(),
                      kind: schedKind,
                      ...(schedKind === "interval"
                        ? { intervalMs: Math.max(1000, Number(schedInterval) || 60000) }
                        : {}),
                      ...(schedKind === "cron" ? { cronExpr: schedCronExpr.trim() } : {}),
                      ...(parsedRunAt && Number.isFinite(parsedRunAt)
                        ? { nextRunAt: parsedRunAt }
                        : {}),
                      onlyOnWorkspaceChange: schedOnlyOnChange,
                    });
                    setSchedTitle("");
                    setSchedPrompt("");
                    setSchedRunAt("");
                  } catch (err) {
                    setSchedError(err instanceof Error ? err.message : String(err));
                  }
                }}
                data-testid="schedule-form"
              >
                <input
                  type="text"
                  placeholder="任务名称"
                  value={schedTitle}
                  onChange={(e) => setSchedTitle(e.target.value)}
                  data-testid="schedule-title-input"
                  style={{ padding: "6px 8px" }}
                />
                <input
                  type="text"
                  placeholder="触发提示词"
                  value={schedPrompt}
                  onChange={(e) => setSchedPrompt(e.target.value)}
                  data-testid="schedule-prompt-input"
                  style={{ padding: "6px 8px" }}
                />
                <select
                  value={schedKind}
                  onChange={(e) => setSchedKind(e.target.value as ScheduleKind)}
                  data-testid="schedule-kind-select"
                  style={{ padding: "6px 8px" }}
                >
                  <option value="interval">interval（固定间隔）</option>
                  <option value="cron">cron（5段表达式）</option>
                  <option value="once">once（单次执行）</option>
                </select>
                {schedKind === "interval" ? (
                  <input
                    type="number"
                    placeholder="间隔 ms"
                    value={schedInterval}
                    onChange={(e) => setSchedInterval(e.target.value)}
                    data-testid="schedule-interval-input"
                    style={{ padding: "6px 8px" }}
                  />
                ) : schedKind === "cron" ? (
                  <input
                    type="text"
                    placeholder="例如：0 9 * * *"
                    value={schedCronExpr}
                    onChange={(e) => setSchedCronExpr(e.target.value)}
                    data-testid="schedule-cron-input"
                    style={{ padding: "6px 8px" }}
                  />
                ) : (
                  <input
                    type="datetime-local"
                    value={schedRunAt}
                    onChange={(e) => setSchedRunAt(e.target.value)}
                    data-testid="schedule-runat-input"
                    style={{ padding: "6px 8px" }}
                  />
                )}
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={schedOnlyOnChange}
                    onChange={(e) => setSchedOnlyOnChange(e.target.checked)}
                    data-testid="schedule-only-on-change"
                  />
                  仅在工作区变更时触发
                </label>
                <button type="submit" className="primary" data-testid="schedule-submit-btn">
                  新增任务
                </button>
              </form>
            ) : (
              <p style={{ color: "var(--muted)" }}>请先选择一个项目后再创建定时任务。</p>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {state.schedules.map((sc) => (
                <div key={sc.id} className="msg" style={{ marginBottom: 0 }}>
                  <div className="msg-head">
                    <span>
                      {sc.title} ({sc.kind}
                      {sc.kind === "cron" && sc.cronExpr ? ` · ${sc.cronExpr}` : ""})
                      {sc.enabled ? "" : " · 已暂停"}
                    </span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button
                        type="button"
                        onClick={() => void api?.updateSchedule(sc.id, { enabled: !sc.enabled })}
                        data-testid={`toggle-schedule-${sc.id}`}
                      >
                        {sc.enabled ? "暂停" : "启用"}
                      </button>
                      <button type="button" onClick={() => void api?.runScheduleNow(sc.id)}>
                        立即运行
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => void api?.deleteSchedule(sc.id)}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  <div className="msg-body">{sc.prompt}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

import { useEffect, useState } from "react";
import type { MessageAttachmentRef, RewindMode, RunPolicy } from "../shared/protocol.js";
import { AuthGate } from "./AuthGate.js";
import { Composer } from "./Composer.js";
import { Inspector } from "./Inspector.js";
import { Sidebar } from "./Sidebar.js";
import { SchedulesModal } from "./schedules/SchedulesModal.js";
import { resolveFallbackThreadId } from "./store.js";
import { Timeline } from "./Timeline.js";
import { useWorkbench } from "./useWorkbench.js";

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
  const [theme, setTheme] = useState<Theme>(readInitialTheme);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [showSchedules, setShowSchedules] = useState(false);

  const {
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
  } = useWorkbench(token, fetchImpl);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  if (!token || authError) {
    return (
      <AuthGate
        initialToken={token}
        authError={authError}
        onSubmitToken={(clean) => {
          localStorage.setItem(TOKEN_STORAGE_KEY, clean);
          setAuthError(null);
          setToken(clean);
        }}
      />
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
          protectedThreadIds={state.protectedThreadIds}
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
              const remainingThreads = prev.threads.filter((th) => th.topicId !== topicId);
              return {
                ...prev,
                topics: prev.topics.filter((t) => t.id !== topicId),
                threads: remainingThreads,
                activeThreadId:
                  activeTh?.topicId === topicId
                    ? resolveFallbackThreadId(remainingThreads, prev.defaultThreadId)
                    : prev.activeThreadId,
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
            setState((prev) => {
              const remainingThreads = prev.threads.filter((th) => th.id !== threadId);
              return {
                ...prev,
                threads: remainingThreads,
                activeThreadId:
                  prev.activeThreadId === threadId
                    ? resolveFallbackThreadId(remainingThreads, prev.defaultThreadId)
                    : prev.activeThreadId,
              };
            });
          }}
          onOpenSchedules={() => {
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
          {...(fetchImpl ? { fetchImpl } : {})}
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
        <SchedulesModal
          activeTopicId={activeTopicId}
          schedules={state.schedules}
          onClose={() => setShowSchedules(false)}
          onCreate={(payload) => (api ? api.createSchedule(payload) : Promise.resolve())}
          onToggleEnabled={(id, enabled) =>
            api ? api.updateSchedule(id, { enabled }) : Promise.resolve()
          }
          onRunNow={(id) => (api ? api.runScheduleNow(id) : Promise.resolve())}
          onDelete={(id) => (api ? api.deleteSchedule(id) : Promise.resolve())}
        />
      ) : null}
    </div>
  );
}

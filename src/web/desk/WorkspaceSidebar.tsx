import { FileText, Folder, FolderOpen, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DeskTopicView,
  FileExplainEntry,
  WorkspaceEntry,
  WorkspacePreview,
} from "../../contracts/index.js";
import type { BranchDiffPreviewState } from "./BranchDiffView.js";
import { FilePreviewPane } from "./FilePreviewPane.js";

export function WorkspaceSidebar({
  open,
  topic,
  v2RefreshTick,
  requestedFilePath,
  branchDiff,
  onClose,
  onOpenProjectSettings,
  getWorkspaceTree,
  getWorkspaceFile,
  fetchWorkspaceRaw,
  openWorkspaceFile,
  explainFile,
  onRewindCheckpoint,
  onJumpToOrigin,
}: {
  open: boolean;
  topic: DeskTopicView | null;
  v2RefreshTick: number;
  requestedFilePath: string | null;
  branchDiff?: BranchDiffPreviewState | null;
  onClose: () => void;
  onOpenProjectSettings: (topicId: string) => void;
  getWorkspaceTree: (topicId: string) => Promise<{
    workspacePath: string | null;
    entries: WorkspaceEntry[];
  }>;
  getWorkspaceFile: (
    topicId: string,
    path: string,
  ) => Promise<{
    workspacePath: string;
    preview: WorkspacePreview;
  }>;
  fetchWorkspaceRaw: (rawUrl: string) => Promise<Response>;
  openWorkspaceFile: (topicId: string, path: string) => Promise<unknown>;
  explainFile: (
    topicId: string,
    path: string,
  ) => Promise<{ path: string; history: FileExplainEntry[] }>;
  onRewindCheckpoint: (checkpointId: string) => Promise<unknown>;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
}) {
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorkspacePreview | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState("");
  const fileLoadSeqRef = useRef(0);
  const selectedPathRef = useRef<string | null>(null);

  const topicId = topic?.id ?? "";
  const hasWorkspace = Boolean(topic?.workspacePath);

  const clearSelectedFile = useCallback(() => {
    fileLoadSeqRef.current += 1;
    selectedPathRef.current = null;
    setSelectedPath(null);
    setPreview(null);
    setFileError("");
  }, []);

  const loadFile = useCallback(
    async (relPath: string) => {
      if (!topicId || !hasWorkspace) return;
      const reqSeq = ++fileLoadSeqRef.current;
      selectedPathRef.current = relPath;
      setSelectedPath(relPath);
      setFileLoading(true);
      setFileError("");
      try {
        const res = await getWorkspaceFile(topicId, relPath);
        if (fileLoadSeqRef.current === reqSeq) {
          setPreview(res.preview);
        }
      } catch {
        if (fileLoadSeqRef.current === reqSeq) {
          setPreview(null);
          setFileError(`无法读取文件：${relPath}`);
        }
      } finally {
        if (fileLoadSeqRef.current === reqSeq) {
          setFileLoading(false);
        }
      }
    },
    [getWorkspaceFile, hasWorkspace, topicId],
  );

  const loadTree = useCallback(async () => {
    if (!topicId || !hasWorkspace) {
      setEntries([]);
      clearSelectedFile();
      return;
    }
    setTreeLoading(true);
    try {
      const res = await getWorkspaceTree(topicId);
      setEntries(res.entries);
      const currentSelected = selectedPathRef.current;
      if (currentSelected) {
        const stillExists = res.entries.some(
          (entry) => entry.kind === "file" && entry.path === currentSelected,
        );
        if (stillExists) {
          await loadFile(currentSelected);
        } else {
          clearSelectedFile();
        }
      }
    } catch {
      setEntries([]);
    } finally {
      setTreeLoading(false);
    }
  }, [clearSelectedFile, getWorkspaceTree, hasWorkspace, loadFile, topicId]);

  useEffect(() => {
    if (!open) return;
    void v2RefreshTick;
    void loadTree();
  }, [loadTree, open, v2RefreshTick]);

  useEffect(() => {
    if (open && requestedFilePath && hasWorkspace) {
      void loadFile(requestedFilePath);
    }
  }, [hasWorkspace, loadFile, open, requestedFilePath]);

  if (!open) return null;

  return (
    <aside
      data-testid="workspace-sidebar"
      aria-label="项目本地文件预览"
      className="surface-pane ml-2 flex w-[380px] shrink-0 flex-col overflow-hidden rounded-2xl xl:w-[430px]"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <FolderOpen size={14} className="shrink-0 text-[var(--folder-blue)]" />
          <span className="truncate text-caption font-semibold text-foreground">
            {topic ? `${topic.title} · 文件` : "项目文件"}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {hasWorkspace ? (
            <button
              type="button"
              data-testid="workspace-refresh-btn"
              aria-label="刷新项目目录"
              onClick={() => {
                void loadTree();
              }}
              className="apple-press grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <RefreshCw size={13} className={treeLoading ? "animate-spin" : ""} />
            </button>
          ) : null}
          <button
            type="button"
            data-testid="close-workspace-sidebar-btn"
            aria-label="收起文件侧栏"
            onClick={onClose}
            className="apple-press grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {!topic ? (
        <div className="p-4 text-caption text-faint-foreground">请先选择一个项目。</div>
      ) : !topic.workspacePath ? (
        <div className="space-y-3 p-4 text-caption text-muted-foreground">
          <p>项目「{topic.title}」尚未绑定本地文件夹。</p>
          <button
            type="button"
            onClick={() => onOpenProjectSettings(topic.id)}
            className="apple-press rounded-xl bg-primary px-3 py-1.5 text-caption font-medium text-primary-foreground hover:bg-primary-hover"
          >
            绑定本地文件夹路径
          </button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="shrink-0 border-b border-border bg-secondary/35 px-3 py-1.5">
            <p className="truncate font-mono text-[11px] text-muted-foreground">
              {topic.workspacePath}
            </p>
          </div>

          <div className="apple-scroll max-h-48 shrink-0 border-b border-border p-2 space-y-0.5">
            {entries.length === 0 ? (
              <p className="px-2 py-1 text-[11px] text-faint-foreground">
                {treeLoading ? "扫描目录中…" : "文件夹为空"}
              </p>
            ) : (
              entries.map((entry) => {
                const isDir = entry.kind === "dir";
                const depth = entry.path.split("/").length - 1;
                const active = !branchDiff && selectedPath === entry.path;
                return isDir ? (
                  <div
                    key={entry.path}
                    style={{ paddingLeft: `${8 + depth * 12}px` }}
                    className="flex items-center gap-1.5 py-1 text-[11px] font-medium text-muted-foreground"
                  >
                    <Folder size={12} className="shrink-0 text-[var(--folder-blue)]" />
                    <span className="truncate">{entry.name}</span>
                  </div>
                ) : (
                  <button
                    key={entry.path}
                    type="button"
                    data-testid={`workspace-file-${entry.path}`}
                    onClick={() => {
                      branchDiff?.onClose();
                      void loadFile(entry.path);
                    }}
                    style={{ paddingLeft: `${8 + depth * 12}px` }}
                    className={`apple-press flex w-full items-center gap-1.5 rounded-lg py-1 pr-2 text-start text-[11px] transition ${
                      active
                        ? "bg-primary/12 font-medium text-primary"
                        : "text-foreground/85 hover:bg-secondary"
                    }`}
                  >
                    <FileText size={12} className="shrink-0 opacity-75" />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  </button>
                );
              })
            )}
          </div>

          <FilePreviewPane
            topicId={topic.id}
            preview={preview}
            loading={fileLoading}
            error={fileError}
            branchDiff={branchDiff ?? null}
            fetchWorkspaceRaw={fetchWorkspaceRaw}
            onOpenNative={async (relPath) => {
              await openWorkspaceFile(topic.id, relPath);
            }}
            onExplainFile={async (tid, relPath) => {
              const res = await explainFile(tid, relPath);
              return res.history;
            }}
            onRewindCheckpoint={async (cpId) => {
              await onRewindCheckpoint(cpId);
              await loadTree();
            }}
            onJumpToOrigin={onJumpToOrigin}
          />
        </div>
      )}
    </aside>
  );
}

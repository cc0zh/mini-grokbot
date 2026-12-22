import { useEffect, useMemo, useState } from "react";
import type { RewindMode } from "../shared/protocol.js";
import type { CheckpointEntry, DiffResponse, FileReadResponse, MemoryResponse } from "./api.js";
import { DiffLines } from "./MarkdownBlock.js";

export interface InspectorProps {
  topicId: string | null;
  files: string[];
  memory: MemoryResponse | null;
  onReadFile: (relPath: string) => Promise<FileReadResponse>;
  onRefreshFiles: () => Promise<void>;
  onSaveRules: (scope: "workspace" | "global", content: string) => Promise<void>;
  onSaveMemory: (scope: "workspace" | "global", content: string) => Promise<void>;
  onLoadDiff?: (baseRef?: string) => Promise<DiffResponse>;
  onLoadCheckpoints?: () => Promise<CheckpointEntry[]>;
  onRewindCheckpoint?: (threadId: string, messageId: number, mode: RewindMode) => Promise<void>;
  onCollapse?: () => void;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: TreeNode[];
}

function buildFileTree(paths: string[]): TreeNode[] {
  const root: TreeNode[] = [];
  for (const fullPath of paths) {
    const normalized = fullPath.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!normalized) continue;
    const parts = normalized.split("/").filter(Boolean);
    let current = root;
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? "";
      acc = acc ? `${acc}/${part}` : part;
      const isDir = i < parts.length - 1;
      let node = current.find((n) => n.name === part && n.isDir === isDir);
      if (!node) {
        node = { name: part, path: acc, isDir, children: [] };
        current.push(node);
      }
      current = node.children;
    }
  }
  const sortNodes = (nodes: TreeNode[]): TreeNode[] =>
    nodes
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((n) => (n.isDir ? { ...n, children: sortNodes(n.children) } : n));
  return sortNodes(root);
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function Inspector({
  topicId,
  files,
  memory,
  onReadFile,
  onRefreshFiles,
  onSaveRules,
  onSaveMemory,
  onLoadDiff,
  onLoadCheckpoints,
  onRewindCheckpoint,
  onCollapse,
}: InspectorProps) {
  const [tab, setTab] = useState<"files" | "memory" | "diff" | "checkpoints">("files");
  const [memoryScope, setMemoryScope] = useState<"workspace" | "global">("workspace");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileRes, setFileRes] = useState<FileReadResponse | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [rulesDraft, setRulesDraft] = useState("");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const [diffData, setDiffData] = useState<DiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [checkpoints, setCheckpoints] = useState<CheckpointEntry[]>([]);
  const [cpLoading, setCpLoading] = useState(false);
  const [pendingRewind, setPendingRewind] = useState<{
    threadId: string;
    messageId: number;
    mode: RewindMode;
  } | null>(null);

  const savedRules =
    memoryScope === "global" ? (memory?.globalRules ?? "") : (memory?.workspaceRules ?? "");
  const savedMemory =
    memoryScope === "global" ? (memory?.globalMemory ?? "") : (memory?.workspaceMemory ?? "");
  const rulesDirty = rulesDraft !== savedRules;
  const memoryDirty = memoryDraft !== savedMemory;

  useEffect(() => {
    setRulesDraft(savedRules);
  }, [topicId, memoryScope, savedRules]);

  useEffect(() => {
    setMemoryDraft(savedMemory);
  }, [topicId, memoryScope, savedMemory]);

  useEffect(() => {
    setSelectedFile(null);
    setFileRes(null);
    setDiffData(null);
    setCheckpoints([]);
    setPendingRewind(null);
  }, [topicId]);

  const loadDiff = async () => {
    if (!topicId || !onLoadDiff) return;
    setDiffLoading(true);
    try {
      setDiffData(await onLoadDiff());
    } finally {
      setDiffLoading(false);
    }
  };

  const loadCheckpoints = async () => {
    if (!topicId || !onLoadCheckpoints) return;
    setCpLoading(true);
    try {
      setCheckpoints(await onLoadCheckpoints());
    } finally {
      setCpLoading(false);
    }
  };

  useEffect(() => {
    if (tab === "diff" && topicId) {
      void loadDiff();
    } else if (tab === "checkpoints" && topicId) {
      void loadCheckpoints();
    }
  }, [tab, topicId]);

  const tree = useMemo(() => buildFileTree(files), [files]);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const handleOpenFile = async (relPath: string) => {
    setSelectedFile(relPath);
    const res = await onReadFile(relPath);
    setFileRes(res);
  };

  const handleSave = async (kind: "rules" | "memory") => {
    if (!topicId) return;
    setSaving(true);
    try {
      if (kind === "rules") {
        await onSaveRules(memoryScope, rulesDraft);
      } else {
        await onSaveMemory(memoryScope, memoryDraft);
      }
    } finally {
      setSaving(false);
    }
  };

  const renderNodes = (nodes: TreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      if (node.isDir) {
        const isOpen = expandedDirs[node.path] ?? depth === 0;
        return (
          <div key={`d:${node.path}`} className="tree-dir">
            <button
              type="button"
              className="nav-item tree-item"
              style={{ paddingLeft: 6 + depth * 12 }}
              onClick={() => toggleDir(node.path)}
              data-testid={`dir-${node.path}`}
              aria-expanded={isOpen}
            >
              <span className="tree-label">
                {isOpen ? "▾" : "▸"} {node.name}/
              </span>
            </button>
            {isOpen ? renderNodes(node.children, depth + 1) : null}
          </div>
        );
      }
      return (
        <button
          key={`f:${node.path}`}
          type="button"
          className={`nav-item tree-item ${selectedFile === node.path ? "active" : ""}`}
          style={{ paddingLeft: 18 + depth * 12 }}
          onClick={() => void handleOpenFile(node.path)}
          data-testid={`file-${node.path}`}
        >
          <span className="tree-label">{node.name}</span>
        </button>
      );
    });

  return (
    <aside className="col inspector-col" aria-label="右侧检视器">
      <div className="col-header">
        <div className="tabs">
          <button
            type="button"
            className={`tab ${tab === "files" ? "active" : ""}`}
            onClick={() => setTab("files")}
            data-testid="tab-files"
          >
            工作区
          </button>
          <button
            type="button"
            className={`tab ${tab === "memory" ? "active" : ""}`}
            onClick={() => setTab("memory")}
            data-testid="tab-memory"
          >
            规则与记忆{rulesDirty || memoryDirty ? " *" : ""}
          </button>
          <button
            type="button"
            className={`tab ${tab === "diff" ? "active" : ""}`}
            onClick={() => setTab("diff")}
            data-testid="tab-diff"
          >
            变更
          </button>
          <button
            type="button"
            className={`tab ${tab === "checkpoints" ? "active" : ""}`}
            onClick={() => setTab("checkpoints")}
            data-testid="tab-checkpoints"
          >
            检查点
          </button>
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          {topicId && (tab === "files" || tab === "diff" || tab === "checkpoints") ? (
            <button
              type="button"
              onClick={() => {
                if (tab === "files") void onRefreshFiles();
                else if (tab === "diff") void loadDiff();
                else void loadCheckpoints();
              }}
              style={{ padding: "3px 8px" }}
            >
              刷新
            </button>
          ) : null}
          {onCollapse ? (
            <button
              type="button"
              onClick={onCollapse}
              title="收起右侧栏"
              style={{ padding: "3px 6px" }}
              data-testid="collapse-right-btn"
            >
              »
            </button>
          ) : null}
        </div>
      </div>

      <div className="scroll">
        {!topicId ? (
          <div style={{ color: "var(--muted)", padding: 12 }}>
            当前为全局会话，选择项目查看工作区文件。
          </div>
        ) : tab === "files" ? (
          <div>
            {files.length === 0 ? (
              <div style={{ color: "var(--muted)" }}>工作区暂无文件</div>
            ) : (
              <div className="file-tree" data-testid="file-tree">
                {renderNodes(tree, 0)}
              </div>
            )}
            {selectedFile ? (
              <div className="diff-block" style={{ marginTop: 10 }}>
                <div className="diff-head">
                  <span>{selectedFile}</span>
                  {fileRes?.sizeBytes !== undefined ? (
                    <span style={{ marginLeft: 8 }}>{formatBytes(fileRes.sizeBytes)}</span>
                  ) : null}
                </div>
                {fileRes?.binary ? (
                  <div className="preview-notice" data-testid="file-preview">
                    二进制文件不支持文本预览（{formatBytes(fileRes.sizeBytes)}）。
                  </div>
                ) : fileRes?.tooLarge ? (
                  <div className="preview-notice" data-testid="file-preview">
                    文件过大，超出预览上限 256 KiB（{formatBytes(fileRes.sizeBytes)}）。
                  </div>
                ) : (
                  <pre data-testid="file-preview">{fileRes?.content ?? ""}</pre>
                )}
              </div>
            ) : null}
          </div>
        ) : tab === "memory" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className={memoryScope === "workspace" ? "primary" : ""}
                style={{ padding: "3px 10px", fontSize: 12 }}
                onClick={() => setMemoryScope("workspace")}
                data-testid="memory-scope-workspace"
              >
                工作区 (workspace)
              </button>
              <button
                type="button"
                className={memoryScope === "global" ? "primary" : ""}
                style={{ padding: "3px 10px", fontSize: 12 }}
                onClick={() => setMemoryScope("global")}
                data-testid="memory-scope-global"
              >
                全局 (global)
              </button>
            </div>

            <div>
              <div className="editor-header">
                <strong style={{ fontSize: 12 }}>
                  {memoryScope === "global" ? "全局 RULES.md" : ".desk/RULES.md"}（硬规则）
                  {rulesDirty ? (
                    <span className="dirty-badge" data-testid="rules-dirty">
                      未保存
                    </span>
                  ) : null}
                </strong>
                <button
                  type="button"
                  className="primary"
                  disabled={saving || !rulesDirty}
                  onClick={() => void handleSave("rules")}
                  data-testid="save-rules-btn"
                  style={{ padding: "3px 8px", fontSize: 11 }}
                >
                  保存
                </button>
              </div>
              <textarea
                className="editor-area"
                value={rulesDraft}
                onChange={(e) => setRulesDraft(e.target.value)}
                data-testid="rules-editor"
              />
            </div>

            <div>
              <div className="editor-header">
                <strong style={{ fontSize: 12 }}>
                  {memoryScope === "global" ? "全局 MEMORY.md" : ".desk/MEMORY.md"}（记忆）
                  {memoryDirty ? (
                    <span className="dirty-badge" data-testid="memory-dirty">
                      未保存
                    </span>
                  ) : null}
                </strong>
                <button
                  type="button"
                  className="primary"
                  disabled={saving || !memoryDirty}
                  onClick={() => void handleSave("memory")}
                  data-testid="save-memory-btn"
                  style={{ padding: "3px 8px", fontSize: 11 }}
                >
                  保存
                </button>
              </div>
              <textarea
                className="editor-area"
                value={memoryDraft}
                onChange={(e) => setMemoryDraft(e.target.value)}
                data-testid="memory-editor"
              />
            </div>
          </div>
        ) : tab === "diff" ? (
          <div data-testid="inspector-diff-panel">
            {diffLoading ? (
              <div style={{ color: "var(--muted)" }}>加载变更中...</div>
            ) : !diffData || !diffData.diff.trim() ? (
              <div style={{ color: "var(--muted)" }}>当前工作区无未提交变更。</div>
            ) : (
              <div className="diff-block">
                <div className="diff-head" data-testid="inspector-diff-stats">
                  {diffData.stats.files} 个文件变更（+{diffData.stats.insertions} / -
                  {diffData.stats.deletions}）
                </div>
                <DiffLines diff={diffData.diff} />
              </div>
            )}
          </div>
        ) : (
          <div
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
            data-testid="inspector-checkpoints-panel"
          >
            {cpLoading ? (
              <div style={{ color: "var(--muted)" }}>加载检查点中...</div>
            ) : checkpoints.length === 0 ? (
              <div style={{ color: "var(--muted)" }}>暂无检查点记录。</div>
            ) : (
              checkpoints.map((cp) => {
                const isConfirming =
                  pendingRewind?.threadId === cp.threadId &&
                  pendingRewind.messageId === cp.messageId;
                return (
                  <div
                    key={`${cp.threadId}:${cp.messageId}`}
                    className="msg"
                    style={{ marginBottom: 0 }}
                    data-testid={`checkpoint-item-${cp.messageId}`}
                  >
                    <div className="msg-head">
                      <span>
                        #{cp.messageId} · <code>{cp.checkpointRef.slice(0, 7)}</code>
                      </span>
                    </div>
                    {cp.preview ? (
                      <div className="msg-body" style={{ fontSize: 12, marginBottom: 6 }}>
                        {cp.preview}
                      </div>
                    ) : null}
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {isConfirming && pendingRewind ? (
                        <>
                          <button
                            type="button"
                            className="danger"
                            style={{ padding: "2px 6px", fontSize: 11 }}
                            onClick={async () => {
                              const { threadId, messageId, mode } = pendingRewind;
                              setPendingRewind(null);
                              await onRewindCheckpoint?.(threadId, messageId, mode);
                              await loadCheckpoints();
                            }}
                            data-testid={`confirm-cp-rewind-${cp.messageId}`}
                          >
                            确认
                            {pendingRewind.mode === "files_and_context"
                              ? "回退文件+上下文"
                              : "仅回退文件"}
                          </button>
                          <button
                            type="button"
                            style={{ padding: "2px 6px", fontSize: 11 }}
                            onClick={() => setPendingRewind(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            style={{ padding: "2px 6px", fontSize: 11 }}
                            onClick={() =>
                              setPendingRewind({
                                threadId: cp.threadId,
                                messageId: cp.messageId,
                                mode: "files_only",
                              })
                            }
                            data-testid={`cp-rewind-files-${cp.messageId}`}
                          >
                            仅回退文件
                          </button>
                          <button
                            type="button"
                            style={{ padding: "2px 6px", fontSize: 11 }}
                            onClick={() =>
                              setPendingRewind({
                                threadId: cp.threadId,
                                messageId: cp.messageId,
                                mode: "files_and_context",
                              })
                            }
                            data-testid={`cp-rewind-all-${cp.messageId}`}
                          >
                            回退文件+上下文
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

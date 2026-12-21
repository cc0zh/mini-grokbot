"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { WorkspaceEntry, WorkspacePreview } from "../../shared/workspace-protocol.js";
import type { FileTouchEntry } from "../stores/desk-projection.js";
import {
  type BranchDiffPreview,
  useDeskStores,
  useInspectorSlice,
  useSessionSlice,
} from "../stores/desk-stores.js";
import {
  buildWorkspaceHierarchy,
  parseUnifiedDiffLines,
  type WorkspaceHierarchyNode,
} from "../stores/parsers.js";
import { CodeBlock } from "../ui/code-block.js";
import { Badge, Button, SegmentedControl } from "../ui/controls.js";
import { Icon } from "../ui/icons.js";
import { type TreeNode, TreeView } from "../ui/tree-view.js";

const DIFF_TRUNCATE_LIMIT = 400;
type FileSubTab = "source" | "diff";

function DiffPreviewBody({ diff }: { readonly diff: BranchDiffPreview }) {
  const [expandedDiffKey, setExpandedDiffKey] = useState<string | null>(null);
  const diffKey = `${diff.snapshotId}:${diff.path}:${diff.against}`;
  const lines = useMemo(
    () => (diff.data && !diff.data.isBinary ? parseUnifiedDiffLines(diff.data.unifiedDiff) : []),
    [diff.data],
  );
  if (diff.loading) return <p className="desk-wfp__muted">正在读取分支文件差异…</p>;
  if (diff.error) return <p className="desk-wfp__err">{diff.error}</p>;
  if (!diff.data) return <p className="desk-wfp__muted">点击流内候选分支文件即可查看行级 Diff。</p>;

  const truncated = expandedDiffKey !== diffKey && lines.length > DIFF_TRUNCATE_LIMIT;
  const visibleLines = truncated ? lines.slice(0, DIFF_TRUNCATE_LIMIT) : lines;
  const verify = diff.data.verifyReceiptExcerpt;
  return (
    <div
      data-testid="branch-diff-view"
      data-branch-key={diff.data.branchKey}
      data-diff-change={diff.data.change}
      data-diff-path={diff.data.path}
      className="desk-wfp__diff"
    >
      <div className="desk-wfp__diff-head">
        <Badge tone="blue">{diff.branchLabel}</Badge>
        <code className="desk-wfp__path">{diff.data.path}</code>
        <span data-testid="branch-diff-stats" className="desk-wfp__stats tabular-nums">
          <span className="desk-wfp__add">+{diff.data.linesAdded}</span>
          <span className="desk-wfp__del">-{diff.data.linesDeleted}</span>
        </span>
      </div>
      {diff.data.isBinary ? (
        <p data-testid="branch-diff-binary-notice" className="desk-wfp__muted">
          二进制文件不支持文本行级 Diff，请参考门禁存根。
        </p>
      ) : (
        <DiffLineList path={diff.data.path} lines={visibleLines} />
      )}
      {truncated ? (
        <button
          type="button"
          data-testid="diff-expand-remaining-btn"
          onClick={() => setExpandedDiffKey(diffKey)}
          className="desk-wfp__diff-more tabular-nums"
        >
          展开剩余 {lines.length - DIFF_TRUNCATE_LIMIT} 行
        </button>
      ) : null}
      {verify ? (
        <div
          data-testid="branch-diff-verify-receipt"
          data-verify-ok={verify.ok ? "true" : "false"}
          className="desk-wfp__verify"
        >
          <div className="desk-wfp__verify-head">
            <span>验证输出 · {verify.toolName}</span>
            <Badge tone={verify.ok ? "green" : "red"}>{verify.ok ? "通过" : "未通过"}</Badge>
          </div>
          <pre className="desk-wfp__verify-pre desk-scroll">{verify.content || "(无输出)"}</pre>
        </div>
      ) : null}
    </div>
  );
}

function DiffLineList({
  path,
  lines,
}: {
  readonly path: string;
  readonly lines: ReadonlyArray<ReturnType<typeof parseUnifiedDiffLines>[number]>;
}) {
  return (
    <div
      data-testid="branch-diff-lines"
      data-quote-zone="diff"
      data-quote-path={path}
      className="desk-wfp__diff-frame desk-scroll"
    >
      {lines.map((line) => {
        const quoteNum =
          line.kind === "add" || line.kind === "del" || line.kind === "ctx"
            ? line.newNum || line.oldNum
            : "";
        return (
          <div
            key={line.key}
            data-diff-line={line.kind}
            data-line-number={quoteNum || undefined}
            className="desk-wfp__diff-line"
          >
            <span className="desk-wfp__ln tabular-nums">{line.oldNum}</span>
            <span className="desk-wfp__ln tabular-nums">{line.newNum}</span>
            <span className="desk-wfp__sig">{line.sigil}</span>
            <span className="desk-wfp__tx">{line.text}</span>
          </div>
        );
      })}
    </div>
  );
}

function CsvTablePreview({ rows }: { readonly rows: readonly (readonly string[])[] }) {
  const [head, ...body] = rows;
  return (
    <div className="desk-wfp__csv-wrap desk-scroll">
      <table className="desk-wfp__csv">
        {head ? (
          <thead>
            <tr>
              {head.map((cell, idx) => (
                <th key={`h-${String(idx)}-${cell}`}>{cell}</th>
              ))}
            </tr>
          </thead>
        ) : null}
        <tbody>
          {body.map((r, rIdx) => (
            <tr key={`r-${String(rIdx)}-${r[0] ?? ""}`}>
              {r.map((cell, cIdx) => (
                <td key={`c-${String(rIdx)}-${String(cIdx)}`}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SourcePreviewBody({
  preview,
  objectUrl,
  htmlText,
  rawLoading,
  highlightLine,
  highlightEndLine,
  highlightNonce,
}: {
  readonly preview: WorkspacePreview;
  readonly objectUrl: string | null;
  readonly htmlText: string;
  readonly rawLoading: boolean;
  readonly highlightLine?: number | undefined;
  readonly highlightEndLine?: number | undefined;
  readonly highlightNonce?: number | undefined;
}) {
  if (preview.previewKind === "markdown") {
    return (
      <div data-quote-zone="file" data-quote-path={preview.path} className="desk-prose">
        <Markdown remarkPlugins={[remarkGfm, remarkBreaks]}>{preview.content}</Markdown>
      </div>
    );
  }
  if (preview.previewKind === "csv") return <CsvTablePreview rows={preview.rows} />;
  if (preview.previewKind === "image") {
    return rawLoading || !objectUrl ? (
      <p className="desk-wfp__muted">加载图片中…</p>
    ) : (
      <img src={objectUrl} alt={preview.path} className="desk-wfp__img" />
    );
  }
  if (preview.previewKind === "html") {
    return rawLoading ? (
      <p className="desk-wfp__muted">加载 HTML 预览中…</p>
    ) : (
      <iframe
        sandbox="allow-scripts"
        srcDoc={htmlText}
        title={preview.path}
        className="desk-wfp__iframe"
      />
    );
  }
  if (preview.previewKind === "json" || preview.previewKind === "text") {
    return (
      <CodeBlock
        code={preview.content}
        filename={preview.path}
        highlightLine={highlightLine}
        highlightEndLine={highlightEndLine}
        highlightNonce={highlightNonce}
      />
    );
  }
  return <p className="desk-wfp__muted">二进制文件 ({preview.size} B)，请使用上方「原生打开」。</p>;
}

function mapHierarchyToTreeNodes(
  nodes: readonly WorkspaceHierarchyNode[],
  fileTouches: ReadonlyMap<string, FileTouchEntry>,
): TreeNode[] {
  return nodes.map((n) => {
    const touch = n.kind === "file" ? fileTouches.get(n.path) : undefined;
    return {
      id: n.id,
      label: n.name,
      icon: <Icon name={n.kind === "dir" ? "folder" : "file"} size={12.5} />,
      ...(n.kind === "file" ? { testId: `workspace-file-${n.path}` } : {}),
      ...(touch
        ? {
            meta: (
              <span
                data-testid={`file-touch-count-${n.path}`}
                data-touch-count={touch.count}
                className={
                  touch.count >= 2 ? "desk-wfp__touch desk-wfp__touch--hot" : "desk-wfp__touch"
                }
              >
                · {touch.count} 次
              </span>
            ),
          }
        : {}),
      ...(n.children ? { children: mapHierarchyToTreeNodes(n.children, fileTouches) } : {}),
    };
  });
}

export function WorkspaceFilesPane() {
  const stores = useDeskStores();
  const { api, inspector } = stores;
  const topic = useSessionSlice((s) => s.effectiveTopic);
  const fileTouches = useSessionSlice((s) => s.sessionFileTouches);
  const refreshTick = useInspectorSlice((s) => s.workspaceRefreshTick);
  const requestedFileTarget = useInspectorSlice((s) => s.requestedFileTarget);
  const branchDiff = useInspectorSlice((s) => s.branchDiff);

  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorkspacePreview | null>(null);
  const [fileError, setFileError] = useState("");
  const [subTab, setSubTab] = useState<FileSubTab>("source");
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [htmlText, setHtmlText] = useState("");
  const [rawLoading, setRawLoading] = useState(false);
  const loadSeqRef = useRef(0);

  const topicId = topic?.id ?? "";
  const workspacePath = topic?.workspacePath ?? null;

  const loadFile = useCallback(
    async (relPath: string) => {
      if (!topicId || !workspacePath) return;
      const seq = ++loadSeqRef.current;
      setSelectedPath(relPath);
      setFileError("");
      try {
        const res = await api.get("deskWorkspaceFile", { topicId, path: relPath });
        if (loadSeqRef.current === seq) setPreview(res.preview);
      } catch {
        if (loadSeqRef.current === seq) {
          setPreview(null);
          setFileError(`无法读取文件：${relPath}`);
        }
      }
    },
    [api, topicId, workspacePath],
  );

  const loadTree = useCallback(async () => {
    if (!topicId || !workspacePath) {
      setEntries([]);
      setPreview(null);
      return;
    }
    try {
      const res = await api.get("tree", { topicId });
      setEntries(res.entries);
    } catch {
      setEntries([]);
    }
  }, [api, topicId, workspacePath]);

  useEffect(() => {
    void refreshTick;
    void loadTree();
  }, [loadTree, refreshTick]);

  useEffect(() => {
    if (requestedFileTarget && workspacePath) {
      setSubTab("source");
      void loadFile(requestedFileTarget.path);
    }
  }, [requestedFileTarget, workspacePath, loadFile]);

  useEffect(() => {
    if (branchDiff) setSubTab("diff");
  }, [branchDiff]);

  useEffect(() => {
    const isRich = preview?.previewKind === "image" || preview?.previewKind === "html";
    if (!preview || !isRich) {
      setObjectUrl(null);
      setHtmlText("");
      return;
    }
    let alive = true;
    let created: string | null = null;
    setRawLoading(true);
    void api
      .fetchWorkspaceRaw(preview.rawUrl)
      .then(async (res) => {
        if (!alive) return;
        if (preview.previewKind === "image") {
          created = URL.createObjectURL(await res.blob());
          setObjectUrl(created);
        } else {
          setHtmlText(await res.text());
        }
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setRawLoading(false);
      });
    return () => {
      alive = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [api, preview]);

  const hierarchy = useMemo(() => buildWorkspaceHierarchy(entries), [entries]);
  const treeNodes = useMemo(
    () => mapHierarchyToTreeNodes(hierarchy.nodes, fileTouches),
    [hierarchy.nodes, fileTouches],
  );
  const selectedTouch = selectedPath ? fileTouches.get(selectedPath) : undefined;

  if (!topic) return <div className="desk-wfp__pad">请先新建或选择一个项目。</div>;
  if (!workspacePath) {
    const currentId = topic.id;
    return (
      <div className="desk-wfp__pad">
        <p className="desk-wfp__muted">当前项目尚未绑定本地文件夹。</p>
        <Button variant="primary" size="sm" onClick={() => stores.setEditingTopicId(currentId)}>
          绑定本地目录
        </Button>
      </div>
    );
  }

  const renderSubBody = () => {
    if (subTab === "diff") {
      return branchDiff ? (
        <DiffPreviewBody diff={branchDiff} />
      ) : (
        <p className="desk-wfp__muted">在流内工作流分支对比中点击任意文件名查看行级 Diff。</p>
      );
    }
    if (fileError) return <p className="desk-wfp__err">{fileError}</p>;
    if (!preview) {
      return <p className="desk-wfp__muted">点击上方文件树中的文件查看只读预览。</p>;
    }
    const hlMatched = requestedFileTarget?.path === preview.path;
    return (
      <SourcePreviewBody
        preview={preview}
        objectUrl={objectUrl}
        htmlText={htmlText}
        rawLoading={rawLoading}
        highlightLine={hlMatched ? requestedFileTarget?.line : undefined}
        highlightEndLine={hlMatched ? requestedFileTarget?.endLine : undefined}
        highlightNonce={hlMatched ? requestedFileTarget?.nonce : undefined}
      />
    );
  };

  return (
    <div data-testid="workspace-sidebar" className="desk-wfp">
      <style href="ui-desk-workspace-files" precedence="default">
        {workspaceFilesCss}
      </style>
      <div className="desk-wfp__pathbar">
        <code className="desk-wfp__rootpath" title={workspacePath}>
          {workspacePath}
        </code>
        <button
          type="button"
          data-testid="workspace-refresh-btn"
          aria-label="刷新文件树"
          onClick={() => {
            void loadTree();
            if (selectedPath) void loadFile(selectedPath);
          }}
          className="desk-wfp__iconbtn"
        >
          <Icon name="refresh" size={12.5} />
        </button>
      </div>

      <div className="desk-wfp__tree desk-scroll">
        {treeNodes.length === 0 ? (
          <p className="desk-wfp__muted">工作区目录为空</p>
        ) : (
          <TreeView
            aria-label="工作区文件树"
            items={treeNodes}
            selected={selectedPath}
            defaultExpanded={hierarchy.defaultOpenFolderIds}
            onSelect={(id) => {
              inspector.clearBranchDiff();
              setSubTab("source");
              void loadFile(id);
            }}
          />
        )}
      </div>

      <div className="desk-wfp__subbar">
        <SegmentedControl
          size="sm"
          variant="underline"
          value={subTab}
          onChange={setSubTab}
          options={[
            { value: "source", label: "源码预览", testId: "file-subtab-source" },
            { value: "diff", label: "变更 Diff", testId: "file-subtab-diff" },
          ]}
        />
        <div className="desk-wfp__subbar-actions">
          {selectedTouch ? (
            <button
              type="button"
              data-testid="file-locate-turn-btn"
              onClick={() => stores.locateTurn(selectedTouch)}
              className="desk-wfp__native"
            >
              <span>定位回合 ↗</span>
            </button>
          ) : null}
          {selectedPath ? (
            <button
              type="button"
              data-testid="file-open-native-btn"
              onClick={() => void api.act("open_workspace", { topicId, path: selectedPath })}
              className="desk-wfp__native"
            >
              <span>原生打开</span>
              <Icon name="external" size={11} />
            </button>
          ) : null}
        </div>
      </div>

      <div data-testid="workspace-file-preview" className="desk-wfp__body desk-scroll">
        {renderSubBody()}
      </div>
    </div>
  );
}

const workspaceFilesCss = /* css */ `
.desk-wfp { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.desk-wfp__pad { padding: 16px; display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
.desk-wfp__pathbar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 12px; border-bottom: 0.5px solid var(--aui-border); background: var(--aui-subtle); }
.desk-wfp__rootpath { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--aui-font-mono); font-size: 11px; color: var(--aui-muted); }
.desk-wfp__iconbtn { display: inline-grid; place-items: center; width: 22px; height: 22px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); cursor: pointer; }
.desk-wfp__iconbtn:hover { background: var(--aui-subtle-strong); color: var(--aui-ink); }
.desk-wfp__tree { max-height: 196px; padding: 6px 8px; overflow-y: auto; border-bottom: 1px solid var(--border); flex: none; }
.desk-wfp__subbar { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 2px 12px 0; border-bottom: 0.5px solid var(--aui-border); flex: none; }
.desk-wfp__subbar-actions { display: inline-flex; align-items: center; gap: 4px; }
.desk-wfp__touch { color: var(--aui-placeholder); font-size: 10.5px; }
.desk-wfp__touch--hot { color: var(--aui-ink); font-weight: 500; }
.desk-wfp__diff-more { align-self: flex-start; padding: 3px 9px; border: 0; border-radius: 5px; background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 11px; cursor: pointer; }
.desk-wfp__diff-more:hover { background: var(--aui-subtle-strong); color: var(--aui-blue); }
.desk-wfp__native { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-wfp__native:hover { color: var(--aui-ink); background: var(--aui-subtle); }
.desk-wfp__body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px; }
.desk-wfp__muted { margin: 0; font-size: 12px; color: var(--aui-muted); }
.desk-wfp__err { margin: 0; font-size: 12px; color: var(--aui-danger); }
.desk-wfp__diff { display: flex; flex-direction: column; gap: 8px; }
.desk-wfp__diff-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.desk-wfp__path { font-family: var(--aui-font-mono); font-size: 11.5px; }
.desk-wfp__stats { margin-left: auto; display: inline-flex; gap: 6px; font-family: var(--aui-font-mono); font-size: 11.5px; }
.desk-wfp__add { color: var(--aui-green); }
.desk-wfp__del { color: var(--aui-danger); }
.desk-wfp__diff-frame { border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 11px; line-height: 1.5; overflow: auto; }
.desk-wfp__diff-line { display: flex; padding: 0 8px; }
.desk-wfp__diff-line[data-diff-line="add"] { background: var(--aui-green-soft); }
.desk-wfp__diff-line[data-diff-line="del"] { background: var(--aui-danger-soft); }
.desk-wfp__diff-line[data-diff-line="hunk"] { color: var(--aui-blue); background: var(--aui-subtle); }
.desk-wfp__ln { width: 26px; flex: none; text-align: right; padding-right: 6px; color: var(--aui-placeholder); }
.desk-wfp__sig { width: 12px; flex: none; }
.desk-wfp__tx { flex: 1; white-space: pre-wrap; overflow-wrap: anywhere; }
.desk-wfp__verify { padding: 8px 10px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border); }
.desk-wfp__verify-head { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; font-weight: 500; }
.desk-wfp__verify-pre { margin: 6px 0 0; max-height: 140px; overflow: auto; font-family: var(--aui-font-mono); font-size: 11px; white-space: pre-wrap; }
.desk-wfp__csv-wrap { overflow: auto; border-radius: 8px; box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); }
.desk-wfp__csv { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.desk-wfp__csv th, .desk-wfp__csv td { padding: 5px 8px; border-bottom: 0.5px solid var(--aui-border); text-align: left; }
.desk-wfp__csv th { background: var(--aui-subtle); font-weight: 600; }
.desk-wfp__img { max-width: 100%; max-height: 380px; border-radius: 8px; object-fit: contain; }
.desk-wfp__iframe { width: 100%; height: 360px; border: 0.5px solid var(--aui-border-strong); border-radius: 8px; background: #ffffff; }
`;

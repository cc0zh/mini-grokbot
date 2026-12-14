"use client";

import { useMemo } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { FileExplainEntry, WorkspacePreview } from "../../contracts/index.js";
import { formatDateTimeShort, parseUnifiedDiffLines } from "../state/parsers.js";
import type { BranchDiffPreview } from "../state/use-desk-store.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";
import { CodeBlock } from "../ui/code-block.js";

export function DiffPreviewBody({ diff }: { readonly diff: BranchDiffPreview }) {
  const lines = useMemo(
    () => (diff.data && !diff.data.isBinary ? parseUnifiedDiffLines(diff.data.unifiedDiff) : []),
    [diff.data],
  );
  if (diff.loading) return <p className="desk-wfp__muted">正在读取分支文件差异…</p>;
  if (diff.error) return <p className="desk-wfp__err">{diff.error}</p>;
  if (!diff.data) return <p className="desk-wfp__muted">点击流内候选分支文件即可查看行级 Diff。</p>;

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
        <div data-testid="branch-diff-lines" className="desk-wfp__diff-frame desk-scroll">
          {lines.map((line) => (
            <div key={line.key} data-diff-line={line.kind} className="desk-wfp__diff-line">
              <span className="desk-wfp__ln tabular-nums">{line.oldNum}</span>
              <span className="desk-wfp__ln tabular-nums">{line.newNum}</span>
              <span className="desk-wfp__sig">{line.sigil}</span>
              <span className="desk-wfp__tx">{line.text}</span>
            </div>
          ))}
        </div>
      )}
      {verify ? (
        <div
          data-testid="branch-diff-verify-receipt"
          data-verify-ok={verify.ok ? "true" : "false"}
          className="desk-wfp__verify"
        >
          <div className="desk-wfp__verify-head">
            <span>门禁实证 · {verify.toolName}</span>
            <Badge tone={verify.ok ? "green" : "red"}>{verify.ok ? "通过" : "未通过"}</Badge>
          </div>
          <pre className="desk-wfp__verify-pre desk-scroll">{verify.content || "(无输出)"}</pre>
        </div>
      ) : null}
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

export function SourcePreviewBody({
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
      <div className="desk-prose">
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

export type ProvenanceJumpOptions = {
  readonly targetPath?: string | null;
  readonly openRewind?: boolean;
};

export type ProvenanceJumpHandler = (
  sessionId: string,
  messageId: string | null,
  checkpointId: string | null,
  options?: ProvenanceJumpOptions,
) => void;

export function ProvenanceBody({
  selectedPath,
  loading,
  history,
  onJump,
}: {
  readonly selectedPath: string | null;
  readonly loading: boolean;
  readonly history: readonly FileExplainEntry[];
  readonly onJump: ProvenanceJumpHandler;
}) {
  if (!selectedPath) return <p className="desk-wfp__muted">请先在上方文件树选择一个文件。</p>;
  if (loading) return <p className="desk-wfp__muted">正在追溯因果存档点…</p>;
  if (history.length === 0)
    return <p className="desk-wfp__muted">该文件暂无关联存档点变更记录。</p>;
  return (
    <div data-testid="file-explain-panel" className="desk-wfp__explain">
      {history.map((entry) => {
        const originSession = entry.taskId ?? entry.parentSessionId ?? "secretary";
        return (
          <div key={entry.checkpointId} className="desk-wfp__exp-card">
            <div className="desk-wfp__exp-top tabular-nums">
              <Badge tone="outline">{entry.change}</Badge>
              <span>{formatDateTimeShort(entry.createdAt)}</span>
            </div>
            <p className="desk-wfp__exp-sum">{entry.intentSummary}</p>
            <div className="desk-wfp__exp-actions">
              <Button
                variant="secondary"
                size="xs"
                data-testid={`explain-jump-${entry.checkpointId}`}
                onClick={() =>
                  onJump(originSession, entry.originMessageId, entry.checkpointId, {
                    targetPath: selectedPath,
                    openRewind: false,
                  })
                }
              >
                定位左侧执行块
              </Button>
              <Button
                variant="ghost"
                size="xs"
                data-testid={`explain-rewind-${entry.checkpointId}`}
                onClick={() =>
                  onJump(originSession, entry.originMessageId, entry.checkpointId, {
                    targetPath: selectedPath,
                    openRewind: true,
                  })
                }
              >
                回退到此版
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

"use client";

import { useMemo, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { WorkspacePreview } from "../../contracts/workspace-schemas.js";
import type { BranchDiffPreview } from "../state/inspector-store.js";
import { parseUnifiedDiffLines } from "../state/parsers.js";
import { Badge } from "../ui/badge.js";
import { CodeBlock } from "../ui/code-block.js";

const DIFF_TRUNCATE_LIMIT = 400;

export function DiffPreviewBody({ diff }: { readonly diff: BranchDiffPreview }) {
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
        <div
          data-testid="branch-diff-lines"
          data-quote-zone="diff"
          data-quote-path={diff.data.path}
          className="desk-wfp__diff-frame desk-scroll"
        >
          {visibleLines.map((line) => {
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

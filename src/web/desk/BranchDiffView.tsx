import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileWarning,
  GitBranch,
  Loader2,
  XCircle,
} from "lucide-react";
import { useMemo, useState } from "react";
import type {
  DeskSnapshotFileDiffResponse,
  SnapshotDiffChangeKind,
  SnapshotVerifyReceiptExcerpt,
} from "../../contracts/index.js";
import "./branch-diff.css";

export interface BranchDiffPreviewState {
  branchLabel: string;
  loading: boolean;
  error: string | null;
  data: DeskSnapshotFileDiffResponse | null;
  onClose: () => void;
}

type DiffLineKind = "meta" | "hunk" | "add" | "del" | "ctx";

interface ParsedDiffLine {
  key: string;
  kind: DiffLineKind;
  oldNum: string;
  newNum: string;
  sigil: string;
  text: string;
}

const CHANGE_LABEL: Record<SnapshotDiffChangeKind, string> = {
  added: "新增",
  modified: "修改",
  deleted: "删除",
  unchanged: "无变更",
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedDiffLines(unifiedDiff: string): ParsedDiffLine[] {
  if (!unifiedDiff.trim()) return [];
  const rawLines = unifiedDiff.split("\n");
  const parsed: ParsedDiffLine[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let seq = 0;

  for (const raw of rawLines) {
    seq += 1;
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      parsed.push({
        key: `meta:${seq}:${raw.slice(0, 24)}`,
        kind: "meta",
        oldNum: "",
        newNum: "",
        sigil: "",
        text: raw,
      });
      continue;
    }
    if (raw.startsWith("@@ ")) {
      const match = HUNK_HEADER_RE.exec(raw);
      if (match) {
        oldCursor = Number(match[1]);
        newCursor = Number(match[2]);
      }
      parsed.push({
        key: `hunk:${seq}:${oldCursor}:${newCursor}`,
        kind: "hunk",
        oldNum: "…",
        newNum: "…",
        sigil: "",
        text: raw,
      });
      continue;
    }
    if (raw.startsWith("+")) {
      const n = newCursor > 0 ? String(newCursor++) : "";
      parsed.push({
        key: `add:${seq}:${n}`,
        kind: "add",
        oldNum: "",
        newNum: n,
        sigil: "+",
        text: raw.slice(1),
      });
      continue;
    }
    if (raw.startsWith("-")) {
      const o = oldCursor > 0 ? String(oldCursor++) : "";
      parsed.push({
        key: `del:${seq}:${o}`,
        kind: "del",
        oldNum: o,
        newNum: "",
        sigil: "-",
        text: raw.slice(1),
      });
      continue;
    }
    const o = oldCursor > 0 ? String(oldCursor++) : "";
    const n = newCursor > 0 ? String(newCursor++) : "";
    parsed.push({
      key: `ctx:${seq}:${o}:${n}`,
      kind: "ctx",
      oldNum: o,
      newNum: n,
      sigil: " ",
      text: raw.startsWith(" ") ? raw.slice(1) : raw,
    });
  }

  return parsed;
}

function VerifyReceiptExcerptSection({ receipt }: { receipt: SnapshotVerifyReceiptExcerpt }) {
  const [expanded, setExpanded] = useState(true);
  return (
    <section
      data-testid="branch-diff-verify-receipt"
      data-verify-ok={receipt.ok ? "true" : "false"}
      className="branch-diff-receipt"
    >
      <button
        type="button"
        data-testid="branch-diff-verify-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="branch-diff-receipt-toggle"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {receipt.ok ? (
            <CheckCircle2 size={13} className="shrink-0 text-success" />
          ) : (
            <XCircle size={13} className="shrink-0 text-destructive" />
          )}
          <span className="truncate">
            VerifyGate 实证存根 · <span className="font-mono">{receipt.toolName}</span>
          </span>
          <span
            className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
              receipt.ok ? "bg-success/12 text-success" : "bg-destructive/12 text-destructive"
            }`}
          >
            {receipt.ok ? "通过" : "失败"}
          </span>
        </span>
        {expanded ? (
          <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
        )}
      </button>
      {expanded ? (
        <pre className="branch-diff-receipt-body apple-scroll">{receipt.content || "(无输出)"}</pre>
      ) : null}
    </section>
  );
}

function BranchDiffBody({
  data,
  lines,
}: {
  data: DeskSnapshotFileDiffResponse;
  lines: readonly ParsedDiffLine[];
}) {
  if (data.isBinary) {
    return (
      <div
        data-testid="branch-diff-binary-notice"
        className="flex items-start gap-2 rounded-xl border border-border bg-secondary/45 p-3 text-caption text-muted-foreground"
      >
        <FileWarning size={15} className="mt-0.5 shrink-0 text-warning" />
        <p>二进制文件差异暂不支持行级预览，请结合 VerifyGate 实证存根确认后再采纳此分支。</p>
      </div>
    );
  }
  if (lines.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-secondary/40 p-3 text-caption text-muted-foreground">
        该分支中此文件内容与基线一致（无文本行差异）。
      </div>
    );
  }
  return (
    <div data-testid="branch-diff-lines" className="branch-diff-code-frame">
      {lines.map((line) => (
        <div key={line.key} data-diff-line={line.kind} className="branch-diff-line">
          <span className="branch-diff-gutter">{line.oldNum}</span>
          <span className="branch-diff-gutter">{line.newNum}</span>
          <span className="branch-diff-sigil">{line.sigil}</span>
          <span className="branch-diff-text">{line.text}</span>
        </div>
      ))}
    </div>
  );
}

export function BranchDiffView({
  branchLabel,
  loading,
  error,
  data,
  onClose,
}: BranchDiffPreviewState) {
  const diffLines = useMemo(
    () => (data && !data.isBinary ? parseUnifiedDiffLines(data.unifiedDiff) : []),
    [data],
  );
  const displayBranch = branchLabel.trim() || data?.branchKey || "候选分支";

  return (
    <div
      data-testid="branch-diff-view"
      data-branch-key={data?.branchKey ?? ""}
      data-diff-change={data?.change ?? ""}
      data-diff-path={data?.path ?? ""}
      className="branch-diff-root"
    >
      <div className="branch-diff-header">
        <div className="branch-diff-title-group">
          <div className="branch-diff-meta-row">
            <span className="branch-diff-branch-badge">
              <GitBranch size={11} className="shrink-0" />
              <span>{displayBranch}</span>
            </span>
            {data ? (
              <>
                <span data-change={data.change} className="branch-diff-change-badge">
                  {CHANGE_LABEL[data.change]}
                </span>
                <span data-testid="branch-diff-stats" className="branch-diff-stats">
                  <span className="branch-diff-stat-add">+{data.linesAdded}</span>
                  <span className="branch-diff-stat-del">-{data.linesDeleted}</span>
                </span>
              </>
            ) : null}
          </div>
          {data ? (
            <p title={data.path} className="branch-diff-path">
              {data.path}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          data-testid="branch-diff-close-btn"
          onClick={onClose}
          className="apple-press branch-diff-close-btn"
        >
          <ArrowLeft size={12} />
          <span>返回工作区文件</span>
        </button>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center p-6 text-caption text-muted-foreground">
          <Loader2 size={15} className="branch-diff-spinner mr-2 animate-spin" />
          <span>正在读取分支文件差异…</span>
        </div>
      ) : error ? (
        <div className="p-4 text-caption text-destructive">
          <p>{error}</p>
        </div>
      ) : !data ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-caption text-faint-foreground">
          暂未选择分支文件差异。
        </div>
      ) : (
        <>
          <div className="branch-diff-body apple-scroll">
            <BranchDiffBody data={data} lines={diffLines} />
          </div>
          {data.verifyReceiptExcerpt ? (
            <VerifyReceiptExcerptSection receipt={data.verifyReceiptExcerpt} />
          ) : null}
        </>
      )}
    </div>
  );
}

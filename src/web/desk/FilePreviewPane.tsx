import { ArrowUpRight, ExternalLink, History, Loader2, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { FileExplainEntry, WorkspacePreview } from "../../contracts/index.js";
import { type BranchDiffPreviewState, BranchDiffView } from "./BranchDiffView.js";
import { dateTimeFormatter } from "./meta.js";

function toKeyedCsvRows(rows: readonly string[][]) {
  return rows.map((row, rPos) => ({
    rowKey: `row:${rPos}:${row[0] ?? ""}`,
    cells: row.map((text, cPos) => ({ cellKey: `cell:${rPos}:${cPos}`, text })),
  }));
}

export function FilePreviewPane({
  topicId,
  preview,
  loading,
  error,
  branchDiff,
  fetchWorkspaceRaw,
  onOpenNative,
  onExplainFile,
  onRewindCheckpoint,
  onJumpToOrigin,
}: {
  topicId: string;
  preview: WorkspacePreview | null;
  loading: boolean;
  error: string;
  branchDiff?: BranchDiffPreviewState | null;
  fetchWorkspaceRaw: (rawUrl: string) => Promise<Response>;
  onOpenNative: (path: string) => Promise<void>;
  onExplainFile: (topicId: string, path: string) => Promise<FileExplainEntry[]>;
  onRewindCheckpoint: (checkpointId: string) => Promise<void>;
  onJumpToOrigin: (sessionId: string, messageId: string | null) => void;
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [htmlText, setHtmlText] = useState<string>("");
  const [rawLoading, setRawLoading] = useState(false);
  const [explainPath, setExplainPath] = useState<string | null>(null);
  const [explainEntries, setExplainEntries] = useState<FileExplainEntry[]>([]);
  const [explainLoading, setExplainLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const rawUrl =
    preview && (preview.previewKind === "image" || preview.previewKind === "html")
      ? preview.rawUrl
      : null;
  const previewKind = preview?.previewKind ?? null;
  const explainOpen = Boolean(preview && explainPath === preview.path);

  const keyedCsv = useMemo(
    () => (preview?.previewKind === "csv" ? toKeyedCsvRows(preview.rows) : []),
    [preview],
  );

  useEffect(() => {
    if (!rawUrl || !previewKind) {
      setObjectUrl(null);
      setHtmlText("");
      return;
    }
    let active = true;
    let createdUrl: string | null = null;
    setRawLoading(true);

    void fetchWorkspaceRaw(rawUrl)
      .then(async (res) => {
        if (!active) return;
        if (previewKind === "image") {
          const blob = await res.blob();
          if (!active) return;
          createdUrl = URL.createObjectURL(blob);
          setObjectUrl(createdUrl);
        } else if (previewKind === "html") {
          const text = await res.text();
          if (!active) return;
          setHtmlText(text);
        }
      })
      .catch(() => {
        if (active) {
          setObjectUrl(null);
          setHtmlText("");
        }
      })
      .finally(() => {
        if (active) setRawLoading(false);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [fetchWorkspaceRaw, previewKind, rawUrl]);

  const handleToggleExplain = async () => {
    if (!preview) return;
    if (explainOpen) {
      setExplainPath(null);
      return;
    }
    setExplainPath(preview.path);
    setExplainEntries([]);
    setExplainLoading(true);
    try {
      const entries = await onExplainFile(topicId, preview.path);
      setExplainEntries(entries);
    } finally {
      setExplainLoading(false);
    }
  };

  if (branchDiff) {
    return (
      <BranchDiffView
        branchLabel={branchDiff.branchLabel}
        loading={branchDiff.loading}
        error={branchDiff.error}
        data={branchDiff.data}
        onClose={branchDiff.onClose}
      />
    );
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-caption text-muted-foreground">
        <Loader2 size={15} className="mr-2 animate-spin" />
        <span>正在读取文件预览…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 text-caption text-destructive">
        <p>{error}</p>
      </div>
    );
  }

  if (!preview) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-caption text-faint-foreground">
        点击左侧文件树中的任意文件即可在此只读预览。
      </div>
    );
  }

  return (
    <div data-testid="workspace-file-preview" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-caption font-medium text-foreground">
            {preview.path}
          </p>
          <p className="tabular-nums text-[11px] text-faint-foreground">
            {preview.size} B · {dateTimeFormatter.format(new Date(preview.mtimeMs))}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="file-explain-btn"
            onClick={() => void handleToggleExplain()}
            className={`apple-press inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
              explainOpen
                ? "bg-primary/15 text-primary"
                : "bg-secondary text-muted-foreground hover:text-foreground"
            }`}
          >
            <History size={12} />
            <span>变更溯源</span>
          </button>
          <button
            type="button"
            data-testid="file-open-native-btn"
            disabled={busyAction === "open"}
            onClick={() => {
              setBusyAction("open");
              void onOpenNative(preview.path).finally(() => setBusyAction(null));
            }}
            className="apple-press inline-flex items-center gap-1 rounded-lg bg-secondary px-2 py-1 text-[11px] font-medium text-foreground hover:bg-secondary/80 disabled:opacity-50"
          >
            <ExternalLink size={12} />
            <span>原生打开</span>
          </button>
        </div>
      </div>

      {explainOpen ? (
        <div
          data-testid="file-explain-panel"
          className="apple-scroll max-h-56 shrink-0 space-y-2 border-b border-border bg-secondary/35 p-3"
        >
          <p className="text-[11px] font-semibold text-muted-foreground">
            文件意图与决策历史（Checkpoints）
          </p>
          {explainLoading ? (
            <p className="text-[11px] text-faint-foreground">读取决策记录中…</p>
          ) : explainEntries.length === 0 ? (
            <p className="text-[11px] text-faint-foreground">暂无关联 Checkpoint 修改记录。</p>
          ) : (
            explainEntries.map((entry) => (
              <div
                key={entry.checkpointId}
                className="rounded-xl border border-border bg-background/85 p-2.5 text-[11px]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    {entry.stage ?? entry.kind} · {entry.change}
                  </span>
                  <span className="tabular-nums text-faint-foreground">
                    {dateTimeFormatter.format(new Date(entry.createdAt))}
                  </span>
                </div>
                <p className="mt-1 text-foreground/90">{entry.intentSummary}</p>
                {entry.originText ? (
                  <p className="mt-1 truncate text-muted-foreground">原话：{entry.originText}</p>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {entry.parentSessionId ? (
                    <button
                      type="button"
                      onClick={() =>
                        onJumpToOrigin(entry.parentSessionId ?? "secretary", entry.originMessageId)
                      }
                      className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 text-foreground hover:bg-secondary/80"
                    >
                      <span>原话</span>
                      <ArrowUpRight size={11} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busyAction === entry.checkpointId}
                    onClick={() => {
                      setBusyAction(entry.checkpointId);
                      void onRewindCheckpoint(entry.checkpointId).finally(() =>
                        setBusyAction(null),
                      );
                    }}
                    className="inline-flex items-center gap-1 rounded-md bg-warning/15 px-2 py-0.5 font-medium text-warning hover:bg-warning/25 disabled:opacity-50"
                  >
                    <RotateCcw size={11} />
                    <span>Rewind 到此版</span>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}

      <div className="apple-scroll min-h-0 flex-1 p-3">
        <FilePreviewBody
          preview={preview}
          keyedCsv={keyedCsv}
          rawLoading={rawLoading}
          objectUrl={objectUrl}
          htmlText={htmlText}
        />
      </div>
    </div>
  );
}

function FilePreviewBody({
  preview,
  keyedCsv,
  rawLoading,
  objectUrl,
  htmlText,
}: {
  preview: WorkspacePreview;
  keyedCsv: ReturnType<typeof toKeyedCsvRows>;
  rawLoading: boolean;
  objectUrl: string | null;
  htmlText: string;
}) {
  if (preview.previewKind === "markdown") {
    return (
      <div className="workspace-prose overflow-x-auto text-body-sm text-foreground">
        <Markdown remarkPlugins={[remarkGfm, remarkBreaks]}>{preview.content}</Markdown>
      </div>
    );
  }
  if (preview.previewKind === "csv") {
    return (
      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full border-collapse text-left text-[11px]">
          {keyedCsv[0] ? (
            <thead className="bg-secondary/70 font-semibold text-foreground">
              <tr>
                {keyedCsv[0].cells.map((cell) => (
                  <th key={cell.cellKey} className="border-b border-border px-2.5 py-1.5">
                    {cell.text}
                  </th>
                ))}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {keyedCsv.slice(1).map((row) => (
              <tr key={row.rowKey} className="border-b border-border/60 last:border-0">
                {row.cells.map((cell) => (
                  <td key={cell.cellKey} className="px-2.5 py-1.5 text-foreground/90">
                    {cell.text}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (preview.previewKind === "json" || preview.previewKind === "text") {
    return (
      <pre className="overflow-x-auto whitespace-pre-wrap rounded-xl bg-secondary/45 p-3 font-mono text-[11px] leading-relaxed text-foreground">
        {preview.content}
      </pre>
    );
  }
  if (preview.previewKind === "image") {
    return rawLoading || !objectUrl ? (
      <p className="text-caption text-muted-foreground">加载图片中…</p>
    ) : (
      <img
        src={objectUrl}
        alt={preview.path}
        className="max-h-[420px] w-full rounded-xl border border-border object-contain bg-secondary/30"
      />
    );
  }
  if (preview.previewKind === "html") {
    return rawLoading ? (
      <p className="text-caption text-muted-foreground">加载 HTML 图表中…</p>
    ) : (
      <iframe
        sandbox="allow-scripts"
        srcDoc={htmlText}
        title={preview.path}
        className="h-[380px] w-full rounded-xl border border-border bg-white"
      />
    );
  }
  return (
    <p className="text-caption text-muted-foreground">
      二进制文件（{preview.size} B），请点击上方「原生打开」用系统软件编辑。
    </p>
  );
}

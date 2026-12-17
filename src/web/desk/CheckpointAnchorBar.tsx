"use client";

import { useCallback, useState } from "react";
import type { RewindCheckpointMode } from "../../shared/workspace-protocol.js";
import type { DeskRewindPreview } from "../stores/desk-api.js";
import type { CheckpointAnchorView } from "../stores/desk-view-model.js";
import { formatTimeHMS } from "../stores/parsers.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icons.js";
import { SegmentedControl } from "../ui/segmented-control.js";

export interface CheckpointAnchorBarProps {
  readonly anchor: CheckpointAnchorView;
  readonly busyActionId: string | null;
  readonly onInspectFile: (relPath: string, topicId: string) => void;
  readonly onPreviewRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<DeskRewindPreview>;
  readonly onConfirmRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<void>;
}

function formatRewindPreviewHint(preview: DeskRewindPreview | null, loading: boolean): string {
  if (loading) return "正在计算回退差异预览…";
  if (!preview) return "将工作区与对话回退至此节点，后续记录自动折叠保留（不影响已设规则）。";
  const fileNames = preview.fileChanges
    .slice(0, 5)
    .map((f) => f.path.split("/").pop() ?? f.path)
    .join("、");
  const fileSuffix =
    preview.fileChanges.length > 0
      ? `（${fileNames}${preview.fileChanges.length > 5 ? ` 等 ${preview.fileChanges.length} 个` : ""}）`
      : "";
  return `预计恢复 ${preview.fileChanges.length} 个文件${fileSuffix}、折叠 ${preview.excludedMessageCount} 条后续消息（不删除历史，不影响已设规则）。`;
}

export function CheckpointAnchorBar({
  anchor,
  busyActionId,
  onInspectFile,
  onPreviewRewind,
  onConfirmRewind,
}: CheckpointAnchorBarProps) {
  const { checkpoint: cp, ordinal, changedFileCount } = anchor;
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindMode, setRewindMode] = useState<RewindCheckpointMode>("files_and_context");
  const [preview, setPreview] = useState<DeskRewindPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const isBusy = busyActionId === cp.id;

  const loadPreview = useCallback(
    async (nextMode: RewindCheckpointMode) => {
      setPreviewLoading(true);
      try {
        const res = await onPreviewRewind(cp.id, { mode: nextMode });
        setPreview(res);
      } catch {
        setPreview(null);
      } finally {
        setPreviewLoading(false);
      }
    },
    [cp.id, onPreviewRewind],
  );

  const toggleRewind = () => {
    if (rewindOpen) {
      setRewindOpen(false);
      return;
    }
    setRewindOpen(true);
    void loadPreview(rewindMode);
  };

  const confirmRewind = () => {
    void onConfirmRewind(cp.id, { mode: rewindMode }).then(() => setRewindOpen(false));
  };

  return (
    <div
      data-testid={`checkpoint-anchor-${cp.id}`}
      data-checkpoint-ordinal={ordinal}
      className="desk-cpa"
    >
      <style href="ui-desk-checkpoint-anchor" precedence="default">
        {css}
      </style>
      <div className="desk-cpa__bar">
        <span className="desk-cpa__badge tabular-nums">
          <Icon name="history" size={12} />
          <span>
            存档点 #{ordinal} · {changedFileCount} 文件
          </span>
        </span>
        <span className="desk-cpa__time tabular-nums">{formatTimeHMS(cp.createdAt)}</span>

        <div className="desk-cpa__files">
          {cp.files.slice(0, 4).map((file) => (
            <button
              key={file.path}
              type="button"
              onClick={() => onInspectFile(file.path, cp.topicId)}
              className="desk-cpa__file"
              title={file.path}
            >
              {file.path.split("/").pop() ?? file.path}
            </button>
          ))}
          {cp.files.length > 4 ? (
            <span className="desk-cpa__more tabular-nums">+{cp.files.length - 4}</span>
          ) : null}
        </div>

        <button
          type="button"
          data-testid={`checkpoint-rewind-btn-${cp.id}`}
          onClick={toggleRewind}
          className="desk-cpa__link"
        >
          回退到此步
        </button>
      </div>

      {rewindOpen ? (
        <div data-testid={`checkpoint-rewind-panel-${cp.id}`} className="desk-cpa__panel">
          <div className="desk-cpa__panel-row">
            <SegmentedControl
              size="sm"
              variant="tray"
              value={rewindMode}
              onChange={(next) => {
                setRewindMode(next);
                void loadPreview(next);
              }}
              options={[
                {
                  value: "files_and_context",
                  label: "回退文件与对话上下文",
                  testId: `rewind-mode-both-${cp.id}`,
                },
                {
                  value: "files_only",
                  label: "仅回退工作区文件",
                  testId: `rewind-mode-files-${cp.id}`,
                },
              ]}
            />
          </div>

          <p className="desk-cpa__hint tabular-nums">
            {formatRewindPreviewHint(preview, previewLoading)}
          </p>

          <div className="desk-cpa__panel-foot">
            <Button variant="ghost" size="xs" onClick={() => setRewindOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="xs"
              loading={isBusy}
              data-testid={`confirm-rewind-btn-${cp.id}`}
              onClick={confirmRewind}
            >
              确认回退
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const css = /* css */ `
.desk-cpa { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
.desk-cpa__bar { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; min-height: 24px; padding: 2px 8px; border-radius: var(--aui-radius, 7px); background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border); font-size: 11px; color: var(--aui-muted); }
.desk-cpa__badge { display: inline-flex; align-items: center; gap: 4px; font-weight: 500; color: var(--aui-ink); }
.desk-cpa__time { color: var(--aui-placeholder); font-size: 10.5px; }
.desk-cpa__files { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.desk-cpa__file { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 5px; border: 0; border-radius: 4px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-ink); cursor: pointer; }
.desk-cpa__file:hover { color: var(--aui-blue); }
.desk-cpa__more { font-size: 10.5px; color: var(--aui-muted); }
.desk-cpa__link { margin-left: auto; padding: 1px 6px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; opacity: 0.82; transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease; }
.desk-cpa__bar:hover .desk-cpa__link, .desk-cpa__link:focus-visible { opacity: 1; color: var(--aui-ink); }
.desk-cpa__link:hover { background: var(--aui-subtle-strong); color: var(--aui-ink-strong); }
.desk-cpa__panel { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border-radius: var(--aui-radius-lg, 10px); background: var(--aui-surface); box-shadow: var(--aui-shadow-card); }
.desk-cpa__panel-row { display: flex; align-items: center; justify-content: space-between; }
.desk-cpa__hint { margin: 0; font-size: 11.5px; line-height: 1.48; color: var(--aui-muted); }
.desk-cpa__panel-foot { display: flex; justify-content: flex-end; gap: 6px; }
`;

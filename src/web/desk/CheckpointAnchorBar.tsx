"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RewindCheckpointMode } from "../../contracts/index.js";
import type { DeskRewindPreview } from "../state/desk-api.js";
import type { CheckpointAnchorView } from "../state/desk-view-model.js";
import { formatTimeHMS } from "../state/parsers.js";
import { Button } from "../ui/button.js";
import { Checkbox } from "../ui/checkbox.js";
import { Icon } from "../ui/icons.js";
import { SegmentedControl } from "../ui/segmented-control.js";

export interface CheckpointAnchorBarProps {
  readonly anchor: CheckpointAnchorView;
  readonly busyActionId: string | null;
  readonly autoOpenRewindNonce?: number | undefined;
  readonly onInspectFile: (relPath: string, topicId: string) => void;
  readonly onPreviewRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode },
  ) => Promise<DeskRewindPreview>;
  readonly onConfirmRewind: (
    checkpointId: string,
    options?: { mode?: RewindCheckpointMode; revertMemoryIds?: readonly string[] },
  ) => Promise<void>;
  readonly onForkCheckpoint: (input: {
    checkpointId: string;
    name?: string;
    prompt?: string;
  }) => Promise<unknown>;
}

function formatRewindPreviewHint(preview: DeskRewindPreview | null, loading: boolean): string {
  if (loading) return "正在计算回退差异预览…";
  if (!preview) return "将非破坏性回退至此存档点快照，后续回合折叠为历史旁支（保留人类硬规矩）。";
  return `预计变更恢复 ${preview.fileChanges.length} 个文件、折叠 ${preview.excludedMessageCount} 条后续消息（不物理删除），可撤销阶段经验 ${preview.agentMemoriesToRevert.length} 条（保留人类硬规矩）。`;
}

export function CheckpointAnchorBar({
  anchor,
  busyActionId,
  autoOpenRewindNonce,
  onInspectFile,
  onPreviewRewind,
  onConfirmRewind,
  onForkCheckpoint,
}: CheckpointAnchorBarProps) {
  const { checkpoint: cp, ordinal, changedFileCount } = anchor;
  const [drawer, setDrawer] = useState<"none" | "rewind" | "fork">("none");
  const [rewindMode, setRewindMode] = useState<RewindCheckpointMode>("files_and_context");
  const [revertMemories, setRevertMemories] = useState(true);
  const [preview, setPreview] = useState<DeskRewindPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const handledRewindNonceRef = useRef(0);

  const [forkName, setForkName] = useState("");
  const [forkPrompt, setForkPrompt] = useState("");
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

  useEffect(() => {
    if (!autoOpenRewindNonce || handledRewindNonceRef.current === autoOpenRewindNonce) return;
    handledRewindNonceRef.current = autoOpenRewindNonce;
    setDrawer("rewind");
    void loadPreview(rewindMode);
  }, [autoOpenRewindNonce, loadPreview, rewindMode]);

  const toggleRewind = () => {
    if (drawer === "rewind") {
      setDrawer("none");
      return;
    }
    setDrawer("rewind");
    void loadPreview(rewindMode);
  };

  const confirmRewind = () => {
    const revertIds = !revertMemories
      ? []
      : preview
        ? preview.agentMemoriesToRevert.map((m: { readonly id: string }) => m.id)
        : undefined;
    const opts =
      revertIds !== undefined
        ? { mode: rewindMode, revertMemoryIds: revertIds }
        : { mode: rewindMode };
    void onConfirmRewind(cp.id, opts).then(() => setDrawer("none"));
  };

  const submitFork = (event: React.FormEvent) => {
    event.preventDefault();
    const payload: { checkpointId: string; name?: string; prompt?: string } = {
      checkpointId: cp.id,
    };
    if (forkName.trim()) payload.name = forkName.trim();
    if (forkPrompt.trim()) payload.prompt = forkPrompt.trim();
    void onForkCheckpoint(payload).then(() => setDrawer("none"));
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
            存档点 #{ordinal} · 变更 {changedFileCount} 文件
          </span>
        </span>
        <span className="desk-cpa__time tabular-nums">{formatTimeHMS(cp.createdAt)}</span>

        <div className="desk-cpa__files">
          {cp.files.slice(0, 3).map((file) => (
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
          {cp.files.length > 3 ? (
            <span className="desk-cpa__more">+{cp.files.length - 3}</span>
          ) : null}
        </div>

        <div className="desk-cpa__actions">
          <button
            type="button"
            data-testid={`checkpoint-rewind-btn-${cp.id}`}
            onClick={toggleRewind}
            className="desk-cpa__link"
          >
            回退到此
          </button>
          <button
            type="button"
            data-testid={`checkpoint-fork-btn-${cp.id}`}
            onClick={() => setDrawer((cur) => (cur === "fork" ? "none" : "fork"))}
            className="desk-cpa__link"
          >
            从此存档点分叉
          </button>
        </div>
      </div>

      {drawer === "rewind" ? (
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

          <Checkbox
            checked={revertMemories}
            onCheckedChange={setRevertMemories}
            data-testid={`rewind-revert-memories-${cp.id}`}
            label="同时撤销此后沉淀的阶段经验记忆（保留人类硬规矩）"
          />

          <p className="desk-cpa__hint tabular-nums">
            {formatRewindPreviewHint(preview, previewLoading)}
          </p>

          <div className="desk-cpa__panel-foot">
            <Button variant="ghost" size="xs" onClick={() => setDrawer("none")}>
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

      {drawer === "fork" ? (
        <form
          data-testid={`checkpoint-fork-panel-${cp.id}`}
          onSubmit={submitFork}
          className="desk-cpa__panel"
        >
          <p className="desk-cpa__hint">
            基于该存档点树快照克隆独立 COW 沙箱与历史上下文，不影响当前主线工作区。
          </p>
          <input
            type="text"
            data-testid={`fork-name-input-${cp.id}`}
            value={forkName}
            onChange={(e) => setForkName(e.target.value)}
            placeholder={`分叉名称（可选，默认带 #${ordinal} 标识）`}
            className="desk-cpa__input"
          />
          <input
            type="text"
            data-testid={`fork-prompt-input-${cp.id}`}
            value={forkPrompt}
            onChange={(e) => setForkPrompt(e.target.value)}
            placeholder="首条探索指令（可选，留空则进入分叉待命）"
            className="desk-cpa__input"
          />
          <div className="desk-cpa__panel-foot">
            <Button variant="ghost" size="xs" onClick={() => setDrawer("none")}>
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="xs"
              loading={isBusy}
              data-testid={`confirm-fork-btn-${cp.id}`}
            >
              创建隔离分叉
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

const css = /* css */ `
.desk-cpa { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.desk-cpa__bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 26px; padding: 3px 9px; border-radius: var(--aui-radius, 7px); background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border); font-size: 11.5px; color: var(--aui-muted); }
.desk-cpa__badge { display: inline-flex; align-items: center; gap: 5px; font-weight: 500; color: var(--aui-ink); }
.desk-cpa__time { color: var(--aui-placeholder); font-size: 11px; }
.desk-cpa__files { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.desk-cpa__file { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 5px; border: 0; border-radius: 4px; background: var(--aui-surface); box-shadow: 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 10.5px; color: var(--aui-ink); cursor: pointer; }
.desk-cpa__file:hover { color: var(--aui-blue); }
.desk-cpa__more { font-size: 10.5px; color: var(--aui-muted); }
.desk-cpa__actions { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; }
.desk-cpa__link { padding: 1px 5px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-ink); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; }
.desk-cpa__link:hover { background: var(--aui-subtle-strong); }
.desk-cpa__panel { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border-radius: var(--aui-radius-lg, 10px); background: var(--aui-surface); box-shadow: var(--aui-shadow-card); }
.desk-cpa__panel-row { display: flex; align-items: center; justify-content: space-between; }
.desk-cpa__hint { margin: 0; font-size: 11.5px; line-height: 1.48; color: var(--aui-muted); }
.desk-cpa__input { width: 100%; height: 28px; padding: 0 9px; border: 0; border-radius: 6px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font: inherit; font-size: 12px; color: var(--aui-ink); outline: none; }
.desk-cpa__input:focus { box-shadow: inset 0 0 0 1px var(--aui-ink); }
.desk-cpa__panel-foot { display: flex; justify-content: flex-end; gap: 6px; }
`;

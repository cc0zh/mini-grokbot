"use client";

import { useCallback, useEffect, useState } from "react";
import type { BrowseDirectoriesResult, DeskApi } from "../state/desk-api.js";
import { Button } from "../ui/button.js";
import { Checkbox } from "../ui/checkbox.js";
import { Dialog } from "../ui/dialog.js";
import { Icon } from "../ui/icons.js";

export interface FolderPickerModalProps {
  readonly open: boolean;
  readonly api: DeskApi;
  readonly initialPath?: string | null;
  readonly onClose: () => void;
  readonly onSelect: (selectedPath: string) => void;
}

export function FolderPickerModal({
  open,
  api,
  initialPath,
  onClose,
  onSelect,
}: FolderPickerModalProps) {
  const [data, setData] = useState<BrowseDirectoriesResult | null>(null);
  const [pathInput, setPathInput] = useState(initialPath ?? "");
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const browse = useCallback(
    async (dirPath?: string, hidden = showHidden) => {
      setLoading(true);
      setError("");
      try {
        const res = await api.browseDirectories(dirPath, hidden);
        setData(res);
        setPathInput(res.currentPath);
      } catch {
        setError("无法访问该目录路径，请检查路径是否存在。");
      } finally {
        setLoading(false);
      }
    },
    [api, showHidden],
  );

  useEffect(() => {
    if (!open) return;
    void browse(initialPath ?? undefined, showHidden);
  }, [open, initialPath, showHidden, browse]);

  const currentPath = data?.currentPath ?? pathInput.trim();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="选择本地工作区目录"
      description="绑定后驻场同事与隔离沙箱仅可在此目录边界内读写与执行脚本"
      width={520}
      testId="folder-picker-modal"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!currentPath}
            data-testid="folder-picker-confirm-btn"
            onClick={() => {
              if (currentPath) {
                onSelect(currentPath);
                onClose();
              }
            }}
          >
            选择当前目录
          </Button>
        </>
      }
    >
      <style href="ui-desk-folder-picker" precedence="default">
        {css}
      </style>
      <div className="desk-fpm">
        <form
          className="desk-fpm__jump"
          onSubmit={(e) => {
            e.preventDefault();
            void browse(pathInput.trim(), showHidden);
          }}
        >
          <input
            type="text"
            data-testid="folder-picker-path-input"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="输入绝对路径跳转…"
            className="desk-fpm__input"
          />
          <Button type="submit" variant="secondary" size="sm">
            跳转
          </Button>
        </form>

        <div className="desk-fpm__bar">
          <div className="desk-fpm__roots">
            {(data?.roots ?? []).map((root: { readonly label: string; readonly path: string }) => (
              <button
                key={root.path}
                type="button"
                onClick={() => void browse(root.path, showHidden)}
                className="desk-fpm__chip"
              >
                {root.label}
              </button>
            ))}
            {data?.parentPath ? (
              <button
                type="button"
                data-testid="folder-picker-up-btn"
                onClick={() => data.parentPath && void browse(data.parentPath, showHidden)}
                className="desk-fpm__chip"
              >
                ↑ 上一级
              </button>
            ) : null}
          </div>
          <Checkbox
            checked={showHidden}
            onCheckedChange={(checked) => {
              setShowHidden(checked);
              void browse(data?.currentPath, checked);
            }}
            label="显示隐藏目录"
          />
        </div>

        {error ? <p className="desk-fpm__err">{error}</p> : null}

        <div data-testid="folder-picker-entries" className="desk-fpm__list desk-scroll">
          {loading ? (
            <p className="desk-fpm__muted">读取目录中…</p>
          ) : (data?.entries.length ?? 0) === 0 ? (
            <p className="desk-fpm__muted">当前目录下没有子文件夹</p>
          ) : (
            data?.entries.map((entry: { readonly name: string; readonly path: string }) => (
              <button
                key={entry.path}
                type="button"
                data-testid={`folder-entry-${entry.name}`}
                onClick={() => void browse(entry.path, showHidden)}
                className="desk-fpm__item"
              >
                <Icon name="folder" size={13.5} />
                <span className="desk-fpm__name">{entry.name}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}

const css = /* css */ `
.desk-fpm { display: flex; flex-direction: column; gap: 10px; }
.desk-fpm__jump { display: flex; gap: 6px; }
.desk-fpm__input { flex: 1; min-width: 0; height: 30px; padding: 0 10px; border: 0; border-radius: 7px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 12px; color: var(--aui-ink); outline: none; }
.desk-fpm__input:focus { box-shadow: inset 0 0 0 1px var(--aui-ink); }
.desk-fpm__bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.desk-fpm__roots { display: flex; flex-wrap: wrap; gap: 5px; }
.desk-fpm__chip { height: 23px; padding: 0 8px; border: 0; border-radius: 5px; background: var(--aui-subtle); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 11.5px; cursor: pointer; }
.desk-fpm__chip:hover { background: var(--aui-subtle-strong); }
.desk-fpm__err { margin: 0; font-size: 12px; color: var(--aui-danger); }
.desk-fpm__muted { margin: 16px 0; text-align: center; font-size: 12px; color: var(--aui-muted); }
.desk-fpm__list { max-height: 240px; min-height: 140px; overflow-y: auto; padding: 6px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); display: flex; flex-direction: column; gap: 2px; }
.desk-fpm__item { display: flex; align-items: center; gap: 8px; width: 100%; height: 28px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--aui-ink); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.desk-fpm__item:hover { background: var(--aui-subtle-strong); }
.desk-fpm__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

"use client";

import { useEffect, useState } from "react";
import type { CapabilityPackId, DeskTopicView } from "../../contracts/index.js";
import type { DeskApi, DeskUpdateTopicPatch } from "../state/desk-api.js";
import { Button } from "../ui/button.js";
import { Checkbox } from "../ui/checkbox.js";
import { Dialog } from "../ui/dialog.js";
import { Switch } from "../ui/switch.js";
import { TextField } from "../ui/text-field.js";
import { FolderPickerModal } from "./FolderPickerModal.js";
import { CAPABILITY_LABELS, CAPABILITY_PACK_CATALOG, CAPABILITY_PACK_IDS } from "./meta.js";

function CapabilityPacksEditor({
  selected,
  onToggle,
}: {
  readonly selected: readonly CapabilityPackId[];
  readonly onToggle: (packId: CapabilityPackId, checked: boolean) => void;
}) {
  return (
    <div className="desk-pjd__packs">
      <span className="desk-pjd__label">能力包授权（ToolGate 运行时物理边界）</span>
      <div className="desk-pjd__pack-grid">
        {CAPABILITY_PACK_IDS.map((packId) => {
          const entry = CAPABILITY_PACK_CATALOG[packId];
          const checked = selected.includes(packId);
          return (
            <div key={packId} className="desk-pjd__pack-card">
              <Checkbox
                checked={checked}
                onCheckedChange={(next) => onToggle(packId, next)}
                data-testid={`topic-pack-${packId}`}
                label={`${entry.label} · ${CAPABILITY_LABELS[packId]}`}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface CreateTopicDialogProps {
  readonly open: boolean;
  readonly api: DeskApi;
  readonly onClose: () => void;
  readonly onCreated: (topic: DeskTopicView) => void;
}

export function CreateTopicDialog({ open, api, onClose, onCreated }: CreateTopicDialogProps) {
  const [title, setTitle] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
  const [autoDispatch, setAutoDispatch] = useState(true);
  const [packs, setPacks] = useState<CapabilityPackId[]>([...CAPABILITY_PACK_IDS]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const togglePack = (id: CapabilityPackId, checked: boolean) => {
    setPacks((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((p) => p !== id)));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || saving) return;
    setSaving(true);
    setError("");
    try {
      const created = await api.createTopic({
        title: cleanTitle,
        memoryDoc: memoryDoc.trim(),
        capabilityPackIds: packs,
        autoDispatch,
        workspacePath: workspacePath.trim() ? workspacePath.trim() : null,
      });
      setTitle("");
      setWorkspacePath("");
      setMemoryDoc("");
      onCreated(created);
      onClose();
    } catch {
      setError("创建项目失败，请检查工作区目录路径是否合法。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        title="新建项目"
        description="每个项目拥有独立的驻场同事池、工作区目录边界与记忆规则空间"
        width={480}
        testId="create-topic-dialog"
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              disabled={!title.trim()}
              data-testid="create-topic-submit-btn"
              onClick={(e) => void handleSubmit(e)}
            >
              创建项目
            </Button>
          </>
        }
      >
        <style href="ui-desk-project-dialogs" precedence="default">
          {css}
        </style>
        <form onSubmit={(e) => void handleSubmit(e)} className="desk-pjd">
          <TextField
            label="项目名称"
            required
            inputTestId="create-topic-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：核心引擎重构 / 季度数据看板"
          />

          <div className="desk-pjd__field">
            <span className="desk-pjd__label">本地工作区文件夹（可选）</span>
            <div className="desk-pjd__path-row">
              <input
                type="text"
                data-testid="create-topic-workspace-input"
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder="未绑定本地目录（纯对话/调研项目）"
                className="desk-pjd__input"
              />
              <Button
                variant="secondary"
                size="sm"
                data-testid="open-folder-picker-btn"
                onClick={() => setPickerOpen(true)}
              >
                浏览…
              </Button>
            </div>
          </div>

          <div className="desk-pjd__field">
            <span className="desk-pjd__label">项目背景与约定（可选）</span>
            <textarea
              rows={2}
              data-testid="create-topic-memory-doc"
              value={memoryDoc}
              onChange={(e) => setMemoryDoc(e.target.value)}
              placeholder="简述项目目标、技术栈或默认验收命令…"
              className="desk-pjd__textarea"
            />
          </div>

          <div className="desk-pjd__switch-row">
            <div>
              <div className="desk-pjd__switch-title">高自主度直接派发</div>
              <div className="desk-pjd__switch-sub">秘书可直接派发驻场同事，无需每次手工点确认</div>
            </div>
            <Switch
              checked={autoDispatch}
              onCheckedChange={setAutoDispatch}
              data-testid="create-topic-auto-dispatch"
            />
          </div>

          <CapabilityPacksEditor selected={packs} onToggle={togglePack} />
          {error ? <p className="desk-pjd__err">{error}</p> : null}
        </form>
      </Dialog>

      <FolderPickerModal
        open={pickerOpen}
        api={api}
        initialPath={workspacePath || null}
        onClose={() => setPickerOpen(false)}
        onSelect={setWorkspacePath}
      />
    </>
  );
}

export interface TopicSettingsDialogProps {
  readonly topic: DeskTopicView | null;
  readonly api: DeskApi;
  readonly onClose: () => void;
  readonly onUpdated: (topic: DeskTopicView) => void;
}

export function TopicSettingsDialog({ topic, api, onClose, onUpdated }: TopicSettingsDialogProps) {
  const [title, setTitle] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [memoryDoc, setMemoryDoc] = useState("");
  const [autoDispatch, setAutoDispatch] = useState(true);
  const [packs, setPacks] = useState<CapabilityPackId[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!topic) return;
    setTitle(topic.title);
    setWorkspacePath(topic.workspacePath ?? "");
    setMemoryDoc(topic.memoryDoc);
    setAutoDispatch(topic.autoDispatch);
    setPacks([...topic.capabilityPackIds]);
    setError("");
  }, [topic]);

  const togglePack = (id: CapabilityPackId, checked: boolean) => {
    setPacks((prev) => (checked ? [...new Set([...prev, id])] : prev.filter((p) => p !== id)));
  };

  const applyPatch = async (patch: DeskUpdateTopicPatch) => {
    if (!topic || saving) return;
    setSaving(true);
    setError("");
    try {
      const next = await api.updateTopic(topic.id, patch);
      onUpdated(next);
      onClose();
    } catch {
      setError("保存项目设置失败，请检查目录路径是否有效。");
    } finally {
      setSaving(false);
    }
  };

  const isArchived = Boolean(topic?.archivedAt);

  return (
    <>
      <Dialog
        open={Boolean(topic)}
        onClose={onClose}
        title="项目设置与能力边界"
        width={490}
        testId="topic-settings-dialog"
        footer={
          <>
            <Button
              variant={isArchived ? "secondary" : "danger"}
              size="sm"
              loading={saving}
              data-testid="topic-toggle-archive-btn"
              onClick={() => void applyPatch({ archived: !isArchived })}
            >
              {isArchived ? "恢复归档项目" : "归档项目"}
            </Button>
            <span style={{ flex: 1 }} />
            <Button variant="ghost" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              disabled={!title.trim()}
              data-testid="topic-settings-save-btn"
              onClick={() =>
                void applyPatch({
                  title: title.trim(),
                  workspacePath: workspacePath.trim() ? workspacePath.trim() : null,
                  memoryDoc,
                  autoDispatch,
                  capabilityPackIds: packs,
                })
              }
            >
              保存更改
            </Button>
          </>
        }
      >
        <style href="ui-desk-project-dialogs" precedence="default">
          {css}
        </style>
        <div className="desk-pjd">
          <TextField
            label="项目名称"
            inputTestId="edit-topic-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />

          <div className="desk-pjd__field">
            <span className="desk-pjd__label">绑定本地工作区目录</span>
            <div className="desk-pjd__path-row">
              <input
                type="text"
                data-testid="edit-topic-workspace-input"
                value={workspacePath}
                onChange={(e) => setWorkspacePath(e.target.value)}
                placeholder="留空则解绑本地文件夹"
                className="desk-pjd__input"
              />
              <Button
                variant="secondary"
                size="sm"
                data-testid="edit-open-folder-picker-btn"
                onClick={() => setPickerOpen(true)}
              >
                浏览…
              </Button>
            </div>
          </div>

          <div className="desk-pjd__field">
            <span className="desk-pjd__label">项目背景说明</span>
            <textarea
              rows={2}
              data-testid="edit-topic-memory-doc"
              value={memoryDoc}
              onChange={(e) => setMemoryDoc(e.target.value)}
              className="desk-pjd__textarea"
            />
          </div>

          <div className="desk-pjd__switch-row">
            <div>
              <div className="desk-pjd__switch-title">高自主度直接派发</div>
              <div className="desk-pjd__switch-sub">关闭后每次秘书或定时巡检派活需人工确认</div>
            </div>
            <Switch
              checked={autoDispatch}
              onCheckedChange={setAutoDispatch}
              data-testid="edit-topic-auto-dispatch"
            />
          </div>

          <CapabilityPacksEditor selected={packs} onToggle={togglePack} />
          {error ? <p className="desk-pjd__err">{error}</p> : null}
        </div>
      </Dialog>

      <FolderPickerModal
        open={pickerOpen}
        api={api}
        initialPath={workspacePath || null}
        onClose={() => setPickerOpen(false)}
        onSelect={setWorkspacePath}
      />
    </>
  );
}

const css = /* css */ `
.desk-pjd { display: flex; flex-direction: column; gap: 12px; }
.desk-pjd__field { display: flex; flex-direction: column; gap: 5px; }
.desk-pjd__label { font-size: 12px; font-weight: 500; color: var(--aui-ink); }
.desk-pjd__path-row { display: flex; gap: 6px; }
.desk-pjd__input, .desk-pjd__textarea { flex: 1; width: 100%; padding: 6px 10px; border: 0; border-radius: 7px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 12.5px; outline: none; }
.desk-pjd__input { height: 30px; font-family: var(--aui-font-mono); font-size: 12px; }
.desk-pjd__input:focus, .desk-pjd__textarea:focus { box-shadow: inset 0 0 0 1px var(--aui-ink); }
.desk-pjd__switch-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border-radius: 8px; background: var(--surface-1); }
.desk-pjd__switch-title { font-size: 12.5px; font-weight: 500; color: var(--aui-ink-strong); }
.desk-pjd__switch-sub { font-size: 11.5px; color: var(--aui-muted); }
.desk-pjd__packs { display: flex; flex-direction: column; gap: 6px; }
.desk-pjd__pack-grid { display: flex; flex-direction: column; gap: 5px; padding: 8px 10px; border-radius: 8px; background: var(--surface-1); }
.desk-pjd__pack-card { display: flex; align-items: center; }
.desk-pjd__err { margin: 0; font-size: 12px; color: var(--aui-danger); }
`;

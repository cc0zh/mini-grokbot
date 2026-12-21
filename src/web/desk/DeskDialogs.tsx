"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CAPABILITY_PACK_IDS, type CapabilityPackId } from "../../shared/agent-primitives.js";
import type { DeskTopicView } from "../../shared/http.js";
import type { Schedule, ScheduleKind } from "../../shared/schedule-protocol.js";
import type { BrowseDirectoriesResult, DeskApi, DeskUpdateTopicPatch } from "../stores/desk-api.js";
import { useDeskStores, useSessionSlice, useUiSlice } from "../stores/desk-stores.js";
import { formatDateTimeShort } from "../stores/parsers.js";
import { Badge, Button, Checkbox, Switch, TextField } from "../ui/controls.js";
import { Icon } from "../ui/icons.js";
import { Dialog } from "../ui/overlays.js";

const CAPABILITY_LABELS: Readonly<Record<CapabilityPackId, string>> = {
  topic_memory: "项目记忆读写",
  web_search_fetch: "联网搜索与抓取",
  project_fs: "工作区文件读写",
  project_exec: "工作区脚本执行",
};

const EMPTY_TOPICS: readonly DeskTopicView[] = [];
const EMPTY_SCHEDULES: readonly Schedule[] = [];

function FolderPickerModal({
  open,
  api,
  initialPath,
  onClose,
  onSelect,
}: {
  readonly open: boolean;
  readonly api: DeskApi;
  readonly initialPath?: string | null;
  readonly onClose: () => void;
  readonly onSelect: (selectedPath: string) => void;
}) {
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
      description="绑定后，读写文件与运行命令仅限此目录内"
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
        {folderPickerCss}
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

function CapabilityPacksEditor({
  selected,
  onToggle,
}: {
  readonly selected: readonly CapabilityPackId[];
  readonly onToggle: (packId: CapabilityPackId, checked: boolean) => void;
}) {
  return (
    <div className="desk-pjd__packs">
      <span className="desk-pjd__label">工具权限</span>
      <div className="desk-pjd__pack-grid">
        {CAPABILITY_PACK_IDS.map((packId) => {
          const checked = selected.includes(packId);
          return (
            <div key={packId} className="desk-pjd__pack-card">
              <Checkbox
                checked={checked}
                onCheckedChange={(next) => onToggle(packId, next)}
                data-testid={`topic-pack-${packId}`}
                label={CAPABILITY_LABELS[packId]}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CreateTopicDialog({
  open,
  api,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly api: DeskApi;
  readonly onClose: () => void;
  readonly onCreated: (topic: DeskTopicView) => void;
}) {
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
        description="每个项目拥有独立的工作目录、执行会话与规则记忆"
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
          {projectDialogCss}
        </style>
        <form onSubmit={(e) => void handleSubmit(e)} className="desk-pjd">
          <TextField
            label="项目名称"
            required
            data-initial-focus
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
              <div className="desk-pjd__switch-title">自动派发任务</div>
              <div className="desk-pjd__switch-sub">无需每次手动确认，允许秘书直接指派执行</div>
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

function TopicSettingsDialog({
  topic,
  api,
  onClose,
  onUpdated,
}: {
  readonly topic: DeskTopicView | null;
  readonly api: DeskApi;
  readonly onClose: () => void;
  readonly onUpdated: (topic: DeskTopicView) => void;
}) {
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
          {projectDialogCss}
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
              <div className="desk-pjd__switch-title">自动派发任务</div>
              <div className="desk-pjd__switch-sub">关闭后，秘书或定时任务派发前需先经你确认</div>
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

function ScheduleItemRow({
  schedule,
  topicTitle,
  boundWorkerName,
  feedback,
  busy,
  onRunNow,
  onTogglePause,
  onDelete,
  onJumpToWorker,
}: {
  readonly schedule: Schedule;
  readonly topicTitle: string;
  readonly boundWorkerName: string | null;
  readonly feedback: string | undefined;
  readonly busy: boolean;
  readonly onRunNow: (id: string) => void;
  readonly onTogglePause: (s: Schedule) => void;
  readonly onDelete: (id: string) => void;
  readonly onJumpToWorker: () => void;
}) {
  const active = schedule.status === "active";
  const cadence =
    schedule.kind === "recurring"
      ? `周期 ${schedule.cronExpr ?? ""}`
      : `单次 ${formatDateTimeShort(schedule.runAt ?? schedule.createdAt)}`;

  return (
    <div
      data-testid={`schedule-item-${schedule.id}`}
      data-schedule-status={schedule.status}
      className="desk-spd__card"
    >
      <div className="desk-spd__card-top">
        <Badge tone={active ? "green" : "neutral"}>
          {active ? "生效中" : schedule.status === "paused" ? "已暂停" : "已完成"}
        </Badge>
        <span className="desk-spd__topic">{topicTitle}</span>
        {schedule.workerSessionId ? (
          <button
            type="button"
            data-testid={`schedule-worker-jump-${schedule.id}`}
            onClick={onJumpToWorker}
            className="desk-spd__worker-link"
          >
            绑定代理：{boundWorkerName ?? "专属代理"} →
          </button>
        ) : null}
        <code className="desk-spd__cadence tabular-nums">{cadence}</code>
      </div>
      <p className="desk-spd__prompt">{schedule.taskPrompt}</p>
      {feedback ? (
        <p data-testid={`schedule-feedback-${schedule.id}`} className="desk-spd__feedback">
          {feedback}
        </p>
      ) : null}
      <div className="desk-spd__actions">
        <Button
          variant="secondary"
          size="xs"
          loading={busy}
          data-testid={`schedule-run-${schedule.id}`}
          onClick={() => onRunNow(schedule.id)}
        >
          立即触发
        </Button>
        {schedule.status !== "completed" ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            data-testid={`schedule-toggle-${schedule.id}`}
            onClick={() => onTogglePause(schedule)}
          >
            {active ? "暂停" : "恢复"}
          </Button>
        ) : null}
        <Button
          variant="danger"
          size="xs"
          disabled={busy}
          data-testid={`schedule-delete-${schedule.id}`}
          onClick={() => onDelete(schedule.id)}
        >
          删除
        </Button>
      </div>
    </div>
  );
}

function SchedulePanelDialog({
  open,
  api,
  topics,
  defaultTopicId,
  schedules,
  onClose,
  onMutated,
  onJumpToWorker,
}: {
  readonly open: boolean;
  readonly api: DeskApi;
  readonly topics: readonly DeskTopicView[];
  readonly defaultTopicId: string;
  readonly schedules: readonly Schedule[];
  readonly onClose: () => void;
  readonly onMutated: () => Promise<void>;
  readonly onJumpToWorker: (workerId: string, topicId?: string) => void;
}) {
  const activeTopics = topics.filter((t) => !t.archivedAt);
  const firstActiveTopicId = activeTopics[0]?.id ?? "";
  const [topicId, setTopicId] = useState(defaultTopicId || firstActiveTopicId);
  const [kind, setKind] = useState<ScheduleKind>("recurring");
  const [cronExpr, setCronExpr] = useState("0 9 * * *");
  const [taskPrompt, setTaskPrompt] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedbackById, setFeedbackById] = useState<Record<string, string>>({});
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    if (defaultTopicId) setTopicId(defaultTopicId);
    else if (firstActiveTopicId) setTopicId(firstActiveTopicId);
  }, [open, defaultTopicId, firstActiveTopicId]);

  const topicMap = new Map(topics.map((t) => [t.id, t.title]));
  const workerNameMap = new Map(
    topics.flatMap((t) => t.workers.map((w) => [w.id, w.name] as const)),
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!topicId || !taskPrompt.trim()) return;
    setBusyId("create");
    setError("");
    try {
      const runAtIso = new Date(Date.now() + 3600_000).toISOString();
      await api.schedule("create", {
        topicId,
        kind,
        ...(kind === "recurring" ? { cronExpr: cronExpr.trim() } : { runAt: runAtIso }),
        taskPrompt: taskPrompt.trim(),
      });
      setTaskPrompt("");
      await onMutated();
    } catch {
      setError("创建定时任务失败，请检查 Cron 表达式格式。");
    } finally {
      setBusyId(null);
    }
  };

  const runAction = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError("");
    try {
      await fn();
      await onMutated();
    } catch {
      setError("执行定时任务操作失败。");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="定时任务"
      description="按摘要指纹去重唤醒，无实质变化静默跳过，发现异常再汇入当前项目流"
      width={540}
      testId="schedules-dialog"
    >
      <style href="ui-desk-schedules" precedence="default">
        {scheduleCss}
      </style>
      <div className="desk-spd">
        {activeTopics.length > 0 ? (
          <form
            data-testid="create-schedule-form"
            onSubmit={(e) => void handleCreate(e)}
            className="desk-spd__form"
          >
            <div className="desk-spd__row">
              <select
                data-testid="schedule-topic-select"
                value={topicId}
                onChange={(e) => setTopicId(e.target.value)}
                className="desk-spd__select"
              >
                {activeTopics.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
              <select
                data-testid="schedule-kind-select"
                value={kind}
                onChange={(e) => setKind(e.target.value as ScheduleKind)}
                className="desk-spd__select"
              >
                <option value="recurring">周期巡检 (Cron)</option>
                <option value="once">单次延时 (1h 后)</option>
              </select>
            </div>

            {kind === "recurring" ? (
              <input
                type="text"
                data-testid="schedule-cron-input"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="Cron 表达式（如 0 9 * * *）"
                className="desk-spd__input"
              />
            ) : null}

            <div className="desk-spd__row">
              <input
                type="text"
                required
                data-testid="schedule-prompt-input"
                value={taskPrompt}
                onChange={(e) => setTaskPrompt(e.target.value)}
                placeholder="输入定时执行的任务指令（如：检查构建状态与最新变更）…"
                className="desk-spd__input"
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={busyId === "create"}
                data-testid="schedule-create-btn"
              >
                新建任务
              </Button>
            </div>
          </form>
        ) : (
          <p className="desk-spd__muted">请先新建一个项目后再配置定时任务。</p>
        )}

        {error ? <p className="desk-spd__err">{error}</p> : null}

        <div data-testid="schedules-list" className="desk-spd__list desk-scroll">
          {schedules.length === 0 ? (
            <p className="desk-spd__muted">当前暂无定时任务</p>
          ) : (
            schedules.map((s) => (
              <ScheduleItemRow
                key={s.id}
                schedule={s}
                topicTitle={topicMap.get(s.topicId) ?? s.topicId}
                boundWorkerName={
                  s.workerSessionId ? (workerNameMap.get(s.workerSessionId) ?? null) : null
                }
                feedback={feedbackById[s.id]}
                busy={busyId === s.id}
                onJumpToWorker={() => {
                  if (!s.workerSessionId) return;
                  onClose();
                  onJumpToWorker(s.workerSessionId, s.topicId);
                }}
                onRunNow={(id) =>
                  void runAction(id, async () => {
                    const res = await api.schedule("run", { scheduleId: id });
                    const msg = !res.executed
                      ? `已退避跳过（${res.reason ?? "busy"}）`
                      : !res.changed
                        ? "摘要指纹无变化，已静默去重跳过"
                        : res.attentionCreated
                          ? "检测到结果变化，已生成待办提醒"
                          : res.workflowRunId
                            ? "检测到结果变化，已自动启动工作流"
                            : "检测到结果变化，已静默直进绑定代理";
                    setFeedbackById((prev) => ({ ...prev, [id]: msg }));
                  })
                }
                onTogglePause={(item) =>
                  void runAction(item.id, () =>
                    api.schedule(item.status === "active" ? "pause" : "resume", {
                      scheduleId: item.id,
                    }),
                  )
                }
                onDelete={(id) =>
                  void runAction(id, () => api.schedule("delete", { scheduleId: id }))
                }
              />
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}

export function DeskDialogs() {
  const stores = useDeskStores();
  const createTopicOpen = useUiSlice((s) => s.createTopicOpen);
  const editingTopicId = useUiSlice((s) => s.editingTopicId);
  const schedulesOpen = useUiSlice((s) => s.schedulesOpen);
  const topics = useSessionSlice((s) => s.desk?.topics ?? EMPTY_TOPICS);
  const schedules = useSessionSlice((s) => s.desk?.schedules ?? EMPTY_SCHEDULES);
  const effectiveTopicId = useSessionSlice((s) => s.effectiveTopicId);
  const editingTopic = useMemo(
    () => (editingTopicId ? (topics.find((t) => t.id === editingTopicId) ?? null) : null),
    [topics, editingTopicId],
  );

  return (
    <>
      <CreateTopicDialog
        open={createTopicOpen}
        api={stores.api}
        onClose={() => stores.setCreateTopicOpen(false)}
        onCreated={stores.activateCreatedTopic}
      />

      <TopicSettingsDialog
        topic={editingTopic}
        api={stores.api}
        onClose={() => stores.setEditingTopicId(null)}
        onUpdated={() => {
          void stores.refreshDeskAndSession();
        }}
      />

      <SchedulePanelDialog
        open={schedulesOpen}
        api={stores.api}
        topics={topics}
        defaultTopicId={effectiveTopicId}
        schedules={schedules}
        onClose={() => stores.setSchedulesOpen(false)}
        onMutated={stores.refreshDeskAndSession}
        onJumpToWorker={stores.jumpToCoworker}
      />
    </>
  );
}

const folderPickerCss = /* css */ `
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

const projectDialogCss = /* css */ `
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

const scheduleCss = /* css */ `
.desk-spd { display: flex; flex-direction: column; gap: 12px; }
.desk-spd__form { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-radius: 8px; background: var(--surface-1); }
.desk-spd__row { display: flex; gap: 6px; }
.desk-spd__select, .desk-spd__input { flex: 1; min-width: 0; height: 30px; padding: 0 9px; border: 0; border-radius: 6px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 12px; outline: none; }
.desk-spd__err { margin: 0; font-size: 12px; color: var(--aui-danger); }
.desk-spd__muted { margin: 16px 0; text-align: center; font-size: 12px; color: var(--aui-muted); }
.desk-spd__list { max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
.desk-spd__card { padding: 10px 12px; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); display: flex; flex-direction: column; gap: 6px; }
.desk-spd__card-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 11.5px; }
.desk-spd__topic { font-weight: 500; color: var(--aui-ink); }
.desk-spd__worker-link { padding: 1px 6px; border: 0; border-radius: 4px; background: var(--aui-blue-soft); color: var(--aui-blue); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; }
.desk-spd__worker-link:hover { opacity: 0.86; }
.desk-spd__cadence { margin-left: auto; font-family: var(--aui-font-mono); font-size: 11px; color: var(--aui-muted); }
.desk-spd__prompt { margin: 0; font-size: 12.5px; color: var(--aui-ink-strong); }
.desk-spd__feedback { margin: 0; font-size: 11.5px; color: var(--aui-blue); }
.desk-spd__actions { display: flex; justify-content: flex-end; gap: 6px; }
`;

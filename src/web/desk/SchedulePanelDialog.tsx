"use client";

import { useEffect, useState } from "react";
import type {
  DeskTopicView,
  Schedule,
  ScheduleKind,
  WorkflowPresetId,
} from "../../contracts/index.js";
import type { DeskApi } from "../state/desk-api.js";
import { formatDateTimeShort } from "../state/parsers.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";
import { Dialog } from "../ui/dialog.js";
import { WORKFLOW_PRESET_OPTIONS } from "./meta.js";

export interface SchedulePanelDialogProps {
  readonly open: boolean;
  readonly api: DeskApi;
  readonly topics: readonly DeskTopicView[];
  readonly defaultTopicId: string;
  readonly schedules: readonly Schedule[];
  readonly onClose: () => void;
  readonly onMutated: () => Promise<void>;
  readonly onJumpToWorker: (workerId: string, topicId: string) => void;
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

export function SchedulePanelDialog({
  open,
  api,
  topics,
  defaultTopicId,
  schedules,
  onClose,
  onMutated,
  onJumpToWorker,
}: SchedulePanelDialogProps) {
  const activeTopics = topics.filter((t) => !t.archivedAt);
  const firstActiveTopicId = activeTopics[0]?.id ?? "";
  const [topicId, setTopicId] = useState(defaultTopicId || firstActiveTopicId);
  const [kind, setKind] = useState<ScheduleKind>("recurring");
  const [cronExpr, setCronExpr] = useState("0 9 * * *");
  const [preset, setPreset] = useState<WorkflowPresetId | "normal">("normal");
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
      await api.createSchedule({
        topicId,
        kind,
        ...(kind === "recurring" ? { cronExpr: cronExpr.trim() } : { runAt: runAtIso }),
        taskPrompt: taskPrompt.trim(),
        ...(preset !== "normal" ? { workflowPresetId: preset } : {}),
      });
      setTaskPrompt("");
      await onMutated();
    } catch {
      setError("创建定时巡检失败，请检查 Cron 表达式格式。");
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
      setError("执行定时巡检操作失败。");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="定时巡检与无人值守任务"
      description="按摘要指纹去重唤醒，无实质变化静默跳过，发现异常再汇入当前项目流"
      width={540}
      testId="schedules-dialog"
    >
      <style href="ui-desk-schedules" precedence="default">
        {css}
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
              <select
                data-testid="schedule-preset-select"
                value={preset}
                onChange={(e) => setPreset(e.target.value as WorkflowPresetId | "normal")}
                className="desk-spd__select"
              >
                {WORKFLOW_PRESET_OPTIONS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.shortLabel}
                  </option>
                ))}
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
                placeholder="输入定时巡检指令（如：检查构建状态与新增报警）…"
                className="desk-spd__input"
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={busyId === "create"}
                data-testid="schedule-create-btn"
              >
                新建巡检
              </Button>
            </div>
          </form>
        ) : (
          <p className="desk-spd__muted">请先新建一个项目后再配置定时巡检。</p>
        )}

        {error ? <p className="desk-spd__err">{error}</p> : null}

        <div data-testid="schedules-list" className="desk-spd__list desk-scroll">
          {schedules.length === 0 ? (
            <p className="desk-spd__muted">当前暂无定时巡检任务</p>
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
                    const res = await api.runScheduleNow(id);
                    const msg = !res.executed
                      ? `已退避跳过（${res.reason ?? "busy"}）`
                      : !res.changed
                        ? "摘要指纹无变化，已静默去重跳过"
                        : res.attentionCreated
                          ? "检测到巡检摘要变化，已生成待办提醒"
                          : res.workflowRunId
                            ? "检测到巡检摘要变化，已自动启动工作流"
                            : "检测到巡检摘要变化，已静默直进绑定代理";
                    setFeedbackById((prev) => ({ ...prev, [id]: msg }));
                  })
                }
                onTogglePause={(item) =>
                  void runAction(item.id, () =>
                    api.updateSchedule(item.id, item.status === "active" ? "pause" : "resume"),
                  )
                }
                onDelete={(id) => void runAction(id, () => api.deleteSchedule(id))}
              />
            ))
          )}
        </div>
      </div>
    </Dialog>
  );
}

const css = /* css */ `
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

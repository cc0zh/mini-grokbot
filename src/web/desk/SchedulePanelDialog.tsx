import { Clock, Pause, Play, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import type {
  DeskCreateScheduleBody,
  DeskRunScheduleResponse,
  DeskTopicView,
  Schedule,
} from "../../contracts/index.js";
import { dateTimeFormatter } from "./meta.js";

const CADENCE_OPTIONS = [
  { value: "every:15m", label: "每 15 分钟" },
  { value: "every:1h", label: "每小时" },
  { value: "every:6h", label: "每 6 小时" },
  { value: "every:12h", label: "每 12 小时" },
  { value: "daily:09:00", label: "每天 09:00" },
  { value: "daily:21:00", label: "每天 21:00" },
] as const;

function defaultRunAtLocal(): string {
  const dt = new Date(Date.now() + 10 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatEveryCadence(raw: string): string | null {
  const everyMatch = /^every:(\d+)(s|m|h)$/i.exec(raw);
  if (!everyMatch) return null;
  const count = Number.parseInt(everyMatch[1] ?? "0", 10);
  const unit = (everyMatch[2] ?? "").toLowerCase();
  if (unit === "h") return count === 1 ? "每小时" : `每 ${count} 小时`;
  if (unit === "m") return `每 ${count} 分钟`;
  return unit === "s" ? `每 ${count} 秒` : null;
}

function formatDailyCadence(raw: string): string | null {
  const dailyMatch = /^daily:(\d{1,2}):(\d{2})$/i.exec(raw);
  const cronMatch = dailyMatch ? null : /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(raw);
  const hourStr = dailyMatch ? dailyMatch[1] : cronMatch?.[2];
  const minStr = dailyMatch ? dailyMatch[2] : cronMatch?.[1];
  if (!hourStr || !minStr) return null;
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `每天 ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function formatCadenceLabel(schedule: Schedule): string {
  if (schedule.kind === "once") {
    return schedule.runAt ? `单次 · ${dateTimeFormatter.format(new Date(schedule.runAt))}` : "单次";
  }
  const raw = (schedule.cronExpr ?? "").trim();
  const formatted = formatEveryCadence(raw) ?? formatDailyCadence(raw);
  if (formatted) return formatted;
  const found = CADENCE_OPTIONS.find((opt) => opt.value === raw);
  if (found) return found.label;
  return raw ? `周期 · ${raw}` : "周期";
}

function statusMeta(status: Schedule["status"]) {
  if (status === "active") return { label: "运行中", cls: "bg-success/12 text-success" };
  if (status === "paused") return { label: "已暂停", cls: "bg-warning/12 text-warning" };
  return { label: "已完成", cls: "bg-secondary text-muted-foreground" };
}

export function SchedulePanelDialog({
  open,
  topics,
  schedules,
  onClose,
  onCreateSchedule,
  onToggleSchedule,
  onDeleteSchedule,
  onRunScheduleNow,
}: {
  open: boolean;
  topics: DeskTopicView[];
  schedules: Schedule[];
  onClose: () => void;
  onCreateSchedule: (body: DeskCreateScheduleBody) => Promise<Schedule>;
  onToggleSchedule: (scheduleId: string, action: "pause" | "resume") => Promise<Schedule>;
  onDeleteSchedule: (scheduleId: string) => Promise<{ deleted: true; scheduleId: string }>;
  onRunScheduleNow: (scheduleId: string) => Promise<DeskRunScheduleResponse>;
}) {
  const [topicId, setTopicId] = useState("");
  const [kind, setKind] = useState<"recurring" | "once">("recurring");
  const [cronExpr, setCronExpr] = useState<string>("every:1h");
  const [runAtLocal, setRunAtLocal] = useState<string>(() => defaultRunAtLocal());
  const [taskPrompt, setTaskPrompt] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [feedbackById, setFeedbackById] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    if (!topicId || !topics.some((t) => t.id === topicId)) {
      setTopicId(topics[0]?.id ?? "");
    }
    setError("");
  }, [open, topicId, topics]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const topicTitles = useMemo(() => new Map(topics.map((t) => [t.id, t.title])), [topics]);

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedPrompt = taskPrompt.trim();
    if (!topicId || !trimmedPrompt || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      if (kind === "once") {
        const ms = Date.parse(runAtLocal);
        if (Number.isNaN(ms)) {
          setError("请填写有效的一次性执行时间。");
          setSubmitting(false);
          return;
        }
        await onCreateSchedule({
          topicId,
          kind: "once",
          runAt: new Date(ms).toISOString(),
          taskPrompt: trimmedPrompt,
        });
      } else {
        await onCreateSchedule({
          topicId,
          kind: "recurring",
          cronExpr,
          taskPrompt: trimmedPrompt,
        });
      }
      setTaskPrompt("");
    } catch {
      setError("创建巡检失败，请确认主题与周期格式有效。");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRunNow = async (scheduleId: string) => {
    setBusyId(scheduleId);
    setError("");
    try {
      const res = await onRunScheduleNow(scheduleId);
      const msg = !res.executed
        ? res.reason === "focus_lease_active"
          ? "焦点锁定保护中 · 稍后恢复"
          : res.reason === "worker_human_taken_over"
            ? "直接接管中 · 自动退避"
            : "当前状态未执行"
        : res.changed
          ? "检测到变化 · 已生成提醒"
          : "内容无变化 · 0 打扰";
      setFeedbackById((prev) => ({ ...prev, [scheduleId]: msg }));
    } catch {
      setError("执行巡检失败，请重试。");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggle = async (schedule: Schedule) => {
    setBusyId(schedule.id);
    setError("");
    try {
      await onToggleSchedule(schedule.id, schedule.status === "active" ? "pause" : "resume");
    } catch {
      setError("更新巡检状态失败。");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (scheduleId: string) => {
    setBusyId(scheduleId);
    setError("");
    try {
      await onDeleteSchedule(scheduleId);
    } catch {
      setError("删除巡检失败。");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="schedule-panel-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="后台定时巡检"
          data-testid="schedule-panel-dialog"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ type: "spring", stiffness: 500, damping: 36, mass: 0.7 }}
            className="apple-vibrancy-sheet flex max-h-[85vh] w-full max-w-[38rem] flex-col rounded-2xl p-6"
          >
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock size={16} className="text-primary" />
                <h2 className="text-title font-semibold tracking-[-0.015em] text-foreground">
                  后台定时巡检
                </h2>
              </div>
              <button
                type="button"
                aria-label="关闭"
                onClick={onClose}
                className="apple-press grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X size={15} />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleCreate(e)}
              className="mb-4 space-y-3 rounded-xl border border-border bg-secondary/40 p-3.5"
            >
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <select
                  data-testid="schedule-topic-select"
                  value={topicId}
                  onChange={(e) => setTopicId(e.target.value)}
                  className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-caption text-foreground focus:border-primary focus:outline-none"
                >
                  {topics.map((topic) => (
                    <option key={topic.id} value={topic.id}>
                      {topic.title}
                    </option>
                  ))}
                </select>

                <div className="grid grid-cols-2 gap-1 rounded-lg bg-secondary p-0.5">
                  <button
                    type="button"
                    data-testid="schedule-kind-recurring"
                    onClick={() => setKind("recurring")}
                    className={`rounded-md py-1 text-caption font-medium transition ${
                      kind === "recurring"
                        ? "surface-control text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    周期巡检
                  </button>
                  <button
                    type="button"
                    data-testid="schedule-kind-once"
                    onClick={() => setKind("once")}
                    className={`rounded-md py-1 text-caption font-medium transition ${
                      kind === "once"
                        ? "surface-control text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    一次性
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[12rem_1fr]">
                {kind === "recurring" ? (
                  <select
                    data-testid="schedule-cadence-select"
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-caption text-foreground focus:border-primary focus:outline-none"
                  >
                    {CADENCE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    data-testid="schedule-run-at-input"
                    type="datetime-local"
                    value={runAtLocal}
                    onChange={(e) => setRunAtLocal(e.target.value)}
                    className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-caption text-foreground focus:border-primary focus:outline-none"
                  />
                )}

                <div className="flex gap-2">
                  <input
                    data-testid="schedule-task-input"
                    type="text"
                    required
                    value={taskPrompt}
                    onChange={(e) => setTaskPrompt(e.target.value)}
                    placeholder="例如：巡检核心结论变化"
                    className="min-w-0 flex-1 rounded-lg border border-input bg-background px-2.5 py-1.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none"
                  />
                  <button
                    type="submit"
                    data-testid="schedule-create-submit-btn"
                    disabled={submitting || topics.length === 0 || !taskPrompt.trim()}
                    className="apple-press inline-flex shrink-0 items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                  >
                    <Plus size={13} />
                    <span>添加</span>
                  </button>
                </div>
              </div>

              {error ? <p className="text-caption text-destructive">{error}</p> : null}
            </form>

            <div
              data-testid="schedule-list"
              className="apple-scroll flex-1 space-y-2.5 overflow-y-auto pr-1"
            >
              {schedules.length === 0 ? (
                <p className="py-8 text-center text-caption text-faint-foreground">
                  暂无定时巡检；仅在摘要变化时唤醒提醒，内容不变 0 打扰。
                </p>
              ) : (
                schedules.map((schedule) => {
                  const meta = statusMeta(schedule.status);
                  const isBusy = busyId === schedule.id;
                  return (
                    <div
                      key={schedule.id}
                      data-testid={`schedule-item-${schedule.id}`}
                      data-schedule-status={schedule.status}
                      className="rounded-xl border border-border bg-background/70 p-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span className={`rounded-md px-1.5 py-0.5 font-medium ${meta.cls}`}>
                              {meta.label}
                            </span>
                            <span className="rounded-md bg-secondary px-1.5 py-0.5 text-muted-foreground">
                              {topicTitles.get(schedule.topicId) ?? schedule.topicId}
                            </span>
                            <span className="text-faint-foreground">
                              {formatCadenceLabel(schedule)}
                            </span>
                          </div>
                          <p className="text-body-sm font-medium text-foreground">
                            {schedule.taskPrompt}
                          </p>
                          <div className="tabular-nums flex flex-wrap gap-3 text-[11px] text-faint-foreground">
                            <span>
                              上次：
                              {schedule.lastRunAt
                                ? dateTimeFormatter.format(new Date(schedule.lastRunAt))
                                : "尚未执行"}
                            </span>
                            {schedule.nextRunAt ? (
                              <span>
                                下次：{dateTimeFormatter.format(new Date(schedule.nextRunAt))}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            data-testid={`schedule-run-${schedule.id}`}
                            disabled={isBusy || schedule.status === "completed"}
                            onClick={() => void handleRunNow(schedule.id)}
                            title="立即巡检对比摘要"
                            className="apple-press inline-flex items-center gap-1 rounded-lg bg-secondary px-2 py-1 text-caption font-medium text-foreground hover:bg-secondary/80 disabled:opacity-45"
                          >
                            <RefreshCw size={11} />
                            <span>试跑</span>
                          </button>
                          {schedule.status !== "completed" ? (
                            <button
                              type="button"
                              data-testid={`schedule-toggle-${schedule.id}`}
                              disabled={isBusy}
                              onClick={() => void handleToggle(schedule)}
                              className="apple-press inline-flex items-center gap-1 rounded-lg bg-secondary px-2 py-1 text-caption text-muted-foreground hover:text-foreground disabled:opacity-45"
                            >
                              {schedule.status === "active" ? (
                                <Pause size={11} />
                              ) : (
                                <Play size={11} />
                              )}
                              <span>{schedule.status === "active" ? "暂停" : "恢复"}</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            data-testid={`schedule-delete-${schedule.id}`}
                            aria-label="删除定时巡检"
                            disabled={isBusy}
                            onClick={() => void handleDelete(schedule.id)}
                            className="apple-press grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-45"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      {feedbackById[schedule.id] ? (
                        <p
                          data-testid={`schedule-feedback-${schedule.id}`}
                          className="mt-2 rounded-lg bg-secondary/75 px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
                        >
                          {feedbackById[schedule.id]}
                        </p>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

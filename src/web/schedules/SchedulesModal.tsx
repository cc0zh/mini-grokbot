import { useState } from "react";
import type { Schedule, ScheduleKind } from "../../shared/protocol.js";

export interface SchedulesModalProps {
  activeTopicId: string | null;
  schedules: Schedule[];
  onClose: () => void;
  onCreate: (payload: {
    topicId: string;
    title: string;
    prompt: string;
    kind: ScheduleKind;
    intervalMs?: number;
    cronExpr?: string;
    nextRunAt?: number;
    onlyOnWorkspaceChange?: boolean;
  }) => Promise<unknown>;
  onToggleEnabled: (id: string, enabled: boolean) => Promise<unknown>;
  onRunNow: (id: string) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
}

export function SchedulesModal({
  activeTopicId,
  schedules,
  onClose,
  onCreate,
  onToggleEnabled,
  onRunNow,
  onDelete,
}: SchedulesModalProps) {
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [kind, setKind] = useState<ScheduleKind>("interval");
  const [interval, setInterval] = useState("60000");
  const [cronExpr, setCronExpr] = useState("0 9 * * *");
  const [runAt, setRunAt] = useState("");
  const [onlyOnChange, setOnlyOnChange] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="定时任务"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="modal">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 style={{ margin: 0 }}>定时任务</h3>
          <button type="button" onClick={onClose}>
            关闭
          </button>
        </div>
        {error ? (
          <div className="inline-error" role="alert" style={{ marginTop: 8 }}>
            {error}
          </div>
        ) : null}
        {activeTopicId ? (
          <form
            style={{ display: "flex", flexDirection: "column", gap: 6, margin: "12px 0" }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!title.trim() || !prompt.trim()) return;
              setError(null);
              try {
                const parsedRunAt = kind === "once" && runAt ? Date.parse(runAt) : undefined;
                await onCreate({
                  topicId: activeTopicId,
                  title: title.trim(),
                  prompt: prompt.trim(),
                  kind,
                  ...(kind === "interval"
                    ? { intervalMs: Math.max(1000, Number(interval) || 60000) }
                    : {}),
                  ...(kind === "cron" ? { cronExpr: cronExpr.trim() } : {}),
                  ...(parsedRunAt && Number.isFinite(parsedRunAt)
                    ? { nextRunAt: parsedRunAt }
                    : {}),
                  onlyOnWorkspaceChange: onlyOnChange,
                });
                setTitle("");
                setPrompt("");
                setRunAt("");
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            }}
            data-testid="schedule-form"
          >
            <input
              type="text"
              placeholder="任务名称"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="schedule-title-input"
              style={{ padding: "6px 8px" }}
            />
            <input
              type="text"
              placeholder="触发提示词"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              data-testid="schedule-prompt-input"
              style={{ padding: "6px 8px" }}
            />
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as ScheduleKind)}
              data-testid="schedule-kind-select"
              style={{ padding: "6px 8px" }}
            >
              <option value="interval">interval（固定间隔）</option>
              <option value="cron">cron（5段表达式）</option>
              <option value="once">once（单次执行）</option>
            </select>
            {kind === "interval" ? (
              <input
                type="number"
                placeholder="间隔 ms"
                value={interval}
                onChange={(e) => setInterval(e.target.value)}
                data-testid="schedule-interval-input"
                style={{ padding: "6px 8px" }}
              />
            ) : kind === "cron" ? (
              <input
                type="text"
                placeholder="例如：0 9 * * *"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                data-testid="schedule-cron-input"
                style={{ padding: "6px 8px" }}
              />
            ) : (
              <input
                type="datetime-local"
                value={runAt}
                onChange={(e) => setRunAt(e.target.value)}
                data-testid="schedule-runat-input"
                style={{ padding: "6px 8px" }}
              />
            )}
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={onlyOnChange}
                onChange={(e) => setOnlyOnChange(e.target.checked)}
                data-testid="schedule-only-on-change"
              />
              仅在工作区变更时触发
            </label>
            <button type="submit" className="primary" data-testid="schedule-submit-btn">
              新增任务
            </button>
          </form>
        ) : (
          <p style={{ color: "var(--muted)" }}>请先选择一个项目后再创建定时任务。</p>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {schedules.map((sc) => (
            <div key={sc.id} className="msg" style={{ marginBottom: 0 }}>
              <div className="msg-head">
                <span>
                  {sc.title} ({sc.kind}
                  {sc.kind === "cron" && sc.cronExpr ? ` · ${sc.cronExpr}` : ""})
                  {sc.enabled ? "" : " · 已暂停"}
                </span>
                <div style={{ display: "flex", gap: 4 }}>
                  <button
                    type="button"
                    onClick={() => void onToggleEnabled(sc.id, !sc.enabled)}
                    data-testid={`toggle-schedule-${sc.id}`}
                  >
                    {sc.enabled ? "暂停" : "启用"}
                  </button>
                  <button type="button" onClick={() => void onRunNow(sc.id)}>
                    立即运行
                  </button>
                  <button type="button" className="danger" onClick={() => void onDelete(sc.id)}>
                    删除
                  </button>
                </div>
              </div>
              <div className="msg-body">{sc.prompt}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

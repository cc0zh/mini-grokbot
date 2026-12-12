"use client";

import { useState } from "react";
import type {
  AttentionItem,
  DeskResolveAttentionDecision,
  DeskTopicView,
  DeskWorkerSummary,
} from "../../contracts/index.js";
import type { SettledChoiceRecord } from "../state/desk-view-model.js";
import { stripInternalTaskJargon } from "../state/parsers.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";
import { Icon } from "../ui/icons.js";

function extractDecisionText(item: AttentionItem): string {
  const p = item.payload as {
    needs_user_input?: string;
    question?: string;
    summary?: string;
  };
  return (
    p.needs_user_input?.trim() ||
    p.question?.trim() ||
    p.summary?.trim() ||
    "执行遇到分歧，需要你的决定"
  );
}

function NeedDecisionCard({
  item,
  topicTitle,
  busy,
  onResolve,
}: {
  readonly item: AttentionItem;
  readonly topicTitle: string;
  readonly busy: boolean;
  readonly onResolve: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
}) {
  const rawOpts = (item.payload as { options?: unknown }).options;
  const rawOptions: string[] = Array.isArray(rawOpts)
    ? rawOpts.filter((o: unknown): o is string => typeof o === "string" && o.trim().length > 0)
    : [];
  const [selectedOpt, setSelectedOpt] = useState<string>(rawOptions[0] ?? "");
  const [customNote, setCustomNote] = useState("");
  const summary = extractDecisionText(item);
  const effectiveNote = customNote.trim() || selectedOpt;

  return (
    <div
      data-testid={`attention-card-${item.id}`}
      data-attention-type="NEED_DECISION"
      className="desk-icc"
    >
      <div className="desk-icc__head">
        <Badge tone="blue">需要选择</Badge>
        <span className="desk-icc__topic">{topicTitle}</span>
      </div>
      <p className="desk-icc__summary">{stripInternalTaskJargon(summary)}</p>
      {rawOptions.length > 0 ? (
        <div className="desk-icc__opts">
          {rawOptions.map((opt, idx) => {
            const active = selectedOpt === opt && !customNote.trim();
            return (
              <button
                key={opt}
                type="button"
                data-testid={`decision-option-${idx}`}
                data-active={active ? "" : undefined}
                onClick={() => {
                  setSelectedOpt(opt);
                  setCustomNote("");
                }}
                className="desk-icc__opt"
              >
                <span className="desk-icc__radio" aria-hidden="true">
                  {active ? "●" : "○"}
                </span>
                <span>{opt}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="desk-icc__reply-row">
        <input
          type="text"
          data-testid={`decision-custom-input-${item.id}`}
          value={customNote}
          onChange={(e) => setCustomNote(e.target.value)}
          placeholder="补充说明或直接填写自定义决定（也可直接在下方主输入框发送）…"
          className="desk-icc__input"
        />
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={!effectiveNote}
          data-testid="resolve-decision-btn"
          onClick={() => onResolve(item, "resolve", effectiveNote)}
        >
          确认答复
        </Button>
      </div>
    </div>
  );
}

function StalledAnomalyBar({
  item,
  topicTitle,
  busy,
  onResolve,
}: {
  readonly item: AttentionItem;
  readonly topicTitle: string;
  readonly busy: boolean;
  readonly onResolve: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
}) {
  const summary =
    typeof item.payload.summary === "string" ? item.payload.summary : "后台任务停滞或异常中断";
  return (
    <div
      data-testid={`attention-card-${item.id}`}
      data-attention-type="STALLED_OR_ERROR"
      className="desk-icc desk-icc--error"
    >
      <div className="desk-icc__bar-row">
        <Icon name="alert" size={14} className="desk-icc__err-icon" />
        <div className="desk-icc__bar-text">
          <span className="desk-icc__topic">{topicTitle} · </span>
          <span>{stripInternalTaskJargon(summary)}</span>
        </div>
        <div className="desk-icc__actions">
          <Button
            variant="primary"
            size="xs"
            loading={busy}
            data-testid={`retry-attention-${item.id}`}
            onClick={() => onResolve(item, "approve")}
          >
            重试
          </Button>
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            data-testid={`dismiss-attention-${item.id}`}
            onClick={() => onResolve(item, "dismiss")}
          >
            忽略
          </Button>
        </div>
      </div>
    </div>
  );
}

function ApprovalDispatchBar({
  item,
  topicTitle,
  busy,
  onResolve,
}: {
  readonly item: AttentionItem;
  readonly topicTitle: string;
  readonly busy: boolean;
  readonly onResolve: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
}) {
  const p = item.payload as { task?: string; prompt?: string; summary?: string };
  const taskText = p.task || p.prompt || p.summary || "确认执行本次后台任务";
  return (
    <div
      data-testid={`approval-card-${item.id}`}
      data-attention-id={item.id}
      data-attention-type="APPROVAL_DISPATCH"
      className="desk-icc"
    >
      <div className="desk-icc__head">
        <Badge tone="amber">待确认执行</Badge>
        <span className="desk-icc__topic">{topicTitle}</span>
      </div>
      <p className="desk-icc__summary">{stripInternalTaskJargon(taskText)}</p>
      <div className="desk-icc__actions">
        <Button
          variant="primary"
          size="xs"
          loading={busy}
          data-testid={`approve-dispatch-${item.id}`}
          onClick={() => onResolve(item, "approve")}
        >
          执行本次
        </Button>
        <Button
          variant="ghost"
          size="xs"
          disabled={busy}
          data-testid={`cancel-dispatch-${item.id}`}
          onClick={() => onResolve(item, "cancel")}
        >
          跳过
        </Button>
      </div>
    </div>
  );
}

export function ForkSandboxBanner({
  worker,
  busy,
  onPromoteFork,
  onDiscardFork,
}: {
  readonly worker: DeskWorkerSummary;
  readonly busy: boolean;
  readonly onPromoteFork: (workerId: string) => void;
  readonly onDiscardFork: (workerId: string) => void;
}) {
  if (!worker.activeSnapshotId) return null;
  const isRunning = worker.workerState === "running";
  return (
    <div data-testid="active-fork-banner" className="desk-icc">
      <div className="desk-icc__bar-row">
        <Icon name="branch" size={14} />
        <div className="desk-icc__bar-text">
          <strong>隔离分叉沙箱</strong>
          <span> · 当前文件修改与主工作区隔离，验证满意后可一键合入主线。</span>
        </div>
        <div className="desk-icc__actions">
          <Button
            variant="primary"
            size="xs"
            loading={busy}
            disabled={isRunning}
            data-testid="promote-fork-btn"
            onClick={() => onPromoteFork(worker.id)}
          >
            合入主线
          </Button>
          <Button
            variant="danger"
            size="xs"
            disabled={busy}
            data-testid="discard-fork-btn"
            onClick={() => onDiscardFork(worker.id)}
          >
            丢弃分叉
          </Button>
        </div>
      </div>
    </div>
  );
}

export function SettledChoiceRow({ record }: { readonly record: SettledChoiceRecord }) {
  return (
    <div data-testid={`settled-choice-${record.id}`} className="desk-icc-settled">
      <Icon name="check-circle" size={13} />
      <span className="desk-icc-settled__label">{record.label}</span>
      {record.detail ? <span className="desk-icc-settled__detail">· {record.detail}</span> : null}
    </div>
  );
}

export function ActiveChoiceRail({
  items,
  topics,
  busyActionId,
  onResolveAttention,
}: {
  readonly items: readonly AttentionItem[];
  readonly topics: readonly DeskTopicView[];
  readonly busyActionId: string | null;
  readonly onResolveAttention: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
}) {
  const topicMap = new Map(topics.map((t) => [t.id, t.title]));
  const isEmpty = items.length === 0;

  return (
    <>
      <style href="ui-desk-choice-cards" precedence="default">
        {css}
      </style>
      <section
        data-testid="desk-right-rail"
        data-empty={isEmpty ? "true" : "false"}
        className={isEmpty ? "desk-icc-rail--empty" : "desk-icc-rail"}
      >
        {items.map((item) => {
          const title = topicMap.get(item.topicId) ?? item.topicId;
          const busy = busyActionId === item.id;
          if (item.type === "NEED_DECISION") {
            return (
              <NeedDecisionCard
                key={item.id}
                item={item}
                topicTitle={title}
                busy={busy}
                onResolve={onResolveAttention}
              />
            );
          }
          if (item.type === "STALLED_OR_ERROR") {
            return (
              <StalledAnomalyBar
                key={item.id}
                item={item}
                topicTitle={title}
                busy={busy}
                onResolve={onResolveAttention}
              />
            );
          }
          return (
            <ApprovalDispatchBar
              key={item.id}
              item={item}
              topicTitle={title}
              busy={busy}
              onResolve={onResolveAttention}
            />
          );
        })}
      </section>
    </>
  );
}

const css = /* css */ `
.desk-icc-rail--empty { display: none; }
.desk-icc-rail { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; }
.desk-icc { display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: var(--aui-radius-lg, 10px); background: var(--aui-surface); box-shadow: var(--aui-shadow-card); }
.desk-icc--error { background: var(--aui-danger-soft); box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--aui-danger) 28%, transparent); }
.desk-icc__head { display: flex; align-items: center; gap: 8px; }
.desk-icc__topic { font-size: 11.5px; font-weight: 500; color: var(--aui-muted); }
.desk-icc__summary { margin: 0; font-size: 13px; line-height: 1.52; color: var(--aui-ink-strong); overflow-wrap: anywhere; }
.desk-icc__opts { display: flex; flex-direction: column; gap: 5px; }
.desk-icc__opt { display: flex; align-items: flex-start; gap: 8px; width: 100%; padding: 7px 10px; border: 0; border-radius: 7px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.desk-icc__opt[data-active] { background: var(--aui-blue-soft); box-shadow: inset 0 0 0 1px var(--aui-blue); color: var(--aui-ink-strong); }
.desk-icc__radio { font-size: 11px; color: var(--aui-blue); margin-top: 1px; }
.desk-icc__reply-row { display: flex; align-items: center; gap: 6px; }
.desk-icc__input { flex: 1; min-width: 0; height: 28px; padding: 0 9px; border: 0; border-radius: 6px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font: inherit; font-size: 12px; color: var(--aui-ink); outline: none; }
.desk-icc__bar-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.desk-icc__err-icon { color: var(--aui-danger); }
.desk-icc__bar-text { flex: 1 1 220px; min-width: 0; font-size: 12.5px; color: var(--aui-ink); }
.desk-icc__actions { display: flex; align-items: center; gap: 6px; }
.desk-icc-settled { display: flex; align-items: center; gap: 6px; padding: 4px 2px; font-size: 12px; color: var(--aui-muted); }
.desk-icc-settled__label { font-weight: 500; color: var(--aui-ink); }
.desk-icc-settled__detail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

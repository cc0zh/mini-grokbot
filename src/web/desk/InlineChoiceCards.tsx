"use client";

import { useEffect, useRef, useState } from "react";
import type { DeskTopicView } from "../../contracts/desk-views.js";
import type { AttentionItem } from "../../contracts/domain.js";
import type { DeskResolveAttentionDecision } from "../../contracts/session-state.js";
import { resolveChoiceShortcutAction } from "../state/desk-update-router.js";
import type { SettledChoiceRecord } from "../state/desk-view-model.js";
import {
  resolveRecommendedDecisionIndex,
  stripProtocolIds,
  stripRedundantRecommendedTag,
} from "../state/message-formatters.js";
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

function shouldIgnoreQuickShortcut(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"]')) return true;
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === "INPUT" || target.tagName === "SELECT") return true;
  if (target.tagName === "TEXTAREA") {
    return (target as HTMLTextAreaElement).value.trim().length > 0;
  }
  return false;
}

function NeedDecisionCard({
  item,
  topicTitle,
  busy,
  selectedOpt,
  customNote,
  isShortcutTarget,
  onSelectOpt,
  onChangeCustomNote,
  onFocusCard,
  onResolve,
}: {
  readonly item: AttentionItem;
  readonly topicTitle: string;
  readonly busy: boolean;
  readonly selectedOpt: string;
  readonly customNote: string;
  readonly isShortcutTarget: boolean;
  readonly onSelectOpt: (opt: string) => void;
  readonly onChangeCustomNote: (note: string) => void;
  readonly onFocusCard: () => void;
  readonly onResolve: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
}) {
  const payload = item.payload as {
    options?: unknown;
    suggestedAction?: unknown;
  };
  const rawOptions: string[] = Array.isArray(payload.options)
    ? payload.options.filter(
        (o: unknown): o is string => typeof o === "string" && o.trim().length > 0,
      )
    : [];
  const recommendedIdx = resolveRecommendedDecisionIndex(rawOptions, payload.suggestedAction);
  const summary = extractDecisionText(item);
  const effectiveNote = customNote.trim() || selectedOpt;

  return (
    <div
      data-testid={`attention-card-${item.id}`}
      data-attention-id={item.id}
      data-attention-type="NEED_DECISION"
      data-shortcut-target={isShortcutTarget ? "true" : undefined}
      onFocusCapture={onFocusCard}
      onMouseDownCapture={onFocusCard}
      className="desk-icc"
    >
      <div className="desk-icc__head">
        <Badge tone="blue">需要选择</Badge>
        <span className="desk-icc__topic">{topicTitle}</span>
      </div>
      <p className="desk-icc__summary">{stripProtocolIds(stripInternalTaskJargon(summary))}</p>
      {rawOptions.length > 0 ? (
        <div className="desk-icc__opts">
          {rawOptions.map((opt, idx) => {
            const active = selectedOpt === opt && !customNote.trim();
            const isRecommended = idx === recommendedIdx;
            const displayOpt = isRecommended
              ? stripRedundantRecommendedTag(stripProtocolIds(opt))
              : stripProtocolIds(opt);
            return (
              <button
                key={opt}
                type="button"
                data-testid={`decision-option-${idx}`}
                data-active={active ? "" : undefined}
                data-recommended={isRecommended ? "true" : undefined}
                onClick={() => {
                  onSelectOpt(opt);
                  onChangeCustomNote("");
                }}
                className="desk-icc__opt"
              >
                <span className="desk-icc__radio" aria-hidden="true">
                  {active ? "●" : "○"}
                </span>
                <span className="desk-icc__opt-text">{displayOpt}</span>
                {isRecommended ? (
                  <span data-testid="decision-option-recommended" className="desk-icc__rec">
                    推荐
                  </span>
                ) : null}
                {idx < 9 ? <span className="desk-icc__keyhint tabular-nums">{idx + 1}</span> : null}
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
          onChange={(e) => onChangeCustomNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && effectiveNote && !busy) {
              e.preventDefault();
              onResolve(item, "resolve", effectiveNote);
            }
          }}
          placeholder="补充说明或直接填写自定义决定（也可直接在下方主输入框发送）…"
          className="desk-icc__input"
        />
        <Button
          variant="primary"
          size="sm"
          loading={busy}
          disabled={!effectiveNote || busy}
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
          <span>{stripProtocolIds(stripInternalTaskJargon(summary))}</span>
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
  const p = item.payload as {
    task?: string;
    prompt?: string;
    summary?: string;
  };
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
      <p className="desk-icc__summary">{stripProtocolIds(stripInternalTaskJargon(taskText))}</p>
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

export function SettledChoiceRow({ record }: { readonly record: SettledChoiceRecord }) {
  const cleanLabel = stripProtocolIds(stripInternalTaskJargon(record.label));
  const cleanDetail = record.detail ? stripProtocolIds(stripInternalTaskJargon(record.detail)) : "";
  return (
    <div data-testid={`settled-choice-${record.id}`} className="desk-icc-settled">
      <Icon name="check-circle" size={13} />
      <span className="desk-icc-settled__label">{cleanLabel}</span>
      {cleanDetail ? <span className="desk-icc-settled__detail">· {cleanDetail}</span> : null}
    </div>
  );
}

function resolveDefaultNeedDecisionOption(item: AttentionItem): string {
  const payload = item.payload as {
    options?: unknown;
    suggestedAction?: unknown;
  };
  const rawOptions: string[] = Array.isArray(payload.options)
    ? payload.options.filter(
        (o: unknown): o is string => typeof o === "string" && o.trim().length > 0,
      )
    : [];
  const defaultIdx = Math.max(
    resolveRecommendedDecisionIndex(rawOptions, payload.suggestedAction),
    0,
  );
  return rawOptions[defaultIdx] ?? "";
}

function readFocusedCardIdFromDom(): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  return (
    active.closest<HTMLElement>("[data-attention-id]")?.getAttribute("data-attention-id") ?? null
  );
}

export function ActiveChoiceRail({
  items,
  topics,
  busyActionId,
  composerDraftEmpty = false,
  onResolveAttention,
}: {
  readonly items: readonly AttentionItem[];
  readonly topics: readonly DeskTopicView[];
  readonly busyActionId: string | null;
  readonly composerDraftEmpty?: boolean | undefined;
  readonly onResolveAttention: (
    item: AttentionItem,
    decision: DeskResolveAttentionDecision,
    note?: string,
  ) => void;
}) {
  const topicMap = new Map(topics.map((t) => [t.id, t.title]));
  const isEmpty = items.length === 0;
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [selectedOptById, setSelectedOptById] = useState<Record<string, string>>({});
  const [customNoteById, setCustomNoteById] = useState<Record<string, string>>({});
  const shortcutBusyRef = useRef(false);
  if (busyActionId === null) shortcutBusyRef.current = false;

  const activeFocusedId =
    focusedItemId && items.some((it) => it.id === focusedItemId) ? focusedItemId : null;
  const firstNeedDecisionId = items.find((it) => it.type === "NEED_DECISION")?.id ?? null;
  const shortcutTargetId =
    activeFocusedId && items.find((it) => it.id === activeFocusedId)?.type === "NEED_DECISION"
      ? activeFocusedId
      : firstNeedDecisionId;

  useEffect(() => {
    if (isEmpty || !composerDraftEmpty || busyActionId !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        shortcutBusyRef.current ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (shouldIgnoreQuickShortcut(event.target)) return;
      const domFocusedId = readFocusedCardIdFromDom();
      const action = resolveChoiceShortcutAction({
        items,
        focusedItemId: domFocusedId ?? activeFocusedId,
        composerDraftEmpty,
        busyActionId,
        selectedOptById,
        customNoteById,
        key: event.key,
        targetTagName: (event.target as HTMLElement | null)?.tagName ?? null,
        recommendedIndexResolver: resolveRecommendedDecisionIndex,
      });
      if (!action) return;
      event.preventDefault();
      shortcutBusyRef.current = true;
      onResolveAttention(action.item, action.decision, action.note);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeFocusedId,
    busyActionId,
    composerDraftEmpty,
    customNoteById,
    isEmpty,
    items,
    onResolveAttention,
    selectedOptById,
  ]);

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
            const selectedOpt = selectedOptById[item.id] ?? resolveDefaultNeedDecisionOption(item);
            const customNote = customNoteById[item.id] ?? "";
            return (
              <NeedDecisionCard
                key={item.id}
                item={item}
                topicTitle={title}
                busy={busy}
                selectedOpt={selectedOpt}
                customNote={customNote}
                isShortcutTarget={item.id === shortcutTargetId}
                onSelectOpt={(opt) => setSelectedOptById((prev) => ({ ...prev, [item.id]: opt }))}
                onChangeCustomNote={(note) =>
                  setCustomNoteById((prev) => ({ ...prev, [item.id]: note }))
                }
                onFocusCard={() => setFocusedItemId(item.id)}
                onResolve={onResolveAttention}
              />
            );
          }
          if (item.type === "STALLED_OR_ERROR") {
            return (
              <div
                key={item.id}
                data-attention-id={item.id}
                onFocusCapture={() => setFocusedItemId(item.id)}
                onMouseDownCapture={() => setFocusedItemId(item.id)}
              >
                <StalledAnomalyBar
                  item={item}
                  topicTitle={title}
                  busy={busy}
                  onResolve={onResolveAttention}
                />
              </div>
            );
          }
          return (
            <div
              key={item.id}
              data-attention-id={item.id}
              onFocusCapture={() => setFocusedItemId(item.id)}
              onMouseDownCapture={() => setFocusedItemId(item.id)}
            >
              <ApprovalDispatchBar
                item={item}
                topicTitle={title}
                busy={busy}
                onResolve={onResolveAttention}
              />
            </div>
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
.desk-icc__opt-text { flex: 1; min-width: 0; }
.desk-icc__rec { flex: none; padding: 0 6px; border-radius: 4px; background: var(--aui-blue-soft); color: var(--aui-blue); font-size: 10.5px; font-weight: 600; line-height: 17px; }
.desk-icc__keyhint { flex: none; padding: 0 5px; border-radius: 4px; background: var(--aui-subtle-strong); color: var(--aui-muted); font-size: 10.5px; line-height: 17px; }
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

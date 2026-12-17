"use client";

import { useState } from "react";
import type { Message } from "../../contracts/domain.js";
import type { RunFailure } from "../../contracts/session-state.js";
import type { StageSubagentSummary } from "../../contracts/workspace-schemas.js";
import {
  type FoldedEnvelope,
  formatToolReceiptDisplay,
  stripProtocolIds,
} from "../state/message-formatters.js";
import { formatTimeHMS, stripInternalTaskJargon } from "../state/parsers.js";
import { Badge } from "../ui/badge.js";
import { ToolCallCard } from "../ui/tool-call-card.js";
import { SENDER_KIND_LABEL } from "./meta.js";

export function FoldedEnvelopesDisclosure({
  envelopes,
}: {
  readonly envelopes: readonly FoldedEnvelope[];
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (envelopes.length === 0) return null;
  return (
    <div className="desk-smb__envelopes">
      {envelopes.map((env) => {
        const open = openId === env.id;
        return (
          <div key={env.id} data-testid={`folded-envelope-${env.tag}`} className="desk-smb__env">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpenId((cur) => (cur === env.id ? null : env.id))}
              className="desk-smb__env-btn"
            >
              <span>{open ? "▾" : "▸"}</span>
              <span>{env.label}</span>
            </button>
            {open ? <pre className="desk-smb__env-body desk-scroll">{env.content}</pre> : null}
          </div>
        );
      })}
    </div>
  );
}

export function SubagentStepsDisclosure({
  subagents,
}: {
  readonly subagents: readonly StageSubagentSummary[];
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (subagents.length === 0) return null;
  return (
    <div className="desk-smb__subs">
      {subagents.map((sub) => {
        const open = openId === sub.threadId;
        return (
          <div
            key={sub.threadId}
            data-testid={`subagent-step-${sub.threadId}`}
            className="desk-smb__sub"
          >
            <button
              type="button"
              onClick={() => setOpenId((cur) => (cur === sub.threadId ? null : sub.threadId))}
              className="desk-smb__sub-head"
            >
              <Badge tone="outline">{sub.mode === "scout" ? "调研" : "执行"}</Badge>
              <span className="desk-smb__sub-name">{sub.name}</span>
              <span className="desk-smb__sub-sum">{sub.summary || sub.status}</span>
              <span>{open ? "▾" : "▸"}</span>
            </button>
            {open && sub.toolReceipts.length > 0 ? (
              <div className="desk-smb__sub-tools">
                {sub.toolReceipts.map((r) => {
                  const display = formatToolReceiptDisplay(r);
                  return (
                    <ToolCallCard
                      key={r.receiptId}
                      name={display.label}
                      technicalName={r.toolName}
                      receiptId={r.receiptId}
                      summary={display.summary}
                      status={r.ok ? "success" : "error"}
                      args={r.argsJson}
                      result={r.outputPreview}
                      durationMs={r.durationMs}
                    />
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function HandoffDivider({ summary }: { readonly summary: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div data-testid="handoff-divider" className="desk-hod">
      <style href="ui-desk-handoff-divider" precedence="default">
        {handoffCss}
      </style>
      <div className="desk-hod__line">
        <button
          type="button"
          aria-expanded={expanded}
          data-testid="handoff-divider-toggle"
          onClick={() => setExpanded((cur) => !cur)}
          className="desk-hod__btn"
        >
          <span>上下文已交接压缩 · 查看保留摘要 {expanded ? "▴" : "▾"}</span>
        </button>
      </div>
      {expanded ? (
        <pre data-testid="handoff-summary-content" className="desk-hod__summary desk-scroll">
          {stripProtocolIds(stripInternalTaskJargon(summary))}
        </pre>
      ) : null}
    </div>
  );
}

const handoffCss = /* css */ `
.desk-hod { display: flex; flex-direction: column; gap: 6px; padding: 2px 0; }
.desk-hod__line { display: flex; align-items: center; gap: 10px; }
.desk-hod__line::before, .desk-hod__line::after { content: ""; flex: 1; height: 0.5px; background: var(--aui-border-strong); }
.desk-hod__btn { flex: none; padding: 1px 6px; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font: inherit; font-size: 11px; cursor: pointer; }
.desk-hod__btn:hover { color: var(--aui-ink); }
.desk-hod__summary { margin: 0 auto; width: 100%; max-height: 180px; padding: 8px 11px; border-radius: 8px; background: var(--aui-subtle); font-family: var(--aui-font); font-size: 12px; line-height: 1.5; color: var(--aui-muted); white-space: pre-wrap; overflow: auto; }
`;

export function RewoundBranchFold({ messages }: { readonly messages: readonly Message[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div data-testid="rewound-history-branch" className="desk-smb__rewound">
      <button
        type="button"
        aria-expanded={expanded}
        data-testid="toggle-rewound-branch-btn"
        onClick={() => setExpanded((prev) => !prev)}
        className="desk-smb__rewound-head"
      >
        <span>{expanded ? "▾" : "▸"}</span>
        <span>已回退的历史记录（{messages.length} 条，不计入上下文）</span>
      </button>
      {expanded ? (
        <div className="desk-smb__rewound-list">
          {messages.map((m) => (
            <div
              key={m.id}
              data-message-id={m.id}
              data-rewound="true"
              className="desk-smb__rewound-item"
            >
              <span className="desk-smb__meta">
                {SENDER_KIND_LABEL[m.senderKind]} · {formatTimeHMS(m.createdAt)}
              </span>
              <p className="desk-smb__rewound-text">
                {stripProtocolIds(stripInternalTaskJargon(m.text))}
              </p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const RUN_FAILURE_COPY: Readonly<
  Record<Exclude<RunFailure, "interrupted">, { readonly title: string; readonly advice: string }>
> = {
  model_config: {
    title: "模型配置或鉴权失败",
    advice:
      "请检查 OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL 等环境变量，确认密钥有效且模型端点可访问后重试。",
  },
  timeout: {
    title: "模型请求或执行超时",
    advice: "上游响应超时或任务长时间无进展已中止；请检查网络连接，或缩小单步范围后重试。",
  },
  context_overflow: {
    title: "上下文超出模型窗口上限",
    advice: "当前会话累计输入已达模型窗口上限；系统已触发会话交接压缩，可直接发消息继续。",
  },
  model_output_truncated: {
    title: "单轮输出或步骤达到上限",
    advice: "本轮生成长度或工具步数触顶中断；可发送“继续完成剩余部分”分步收尾。",
  },
  model_error: {
    title: "模型服务返回错误",
    advice: "上游模型接口返回异常（如限流或服务波动），请稍后重试或检查上游服务状态。",
  },
  internal_error: {
    title: "运行异常中断",
    advice: "本轮执行遇到内部异常或保护熔断，请结合下方错误详情排查后重试。",
  },
};

export function RunFailureCard({
  runId,
  reason,
  detail,
  createdAt,
}: {
  readonly runId: string;
  readonly reason: RunFailure;
  readonly detail?: string | undefined;
  readonly createdAt: string;
}) {
  const key: Exclude<RunFailure, "interrupted"> =
    reason === "interrupted" ? "internal_error" : reason;
  const copy = RUN_FAILURE_COPY[key];
  return (
    <div
      role="alert"
      data-testid="run-failure-card"
      data-failure-reason={reason}
      data-run-id={runId}
      className="desk-rfc"
    >
      <style href="ui-desk-run-failure-card" precedence="default">
        {failureCardCss}
      </style>
      <div className="desk-rfc__head">
        <Badge tone="red">执行失败</Badge>
        <span className="desk-rfc__title">{copy.title}</span>
        <span className="desk-rfc__time tabular-nums">{formatTimeHMS(createdAt)}</span>
      </div>
      <p className="desk-rfc__advice">{copy.advice}</p>
      {detail ? (
        <pre data-testid="run-failure-detail" className="desk-rfc__detail desk-scroll">
          {detail}
        </pre>
      ) : null}
    </div>
  );
}

const failureCardCss = /* css */ `
.desk-rfc { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 8px; background: var(--aui-danger-soft); box-shadow: inset 0 0 0 1px var(--aui-border-strong); color: var(--aui-ink); }
.desk-rfc__head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.desk-rfc__title { font-size: 13px; font-weight: 600; color: var(--aui-danger); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desk-rfc__time { margin-left: auto; font-size: 11px; color: var(--aui-muted); flex: none; }
.desk-rfc__advice { margin: 0; font-size: 12.5px; line-height: 1.55; color: var(--aui-ink); }
.desk-rfc__detail { margin: 2px 0 0; max-height: 120px; padding: 7px 9px; border-radius: 6px; background: var(--aui-surface); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); font-family: var(--aui-font-mono); font-size: 11.5px; line-height: 1.45; color: var(--aui-muted); white-space: pre-wrap; word-break: break-word; overflow: auto; }
`;

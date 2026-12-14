"use client";

import { useState } from "react";
import type { Message, StageSubagentSummary } from "../../contracts/index.js";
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
              <Badge tone="outline">{sub.mode === "scout" ? "只读探子" : "子短工"}</Badge>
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
        <span>已回退历史旁支（{messages.length} 条记录，不再进入模型上下文）</span>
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

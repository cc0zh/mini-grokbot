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

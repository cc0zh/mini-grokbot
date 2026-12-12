"use client";

import { useState } from "react";
import type { MemoryItem, Message, StageSubagentSummary } from "../../contracts/index.js";
import { formatTimeHMS, stripInternalTaskJargon } from "../state/parsers.js";
import { Badge } from "../ui/badge.js";
import { ToolCallCard } from "../ui/tool-call-card.js";
import { SENDER_KIND_LABEL } from "./meta.js";

export function LearnedMemoriesStrip({
  blockId,
  memories,
  onUpdateMemory,
  onPinMemory,
  onDeleteMemory,
}: {
  readonly blockId: string;
  readonly memories: readonly MemoryItem[];
  readonly onUpdateMemory: (memoryId: string, summary: string) => Promise<unknown>;
  readonly onPinMemory: (memoryId: string) => Promise<unknown>;
  readonly onDeleteMemory: (memoryId: string) => Promise<unknown>;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  if (memories.length === 0) return null;

  return (
    <div data-testid={`timeline-learned-memories-${blockId}`} className="desk-smb__mem">
      <span className="desk-smb__mem-cap">本轮记下了 {memories.length} 条经验</span>
      {memories.map((mem) => {
        const isEditing = editingId === mem.id;
        return (
          <div key={mem.id} data-testid={`learned-memory-${mem.id}`} className="desk-smb__mem-row">
            <Badge tone={mem.kind === "rule" ? "blue" : "neutral"}>
              {mem.kind === "rule" ? "硬规矩" : "阶段经验"}
            </Badge>
            {isEditing ? (
              <>
                <input
                  type="text"
                  maxLength={80}
                  data-testid={`learned-edit-summary-${mem.id}`}
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  className="desk-smb__mem-input"
                />
                <button
                  type="button"
                  data-testid={`learned-edit-save-${mem.id}`}
                  onClick={() => {
                    const next = editText.trim();
                    if (!next) return;
                    void onUpdateMemory(mem.id, next).then(() => setEditingId(null));
                  }}
                  className="desk-smb__mem-btn"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => setEditingId(null)}
                  className="desk-smb__mem-btn"
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <span className="desk-smb__mem-text">{mem.summary}</span>
                <button
                  type="button"
                  data-testid={`edit-memory-btn-${mem.id}`}
                  onClick={() => {
                    setEditingId(mem.id);
                    setEditText(mem.summary);
                  }}
                  className="desk-smb__mem-btn"
                >
                  修改
                </button>
                {mem.kind !== "rule" ? (
                  <button
                    type="button"
                    data-testid={`pin-memory-btn-${mem.id}`}
                    onClick={() => void onPinMemory(mem.id)}
                    className="desk-smb__mem-btn"
                  >
                    固化为硬规矩
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid={`delete-memory-btn-${mem.id}`}
                  onClick={() => void onDeleteMemory(mem.id)}
                  className="desk-smb__mem-btn desk-smb__mem-btn--danger"
                >
                  撤回
                </button>
              </>
            )}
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
                {sub.toolReceipts.map((r) => (
                  <ToolCallCard
                    key={r.receiptId}
                    name={r.toolName}
                    summary={r.argsSummary || r.targetPath}
                    status={r.ok ? "success" : "error"}
                    args={r.argsJson}
                    result={r.outputPreview}
                    durationMs={r.durationMs}
                  />
                ))}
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
              <p className="desk-smb__rewound-text">{stripInternalTaskJargon(m.text)}</p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

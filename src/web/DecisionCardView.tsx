import { useState } from "react";
import type { DecisionCard } from "../shared/protocol.js";
import { DiffLines, MarkdownBlock } from "./MarkdownBlock.js";

export interface DecisionCardViewProps {
  card: DecisionCard;
  onResolve: (payload: { optionId?: string; text?: string }) => Promise<void> | void;
}

/**
 * The ONE universal decision card component in the entire frontend.
 * Renders markdown/diff blocks and options uniformly for ask_user, approvals,
 * and multi-worktree compare_candidates with zero domain-specific branches.
 */
export function DecisionCardView({ card, onResolve }: DecisionCardViewProps) {
  const [freeText, setFreeText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleSelect = async (optionId?: string) => {
    setSubmitting(true);
    try {
      await onResolve({
        ...(optionId ? { optionId } : {}),
        ...(freeText.trim() ? { text: freeText.trim() } : {}),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="decision-card" data-testid="decision-card" data-status={card.status}>
      <h3>{card.title}</h3>
      {card.blocks.map((block, idx) =>
        block.kind === "markdown" ? (
          <MarkdownBlock key={`md-${idx}`} text={block.text} />
        ) : (
          <div key={`diff-${idx}`} className="diff-block" data-testid="decision-diff-block">
            <div className="diff-head">
              {block.label ?? "diff"}
              {block.stats
                ? ` (${block.stats.files} file(s), +${block.stats.insertions}/-${block.stats.deletions})`
                : ""}
            </div>
            <DiffLines diff={block.diff} />
          </div>
        ),
      )}

      {card.status === "pending" ? (
        <>
          {card.allowFreeText ? (
            <div style={{ marginTop: 8 }}>
              <input
                type="text"
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                placeholder="补充说明（可选）..."
                style={{ width: "100%", padding: "6px 8px" }}
              />
            </div>
          ) : null}
          <div className="decision-options">
            {card.options.map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={submitting}
                className={
                  opt.tone === "primary" ? "primary" : opt.tone === "danger" ? "danger" : ""
                }
                onClick={() => void handleSelect(opt.id)}
              >
                {opt.label}
                {opt.description ? ` · ${opt.description}` : ""}
              </button>
            ))}
            {card.options.length === 0 && card.allowFreeText ? (
              <button
                type="button"
                className="primary"
                disabled={submitting || !freeText.trim()}
                onClick={() => void handleSelect(undefined)}
              >
                提交回复
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <div className="badge" style={{ marginTop: 8 }}>
          已决：
          {card.options.find((opt) => opt.id === card.resolution?.optionId)?.label ??
            card.resolution?.optionId ??
            card.resolution?.text ??
            card.status}
        </div>
      )}
    </div>
  );
}

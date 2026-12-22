/**
 * Universal decision protocol types shared across server and browser.
 * Zero Node/runtime imports.
 */

export type DecisionBlock =
  | { kind: "markdown"; text: string }
  | {
      kind: "diff";
      label?: string;
      diff: string;
      stats?: { files: number; insertions: number; deletions: number };
    };

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  tone?: "default" | "primary" | "danger";
}

export interface DecisionResolution {
  optionId?: string;
  text?: string;
  answeredBy?: string;
  resolvedAt: number;
}

export interface DecisionOwner {
  kind: string;
  id: string;
}

export type DecisionRecordStatus = "pending" | "resolved" | "canceled" | "expired";

/**
 * Universal decision card protocol.
 * Used identically for ask_user, dangerous-action approval, workflow gates,
 * code review approvals, and multi-worktree comparison.
 */
export interface DecisionCard {
  id: string;
  title: string;
  blocks: DecisionBlock[];
  options: DecisionOption[];
  allowFreeText?: boolean;
  status: DecisionRecordStatus;
  resolution?: DecisionResolution;
  meta?: Record<string, unknown>;
}

/**
 * First-class persisted decision entity supporting both run-bound and standalone
 * (workflow/review/inbox) decisions with optional expiration.
 */
export interface DecisionRecord extends DecisionCard {
  runId: string | null;
  threadId: string | null;
  topicId: string | null;
  owner: DecisionOwner;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

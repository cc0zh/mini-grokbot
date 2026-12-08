import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type TopicClaim,
  type TopicClaimStatus,
  type TopicDecision,
  type TopicDecisionOption,
  type TopicDecisionStatus,
  type TopicSurfaceSnapshot,
  type TopicTrack,
  type TopicTrackStatus,
  topicClaimSchema,
  topicDecisionOptionSchema,
  topicDecisionSchema,
  topicSurfaceSnapshotSchema,
  topicTrackSchema,
} from "../contracts/index.js";
import { decodeText, encodeText } from "./storage-text.js";

function decodeNullableText(stored: unknown): string | null {
  if (stored === null || stored === undefined) return null;
  return String(decodeText(stored));
}

function rowToDecision(row: Record<string, unknown>): TopicDecision {
  const rawOptions = JSON.parse(String(row.options_json ?? "[]")) as unknown[];
  const options = rawOptions.map((opt) => topicDecisionOptionSchema.parse(opt));
  return topicDecisionSchema.parse({
    id: String(row.id),
    topicId: String(row.topic_id),
    status: String(row.status),
    question: String(decodeText(row.question)),
    chosenOptionId: row.chosen_option_id === null ? null : String(row.chosen_option_id),
    decisionText: String(decodeText(row.decision_text)),
    rationale: String(decodeText(row.rationale)),
    options,
    supersededById: row.superseded_by_id === null ? null : String(row.superseded_by_id),
    updatedAt: String(row.updated_at),
  });
}

function rowToTrack(row: Record<string, unknown>): TopicTrack {
  return topicTrackSchema.parse({
    id: String(row.id),
    topicId: String(row.topic_id),
    title: String(decodeText(row.title)),
    status: String(row.status),
    workerSessionId: row.worker_session_id === null ? null : String(row.worker_session_id),
    blockerReason: decodeNullableText(row.blocker_reason),
    nextAction: String(decodeText(row.next_action)),
    updatedAt: String(row.updated_at),
  });
}

function rowToClaim(row: Record<string, unknown>): TopicClaim {
  return topicClaimSchema.parse({
    id: String(row.id),
    topicId: String(row.topic_id),
    statement: String(decodeText(row.statement)),
    sourceUrl: decodeNullableText(row.source_url),
    sourceLabel: String(decodeText(row.source_label)),
    status: String(row.status),
    checkedAt: String(row.checked_at),
  });
}

export function readTopicSurface(db: DatabaseSync, topicId: string): TopicSurfaceSnapshot {
  const decisionRows = db
    .prepare(
      `SELECT id, topic_id, status, question, chosen_option_id, decision_text, rationale,
              options_json, superseded_by_id, updated_at
         FROM topic_decisions
        WHERE topic_id = ?
        ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'pinned' THEN 1 ELSE 2 END, updated_at DESC, id ASC`,
    )
    .all(topicId) as Record<string, unknown>[];

  const trackRows = db
    .prepare(
      `SELECT id, topic_id, title, status, worker_session_id, blocker_reason, next_action, updated_at
         FROM topic_tracks
        WHERE topic_id = ?
        ORDER BY CASE status WHEN 'blocked' THEN 0 WHEN 'running' THEN 1 WHEN 'todo' THEN 2 ELSE 3 END, updated_at DESC, id ASC`,
    )
    .all(topicId) as Record<string, unknown>[];

  const claimRows = db
    .prepare(
      `SELECT id, topic_id, statement, source_url, source_label, status, checked_at
         FROM topic_claims
        WHERE topic_id = ?
        ORDER BY CASE status WHEN 'unverified' THEN 0 WHEN 'stale' THEN 1 ELSE 2 END, checked_at DESC, id ASC`,
    )
    .all(topicId) as Record<string, unknown>[];

  return topicSurfaceSnapshotSchema.parse({
    topicId,
    decisions: decisionRows.map(rowToDecision),
    tracks: trackRows.map(rowToTrack),
    claims: claimRows.map(rowToClaim),
  });
}

export function getTopicDecision(
  db: DatabaseSync,
  topicId: string,
  decisionId: string,
): TopicDecision | null {
  const row = db
    .prepare(
      `SELECT id, topic_id, status, question, chosen_option_id, decision_text, rationale,
              options_json, superseded_by_id, updated_at
         FROM topic_decisions
        WHERE topic_id = ? AND id = ?`,
    )
    .get(topicId, decisionId) as Record<string, unknown> | undefined;
  return row ? rowToDecision(row) : null;
}

export function upsertTopicDecision(
  db: DatabaseSync,
  input: {
    id?: string;
    topicId: string;
    status: TopicDecisionStatus;
    question: string;
    chosenOptionId?: string | null;
    decisionText?: string;
    rationale?: string;
    options?: readonly TopicDecisionOption[];
    supersededById?: string | null;
    updatedAt?: string;
  },
): TopicDecision {
  const id = input.id?.trim() || randomUUID();
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const options = (input.options ?? [])
    .slice(0, 4)
    .map((opt) => topicDecisionOptionSchema.parse(opt));
  const decisionText = input.decisionText ?? "";
  const rationale = input.rationale ?? "";
  const chosenOptionId = input.chosenOptionId ?? null;
  const supersededById = input.supersededById ?? null;

  db.prepare(
    `INSERT INTO topic_decisions (
        id, topic_id, status, question, chosen_option_id, decision_text, rationale,
        options_json, superseded_by_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        question = excluded.question,
        chosen_option_id = excluded.chosen_option_id,
        decision_text = excluded.decision_text,
        rationale = excluded.rationale,
        options_json = excluded.options_json,
        superseded_by_id = excluded.superseded_by_id,
        updated_at = excluded.updated_at`,
  ).run(
    id,
    input.topicId,
    input.status,
    encodeText(input.question),
    chosenOptionId,
    encodeText(decisionText),
    encodeText(rationale),
    JSON.stringify(options),
    supersededById,
    updatedAt,
  );

  return topicDecisionSchema.parse({
    id,
    topicId: input.topicId,
    status: input.status,
    question: input.question,
    chosenOptionId,
    decisionText,
    rationale,
    options,
    supersededById,
    updatedAt,
  });
}

export function resolveTopicDecision(
  db: DatabaseSync,
  input: {
    topicId: string;
    decisionId: string;
    chosenOptionId?: string;
    decisionText?: string;
    rationale?: string;
    updatedAt?: string;
  },
):
  | { ok: true; decision: TopicDecision }
  | { ok: false; code: "decision_not_found" | "decision_not_open" | "invalid_option" } {
  const existing = getTopicDecision(db, input.topicId, input.decisionId);
  if (!existing) return { ok: false, code: "decision_not_found" };
  if (existing.status !== "open") return { ok: false, code: "decision_not_open" };

  let chosenOption: TopicDecisionOption | undefined;
  if (input.chosenOptionId !== undefined) {
    chosenOption = existing.options.find((opt) => opt.id === input.chosenOptionId);
    if (!chosenOption) return { ok: false, code: "invalid_option" };
  }

  const nextDecisionText =
    input.decisionText?.trim() || chosenOption?.label || existing.decisionText || existing.question;
  const nextRationale =
    input.rationale !== undefined ? input.rationale : chosenOption?.tradeoff || existing.rationale;
  const updatedAt = input.updatedAt ?? new Date().toISOString();

  db.prepare(
    `UPDATE topic_decisions
        SET status = 'pinned',
            chosen_option_id = ?,
            decision_text = ?,
            rationale = ?,
            updated_at = ?
      WHERE topic_id = ? AND id = ?`,
  ).run(
    chosenOption?.id ?? existing.chosenOptionId,
    encodeText(nextDecisionText),
    encodeText(nextRationale),
    updatedAt,
    input.topicId,
    input.decisionId,
  );

  const updated = getTopicDecision(db, input.topicId, input.decisionId);
  if (!updated) return { ok: false, code: "decision_not_found" };
  return { ok: true, decision: updated };
}

export function supersedeTopicDecision(
  db: DatabaseSync,
  input: {
    topicId: string;
    decisionId: string;
    question?: string;
    decisionText: string;
    rationale?: string;
    updatedAt?: string;
  },
):
  | { ok: true; supersededDecision: TopicDecision; newDecision: TopicDecision }
  | { ok: false; code: "decision_not_found" | "decision_already_superseded" } {
  const existing = getTopicDecision(db, input.topicId, input.decisionId);
  if (!existing) return { ok: false, code: "decision_not_found" };
  if (existing.status === "superseded") return { ok: false, code: "decision_already_superseded" };

  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const newDecision = upsertTopicDecision(db, {
    topicId: input.topicId,
    status: "pinned",
    question: input.question?.trim() || existing.question,
    decisionText: input.decisionText,
    rationale: input.rationale ?? "",
    options: existing.options,
    updatedAt,
  });

  db.prepare(
    `UPDATE topic_decisions
        SET status = 'superseded',
            superseded_by_id = ?,
            updated_at = ?
      WHERE topic_id = ? AND id = ?`,
  ).run(newDecision.id, updatedAt, input.topicId, input.decisionId);

  const supersededDecision = getTopicDecision(db, input.topicId, input.decisionId);
  if (!supersededDecision) return { ok: false, code: "decision_not_found" };
  return { ok: true, supersededDecision, newDecision };
}

export function getTopicTrack(
  db: DatabaseSync,
  topicId: string,
  trackId: string,
): TopicTrack | null {
  const row = db
    .prepare(
      `SELECT id, topic_id, title, status, worker_session_id, blocker_reason, next_action, updated_at
         FROM topic_tracks
        WHERE topic_id = ? AND id = ?`,
    )
    .get(topicId, trackId) as Record<string, unknown> | undefined;
  return row ? rowToTrack(row) : null;
}

export function upsertTopicTrack(
  db: DatabaseSync,
  input: {
    id?: string;
    topicId: string;
    title: string;
    status: TopicTrackStatus;
    workerSessionId?: string | null;
    blockerReason?: string | null;
    nextAction?: string;
    updatedAt?: string;
  },
): TopicTrack {
  const id = input.id?.trim() || randomUUID();
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const workerSessionId = input.workerSessionId ?? null;
  const blockerReason = input.blockerReason ?? null;
  const nextAction = input.nextAction ?? "";

  db.prepare(
    `INSERT INTO topic_tracks (
        id, topic_id, title, status, worker_session_id, blocker_reason, next_action, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        worker_session_id = excluded.worker_session_id,
        blocker_reason = excluded.blocker_reason,
        next_action = excluded.next_action,
        updated_at = excluded.updated_at`,
  ).run(
    id,
    input.topicId,
    encodeText(input.title),
    input.status,
    workerSessionId,
    blockerReason === null ? null : encodeText(blockerReason),
    encodeText(nextAction),
    updatedAt,
  );

  return topicTrackSchema.parse({
    id,
    topicId: input.topicId,
    title: input.title,
    status: input.status,
    workerSessionId,
    blockerReason,
    nextAction,
    updatedAt,
  });
}

export function getTopicClaim(
  db: DatabaseSync,
  topicId: string,
  claimId: string,
): TopicClaim | null {
  const row = db
    .prepare(
      `SELECT id, topic_id, statement, source_url, source_label, status, checked_at
         FROM topic_claims
        WHERE topic_id = ? AND id = ?`,
    )
    .get(topicId, claimId) as Record<string, unknown> | undefined;
  return row ? rowToClaim(row) : null;
}

export function upsertTopicClaim(
  db: DatabaseSync,
  input: {
    id?: string;
    topicId: string;
    statement: string;
    sourceUrl?: string | null;
    sourceLabel?: string;
    status: TopicClaimStatus;
    checkedAt?: string;
  },
): TopicClaim {
  const id = input.id?.trim() || randomUUID();
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  const sourceUrl = input.sourceUrl ?? null;
  const sourceLabel = input.sourceLabel ?? "";

  db.prepare(
    `INSERT INTO topic_claims (
        id, topic_id, statement, source_url, source_label, status, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        statement = excluded.statement,
        source_url = excluded.source_url,
        source_label = excluded.source_label,
        status = excluded.status,
        checked_at = excluded.checked_at`,
  ).run(
    id,
    input.topicId,
    encodeText(input.statement),
    sourceUrl === null ? null : encodeText(sourceUrl),
    encodeText(sourceLabel),
    input.status,
    checkedAt,
  );

  return topicClaimSchema.parse({
    id,
    topicId: input.topicId,
    statement: input.statement,
    sourceUrl,
    sourceLabel,
    status: input.status,
    checkedAt,
  });
}

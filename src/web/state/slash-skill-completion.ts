import type { PublicSkillMeta, SkillOrigin } from "../../contracts/skill-schemas.js";

/**
 * Strictly isomorphic to backend LEADING_SKILL_INVOCATION_RE:
 * only triggers at the start of the composer before the cursor,
 * never on paths (/src/web/foo.ts), URLs (https://...), or division (a / b).
 */
export const LEADING_SLASH_SKILL_RE = /^\s*\/(?:skill:)?([a-zA-Z0-9._-]*)$/;

export interface SlashSkillMatch {
  readonly query: string;
  readonly replaceStart: number;
  readonly replaceEnd: number;
}

const ORIGIN_RANK: Readonly<Record<SkillOrigin, number>> = Object.freeze({
  repo: 0,
  builtin: 1,
  global: 2,
});

export function matchLeadingSlashSkill(textBeforeCursor: string): SlashSkillMatch | null {
  const match = LEADING_SLASH_SKILL_RE.exec(textBeforeCursor);
  if (!match) return null;
  const leadingWsLen = textBeforeCursor.length - textBeforeCursor.trimStart().length;
  return {
    query: match[1] ?? "",
    replaceStart: leadingWsLen,
    replaceEnd: textBeforeCursor.length,
  };
}

export function filterSlashSkillCandidates(
  skills: readonly PublicSkillMeta[],
  query: string,
): PublicSkillMeta[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? skills.filter((s) => s.name.toLowerCase().includes(needle))
    : [...skills];

  return [...filtered].sort((a, b) => {
    if (needle) {
      const aPrefix = a.name.toLowerCase().startsWith(needle) ? 0 : 1;
      const bPrefix = b.name.toLowerCase().startsWith(needle) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    }
    const originDiff = ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin];
    if (originDiff !== 0) return originDiff;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

export function applySlashSkillCompletion(
  draft: string,
  cursorPos: number,
  skillName: string,
): { readonly nextDraft: string; readonly nextCursorPos: number } {
  const clamped = Math.max(0, Math.min(cursorPos, draft.length));
  const before = draft.slice(0, clamped);
  const after = draft.slice(clamped);
  const match = matchLeadingSlashSkill(before);
  if (!match) {
    return { nextDraft: draft, nextCursorPos: clamped };
  }
  const prefix = before.slice(0, match.replaceStart);
  const inserted = `/skill:${skillName} `;
  const trimmedAfter = after.startsWith(" ") ? after.slice(1) : after;
  const nextDraft = `${prefix}${inserted}${trimmedAfter}`;
  return {
    nextDraft,
    nextCursorPos: prefix.length + inserted.length,
  };
}

// Adapted from elie222/rakazo@903a9e3 apps/web/src/lib/composer/composer-draft.ts
// (Apache-2.0). Keep best-effort per-thread text storage only, without nonce,
// mention binding, cross-tab subscription or attachment state.
const draftKey = (threadId: string) => `mini-grokbot.composerDraft.${threadId}`;

export function readDraft(threadId: string): string | null {
  try {
    return localStorage.getItem(draftKey(threadId));
  } catch {
    return null;
  }
}

export function writeDraft(threadId: string, text: string | null) {
  try {
    if (text === null) localStorage.removeItem(draftKey(threadId));
    else localStorage.setItem(draftKey(threadId), text);
  } catch {
    // The current tab can still keep the draft in memory.
  }
}

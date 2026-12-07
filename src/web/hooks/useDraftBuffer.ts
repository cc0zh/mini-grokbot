import { useCallback, useState } from "react";

/**
 * Per-thread input buffer so switching between Secretary and Topic Workers,
 * or receiving live SSE updates, never drops the user's in-progress draft.
 */
export function useDraftBuffer(activeThreadId: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const draft = drafts[activeThreadId] ?? "";

  const setDraft = useCallback(
    (value: string) => {
      setDrafts((prev) => ({ ...prev, [activeThreadId]: value }));
    },
    [activeThreadId],
  );

  const clearDraft = useCallback((threadId: string) => {
    setDrafts((prev) => {
      if (!(threadId in prev)) return prev;
      const next = { ...prev };
      delete next[threadId];
      return next;
    });
  }, []);

  return { draft, setDraft, clearDraft };
}

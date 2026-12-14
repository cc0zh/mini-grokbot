import { type KeyboardEvent, useCallback, useRef, useState } from "react";

export function isImeComposingKeyEvent(
  event: Pick<KeyboardEvent<HTMLElement>, "nativeEvent" | "keyCode">,
  composingFlag: boolean,
): boolean {
  if (composingFlag) return true;
  if (event.nativeEvent.isComposing) return true;
  return event.keyCode === 229;
}

export function shouldSubmitComposerOnKeyDown(
  event: Pick<
    KeyboardEvent<HTMLTextAreaElement>,
    "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "nativeEvent" | "keyCode"
  >,
  composingFlag: boolean,
): boolean {
  if (event.key !== "Enter") return false;
  if (event.shiftKey || event.altKey) return false;
  if (isImeComposingKeyEvent(event, composingFlag)) return false;
  return true;
}

const DRAFTS_STORAGE_KEY = "desk.drafts.v1";
const MAX_STORED_DRAFTS = 50;
const MAX_STORED_DRAFT_CHARS = 16_000;

function readStoredDrafts(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.length > 0 && v.length <= MAX_STORED_DRAFT_CHARS) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredDrafts(drafts: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    const compact: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(drafts)) {
      if (!v) continue;
      compact[k] = v.length > MAX_STORED_DRAFT_CHARS ? v.slice(0, MAX_STORED_DRAFT_CHARS) : v;
      count += 1;
      if (count >= MAX_STORED_DRAFTS) break;
    }
    window.sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(compact));
  } catch {
    // Ignore storage quota errors.
  }
}

export function useDraftBuffer(activeThreadId: string) {
  const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>(() =>
    readStoredDrafts(),
  );
  const isComposingRef = useRef(false);

  const draft = draftsByThread[activeThreadId] ?? "";

  const setDraft = useCallback(
    (nextText: string) => {
      setDraftsByThread((prev) => {
        const next = { ...prev };
        if (nextText) next[activeThreadId] = nextText;
        else delete next[activeThreadId];
        writeStoredDrafts(next);
        return next;
      });
    },
    [activeThreadId],
  );

  const clearDraft = useCallback(
    (threadId = activeThreadId) => {
      setDraftsByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
        writeStoredDrafts(next);
        return next;
      });
    },
    [activeThreadId],
  );

  const onCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
  }, []);

  return {
    draft,
    setDraft,
    clearDraft,
    isComposingRef,
    onCompositionStart,
    onCompositionEnd,
  };
}

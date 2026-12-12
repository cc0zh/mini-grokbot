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

export function useDraftBuffer(activeThreadId: string) {
  const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>({});
  const isComposingRef = useRef(false);

  const draft = draftsByThread[activeThreadId] ?? "";

  const setDraft = useCallback(
    (nextText: string) => {
      setDraftsByThread((prev) => ({ ...prev, [activeThreadId]: nextText }));
    },
    [activeThreadId],
  );

  const clearDraft = useCallback(
    (threadId = activeThreadId) => {
      setDraftsByThread((prev) => {
        if (!(threadId in prev)) return prev;
        const next = { ...prev };
        delete next[threadId];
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

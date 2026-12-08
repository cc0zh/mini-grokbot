import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useRef,
} from "react";
import type { DeskPageDetail, DeskUpdatePageMetaBody } from "../../contracts/index.js";
import { ApiError, type createDeskApi } from "../desk-api.js";
import { applyOptimisticCheckState, rollbackOptimisticCheckState } from "./desk-stream-state.js";

export interface OpenPageState {
  page: DeskPageDetail;
  topicTitle: string;
}

export function useDeskPageActions({
  api,
  activeThreadRef,
  loadAll,
  syncOpenPage,
  setOpenPage,
  setBannerError,
  submittingAnnotations,
  setSubmittingAnnotations,
}: {
  api: ReturnType<typeof createDeskApi>;
  activeThreadRef: MutableRefObject<string>;
  loadAll: (threadId?: string) => Promise<unknown>;
  syncOpenPage: (detail: DeskPageDetail) => void;
  setOpenPage: Dispatch<SetStateAction<OpenPageState | null>>;
  setBannerError: Dispatch<SetStateAction<string>>;
  submittingAnnotations: boolean;
  setSubmittingAnnotations: Dispatch<SetStateAction<boolean>>;
}) {
  const checkQueuesRef = useRef<Map<string, Promise<void>>>(new Map());

  const toggleCheck = useCallback(
    (pageId: string, blockId: string, checked: boolean) => {
      const queueKey = `${pageId}:${blockId}`;
      const previousQueue = checkQueuesRef.current.get(queueKey) ?? Promise.resolve();

      const nextTask = previousQueue
        .catch(() => {})
        .then(async () => {
          let previousEntry: DeskPageDetail["checkStates"][number] | undefined;
          let hadEntry = false;

          setOpenPage((prev) => {
            if (!prev || prev.page.id !== pageId) return prev;
            const patched = applyOptimisticCheckState(prev.page, blockId, checked);
            previousEntry = patched.previousEntry;
            hadEntry = patched.hadEntry;
            return { ...prev, page: patched.nextPage };
          });

          try {
            await api.setPageCheckState(pageId, blockId, checked);
            const updated = await api.getPage(pageId);
            syncOpenPage(updated);
          } catch (error) {
            setOpenPage((prev) => {
              if (!prev || prev.page.id !== pageId) return prev;
              return {
                ...prev,
                page: rollbackOptimisticCheckState(prev.page, blockId, hadEntry, previousEntry),
              };
            });
            throw error;
          }
        });

      const tracked = nextTask.finally(() => {
        if (checkQueuesRef.current.get(queueKey) === tracked) {
          checkQueuesRef.current.delete(queueKey);
        }
      });
      checkQueuesRef.current.set(queueKey, tracked);
      return nextTask;
    },
    [api, setOpenPage, syncOpenPage],
  );

  const addAnnotation = useCallback(
    async (pageId: string, blockId: string, body: string) => {
      await api.createPageAnnotation(pageId, { blockId, body });
      const updated = await api.getPage(pageId);
      syncOpenPage(updated);
    },
    [api, syncOpenPage],
  );

  const deleteAnnotation = useCallback(
    async (pageId: string, annotationId: string) => {
      let removedAnnotation: DeskPageDetail["annotations"][number] | undefined;
      let removedIndex = -1;

      setOpenPage((prev) => {
        if (!prev || prev.page.id !== pageId) return prev;
        removedIndex = prev.page.annotations.findIndex((a) => a.id === annotationId);
        if (removedIndex === -1) return prev;
        removedAnnotation = prev.page.annotations[removedIndex];
        return {
          ...prev,
          page: {
            ...prev.page,
            annotations: prev.page.annotations.filter((a) => a.id !== annotationId),
          },
        };
      });

      try {
        await api.deletePageAnnotation(pageId, annotationId);
        const updated = await api.getPage(pageId);
        syncOpenPage(updated);
      } catch (error) {
        if (removedAnnotation) {
          const restored = removedAnnotation;
          setOpenPage((prev) => {
            if (!prev || prev.page.id !== pageId) return prev;
            if (prev.page.annotations.some((a) => a.id === restored.id)) return prev;
            const nextAnnotations = [...prev.page.annotations];
            const insertAt =
              removedIndex >= 0 && removedIndex <= nextAnnotations.length
                ? removedIndex
                : nextAnnotations.length;
            nextAnnotations.splice(insertAt, 0, restored);
            return { ...prev, page: { ...prev.page, annotations: nextAnnotations } };
          });
        }
        throw error;
      }
    },
    [api, setOpenPage, syncOpenPage],
  );

  const submitAnnotations = useCallback(
    async (pageId: string) => {
      if (submittingAnnotations) return;
      setSubmittingAnnotations(true);
      setBannerError("");
      try {
        const res = await api.submitPageAnnotations(pageId, crypto.randomUUID());
        const submittedSet = new Set(res.submittedAnnotationIds);
        if (submittedSet.size > 0) {
          setOpenPage((prev) =>
            prev && prev.page.id === pageId
              ? {
                  ...prev,
                  page: {
                    ...prev.page,
                    annotations: prev.page.annotations.map((ann) =>
                      submittedSet.has(ann.id) && ann.status === "open"
                        ? { ...ann, status: "submitted" }
                        : ann,
                    ),
                  },
                }
              : prev,
          );
        }
        await loadAll(activeThreadRef.current);
      } catch (error) {
        setBannerError(
          error instanceof ApiError
            ? `提交修订失败：${error.code}`
            : "交给搭档修订失败，请稍后重试。",
        );
      } finally {
        setSubmittingAnnotations(false);
      }
    },
    [
      activeThreadRef,
      api,
      loadAll,
      setBannerError,
      setOpenPage,
      setSubmittingAnnotations,
      submittingAnnotations,
    ],
  );

  const editBlock = useCallback(
    async (
      pageId: string,
      blockId: string,
      patch: { text?: string; locked?: boolean; expectedBlockVersion?: number },
    ) => {
      try {
        const updated = await api.editPageBlock(pageId, blockId, patch);
        syncOpenPage(updated);
        await loadAll(activeThreadRef.current);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          const latest = await api.getPage(pageId).catch(() => null);
          if (latest) syncOpenPage(latest);
        }
        throw error;
      }
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  const insertBlock = useCallback(
    async (pageId: string, afterBlockId: string | null, text: string) => {
      const updated = await api.mutatePageBlocks(pageId, {
        operation: "insert_block",
        afterBlockId,
        text,
      });
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  const deleteBlock = useCallback(
    async (pageId: string, blockId: string) => {
      const updated = await api.mutatePageBlocks(pageId, {
        operation: "delete_block",
        blockId,
      });
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  const revertBlock = useCallback(
    async (pageId: string, blockId: string, revisionId?: string) => {
      const updated = await api.revertPageBlock(pageId, blockId, revisionId ? { revisionId } : {});
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  const resolveSuggestion = useCallback(
    async (pageId: string, suggestionId: string, decision: "accept" | "dismiss") => {
      const updated = await api.resolvePageSuggestion(pageId, suggestionId, decision);
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  const updatePageMeta = useCallback(
    async (pageId: string, body: DeskUpdatePageMetaBody) => {
      const updated = await api.updatePageMeta(pageId, body);
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
      return updated;
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  const reorderBlocks = useCallback(
    async (pageId: string, orderedBlockIds: string[]) => {
      const updated = await api.mutatePageBlocks(pageId, {
        operation: "reorder_blocks",
        orderedBlockIds,
      });
      syncOpenPage(updated);
      await loadAll(activeThreadRef.current);
      return updated;
    },
    [activeThreadRef, api, loadAll, syncOpenPage],
  );

  return {
    toggleCheck,
    addAnnotation,
    deleteAnnotation,
    submitAnnotations,
    editBlock,
    insertBlock,
    deleteBlock,
    revertBlock,
    resolveSuggestion,
    updatePageMeta,
    reorderBlocks,
  };
}

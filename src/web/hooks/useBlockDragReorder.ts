import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import type { PageBlock } from "../../contracts/index.js";

export function useBlockDragReorder({
  containerRef,
  blocks,
  onOptimisticReorder,
  onReorderBlocks,
  onReorderError,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  blocks: PageBlock[];
  onOptimisticReorder: (orderedIds: string[]) => void;
  onReorderBlocks: (orderedIds: string[]) => Promise<void>;
  onReorderError: () => void;
}) {
  const [draggingBlockId, setDraggingBlockId] = useState<string | null>(null);
  const [dropTargetBlockId, setDropTargetBlockId] = useState<string | null>(null);
  const dragStateRef = useRef<{ sourceId: string; targetId: string | null } | null>(null);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const optimisticRef = useRef(onOptimisticReorder);
  optimisticRef.current = onOptimisticReorder;
  const reorderRef = useRef(onReorderBlocks);
  reorderRef.current = onReorderBlocks;
  const errorRef = useRef(onReorderError);
  errorRef.current = onReorderError;

  useEffect(() => {
    if (!draggingBlockId) return;
    const onPointerMove = (event: PointerEvent) => {
      const elements = containerRef.current?.querySelectorAll<HTMLElement>("[data-block-id]") ?? [];
      let matchedId: string | null = dragStateRef.current?.targetId ?? null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const el of elements) {
        const rect = el.getBoundingClientRect();
        const blockId = el.dataset.blockId ?? null;
        if (!blockId) continue;
        if (event.clientY >= rect.top && event.clientY <= rect.bottom) {
          matchedId = blockId;
          break;
        }
        const center = rect.top + rect.height / 2;
        const dist = Math.abs(event.clientY - center);
        if (dist < bestDistance) {
          bestDistance = dist;
          matchedId = blockId;
        }
      }
      if (dragStateRef.current && matchedId) {
        dragStateRef.current.targetId = matchedId;
        setDropTargetBlockId(matchedId);
      }
    };

    const finishDrag = () => {
      const current = dragStateRef.current;
      dragStateRef.current = null;
      setDraggingBlockId(null);
      setDropTargetBlockId(null);
      if (!current?.targetId || current.sourceId === current.targetId) return;
      const currentIds = blocksRef.current.map((b) => b.id);
      const fromIdx = currentIds.indexOf(current.sourceId);
      const toIdx = currentIds.indexOf(current.targetId);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
      const nextIds = [...currentIds];
      nextIds.splice(fromIdx, 1);
      nextIds.splice(toIdx, 0, current.sourceId);
      optimisticRef.current(nextIds);
      void reorderRef.current(nextIds).catch(() => {
        errorRef.current();
      });
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
    };
  }, [containerRef, draggingBlockId]);

  const handleStartDrag = (blockId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || blocksRef.current.length < 2) return;
    event.preventDefault();
    dragStateRef.current = { sourceId: blockId, targetId: blockId };
    setDraggingBlockId(blockId);
    setDropTargetBlockId(blockId);
  };

  return { draggingBlockId, dropTargetBlockId, handleStartDrag };
}

import type { DeskPageDetail, DeskSseEvent } from "../../contracts/index.js";
import type { LiveThreadStream } from "../desk/meta.js";

export function reduceLiveStreamEvent(
  prev: Record<string, LiveThreadStream>,
  evt: Exclude<DeskSseEvent, { event: "desk.updated" }>,
): Record<string, LiveThreadStream> {
  if (evt.event === "desk.run_started") {
    const { threadId, runId, role, topicId } = evt.data;
    return {
      ...prev,
      [threadId]: { runId, role, topicId, text: "", activities: [] },
    };
  }

  if (evt.event === "desk.text_delta") {
    const { threadId, runId, role, delta } = evt.data;
    const cur = prev[threadId] ?? {
      runId,
      role,
      topicId: null,
      text: "",
      activities: [],
    };
    return {
      ...prev,
      [threadId]: { ...cur, runId, text: `${cur.text}${delta}` },
    };
  }

  if (evt.event === "desk.tool_activity") {
    const { threadId, runId, role, topicId, phase, toolName, phrase, detail, isError, durationMs } =
      evt.data;
    const cur = prev[threadId] ?? {
      runId,
      role,
      topicId,
      text: "",
      activities: [],
    };
    const nextSteps = [...cur.activities];
    if (phase === "started") {
      nextSteps.push({
        id: crypto.randomUUID(),
        toolName,
        phrase,
        detail,
        phase: "started",
      });
    } else {
      let updated = false;
      for (let i = nextSteps.length - 1; i >= 0; i -= 1) {
        const step = nextSteps[i];
        if (step && step.toolName === toolName && step.phase === "started") {
          nextSteps[i] = {
            ...step,
            phase: "finished",
            ...(isError !== undefined ? { isError } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          };
          updated = true;
          break;
        }
      }
      if (!updated) {
        nextSteps.push({
          id: crypto.randomUUID(),
          toolName,
          phrase,
          detail,
          phase: "finished",
          ...(isError !== undefined ? { isError } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      }
    }
    return {
      ...prev,
      [threadId]: { ...cur, runId, activities: nextSteps.slice(-16) },
    };
  }

  const { threadId, runId } = evt.data;
  const cur = prev[threadId];
  if (!cur || cur.runId !== runId) return prev;
  const next = { ...prev };
  delete next[threadId];
  return next;
}

export function applyOptimisticCheckState(
  page: DeskPageDetail,
  blockId: string,
  checked: boolean,
): {
  nextPage: DeskPageDetail;
  hadEntry: boolean;
  previousEntry: DeskPageDetail["checkStates"][number] | undefined;
} {
  const previousEntry = page.checkStates.find((c) => c.blockId === blockId);
  const hadEntry = previousEntry !== undefined;
  const nextCheckStates = hadEntry
    ? page.checkStates.map((c) => (c.blockId === blockId ? { ...c, checked } : c))
    : [
        ...page.checkStates,
        { pageId: page.id, blockId, checked, updatedAt: new Date().toISOString() },
      ];
  return {
    nextPage: { ...page, checkStates: nextCheckStates },
    hadEntry,
    previousEntry,
  };
}

export function rollbackOptimisticCheckState(
  page: DeskPageDetail,
  blockId: string,
  hadEntry: boolean,
  previousEntry: DeskPageDetail["checkStates"][number] | undefined,
): DeskPageDetail {
  const rolledBack = hadEntry
    ? page.checkStates.map((c) => (c.blockId === blockId && previousEntry ? previousEntry : c))
    : page.checkStates.filter((c) => c.blockId !== blockId);
  return { ...page, checkStates: rolledBack };
}

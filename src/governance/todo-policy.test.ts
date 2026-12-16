import { describe, expect, it } from "vitest";
import { TodoPolicy } from "./todo-policy.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("governance/todo-policy deterministic normalization invariants", () => {
  it("normalizes arbitrary todo arrays: <=10 items, <=120 chars, unique IDs, completed->done, and <=1 in_progress", () => {
    const rng = makeRng(0x70d09011);
    const rawStatuses = ["pending", "in_progress", "done", "completed"] as const;

    for (let idx = 0; idx < 64; idx += 1) {
      const count = idx === 0 ? 0 : Math.floor(rng() * 18);
      const items: Array<{ id?: string; text: string; status: string }> = [];
      for (let i = 0; i < count; i += 1) {
        const blank = rng() < 0.2;
        const longText = rng() < 0.25 ? "步骤".repeat(80) : `Step ${idx}-${i}`;
        const dupId = rng() < 0.35 ? "t1" : rng() < 0.3 ? undefined : `custom-${i}`;
        const status = rawStatuses[Math.floor(rng() * rawStatuses.length)] ?? "pending";
        items.push({
          ...(dupId !== undefined ? { id: dupId } : {}),
          text: blank ? "   \t\n  " : `  ${longText}  `,
          status,
        });
      }

      const normalized = TodoPolicy.normalizeTodoWriteInput(items);
      expect(normalized.length).toBeLessThanOrEqual(TodoPolicy.MAX_TODO_ITEMS);

      const seenIds = new Set<string>();
      let inProgressCount = 0;
      for (const item of normalized) {
        expect(item.id.length).toBeGreaterThan(0);
        expect(seenIds.has(item.id)).toBe(false);
        seenIds.add(item.id);
        expect([...item.text].length).toBeGreaterThan(0);
        expect([...item.text].length).toBeLessThanOrEqual(TodoPolicy.MAX_TODO_TEXT_CHARS);
        expect(["pending", "in_progress", "done"]).toContain(item.status);
        if (item.status === "in_progress") inProgressCount += 1;
      }
      expect(inProgressCount).toBeLessThanOrEqual(1);

      const nonBlankCapped = items
        .map((it) => ({ ...it, text: it.text.trim() }))
        .filter((it) => it.text.length > 0)
        .slice(0, 10);
      const firstInProgressIdx = nonBlankCapped.findIndex((it) => it.status === "in_progress");
      if (firstInProgressIdx >= 0) {
        expect(normalized[firstInProgressIdx]?.status).toBe("in_progress");
      }

      const summary = TodoPolicy.formatTodoWriteSummary(normalized);
      expect(summary.length).toBeGreaterThan(0);
      if (normalized.length === 0) {
        expect(TodoPolicy.isTodoListAllDone(normalized)).toBe(false);
      } else {
        expect(TodoPolicy.isTodoListAllDone(normalized)).toBe(
          normalized.every((t) => t.status === "done"),
        );
      }
    }
  });
});

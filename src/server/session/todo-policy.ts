import { z } from "zod";
import type { TaskTodo, TaskTodoStatus } from "../../shared/session-protocol.js";

export const todoWriteInputSchema = z.strictObject({
  todos: z.array(
    z.strictObject({
      id: z.string().optional(),
      text: z.string(),
      status: z.enum(["pending", "in_progress", "done", "completed"]),
    }),
  ),
});
export type TodoWriteInput = z.infer<typeof todoWriteInputSchema>;

export interface TodoWriteResult {
  readonly ok: boolean;
  readonly todos: readonly TaskTodo[];
  readonly summary: string;
  readonly code?: string | undefined;
}

export const MAX_TODO_ITEMS = 10;
export const MAX_TODO_TEXT_CHARS = 120;
const MAX_TODO_ID_CHARS = 64;

function sanitizeTodoText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replaceAll("\0", "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const chars = [...cleaned];
  return chars.length <= MAX_TODO_TEXT_CHARS
    ? cleaned
    : chars.slice(0, MAX_TODO_TEXT_CHARS).join("");
}

function sanitizeTodoId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replaceAll("\0", "").trim();
  if (!cleaned) return "";
  const chars = [...cleaned];
  return chars.length <= MAX_TODO_ID_CHARS ? cleaned : chars.slice(0, MAX_TODO_ID_CHARS).join("");
}

function normalizeTodoStatus(
  raw: unknown,
  hasInProgress: boolean,
): {
  status: TaskTodoStatus;
  nextHasInProgress: boolean;
} {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "done" || value === "completed") {
    return { status: "done", nextHasInProgress: hasInProgress };
  }
  if (value === "in_progress") {
    if (!hasInProgress) {
      return { status: "in_progress", nextHasInProgress: true };
    }
    return { status: "pending", nextHasInProgress: true };
  }
  return { status: "pending", nextHasInProgress: hasInProgress };
}

function allocateDeterministicId(preferred: string, index: number, used: Set<string>): string {
  if (preferred && !used.has(preferred)) {
    used.add(preferred);
    return preferred;
  }
  const slotId = `t${index + 1}`;
  if (!used.has(slotId)) {
    used.add(slotId);
    return slotId;
  }
  let seq = 1;
  while (used.has(`t${seq}`)) {
    seq += 1;
  }
  const fallback = `t${seq}`;
  used.add(fallback);
  return fallback;
}

/**
 * Deterministic, never-throwing normalizer for coworker `todo_write` inputs.
 * Filters blank text, truncates items (<=10) & text (<=120 chars), maps "completed" -> "done",
 * assigns deterministic unique ids (t1..tN), and demotes extra "in_progress" items to "pending".
 */
function normalizeTodoWriteInput(rawInput: unknown): TaskTodo[] {
  const rawList = Array.isArray(rawInput)
    ? rawInput
    : rawInput &&
        typeof rawInput === "object" &&
        Array.isArray((rawInput as { todos?: unknown }).todos)
      ? (rawInput as { todos: unknown[] }).todos
      : [];

  const result: TaskTodo[] = [];
  const usedIds = new Set<string>();
  let hasInProgress = false;

  for (const item of rawList) {
    if (result.length >= MAX_TODO_ITEMS) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; text?: unknown; status?: unknown };
    const text = sanitizeTodoText(rec.text);
    if (!text) continue;
    const { status, nextHasInProgress } = normalizeTodoStatus(rec.status, hasInProgress);
    hasInProgress = nextHasInProgress;
    const id = allocateDeterministicId(sanitizeTodoId(rec.id), result.length, usedIds);
    result.push({ id, text, status });
  }

  return result;
}

function formatTodoWriteSummary(todos: readonly TaskTodo[]): string {
  if (todos.length === 0) {
    return "Updated todos (0/0 done, cleared)";
  }
  const doneCount = todos.filter((t) => t.status === "done").length;
  const active = todos.find((t) => t.status === "in_progress");
  return active
    ? `Updated todos (${doneCount}/${todos.length} done, active: ${active.id})`
    : `Updated todos (${doneCount}/${todos.length} done)`;
}

function isTodoListAllDone(todos: readonly TaskTodo[] | undefined): boolean {
  return Boolean(todos && todos.length > 0 && todos.every((t) => t.status === "done"));
}

export const TodoPolicy = Object.freeze({
  MAX_TODO_ITEMS,
  MAX_TODO_TEXT_CHARS,
  normalizeTodoWriteInput,
  formatTodoWriteSummary,
  isTodoListAllDone,
});

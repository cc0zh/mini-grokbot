import { randomUUID } from "node:crypto";
import type { DecisionCard, TodoItem, TodoStatus } from "../../shared/protocol.js";
import type { DecisionResolveContext, DecisionResolveOutcome, ToolDefinition } from "./types.js";

const MAX_TODOS = 10;
const MAX_TODO_TEXT_CHARS = 120;

export function normalizeTodos(raw: unknown): TodoItem[] {
  const rawList = Array.isArray(raw) ? raw : [];
  const normalized: TodoItem[] = [];
  const usedIds = new Set<string>();
  let seenInProgress = false;

  for (const item of rawList) {
    if (normalized.length >= MAX_TODOS) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawText =
      typeof rec.text === "string" ? rec.text : typeof rec.content === "string" ? rec.content : "";
    const cleanedText = rawText
      .replaceAll("\0", "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TODO_TEXT_CHARS);
    if (!cleanedText) continue;

    const rawStatus = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";
    let status: TodoStatus = "pending";
    if (rawStatus === "done" || rawStatus === "completed") {
      status = "done";
    } else if (rawStatus === "in_progress") {
      if (!seenInProgress) {
        status = "in_progress";
        seenInProgress = true;
      } else {
        status = "pending";
      }
    }

    const rawId = typeof rec.id === "string" ? rec.id.replaceAll("\0", "").trim() : "";
    let id = rawId;
    if (!id || usedIds.has(id)) {
      let seq = normalized.length + 1;
      while (usedIds.has(`t${seq}`)) seq += 1;
      id = `t${seq}`;
    }
    usedIds.add(id);

    normalized.push({ id, text: cleanedText, status });
  }

  return normalized;
}

export function formatDecisionAnswerText(
  decision: DecisionCard,
  optionId?: string,
  text?: string,
): string {
  const chosenOpt = optionId ? decision.options.find((o) => o.id === optionId) : undefined;
  const answerParts = [
    chosenOpt
      ? `Selected option: ${chosenOpt.label} (${chosenOpt.id})`
      : optionId
        ? `Selected option: ${optionId}`
        : "",
    text ? text.trim() : "",
  ].filter(Boolean);
  return answerParts.join("\n") || "Proceed.";
}

export const askUserTool: ToolDefinition = {
  declaration: {
    name: "ask_user",
    description:
      "Present a universal decision card to pause and ask the user for input or approval.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        markdown: { type: "string" },
        options: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
            },
            required: ["id", "label"],
          },
        },
        allowFreeText: { type: "boolean" },
      },
      required: ["title", "markdown"],
    },
  },
  async execute(args, ctx) {
    const rawOptions = Array.isArray(args.options) ? args.options : [];
    const card: DecisionCard = {
      id: `dec_${randomUUID().slice(0, 8)}`,
      title: String(args.title ?? "Decision Required"),
      blocks: [{ kind: "markdown", text: String(args.markdown ?? "") }],
      options: rawOptions.map((o) => {
        const obj = o as Record<string, unknown>;
        return {
          id: String(obj.id ?? randomUUID().slice(0, 6)),
          label: String(obj.label ?? "Option"),
          ...(typeof obj.description === "string" ? { description: obj.description } : {}),
          tone: "default",
        };
      }),
      allowFreeText: args.allowFreeText !== false,
      status: "pending",
      meta: { kind: "ask_user" },
    };
    ctx.onDecisionRequested?.(card);
    return {
      content: JSON.stringify({ waitingDecision: true, decisionId: card.id }),
      isError: false,
      decisionCard: card,
    };
  },
  canResolveDecision(meta) {
    return !meta || meta.kind === undefined || meta.kind === "ask_user";
  },
  async resolveDecision(ctx: DecisionResolveContext): Promise<DecisionResolveOutcome> {
    return {
      kind: "continue_turn",
      decisionStatus: "resolved",
      inputText: formatDecisionAnswerText(ctx.decision, ctx.optionId, ctx.text),
      applyResult: null,
    };
  },
};

export const todoWriteTool: ToolDefinition = {
  declaration: {
    name: "todo_write",
    description:
      "Replace the current thread's lightweight task checklist (max 10 items, <=120 chars each; pass [] to clear).",
    mutates: false,
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              text: { type: "string" },
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done", "completed"] },
            },
          },
        },
      },
      required: ["todos"],
    },
  },
  async execute(args, ctx, { fail }) {
    if (!Array.isArray(args.todos)) {
      return fail("todo_write requires a todos array.", "invalid_args");
    }
    const todos = normalizeTodos(args.todos);
    const updated = ctx.db.updateThreadTodos(ctx.threadId, todos, Date.now());
    if (!updated) {
      return fail(`Thread not found: ${ctx.threadId}`, "thread_not_found");
    }
    ctx.onThreadUpdated?.(updated);
    const doneCount = todos.filter((t) => t.status === "done").length;
    const summary =
      todos.length === 0
        ? "Cleared todo list."
        : `Updated todo list (${doneCount}/${todos.length} done).`;
    return {
      content: JSON.stringify({ ok: true, todos, summary }),
      isError: false,
    };
  },
};

export const interactionTools: readonly ToolDefinition[] = [askUserTool, todoWriteTool];

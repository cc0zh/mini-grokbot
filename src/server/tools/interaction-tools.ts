import { randomUUID } from "node:crypto";
import type { DecisionCard } from "../../shared/protocol.js";
import type { DecisionResolveContext, DecisionResolveOutcome, ToolDefinition } from "./types.js";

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

export const interactionTools: readonly ToolDefinition[] = [askUserTool];

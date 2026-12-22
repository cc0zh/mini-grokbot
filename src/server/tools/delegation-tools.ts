import { isCompareCandidatesMeta, resolveCompareDecision } from "../delegation.js";
import type { ToolDefinition } from "./types.js";

export const delegateTaskTool: ToolDefinition = {
  declaration: {
    name: "delegate_task",
    description:
      "Run a delegated subtask on a child thread (optionally inside an isolated git worktree) with inherited/tightened policy.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        prompt: { type: "string" },
        readOnly: { type: "boolean" },
        timeoutMs: { type: "number" },
        isolatedWorktree: { type: "boolean" },
      },
      required: ["prompt"],
    },
  },
  policyGate(policy, args) {
    if (policy.readOnly === true && args.readOnly !== true) {
      return {
        allowed: false,
        code: "read_only_policy",
        reason:
          'Tool "delegate_task" must explicitly specify readOnly: true when RunPolicy.readOnly is true.',
      };
    }
    return null;
  },
  async execute(args, ctx, { fail }) {
    if ((ctx.delegationDepth ?? 0) >= 2) {
      return fail(
        "Maximum delegation depth (2) reached; do not spawn nested delegated tasks.",
        "delegation_depth_exceeded",
      );
    }
    if (!ctx.onDelegateTask) {
      return fail("delegate_task is not wired in this runtime context.", "tool_unavailable");
    }
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) return fail("delegate_task requires a non-empty prompt.", "invalid_args");
    const title = String(args.title ?? "Delegated subtask").trim() || "Delegated subtask";
    return await ctx.onDelegateTask({
      title,
      prompt,
      ...(typeof args.readOnly === "boolean" ? { readOnly: args.readOnly } : {}),
      ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
      ...(typeof args.isolatedWorktree === "boolean"
        ? { isolatedWorktree: args.isolatedWorktree }
        : {}),
    });
  },
};

export const compareCandidatesTool: ToolDefinition = {
  declaration: {
    name: "compare_candidates",
    description:
      "Run 2 to 4 isolated git worktree candidates concurrently, optionally verify each, and pause with a universal DecisionCard.",
    mutates: true,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        candidates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              prompt: { type: "string" },
            },
            required: ["id", "label", "prompt"],
          },
        },
        verifyCommand: { type: "array", items: { type: "string" } },
        timeoutMs: { type: "number" },
      },
      required: ["title", "candidates"],
    },
  },
  async execute(args, ctx, { fail }) {
    if ((ctx.delegationDepth ?? 0) >= 1) {
      return fail(
        "Nested compare_candidates is forbidden inside delegated/candidate threads.",
        "delegation_depth_exceeded",
      );
    }
    if (!ctx.onCompareCandidates) {
      return fail("compare_candidates is not wired in this runtime context.", "tool_unavailable");
    }
    const title = String(args.title ?? "Compare candidates").trim() || "Compare candidates";
    const rawCandidates = Array.isArray(args.candidates) ? args.candidates : [];
    const candidates = rawCandidates.map((c, idx) => {
      const obj = (c ?? {}) as Record<string, unknown>;
      return {
        id: String(obj.id ?? `cand_${idx + 1}`),
        label: String(obj.label ?? `Candidate ${idx + 1}`),
        prompt: String(obj.prompt ?? ""),
      };
    });
    if (candidates.length < 2 || candidates.length > 4) {
      return fail("compare_candidates requires between 2 and 4 candidates.", "invalid_args");
    }
    const verifyCommand = Array.isArray(args.verifyCommand)
      ? args.verifyCommand.map(String)
      : undefined;
    const out = await ctx.onCompareCandidates({
      title,
      candidates,
      ...(verifyCommand && verifyCommand.length > 0 ? { verifyCommand } : {}),
      ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
    });
    if (out.decisionCard) {
      ctx.onDecisionRequested?.(out.decisionCard);
    }
    return out;
  },
  canResolveDecision(meta) {
    return isCompareCandidatesMeta(meta);
  },
  async resolveDecision(ctx) {
    const meta = ctx.decision.meta;
    if (!isCompareCandidatesMeta(meta)) {
      return { kind: "settled", decisionStatus: "canceled" };
    }
    if (!ctx.optionId) {
      return { kind: "settled", decisionStatus: "resolved", applyResult: null };
    }
    const applyResult = await resolveCompareDecision({
      decisionId: ctx.decision.id,
      optionId: ctx.optionId,
      threadId: ctx.run.threadId,
      meta,
    });
    if (!applyResult.ok) {
      return {
        kind: "conflict",
        status: 409,
        error: "merge_conflict",
        conflicts: applyResult.conflicts,
      };
    }
    return {
      kind: "settled",
      decisionStatus: ctx.optionId === "discard_all" ? "canceled" : "resolved",
      applyResult: applyResult as unknown as Record<string, unknown>,
    };
  },
};

export const delegationTools: readonly ToolDefinition[] = [delegateTaskTool, compareCandidatesTool];

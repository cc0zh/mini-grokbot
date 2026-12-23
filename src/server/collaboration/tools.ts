import type { DecisionCard } from "../../shared/protocol.js";
import type { ToolDefinition, ToolExecutionContext } from "../tools/types.js";
import { isCompareCandidatesMeta, resolveCompareDecision } from "./delegation.js";

export interface CollaborationToolHandlers {
  readonly onDelegateTask?: (args: {
    title: string;
    prompt: string;
    readOnly?: boolean;
    timeoutMs?: number;
    isolatedWorktree?: boolean;
  }) => Promise<{ content: string; isError: boolean }>;
  readonly onCompareCandidates?: (args: {
    title: string;
    candidates: Array<{ id: string; label: string; prompt: string }>;
    verifyCommand?: string[];
    timeoutMs?: number;
  }) => Promise<{ content: string; isError: boolean; decisionCard?: DecisionCard }>;
  readonly onDeriveCandidate?: (args: {
    snapshotRef: string;
    title: string;
    prompt?: string;
    readOnly?: boolean;
    timeoutMs?: number;
    isolatedWorktree?: boolean;
  }) => Promise<{ content: string; isError: boolean }>;
}

export type CollaborationHandlersResolver =
  | CollaborationToolHandlers
  | ((ctx: ToolExecutionContext) => CollaborationToolHandlers);

export function createCollaborationTools(
  resolveHandlers?: CollaborationHandlersResolver,
): readonly ToolDefinition[] {
  const getHandlers = (ctx: ToolExecutionContext): CollaborationToolHandlers | undefined =>
    typeof resolveHandlers === "function" ? resolveHandlers(ctx) : resolveHandlers;

  const delegateTask: ToolDefinition = {
    declaration: {
      name: "delegate_task",
      description:
        "Run a delegated subtask on a child thread (optionally inside an isolated git worktree) with inherited/tightened policy.",
      isDelegation: true,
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
      const onDelegateTask = getHandlers(ctx)?.onDelegateTask;
      if (!onDelegateTask) {
        return fail("delegate_task is not wired in this runtime context.", "tool_unavailable");
      }
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) return fail("delegate_task requires a non-empty prompt.", "invalid_args");
      const title = String(args.title ?? "Delegated subtask").trim() || "Delegated subtask";
      return await onDelegateTask({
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

  const compareCandidates: ToolDefinition = {
    declaration: {
      name: "compare_candidates",
      description:
        "Run 2 to 4 isolated git worktree candidates concurrently, optionally verify each, and pause with a universal DecisionCard.",
      mutates: true,
      isDelegation: true,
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
      const onCompareCandidates = getHandlers(ctx)?.onCompareCandidates;
      if (!onCompareCandidates) {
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
      const out = await onCompareCandidates({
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

  const deriveCandidate: ToolDefinition = {
    declaration: {
      name: "derive_candidate",
      description:
        "Fork a new child thread from a candidate snapshot ref (or candidate thread) to continue iterating on it.",
      isDelegation: true,
      parameters: {
        type: "object",
        properties: {
          snapshotRef: {
            type: "string",
            description: "Git snapshot ref or commit SHA of the candidate.",
          },
          candidateThreadId: {
            type: "string",
            description: "Optional candidate thread ID whose headRef/baseRef should be forked.",
          },
          title: { type: "string" },
          prompt: {
            type: "string",
            description: "Optional follow-up instruction to execute on the derived thread.",
          },
          readOnly: { type: "boolean" },
          timeoutMs: { type: "number" },
          isolatedWorktree: { type: "boolean" },
        },
      },
    },
    policyGate(policy, args) {
      if (policy.readOnly === true && args.readOnly !== true) {
        return {
          allowed: false,
          code: "read_only_policy",
          reason:
            'Tool "derive_candidate" must explicitly specify readOnly: true when RunPolicy.readOnly is true.',
        };
      }
      return null;
    },
    async execute(args, ctx, { fail }) {
      if ((ctx.delegationDepth ?? 0) >= 2) {
        return fail(
          "Maximum delegation depth (2) reached; do not spawn nested derived candidates.",
          "delegation_depth_exceeded",
        );
      }
      const onDeriveCandidate = getHandlers(ctx)?.onDeriveCandidate;
      if (!onDeriveCandidate) {
        return fail("derive_candidate is not wired in this runtime context.", "tool_unavailable");
      }
      let snapshotRef = typeof args.snapshotRef === "string" ? args.snapshotRef.trim() : "";
      let defaultTitle = "Derived Candidate";
      if (
        !snapshotRef &&
        typeof args.candidateThreadId === "string" &&
        args.candidateThreadId.trim()
      ) {
        const candThread = ctx.db.getThread(args.candidateThreadId.trim());
        if (!candThread) {
          return fail(`Candidate thread not found: ${args.candidateThreadId}`, "invalid_args");
        }
        snapshotRef = (candThread.headRef ?? candThread.baseRef ?? "").trim();
        defaultTitle = `Derived: ${candThread.title}`;
      }
      if (!snapshotRef) {
        return fail(
          "derive_candidate requires a non-empty snapshotRef or a candidateThreadId with a snapshot ref.",
          "invalid_args",
        );
      }
      const title = (typeof args.title === "string" ? args.title.trim() : "") || defaultTitle;
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : undefined;
      return await onDeriveCandidate({
        snapshotRef,
        title,
        ...(prompt ? { prompt } : {}),
        ...(typeof args.readOnly === "boolean" ? { readOnly: args.readOnly } : {}),
        ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
        ...(typeof args.isolatedWorktree === "boolean"
          ? { isolatedWorktree: args.isolatedWorktree }
          : {}),
      });
    },
  };

  return [delegateTask, compareCandidates, deriveCandidate];
}

const defaultCollaborationTools = createCollaborationTools();
export const delegateTaskTool: ToolDefinition = defaultCollaborationTools[0]!;
export const compareCandidatesTool: ToolDefinition = defaultCollaborationTools[1]!;
export const deriveCandidateTool: ToolDefinition = defaultCollaborationTools[2]!;
export const collaborationTools: readonly ToolDefinition[] = defaultCollaborationTools;
export const delegationTools: readonly ToolDefinition[] = collaborationTools;

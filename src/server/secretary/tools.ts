import { randomUUID } from "node:crypto";
import type {
  DecisionCard,
  DecisionResolution,
  Run,
  RunPolicy,
  SseEvent,
  Thread,
} from "../../shared/protocol.js";
import { intersectRunPolicy } from "../core/policy.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "../core/session.js";
import type {
  DecisionResolveContext,
  DecisionResolveOutcome,
  KernelToolContext,
  KernelToolDefinition,
  ToolCallResult,
} from "../core/tools.js";
import type { KernelDb } from "../db.js";
import { type Clock, systemClock } from "../infra/timers.js";

export interface SecretaryEngineAdapter {
  runTurn(req: CoreRunTurnRequest): Promise<CoreRunTurnResult>;
  executeApprovedTool?(params: {
    readonly threadId: string;
    readonly runId: string;
    readonly workspacePath: string;
    readonly policy: RunPolicy;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly signal?: AbortSignal;
  }): Promise<ToolCallResult>;
}

export interface SecretaryToolsDeps {
  readonly db: KernelDb;
  readonly getEngine: () => SecretaryEngineAdapter;
  readonly resolveDecision: (ctx: DecisionResolveContext) => Promise<DecisionResolveOutcome>;
  readonly defaultWorkspacePath: string;
  readonly clock?: Clock;
  readonly canContinueTurn?: boolean;
  readonly emit?: (event: SseEvent) => void;
}

function resolveThreadWorkspacePath(
  db: KernelDb,
  thread: Thread,
  defaultWorkspacePath: string,
): string {
  const topic = thread.topicId ? db.getTopic(thread.topicId) : null;
  return thread.worktreePath ?? topic?.workspacePath ?? defaultWorkspacePath;
}

export function createSecretaryTools<TContext extends KernelToolContext = KernelToolContext>(
  deps: SecretaryToolsDeps,
): readonly KernelToolDefinition<TContext>[] {
  const clock = deps.clock ?? systemClock;

  const listProjectsTool: KernelToolDefinition<TContext> = {
    declaration: {
      name: "list_projects",
      description:
        "List all project topics, their threads, active run states, and pending decision counts.",
      orchestratorOnly: true,
      mutates: false,
      parameters: {
        type: "object",
        properties: {},
      },
    },
    async execute(_args, ctx) {
      const now = clock.nowMs();
      const topics = ctx.db.listTopics();
      const pendingAll = ctx.db.listPendingDecisions(now);
      const projects = topics.map((topic) => {
        const threads = ctx.db.listThreads({ topicId: topic.id });
        const threadIds = new Set(threads.map((th) => th.id));
        const threadSummaries = threads.map((th) => {
          const activeRun = ctx.db.getActiveRunForThread(th.id);
          return {
            id: th.id,
            title: th.title,
            parentThreadId: th.parentThreadId,
            activeRunId: activeRun?.id ?? null,
            activeRunStatus: activeRun?.status ?? null,
          };
        });
        const activeRunCount = threadSummaries.filter((t) => t.activeRunId !== null).length;
        const pendingDecisionCount = pendingAll.filter(
          (d) => d.topicId === topic.id || (d.threadId !== null && threadIds.has(d.threadId)),
        ).length;
        return {
          topicId: topic.id,
          title: topic.title,
          workspacePath: topic.workspacePath,
          defaultPolicy: topic.defaultPolicy ?? {},
          threadCount: threads.length,
          threads: threadSummaries,
          activeRunCount,
          pendingDecisionCount,
        };
      });

      return {
        content: JSON.stringify({
          projects,
          totalProjects: projects.length,
          totalPendingDecisions: pendingAll.length,
        }),
        isError: false,
      };
    },
  };

  const dispatchToProjectTool: KernelToolDefinition<TContext> = {
    declaration: {
      name: "dispatch_to_project",
      description:
        "Dispatch a task to a target project topic by creating or reusing a project thread with monotonically intersected policy (orchestrator stripped).",
      orchestratorOnly: true,
      isDelegation: true,
      mutates: false,
      parameters: {
        type: "object",
        properties: {
          topicId: { type: "string", description: "Target project topic ID." },
          prompt: { type: "string", description: "Task instructions for the project thread." },
          threadId: {
            type: "string",
            description: "Optional existing thread ID under the target topic to reuse.",
          },
          title: { type: "string", description: "Optional title when creating a new thread." },
          readOnly: { type: "boolean" },
          network: { type: "boolean" },
          allowDelegation: { type: "boolean" },
          timeoutMs: { type: "number" },
          maxTurns: { type: "number" },
          writableGlobs: { type: "array", items: { type: "string" } },
        },
        required: ["topicId", "prompt"],
      },
    },
    async execute(args, ctx, { fail }) {
      const topicId = String(args.topicId ?? "").trim();
      const prompt = String(args.prompt ?? "").trim();
      if (!topicId) return fail("dispatch_to_project requires topicId.", "invalid_args");
      if (!prompt) return fail("dispatch_to_project requires a non-empty prompt.", "invalid_args");

      const topic = ctx.db.getTopic(topicId);
      if (!topic) {
        return fail(`Project topic not found: ${topicId}`, "topic_not_found");
      }

      const requestedPolicy: RunPolicy = {
        ...(typeof args.readOnly === "boolean" ? { readOnly: args.readOnly } : {}),
        ...(typeof args.network === "boolean" ? { network: args.network } : {}),
        ...(typeof args.allowDelegation === "boolean"
          ? { allowDelegation: args.allowDelegation }
          : {}),
        ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
        ...(typeof args.maxTurns === "number" ? { maxTurns: args.maxTurns } : {}),
        ...(Array.isArray(args.writableGlobs)
          ? { writableGlobs: args.writableGlobs.map(String) }
          : {}),
      };

      // Chain B (cross-project dispatch): evaluate target policy from targetTopic.defaultPolicy
      // (and existing thread policy if reused) ∩ explicit requestedPolicy, stripping orchestrator.
      // Never propagate the secretary's own local readOnly restriction into target project threads.
      const topicBase = intersectRunPolicy(topic.defaultPolicy ?? {}, requestedPolicy, {
        stripOrchestrator: true,
      });
      let childPolicy: RunPolicy = {
        ...topicBase,
        orchestrator: false,
      };

      let targetThread: Thread;
      const requestedThreadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      if (requestedThreadId) {
        const existing = ctx.db.getThread(requestedThreadId);
        if (!existing) {
          return fail(`Target thread not found: ${requestedThreadId}`, "thread_not_found");
        }
        if (existing.topicId !== topic.id) {
          return fail(
            `Thread ${requestedThreadId} does not belong to topic ${topic.id}.`,
            "thread_topic_mismatch",
          );
        }
        const threadBase = intersectRunPolicy(topic.defaultPolicy ?? {}, existing.defaultPolicy, {
          stripOrchestrator: true,
        });
        childPolicy = {
          ...intersectRunPolicy(threadBase, requestedPolicy, {
            stripOrchestrator: true,
          }),
          orchestrator: false,
        };
        targetThread = existing;
      } else {
        const now = clock.nowMs();
        const title =
          (typeof args.title === "string" ? args.title.trim() : "") || `Dispatched: ${topic.title}`;
        targetThread = ctx.db.upsertThread({
          id: `th_sec_${randomUUID().slice(0, 8)}`,
          topicId: topic.id,
          parentThreadId: ctx.threadId,
          title,
          defaultPolicy: childPolicy,
          createdAt: now,
          updatedAt: now,
        });
        deps.emit?.({ type: "thread.upsert", thread: targetThread });
      }

      const workspacePath = targetThread.worktreePath ?? topic.workspacePath;
      const res = await deps.getEngine().runTurn({
        threadId: targetThread.id,
        workspacePath,
        inputText: prompt,
        policy: childPolicy,
        signal: ctx.signal,
      });

      return {
        content: JSON.stringify({
          topicId: topic.id,
          threadId: targetThread.id,
          runId: res.run.id,
          status: res.run.status,
          effectivePolicy: res.run.policy,
          replyText: res.replyText,
          changedFiles: res.changedFiles,
          decisionId: res.decisionCard?.id ?? null,
        }),
        isError: res.run.status === "failed",
      };
    },
  };

  const listInboxDecisionsTool: KernelToolDefinition<TContext> = {
    declaration: {
      name: "list_inbox_decisions",
      description: "List all pending decisions across all project topics and threads.",
      orchestratorOnly: true,
      mutates: false,
      parameters: {
        type: "object",
        properties: {
          topicId: { type: "string", description: "Optional filter by topic ID." },
          threadId: { type: "string", description: "Optional filter by thread ID." },
        },
      },
    },
    async execute(args, ctx) {
      const now = clock.nowMs();
      const filterTopicId = typeof args.topicId === "string" ? args.topicId.trim() : "";
      const filterThreadId = typeof args.threadId === "string" ? args.threadId.trim() : "";
      let decisions = ctx.db.listPendingDecisions(now);
      if (filterTopicId) {
        decisions = decisions.filter((d) => d.topicId === filterTopicId);
      }
      if (filterThreadId) {
        decisions = decisions.filter((d) => d.threadId === filterThreadId);
      }
      return {
        content: JSON.stringify({
          decisions: decisions.map((d) => ({
            id: d.id,
            title: d.title,
            status: d.status,
            topicId: d.topicId,
            threadId: d.threadId,
            runId: d.runId,
            owner: d.owner,
            options: d.options,
            allowFreeText: d.allowFreeText ?? true,
            expiresAt: d.expiresAt,
            createdAt: d.createdAt,
          })),
          count: decisions.length,
        }),
        isError: false,
      };
    },
  };

  const answerDecisionOnBehalfTool: KernelToolDefinition<TContext> = {
    declaration: {
      name: "answer_decision_on_behalf",
      description:
        "Resolve a pending decision on a child/project thread on the user's behalf via the universal decision resolver, recording answeredBy: 'secretary'.",
      orchestratorOnly: true,
      isDelegation: true,
      mutates: false,
      parameters: {
        type: "object",
        properties: {
          decisionId: { type: "string", description: "Pending decision ID to resolve." },
          optionId: { type: "string", description: "Selected option ID." },
          text: { type: "string", description: "Optional free-text explanation or answer." },
        },
        required: ["decisionId"],
      },
    },
    async execute(args, ctx, { fail }) {
      if (ctx.policy.allowDelegation === false) {
        return fail(
          'Tool "answer_decision_on_behalf" is blocked because RunPolicy.allowDelegation is false.',
          "delegation_denied_by_policy",
        );
      }
      const decisionId = String(args.decisionId ?? "").trim();
      const optionId =
        typeof args.optionId === "string" && args.optionId.trim()
          ? args.optionId.trim()
          : undefined;
      const text = typeof args.text === "string" && args.text.trim() ? args.text.trim() : undefined;
      if (!decisionId) {
        return fail("answer_decision_on_behalf requires decisionId.", "invalid_args");
      }
      if (!optionId && !text) {
        return fail("answer_decision_on_behalf requires optionId or text.", "invalid_args");
      }

      const now = clock.nowMs();
      const record = ctx.db.getDecision(decisionId);
      if (!record) {
        return fail(`Decision not found: ${decisionId}`, "decision_not_found");
      }
      if (record.threadId === ctx.threadId || record.runId === ctx.runId) {
        return fail(
          "Secretary cannot answer a decision belonging to its own active thread or run.",
          "self_answer_forbidden",
        );
      }
      if (record.status === "pending" && record.expiresAt !== null && record.expiresAt <= now) {
        const expired = ctx.db.upsertDecision({
          ...record,
          status: "expired",
          updatedAt: now,
        });
        deps.emit?.({ type: "decision.upsert", decision: expired });
        return fail(`Decision ${decisionId} has expired.`, "decision_expired");
      }
      if (record.status !== "pending") {
        return fail(
          `Decision ${decisionId} is already ${record.status}.`,
          "decision_already_resolved",
        );
      }

      const run: Run | null = record.runId ? ctx.db.getRun(record.runId) : null;
      if (run && run.status !== "waiting_decision") {
        return fail(
          `Run ${run.id} is no longer waiting for a decision.`,
          "decision_already_resolved",
        );
      }

      const targetThreadId = run?.threadId ?? record.threadId;
      const targetThread = targetThreadId ? ctx.db.getThread(targetThreadId) : null;
      const engine = deps.getEngine();
      const executeApprovedToolFn = engine.executeApprovedTool;
      const executeApprovedTool =
        run && targetThread && executeApprovedToolFn
          ? (toolParams: { toolName: string; args: Record<string, unknown> }) =>
              executeApprovedToolFn.call(engine, {
                threadId: run.threadId,
                runId: run.id,
                workspacePath: resolveThreadWorkspacePath(
                  ctx.db,
                  targetThread,
                  deps.defaultWorkspacePath,
                ),
                policy: run.policy,
                toolName: toolParams.toolName,
                args: toolParams.args,
                signal: ctx.signal,
              })
          : undefined;

      const card: DecisionCard = run?.decision ?? {
        id: record.id,
        title: record.title,
        blocks: record.blocks,
        options: record.options,
        ...(record.allowFreeText !== undefined ? { allowFreeText: record.allowFreeText } : {}),
        status: record.status,
        ...(record.resolution ? { resolution: record.resolution } : {}),
        ...(record.meta ? { meta: record.meta } : {}),
      };

      const outcome = await deps.resolveDecision({
        run,
        decisionRecord: record,
        decision: card,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(text !== undefined ? { text } : {}),
        answeredBy: "secretary",
        now,
        ...(executeApprovedTool ? { executeApprovedTool } : {}),
      });

      if (outcome.kind === "conflict") {
        return fail(
          `Decision resolution conflict (${outcome.error}): ${outcome.conflicts.join("; ")}`,
          outcome.error,
        );
      }

      const resolution: DecisionResolution = {
        ...(optionId ? { optionId } : {}),
        ...(text ? { text } : {}),
        answeredBy: "secretary",
        resolvedAt: now,
      };
      const updatedMeta: Record<string, unknown> = {
        ...(record.meta ?? {}),
        answeredBy: "secretary",
      };
      const updatedDecision = ctx.db.upsertDecision({
        ...record,
        status: outcome.decisionStatus,
        resolution,
        meta: updatedMeta,
        updatedAt: now,
      });
      deps.emit?.({ type: "decision.upsert", decision: updatedDecision });

      if (run) {
        const updatedRun = ctx.db.updateRun(run.id, {
          status: "completed",
          decisionId: updatedDecision.id,
          finishedAt: now,
        });
        if (updatedRun) deps.emit?.({ type: "run.upsert", run: updatedRun });
      }

      let continuedRunId: string | null = null;
      let continuedReplyText: string | null = null;
      if (
        outcome.kind === "continue_turn" &&
        run &&
        targetThread &&
        deps.canContinueTurn !== false
      ) {
        const contRes = await engine.runTurn({
          threadId: run.threadId,
          workspacePath: resolveThreadWorkspacePath(
            ctx.db,
            targetThread,
            deps.defaultWorkspacePath,
          ),
          inputText: outcome.inputText,
          policy: run.policy,
          signal: ctx.signal,
          takeCheckpoint: true,
        });
        continuedRunId = contRes.run.id;
        continuedReplyText = contRes.replyText;
      }

      return {
        content: JSON.stringify({
          ok: true,
          decisionId: updatedDecision.id,
          status: updatedDecision.status,
          answeredBy: "secretary",
          resolution,
          applyResult: outcome.applyResult ?? null,
          continuedRunId,
          replyText: continuedReplyText,
        }),
        isError: false,
      };
    },
  };

  return [
    listProjectsTool,
    dispatchToProjectTool,
    listInboxDecisionsTool,
    answerDecisionOnBehalfTool,
  ];
}

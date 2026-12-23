import { randomUUID } from "node:crypto";
import type { DecisionOption } from "../../shared/decisions.js";
import type { SseEvent, Thread } from "../../shared/protocol.js";
import type {
  WorkflowRun,
  WorkflowStep,
  WorkflowStepState,
  WorkflowTemplate,
} from "../../shared/workflow.js";
import { type ExecutionTarget, executeTurn } from "../core/execution.js";
import { ExecutionScopes } from "../core/execution-scopes.js";
import type { JobHandler } from "../core/jobs.js";
import type { DecisionContinuationHandler, DecisionResolver } from "../core/module.js";
import { intersectRunPolicy } from "../core/policy.js";
import type { CoreRunTurnResult } from "../core/session.js";
import { formatDecisionAnswerText } from "../core/tools.js";
import { createSpanId, createTraceId } from "../core/trace.js";
import { type Clock, systemClock } from "../infra/timers.js";
import type { WorkflowData, WorkflowStore } from "./store.js";
import { type Advance, reduceWorkflow, retryTarget } from "./transitions.js";
import {
  createVerifyCommandRunner,
  DEFAULT_WORKFLOW_VERIFIER,
  getWorkflowVerifier,
  type VerifyCommandRunner,
  type WorkflowVerifierFn,
} from "./verify-runner.js";

export const ADVANCE_COMMAND = "workflow.advance";
const DEFAULT_MAX_RETRIES = 2;
const MAX_TOTAL_STEP_TRANSITIONS = 64;

export type WorkflowTurnExecutor = ExecutionTarget;

export interface WorkflowEngineConfig {
  readonly db: WorkflowData;
  readonly store?: WorkflowStore;

  readonly executor?: WorkflowTurnExecutor;
  readonly getExecutor?: () => WorkflowTurnExecutor;
  readonly clock?: Clock;
  readonly onEvent?: (event: SseEvent) => void;
  readonly trackInFlight?: <T>(promise: Promise<T>) => Promise<T>;
  readonly verifyRunner?: VerifyCommandRunner;
  readonly verifiers?: Readonly<Record<string, WorkflowVerifierFn>>;
}

export interface StartWorkflowRunParams {
  readonly topicId: string;
  readonly template: WorkflowTemplate;
  readonly threadId?: string | null;
  readonly input?: string;
}

export interface WorkflowRecoveryReport {
  readonly interruptedRunIds: readonly string[];
  readonly canceledWaitingRunIds: readonly string[];
  readonly preservedWaitingRunIds: readonly string[];
}

function isRejectionOption(
  optionId: string | undefined,
  options: readonly DecisionOption[],
): boolean {
  if (!optionId) return false;
  const normalized = optionId.trim().toLowerCase();
  if (normalized === "reject" || normalized === "cancel" || normalized === "deny") {
    return true;
  }
  const matched = options.find((opt) => opt.id === optionId);
  return matched?.tone === "danger";
}

function buildDecisionGateMarkdown(run: WorkflowRun, step: WorkflowStep): string {
  const parts: string[] = [
    `Workflow **${run.templateName}** paused at human confirmation gate **${step.title}** (\`${step.id}\`).`,
  ];
  if (step.prompt?.trim()) {
    parts.push(step.prompt.trim());
  }
  const completedSteps = run.steps.filter((s) => s.status === "passed");
  if (completedSteps.length > 0) {
    const summaryLines = completedSteps.map((s) => {
      const label = s.title ?? s.stepId;
      const snippet = s.outputSummary?.trim() ? `: ${s.outputSummary.trim().slice(0, 240)}` : "";
      return `- **${label}** (${s.attempts} attempt${s.attempts === 1 ? "" : "s"})${snippet}`;
    });
    parts.push(`Completed steps:\n${summaryLines.join("\n")}`);
  }
  return parts.join("\n\n");
}

function buildAgentInput(step: WorkflowStep, feedbackContext: string | null): string {
  const basePrompt = (step.prompt ?? "").trim();
  if (!feedbackContext?.trim()) return basePrompt;
  if (!basePrompt) return feedbackContext.trim();
  return `${basePrompt}\n\n---\nContext / Feedback:\n${feedbackContext.trim()}`;
}

/**
 * Executes declarative YAML workflows by composing ONLY the minimal execution kernel
 * (Topics, Threads, CoreSessionEngine.runTurn, RunPolicy intersection, and DecisionRecord).
 */
export class WorkflowEngine {
  readonly store: WorkflowStore;
  private readonly db: WorkflowData;
  private readonly resolveExecutor: () => WorkflowTurnExecutor;
  private readonly clock: Clock;
  private readonly onEvent?: (event: SseEvent) => void;

  private readonly verifyRunner: VerifyCommandRunner;
  private readonly customVerifiers: Readonly<Record<string, WorkflowVerifierFn>>;
  private readonly scopes: ExecutionScopes;

  constructor(config: WorkflowEngineConfig) {
    this.db = config.db;
    this.store = config.store ?? this.db.store;
    this.clock = config.clock ?? systemClock;
    if (config.onEvent) this.onEvent = config.onEvent;
    this.scopes = new ExecutionScopes(config.trackInFlight);
    this.verifyRunner = config.verifyRunner ?? createVerifyCommandRunner(this.clock);
    this.customVerifiers = config.verifiers ?? {};
    if (config.getExecutor) {
      this.resolveExecutor = config.getExecutor;
    } else if (config.executor) {
      const exec = config.executor;
      this.resolveExecutor = () => exec;
    } else {
      this.resolveExecutor = () => {
        throw new Error("WorkflowEngine requires an executor or getExecutor");
      };
    }
  }

  /**
   * Starts a new workflow run and executes steps until completion, failure, cancellation,
   * or a human confirmation `decision` gate.
   */
  async startRun(params: StartWorkflowRunParams): Promise<WorkflowRun> {
    const topic = this.db.getTopic(params.topicId);
    if (!topic) {
      throw new Error(`Topic not found: ${params.topicId}`);
    }
    if (params.threadId != null && this.db.getThread(params.threadId)?.topicId !== params.topicId)
      throw Error("Workflow thread does not belong to this project");
    if (params.template.steps.length === 0) {
      throw new Error(`Workflow template "${params.template.name}" has no steps`);
    }

    const now = this.clock.nowMs();
    const initialSteps: WorkflowStepState[] = params.template.steps.map((step) => ({
      stepId: step.id,
      title: step.title,
      kind: step.kind,
      status: "pending",
      attempts: 0,
      threadId: null,
      runId: null,
      decisionId: null,
      lastError: null,
      outputSummary: null,
      startedAt: null,
      finishedAt: null,
    }));

    const run: WorkflowRun = {
      id: `wf_${randomUUID().slice(0, 8)}`,
      topicId: topic.id,
      threadId: params.threadId ?? null,
      traceId: createTraceId(),
      templateName: params.template.name,
      template: params.template,
      status: "pending",
      currentStepId: params.template.steps[0]?.id ?? null,
      decisionId: null,
      steps: initialSteps,
      error: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    const advance = { startIndex: 0, feedbackContext: params.input?.trim() || null };
    this.store.upsertRun(run, advance);
    return this.advanceRun(run.id, advance);
  }

  /**
   * Cancels an active or paused workflow run, aborting any in-flight step and canceling
   * any pending decision gate.
   */
  cancelRun(workflowRunId: string): WorkflowRun | null {
    return this.db.transaction(() => {
      const existing = this.store.getRun(workflowRunId);
      if (!existing) return null;
      this.db.afterCommit(() => this.scopes.cancel(workflowRunId, "workflow_canceled"));

      if (
        existing.status === "completed" ||
        existing.status === "failed" ||
        existing.status === "canceled"
      ) {
        return existing;
      }

      const now = this.clock.nowMs();
      if (existing.decisionId) {
        this.db.cancelDecision(existing.decisionId, "workflow_canceled", now);
      }

      return this.store.upsertRun(
        reduceWorkflow(existing, { kind: "stop", status: "canceled" }, now).run,
      );
    });
  }

  /**
   * Finds an active workflow run currently paused waiting on `decisionId`
   * (either a `decision` gate step or an `agent` step that raised a run-bound decision).
   */
  findRunWaitingForDecision(decisionId: string): WorkflowRun | null {
    const waiting = this.store.listRuns({ status: "waiting_decision" });
    return waiting.find((r) => r.decisionId === decisionId) ?? null;
  }

  /**
   * Startup crash recovery for persisted workflow runs:
   * - Flips `running` / `pending` runs (and active steps) to `failed` (`interrupted_by_restart`).
   * - Reconciles `waiting_decision` runs against their decision record (cancels if missing/expired/canceled;
   *   preserves if the decision is still `pending`).
   */
  recoverOrphanRuns(
    nowMs?: number,
    queued: ReadonlySet<string> = new Set(),
  ): WorkflowRecoveryReport {
    const now = nowMs ?? this.clock.nowMs();
    this.db.recoverStandalone(now);

    const interruptedRunIds: string[] = [];
    const canceledWaitingRunIds: string[] = [];
    const preservedWaitingRunIds: string[] = [];

    const activeRuns = [
      ...this.store.listRuns({ status: "running" }),
      ...this.store.listRuns({ status: "pending" }),
    ];
    for (const run of activeRuns) {
      if (queued.has(run.id)) continue;
      const checkpoint = this.store.pendingAdvance(run.id);
      if (checkpoint) {
        void this.advanceRun(run.id, checkpoint).catch((err) => {
          const latest = this.store.getRun(run.id);
          if (latest)
            this.store.upsertRun(
              reduceWorkflow(
                latest,
                { kind: "stop", status: "failed", reason: String(err) },
                this.clock.nowMs(),
              ).run,
            );
        });
        continue;
      }
      this.db.transaction(() => {
        if (run.decisionId) this.db.cancelDecision(run.decisionId, "interrupted_by_restart", now);
        this.store.upsertRun(
          reduceWorkflow(
            run,
            { kind: "stop", status: "failed", reason: "interrupted_by_restart" },
            now,
          ).run,
        );
      });
      interruptedRunIds.push(run.id);
    }

    const waitingRuns = this.store.listRuns({ status: "waiting_decision" });
    for (const run of waitingRuns) {
      const decision = run.decisionId ? this.db.getDecision(run.decisionId) : null;
      if (!decision || decision.status === "expired" || decision.status === "canceled") {
        const errorCode = decision?.status === "expired" ? "decision_expired" : "decision_canceled";
        this.store.upsertRun(
          reduceWorkflow(run, { kind: "stop", status: "canceled", reason: errorCode }, now).run,
        );
        canceledWaitingRunIds.push(run.id);
      } else {
        preservedWaitingRunIds.push(run.id);
      }
    }

    return {
      interruptedRunIds,
      canceledWaitingRunIds,
      preservedWaitingRunIds,
    };
  }

  /**
   * Aborts all currently executing workflow runs cleanly (called on module shutdown).
   */
  close(): void {
    this.scopes.close();
  }

  /**
   * Returns a kernel `DecisionResolver` that validates `meta.kind === "workflow_gate"`
   * decisions and computes the transition intent without mutating workflow state or running
   * post-gate steps prior to SQLite decision commit. State persistence and continuation
   * execute via `createDecisionContinuationHandler()` inside `DecisionService`.
   */
  createDecisionResolver(): DecisionResolver {
    return {
      canResolve: (meta) =>
        meta?.kind === "workflow_gate" &&
        typeof meta.workflowRunId === "string" &&
        typeof meta.stepId === "string",

      resolve: async (ctx) => {
        const workflowRunId = String(ctx.decision.meta?.workflowRunId ?? "");
        const stepId = String(ctx.decision.meta?.stepId ?? "");
        const run = this.store.getRun(workflowRunId);
        if (!run) {
          return {
            kind: "settled",
            decisionStatus: "canceled",
            applyResult: { workflowRunId, stepId, action: "not_found", status: "not_found" },
          };
        }

        const stepIdx = run.template.steps.findIndex((s) => s.id === stepId);
        const step = stepIdx >= 0 ? run.template.steps[stepIdx] : undefined;
        const stepState = stepIdx >= 0 ? run.steps[stepIdx] : undefined;
        if (!step || !stepState) {
          return {
            kind: "settled",
            decisionStatus: "canceled",
            applyResult: { workflowRunId, stepId, action: "invalid_step", status: "invalid_step" },
          };
        }

        const answerText = formatDecisionAnswerText(ctx.decision, ctx.optionId, ctx.text);
        const rejected = isRejectionOption(ctx.optionId, ctx.decision.options);

        if (rejected) {
          const targetIdx = retryTarget(run, step, stepState);
          const canRetry = targetIdx >= 0;

          if (canRetry && step.onFail) {
            return {
              kind: "settled",
              decisionStatus: "resolved",
              applyResult: {
                workflowRunId,
                stepId,
                action: "retry",
                routedTo: step.onFail.goto,
                targetIdx,
                answerText,
                feedbackContext: `Decision gate "${step.title}" rejected (${answerText}). Please revise and retry.`,
              },
            };
          }

          return {
            kind: "settled",
            decisionStatus: "canceled",
            applyResult: {
              workflowRunId,
              stepId,
              action: "cancel",
              answerText,
            },
          };
        }

        return {
          kind: "settled",
          decisionStatus: "resolved",
          applyResult: {
            workflowRunId,
            stepId,
            action: "approve",
            nextIndex: stepIdx + 1,
            answerText,
            feedbackContext: ctx.text?.trim() ? `Reviewer/Approver note: ${ctx.text.trim()}` : null,
          },
        };
      },
    };
  }

  createDecisionContinuationHandler(): DecisionContinuationHandler {
    return {
      claim: ({ decision, outcome, now }) => {
        if (outcome.kind === "conflict") return null;
        const meta = decision.meta;
        const gate = meta?.kind === "workflow_gate";
        const waiting =
          gate && typeof meta.workflowRunId === "string"
            ? this.store.getRun(meta.workflowRunId)
            : this.findRunWaitingForDecision(decision.id);
        if (!waiting || waiting.decisionId !== decision.id || waiting.status !== "waiting_decision")
          return null;
        const stepId = waiting.currentStepId;
        const state = waiting.steps.find((s) => s.stepId === stepId);
        if (
          !state ||
          waiting.template.steps.find((step) => step.id === stepId)?.kind !==
            (gate ? "decision" : "agent")
        )
          return null;
        const apply = outcome.applyResult ?? {};
        const action = gate
          ? apply.action
          : outcome.decisionStatus === "canceled"
            ? "cancel"
            : outcome.kind === "continue_turn"
              ? "continue"
              : "approve";
        if (
          action !== "approve" &&
          action !== "continue" &&
          action !== "cancel" &&
          action !== "retry"
        )
          return null;
        const feedback =
          outcome.kind === "continue_turn"
            ? outcome.inputText.trim() || "Decision resolved. Continue completing this step."
            : typeof apply.feedbackContext === "string"
              ? apply.feedbackContext
              : null;
        const workflowRunId = waiting.id;
        let prepared: ReturnType<typeof reduceWorkflow>;
        return {
          claimed: true,
          prepareInTx: () => {
            const current = this.store.getRun(workflowRunId);
            if (!current || current.decisionId !== decision.id)
              throw Error("Stale workflow decision");
            prepared = reduceWorkflow(
              current,
              {
                kind: "answer",
                decisionId: decision.id,
                action,
                feedback,
                answer: typeof apply.answerText === "string" ? apply.answerText : "",
              },
              now,
            );
            this.store.upsertRun(prepared.run);
            if (action !== "continue")
              this.db.trace.record({
                traceId: this.resolveRunTraceId(prepared.run),
                parentSpanId: typeof meta?.parentSpanId === "string" ? meta.parentSpanId : null,
                threadId: current.threadId,
                runId: decision.runId,
                decisionId: decision.id,
                jobId: current.id,
                eventType: action === "approve" ? "step.completed" : "step.failed",
                status:
                  action === "approve" ? "completed" : action === "retry" ? "failed" : "canceled",
                durationMs: Math.max(0, now - (state.startedAt ?? now)),
                createdAt: now,
                ...(action === "cancel"
                  ? { errorCode: gate ? "rejected" : "canceled" }
                  : action === "retry"
                    ? { errorCode: "retry_requested" }
                    : {}),
                summary: { stepId, kind: state.kind, action },
              });
          },
          command: () =>
            prepared.advance
              ? {
                  kind: ADVANCE_COMMAND,
                  payload: {
                    workflowRunId,
                    ...prepared.advance,
                    expectedStep: prepared.run.currentStepId,
                    expectedAt: now,
                    routedTo: apply.routedTo,
                  },
                }
              : null,
          afterCommit: () => ({
            workflowRunId,
            status: prepared.run.status,
            workflowRun: prepared.run,
          }),
        };
      },
    };
  }

  readonly resumeCommand: JobHandler = async ({ job, signal, approvedInput }) => {
    const { workflowRunId, startIndex, feedbackContext, routedTo, expectedStep, expectedAt } =
      job.payload;
    if (
      typeof workflowRunId !== "string" ||
      typeof startIndex !== "number" ||
      !Number.isSafeInteger(startIndex) ||
      startIndex < 0
    )
      throw Error("Invalid advance command");
    const run = this.store.getRun(workflowRunId);
    if (
      !run ||
      run.status !== "running" ||
      run.currentStepId !== expectedStep ||
      run.updatedAt !== expectedAt ||
      startIndex > run.steps.length
    )
      return { status: "canceled", error: "stale_advance" };
    const cancel = () => this.cancelRun(workflowRunId);
    if (signal.aborted) {
      cancel();
      return { status: "canceled" };
    }
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await this.advanceRun(workflowRunId, {
        startIndex,
        feedbackContext:
          (await approvedInput?.()) ??
          (typeof feedbackContext === "string" ? feedbackContext : null),
      });
      return {
        status: "completed",
        outcome: {
          workflowRunId,
          status: result.status,
          workflowRun: result,
          ...(typeof routedTo === "string" ? { routedTo } : {}),
        },
      };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
  private resolveRunTraceId(run: WorkflowRun): string {
    if (run.traceId) return run.traceId;
    const generated = createTraceId();
    run.traceId = generated;
    return generated;
  }

  private ensureWorkflowThread(run: WorkflowRun, step: WorkflowStep): Thread {
    const topic = this.db.getTopic(run.topicId);
    if (!topic) {
      throw new Error(`Topic not found: ${run.topicId}`);
    }
    if (run.threadId) {
      const existing = this.db.getThread(run.threadId);
      if (existing && existing.topicId !== run.topicId)
        throw Error("Workflow thread does not belong to this project");
      if (existing) return existing;
    }
    const now = this.clock.nowMs();
    const initialPolicy = intersectRunPolicy(topic.defaultPolicy ?? {}, step.policy, {
      stripOrchestrator: true,
    });
    const thread: Thread = {
      id: `wf_th_${randomUUID().slice(0, 8)}`,
      topicId: topic.id,
      parentThreadId: null,
      title: `Workflow: ${run.templateName}`,
      defaultPolicy: initialPolicy,
      worktreePath: null,
      baseRef: null,
      headRef: null,
      compactedSummary: null,
      compactedBeforeId: null,
      todos: [],
      createdAt: now,
      updatedAt: now,
    };
    this.db.upsertThread(thread);
    this.onEvent?.({ type: "thread.upsert", thread });
    run.threadId = thread.id;
    return thread;
  }

  private async advanceRun(workflowRunId: string, opts: Advance): Promise<WorkflowRun> {
    return this.scopes.run(workflowRunId, async (signal) => {
      const loaded = this.store.getRun(workflowRunId);
      if (!loaded) {
        throw new Error(`Workflow run not found: ${workflowRunId}`);
      }
      if (
        loaded.status === "completed" ||
        loaded.status === "failed" ||
        loaded.status === "canceled"
      ) {
        return loaded;
      }

      const run: WorkflowRun = {
        ...loaded,
        steps: loaded.steps.map((s) => ({ ...s })),
      };
      const traceId = this.resolveRunTraceId(run);
      const topic = this.db.getTopic(run.topicId);
      if (!topic) {
        const now = this.clock.nowMs();
        run.status = "failed";
        run.error = `Topic not found: ${run.topicId}`;
        run.updatedAt = now;
        run.finishedAt = now;
        return this.store.upsertRun(run);
      }

      let stepIndex = opts.startIndex;
      let feedbackContext = opts.feedbackContext;
      let transitions = opts.transitions ?? 0;
      while (stepIndex < run.template.steps.length) {
        transitions += 1;
        if (transitions > MAX_TOTAL_STEP_TRANSITIONS) {
          const now = this.clock.nowMs();
          run.status = "failed";
          run.error = `Workflow exceeded maximum step transitions (${MAX_TOTAL_STEP_TRANSITIONS}).`;
          run.updatedAt = now;
          run.finishedAt = now;
          return this.store.upsertRun(run);
        }

        const latestPersisted = this.store.getRun(workflowRunId);
        if (signal.aborted || latestPersisted?.status === "canceled") {
          const now = this.clock.nowMs();
          run.status = "canceled";
          run.decisionId = null;
          run.updatedAt = now;
          run.finishedAt = now;
          return this.store.upsertRun(run);
        }

        const step = run.template.steps[stepIndex];
        const stepState = run.steps[stepIndex];
        if (!step || !stepState) break;

        const startNow = this.clock.nowMs();
        const stepSpanId = createSpanId();
        stepState.status = "running";
        stepState.attempts += 1;
        stepState.startedAt = startNow;
        stepState.finishedAt = null;
        stepState.lastError = null;
        run.status = "running";
        run.currentStepId = step.id;
        run.updatedAt = startNow;
        this.store.upsertRun(run);
        this.db.trace.record({
          traceId,
          spanId: stepSpanId,
          threadId: run.threadId,
          jobId: run.id,
          eventType: "step.started",
          status: "running",
          summary: {
            stepId: step.id,
            kind: step.kind,
            attempt: stepState.attempts,
          },
          createdAt: startNow,
        });

        if (step.kind === "agent") {
          const thread = this.ensureWorkflowThread(run, step);
          const effectivePolicy = intersectRunPolicy(topic.defaultPolicy ?? {}, step.policy, {
            stripOrchestrator: true,
          });
          const inputText = buildAgentInput(step, feedbackContext);
          let turnRes: CoreRunTurnResult;
          try {
            turnRes = await executeTurn(this.resolveExecutor(), {
              threadId: thread.id,
              workspacePath: thread.worktreePath ?? topic.workspacePath,
              inputText,
              policy: effectivePolicy,
              signal: signal,
              takeCheckpoint: true,
              traceId,
              parentSpanId: stepSpanId,
            });
          } catch (err) {
            const failNow = this.clock.nowMs();
            const errMsg = err instanceof Error ? err.message : String(err);
            this.db.trace.record({
              traceId,
              spanId: stepSpanId,
              threadId: thread.id,
              jobId: run.id,
              eventType: "step.failed",
              status: "failed",
              durationMs: Math.max(0, failNow - startNow),
              errorCode: "error",
              summary: { stepId: step.id, kind: step.kind },
              createdAt: failNow,
            });
            stepState.status = "failed";
            stepState.lastError = errMsg;
            stepState.finishedAt = failNow;
            run.status = "failed";
            run.error = errMsg;
            run.updatedAt = failNow;
            run.finishedAt = failNow;
            return this.store.upsertRun(run);
          }

          const endNow = this.clock.nowMs();
          stepState.threadId = thread.id;
          stepState.runId = turnRes.run.id;
          stepState.outputSummary =
            (turnRes.outcome.replyText ?? turnRes.replyText ?? "").slice(0, 2_000) || null;

          if (signal.aborted) {
            this.db.trace.record({
              traceId,
              spanId: stepSpanId,
              threadId: thread.id,
              runId: turnRes.run.id,
              jobId: run.id,
              eventType: "step.failed",
              status: "canceled",
              durationMs: Math.max(0, endNow - startNow),
              errorCode: "canceled",
              summary: { stepId: step.id, kind: step.kind },
              createdAt: endNow,
            });
            stepState.status = "canceled";
            stepState.decisionId = null;
            stepState.finishedAt = endNow;
            run.status = "canceled";
            run.decisionId = null;
            run.updatedAt = endNow;
            run.finishedAt = endNow;
            return this.store.upsertRun(run);
          }

          const outcome = turnRes.outcome;
          switch (outcome.kind) {
            case "completed": {
              this.db.trace.record({
                traceId,
                spanId: stepSpanId,
                threadId: thread.id,
                runId: turnRes.run.id,
                jobId: run.id,
                eventType: "step.completed",
                status: "completed",
                durationMs: Math.max(0, endNow - startNow),
                summary: { stepId: step.id, kind: step.kind },
                createdAt: endNow,
              });
              stepState.status = "passed";
              stepState.decisionId = null;
              stepState.finishedAt = endNow;
              feedbackContext = null;
              run.decisionId = null;
              run.updatedAt = endNow;
              stepIndex += 1;
              this.store.upsertRun(run, { startIndex: stepIndex, feedbackContext, transitions });
              continue;
            }
            case "waiting_decision": {
              this.db.trace.record({
                traceId,
                spanId: stepSpanId,
                threadId: thread.id,
                runId: turnRes.run.id,
                decisionId: outcome.decisionId,
                jobId: run.id,
                eventType: "step.waiting_decision",
                status: "waiting_decision",
                durationMs: Math.max(0, endNow - startNow),
                summary: { stepId: step.id, kind: step.kind },
                createdAt: endNow,
              });
              stepState.status = "waiting_decision";
              stepState.decisionId = outcome.decisionId;
              run.status = "waiting_decision";
              run.decisionId = outcome.decisionId;
              run.currentStepId = step.id;
              run.updatedAt = endNow;
              return this.store.upsertRun(run);
            }
            case "canceled": {
              this.db.trace.record({
                traceId,
                spanId: stepSpanId,
                threadId: thread.id,
                runId: turnRes.run.id,
                jobId: run.id,
                eventType: "step.failed",
                status: "canceled",
                durationMs: Math.max(0, endNow - startNow),
                errorCode: "canceled",
                summary: { stepId: step.id, kind: step.kind },
                createdAt: endNow,
              });
              stepState.status = "canceled";
              stepState.decisionId = null;
              stepState.finishedAt = endNow;
              run.status = "canceled";
              run.decisionId = null;
              run.updatedAt = endNow;
              run.finishedAt = endNow;
              return this.store.upsertRun(run);
            }
            case "failed": {
              const errMsg =
                outcome.error ||
                turnRes.run.error ||
                turnRes.livenessReason ||
                `Agent step "${step.id}" failed (${outcome.failureCode})`;
              const routed = this.tryRouteOnFail(run, step, stepState, errMsg, endNow);
              this.db.trace.record({
                traceId,
                spanId: stepSpanId,
                threadId: thread.id,
                runId: turnRes.run.id,
                jobId: run.id,
                eventType: "step.failed",
                status: "failed",
                durationMs: Math.max(0, endNow - startNow),
                errorCode: outcome.failureCode,
                summary: { stepId: step.id, kind: step.kind, retrying: Boolean(routed) },
                createdAt: endNow,
              });
              if (routed) {
                stepIndex = routed.targetIdx;
                feedbackContext = routed.feedback;
                this.store.upsertRun(run, { startIndex: stepIndex, feedbackContext, transitions });
                continue;
              }
              stepState.status = "failed";
              stepState.decisionId = null;
              stepState.lastError = errMsg;
              stepState.finishedAt = endNow;
              run.status = "failed";
              run.decisionId = null;
              run.error = errMsg;
              run.updatedAt = endNow;
              run.finishedAt = endNow;
              return this.store.upsertRun(run);
            }
            default: {
              const _exhaustive: never = outcome;
              throw new Error(`Unhandled ExecutionOutcome kind: ${JSON.stringify(_exhaustive)}`);
            }
          }
        }

        if (step.kind === "verify") {
          const verifierName = step.verifier ?? DEFAULT_WORKFLOW_VERIFIER;
          const verifierFn =
            this.customVerifiers[verifierName] ?? getWorkflowVerifier(verifierName);
          const verifyRes = verifierFn
            ? await verifierFn({
                workspacePath: topic.workspacePath,
                step,
                ...(step.policy?.timeoutMs !== undefined
                  ? { timeoutMs: step.policy.timeoutMs }
                  : {}),
                signal: signal,
                runCommand: this.verifyRunner,
              })
            : {
                ok: false,
                exitCode: -1,
                stdout: "",
                stderr: `Unknown workflow verifier "${verifierName}".`,
                summary: `Unknown workflow verifier "${verifierName}".`,
                timedOut: false,
              };
          const endNow = this.clock.nowMs();
          stepState.outputSummary = verifyRes.summary;

          if (signal.aborted) {
            this.db.trace.record({
              traceId,
              spanId: stepSpanId,
              threadId: run.threadId,
              jobId: run.id,
              eventType: "step.failed",
              status: "canceled",
              durationMs: Math.max(0, endNow - startNow),
              errorCode: "canceled",
              summary: { stepId: step.id, kind: step.kind },
              createdAt: endNow,
            });
            stepState.status = "canceled";
            stepState.finishedAt = endNow;
            run.status = "canceled";
            run.updatedAt = endNow;
            run.finishedAt = endNow;
            return this.store.upsertRun(run);
          }

          if (verifyRes.ok) {
            this.db.trace.record({
              traceId,
              spanId: stepSpanId,
              threadId: run.threadId,
              jobId: run.id,
              eventType: "step.completed",
              status: "completed",
              durationMs: Math.max(0, endNow - startNow),
              summary: { stepId: step.id, kind: step.kind, exitCode: verifyRes.exitCode },
              createdAt: endNow,
            });
            stepState.status = "passed";
            stepState.finishedAt = endNow;
            feedbackContext = null;
            run.updatedAt = endNow;
            stepIndex += 1;
            this.store.upsertRun(run, { startIndex: stepIndex, feedbackContext, transitions });
            continue;
          }

          const routed = this.tryRouteOnFail(run, step, stepState, verifyRes.summary, endNow);
          this.db.trace.record({
            traceId,
            spanId: stepSpanId,
            threadId: run.threadId,
            jobId: run.id,
            eventType: "step.failed",
            status: "failed",
            durationMs: Math.max(0, endNow - startNow),
            errorCode: verifyRes.timedOut ? "timeout" : "verify_failed",
            summary: {
              stepId: step.id,
              kind: step.kind,
              exitCode: verifyRes.exitCode,
              retrying: Boolean(routed),
            },
            createdAt: endNow,
          });
          if (routed) {
            stepIndex = routed.targetIdx;
            feedbackContext = routed.feedback;
            this.store.upsertRun(run, { startIndex: stepIndex, feedbackContext, transitions });
            continue;
          }

          stepState.status = "failed";
          stepState.lastError = verifyRes.summary;
          stepState.finishedAt = endNow;
          run.status = "failed";
          run.error = verifyRes.summary;
          run.updatedAt = endNow;
          run.finishedAt = endNow;
          return this.store.upsertRun(run);
        }

        if (step.kind === "decision") {
          const gateNow = this.clock.nowMs();
          const decisionId = `dec_wf_${randomUUID().slice(0, 8)}`;
          const options: DecisionOption[] =
            step.options && step.options.length > 0
              ? step.options
              : [
                  { id: "approve", label: "Approve & Continue", tone: "primary" },
                  { id: "reject", label: "Reject & Cancel", tone: "danger" },
                ];

          return this.db.transaction(() => {
            const decisionRecord = this.db.requestGate({
              id: decisionId,
              runId: null,
              threadId: run.threadId,
              topicId: run.topicId,
              owner: { kind: "workflow", id: run.id },
              title: step.title,
              blocks: [{ kind: "markdown", text: buildDecisionGateMarkdown(run, step) }],
              options,
              allowFreeText: true,
              status: "pending",
              expiresAt: null,
              meta: {
                kind: "workflow_gate",
                workflowRunId: run.id,
                stepId: step.id,
                traceId,
                parentSpanId: stepSpanId,
              },
              createdAt: gateNow,
              updatedAt: gateNow,
            });
            this.db.afterCommit(() =>
              this.onEvent?.({ type: "decision.upsert", decision: decisionRecord }),
            );
            this.db.trace.record({
              traceId,
              parentSpanId: stepSpanId,
              threadId: run.threadId,
              decisionId,
              jobId: run.id,
              eventType: "decision.created",
              status: "pending",
              summary: { ownerKind: "workflow", stepId: step.id, title: step.title },
              createdAt: gateNow,
            });
            this.db.trace.record({
              traceId,
              spanId: stepSpanId,
              threadId: run.threadId,
              decisionId,
              jobId: run.id,
              eventType: "step.waiting_decision",
              status: "waiting_decision",
              durationMs: Math.max(0, gateNow - startNow),
              summary: { stepId: step.id, kind: step.kind },
              createdAt: gateNow,
            });

            stepState.status = "waiting_decision";
            stepState.decisionId = decisionId;
            run.status = "waiting_decision";
            run.decisionId = decisionId;
            run.currentStepId = step.id;
            run.updatedAt = gateNow;
            return this.store.upsertRun(run);
          });
        }
      }

      const doneNow = this.clock.nowMs();
      run.status = "completed";
      run.currentStepId = null;
      run.decisionId = null;
      run.updatedAt = doneNow;
      run.finishedAt = doneNow;
      return this.store.upsertRun(run);
    });
  }

  private tryRouteOnFail(
    run: WorkflowRun,
    step: WorkflowStep,
    stepState: WorkflowStepState,
    failureSummary: string,
    now: number,
  ): { readonly targetIdx: number; readonly feedback: string } | null {
    if (!step.onFail) return null;
    const maxRetries = step.onFail.maxRetries ?? DEFAULT_MAX_RETRIES;
    const targetIdx = retryTarget(run, step, stepState);
    if (targetIdx < 0) return null;

    stepState.status = "retrying";
    stepState.lastError = failureSummary;
    stepState.finishedAt = now;
    run.updatedAt = now;
    const feedback = [
      `Automatic verification rejection from step "${step.title}" (${step.id}) — retry ${stepState.attempts}/${maxRetries}.`,
      "Fix the failure below before proceeding:",
      failureSummary,
    ].join("\n\n");
    return { targetIdx, feedback };
  }
}

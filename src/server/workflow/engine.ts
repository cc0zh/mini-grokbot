import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DecisionOption } from "../../shared/decisions.js";
import type { SseEvent, Thread } from "../../shared/protocol.js";
import type {
  WorkflowRun,
  WorkflowStep,
  WorkflowStepState,
  WorkflowTemplate,
} from "../../shared/workflow.js";
import {
  createExecutionScopes,
  type ExecutionTarget,
  executeTurn,
  type SpawnTurnCapability,
} from "../core/execution.js";
import type { JobHandler } from "../core/jobs.js";
import type { DecisionContinuationHandler, DecisionResolver } from "../core/module.js";
import { intersectRunPolicy } from "../core/policy.js";
import { formatDecisionAnswerText } from "../core/tools.js";
import { createSpanId, createTraceId } from "../core/trace.js";
import { type Clock, systemClock } from "../infra/timers.js";
import { resolveWorkspacePathChecked, runVerifySandbox } from "../workspace.js";
import type { WorkflowData, WorkflowStore } from "./store.js";
import { type Advance, reduceWorkflow, retryTarget } from "./transitions.js";

export const DEFAULT_WORKFLOW_VERIFIER = "command_exit_zero";

export interface VerifyCommandRequest {
  readonly workspacePath: string;
  readonly command: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface VerifyCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly summary: string;
  readonly timedOut: boolean;
}

export type VerifyCommandRunner = (req: VerifyCommandRequest) => Promise<VerifyCommandResult>;

export type WorkflowVerifierFn = (ctx: {
  readonly workspacePath: string;
  readonly step: WorkflowStep;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly runCommand: VerifyCommandRunner;
}) => Promise<VerifyCommandResult>;

const truncateOut = (text: string, max: number) => {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max)}\n... [truncated ${t.length - max} chars]`;
};

const createVerifyCommandRunner =
  (clock: Clock): VerifyCommandRunner =>
  async (req) => {
    const base = await runVerifySandbox({
      workspacePath: req.workspacePath,
      command: req.command,
      clock,
      timeoutMs: req.timeoutMs ?? 120_000,
      ...(req.signal ? { signal: req.signal } : {}),
    });
    const label = req.command.join(" ");
    const err = truncateOut(base.stderr, 2_500);
    const out = truncateOut(base.stdout, base.ok ? 1_000 : 2_500);
    const summary = base.blockedCode
      ? `Verification command blocked (${base.blockedCode}): ${base.stderr}`
      : base.ok
        ? out
          ? `Command succeeded (${label}):\n${out}`
          : `Command succeeded (${label}).`
        : [
            `Verification command "${label}" ${base.timedOut ? `timed out (exit ${base.exitCode})` : `failed with exit code ${base.exitCode}`}.`,
            err && `stderr:\n${err}`,
            out && `stdout:\n${out}`,
          ]
            .filter(Boolean)
            .join("\n\n");
    return {
      ok: base.ok,
      exitCode: base.exitCode,
      stdout: base.stdout,
      stderr: base.stderr,
      timedOut: base.timedOut,
      summary,
    };
  };

const builtinVerifiers: Readonly<Record<string, WorkflowVerifierFn>> = {
  [DEFAULT_WORKFLOW_VERIFIER]: (ctx) =>
    ctx.runCommand({
      workspacePath: ctx.workspacePath,
      command: ctx.step.command ?? [],
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    }),
  file_exists: async (ctx) => {
    const raw = ctx.step.verifierConfig?.paths;
    const paths = Array.isArray(raw) ? raw.map(String).filter(Boolean) : [];
    if (paths.length === 0) {
      const summary = 'Verifier "file_exists" requires non-empty verifierConfig.paths.';
      return { ok: false, exitCode: 1, stdout: "", stderr: summary, summary, timedOut: false };
    }
    const missing = paths.filter((rel) => {
      const c = resolveWorkspacePathChecked(ctx.workspacePath, rel);
      return !c.ok || !existsSync(c.absPath);
    });
    const ok = missing.length === 0;
    const summary = ok
      ? `Verifier "file_exists" passed (${paths.length} path${paths.length === 1 ? "" : "s"} verified).`
      : `Verifier "file_exists" failed; missing paths: ${missing.join(", ")}`;
    return {
      ok,
      exitCode: ok ? 0 : 1,
      stdout: ok ? summary : "",
      stderr: ok ? "" : summary,
      summary,
      timedOut: false,
    };
  },
};

export const getWorkflowVerifier = (name: string): WorkflowVerifierFn | undefined =>
  builtinVerifiers[name.trim()];

export const ADVANCE_COMMAND = "workflow.advance";
const DEFAULT_MAX_RETRIES = 2;
const MAX_TOTAL_STEP_TRANSITIONS = 64;

export type WorkflowTurnExecutor = ExecutionTarget;

export interface WorkflowAdvanceRequest {
  readonly workflowRunId: string;
  readonly startIndex: number;
  readonly feedbackContext: string | null;
  readonly expectedStep: string | null;
  readonly expectedAt: number;
  readonly targetThreadId?: string | null;
  readonly traceId?: string;
}

export interface WorkflowEngineConfig {
  readonly db: WorkflowData;
  readonly store?: WorkflowStore;

  readonly executor?: WorkflowTurnExecutor;
  readonly spawnTurn?: SpawnTurnCapability;
  readonly runAdvanceJob?: (req: WorkflowAdvanceRequest) => Promise<WorkflowRun | null>;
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

export class WorkflowEngine {
  readonly store: WorkflowStore;
  private readonly db: WorkflowData;
  private readonly spawnTurn?: SpawnTurnCapability;
  private readonly executor?: WorkflowTurnExecutor;
  private readonly runAdvanceJob?: (req: WorkflowAdvanceRequest) => Promise<WorkflowRun | null>;
  private readonly clock: Clock;
  private readonly onEvent?: (event: SseEvent) => void;
  private readonly verifyRunner: VerifyCommandRunner;
  private readonly customVerifiers: Readonly<Record<string, WorkflowVerifierFn>>;
  private readonly scopes: ReturnType<typeof createExecutionScopes>;

  constructor(config: WorkflowEngineConfig) {
    this.db = config.db;
    this.store = config.store ?? this.db.store;
    this.clock = config.clock ?? systemClock;
    if (config.onEvent) this.onEvent = config.onEvent;
    if (config.runAdvanceJob) this.runAdvanceJob = config.runAdvanceJob;
    this.scopes = createExecutionScopes(config.trackInFlight);
    this.verifyRunner = config.verifyRunner ?? createVerifyCommandRunner(this.clock);
    this.customVerifiers = config.verifiers ?? {};
    if (config.spawnTurn) this.spawnTurn = config.spawnTurn;
    else if (config.executor) this.executor = config.executor;
    else throw new Error("WorkflowEngine requires spawnTurn or executor");
  }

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
      status: this.runAdvanceJob ? "running" : "pending",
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
    if (this.runAdvanceJob) {
      const result = await this.runAdvanceJob({
        workflowRunId: run.id,
        startIndex: 0,
        feedbackContext: advance.feedbackContext,
        expectedStep: run.currentStepId,
        expectedAt: now,
        targetThreadId: run.threadId,
        ...(run.traceId ? { traceId: run.traceId } : {}),
      });
      return result ?? this.store.getRun(run.id) ?? run;
    }
    return this.advanceRun(run.id, advance);
  }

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
      const canceled = this.store.upsertRun(
        reduceWorkflow(existing, { kind: "stop", status: "canceled" }, now).run,
      );
      if (existing.decisionId) {
        this.db.cancelDecision(existing.decisionId, "workflow_canceled", now);
      }

      return canceled;
    });
  }

  findRunWaitingForDecision(decisionId: string): WorkflowRun | null {
    const waiting = this.store.listRuns({ status: "waiting_decision" });
    return waiting.find((r) => r.decisionId === decisionId) ?? null;
  }

  close(): void {
    this.scopes.close();
  }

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
          result: () => ({
            workflowRunId,
            status: prepared.run.status,
            workflowRun: prepared.run,
          }),
        };
      },
    };
  }

  readonly resumeCommand: JobHandler = {
    run: async ({ job, signal, approvedInput }) => {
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
        run?.status !== "running" ||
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
        const outcome = {
          workflowRunId,
          status: result.status,
          workflowRun: result,
          ...(typeof routedTo === "string" ? { routedTo } : {}),
        };
        if (result.status === "waiting_decision" && result.decisionId) {
          return {
            status: "waiting_decision",
            decisionId: result.decisionId,
            outcome,
          };
        }
        if (result.status === "canceled") {
          return {
            status: "canceled",
            ...(result.error ? { error: result.error } : {}),
            outcome,
          };
        }
        if (result.status === "failed") {
          return {
            status: "failed",
            ...(result.error ? { error: result.error } : {}),
            outcome,
          };
        }
        return { status: "completed", outcome };
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    onInterruptedInTx: ({ job, now, reason }) =>
      this.stopRunInTx(job.payload.workflowRunId, now, reason, "failed", false),
    onCanceledInTx: ({ job, now, reason }) =>
      this.stopRunInTx(job.payload.workflowRunId, now, reason, "canceled", true),
  };
  private stopRunInTx(
    id: unknown,
    now: number,
    reason: string,
    status: "failed" | "canceled",
    includeWaiting: boolean,
  ) {
    const run = typeof id === "string" ? this.store.getRun(id) : null;
    if (
      !run ||
      (run.status !== "running" &&
        run.status !== "pending" &&
        (!includeWaiting || run.status !== "waiting_decision"))
    )
      return;
    if (run.decisionId) this.db.cancelDecision(run.decisionId, reason, now);
    this.store.upsertRun(reduceWorkflow(run, { kind: "stop", status, reason }, now).run);
  }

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
        const traceStep = (
          eventType: "step.started" | "step.completed" | "step.failed" | "step.waiting_decision",
          status: string,
          at: number,
          extra?: {
            threadId?: string | null;
            runId?: string | null;
            decisionId?: string;
            errorCode?: string;
            summary?: Record<string, unknown>;
          },
        ) =>
          this.db.trace.record({
            traceId,
            spanId: stepSpanId,
            threadId: extra?.threadId ?? run.threadId,
            ...(extra?.runId ? { runId: extra.runId } : {}),
            ...(extra?.decisionId ? { decisionId: extra.decisionId } : {}),
            jobId: run.id,
            eventType,
            status,
            durationMs: Math.max(0, at - startNow),
            ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
            summary: { stepId: step.id, kind: step.kind, ...extra?.summary },
            createdAt: at,
          });
        const finalizeRun = (
          status: "canceled" | "failed",
          at: number,
          error?: string,
          extra?: { threadId?: string | null; runId?: string | null; errorCode?: string },
        ) => {
          traceStep("step.failed", status, at, {
            ...extra,
            errorCode: extra?.errorCode ?? status,
          });
          stepState.status = status;
          stepState.decisionId = null;
          if (error !== undefined) stepState.lastError = error;
          stepState.finishedAt = at;
          run.status = status;
          run.decisionId = null;
          if (error !== undefined) run.error = error;
          run.updatedAt = at;
          run.finishedAt = at;
          return this.store.upsertRun(run);
        };
        const passStep = (
          at: number,
          extra?: { threadId?: string; runId?: string; summary?: Record<string, unknown> },
        ) => {
          traceStep("step.completed", "completed", at, extra);
          stepState.status = "passed";
          stepState.decisionId = null;
          stepState.finishedAt = at;
          feedbackContext = null;
          run.decisionId = null;
          run.updatedAt = at;
          stepIndex += 1;
          this.store.upsertRun(run, { startIndex: stepIndex, feedbackContext, transitions });
        };
        const waitDecision = (at: number, decisionId: string) => {
          stepState.status = "waiting_decision";
          stepState.decisionId = decisionId;
          run.status = "waiting_decision";
          run.decisionId = decisionId;
          run.currentStepId = step.id;
          run.updatedAt = at;
          return this.store.upsertRun(run);
        };
        const failStep = (
          at: number,
          errMsg: string,
          errorCode: string,
          extra?: { threadId?: string; runId?: string; summary?: Record<string, unknown> },
        ) => {
          const routed = this.tryRouteOnFail(run, step, stepState, errMsg, at);
          if (!routed) return finalizeRun("failed", at, errMsg, { ...extra, errorCode });
          traceStep("step.failed", "failed", at, {
            ...extra,
            errorCode,
            summary: { ...extra?.summary, retrying: true },
          });
          stepIndex = routed.targetIdx;
          feedbackContext = routed.feedback;
          this.store.upsertRun(run, { startIndex: stepIndex, feedbackContext, transitions });
          return null;
        };
        traceStep("step.started", "running", startNow, {
          summary: { attempt: stepState.attempts },
        });

        if (step.kind === "agent") {
          const thread = this.ensureWorkflowThread(run, step);
          const turnReq = {
            threadId: thread.id,
            workspacePath: thread.worktreePath ?? topic.workspacePath,
            inputText: buildAgentInput(step, feedbackContext),
            policy: intersectRunPolicy(topic.defaultPolicy ?? {}, step.policy, {
              stripOrchestrator: true,
            }),
            signal,
            takeCheckpoint: true,
            traceId,
            parentSpanId: stepSpanId,
          };
          let turn: {
            runId: string;
            status: string;
            decisionId: string | null;
            replyText: string | null;
            failureCode?: string | null;
            error?: string | null;
          };
          try {
            if (this.spawnTurn) {
              const res = await this.spawnTurn({ mode: "scoped", ...turnReq });
              turn = {
                runId: res.runId ?? res.jobId,
                status: res.status,
                decisionId: res.decisionId,
                replyText: res.replyText,
                failureCode: res.failureCode ?? null,
                error: res.error ?? null,
              };
            } else if (this.executor) {
              const r = await executeTurn(this.executor, turnReq);
              turn = {
                runId: r.run.id,
                status: r.outcome.kind,
                decisionId: r.outcome.kind === "waiting_decision" ? r.outcome.decisionId : null,
                replyText: r.outcome.replyText ?? r.replyText ?? null,
                failureCode: r.failureCode ?? null,
                error:
                  r.outcome.kind === "failed"
                    ? (r.outcome.error ?? r.run.error ?? r.livenessReason ?? null)
                    : null,
              };
            } else {
              throw Error("WorkflowEngine requires spawnTurn or executor");
            }
          } catch (err) {
            if (signal.aborted) {
              return finalizeRun("canceled", this.clock.nowMs(), undefined, {
                threadId: thread.id,
              });
            }
            return finalizeRun(
              "failed",
              this.clock.nowMs(),
              err instanceof Error ? err.message : String(err),
              { threadId: thread.id, errorCode: "error" },
            );
          }

          const endNow = this.clock.nowMs();
          stepState.threadId = thread.id;
          stepState.runId = turn.runId;
          stepState.outputSummary = (turn.replyText ?? "").slice(0, 2_000) || null;
          const refs = { threadId: thread.id, runId: turn.runId };

          if (signal.aborted || turn.status === "canceled")
            return finalizeRun("canceled", endNow, undefined, refs);
          if (turn.status === "completed") {
            passStep(endNow, refs);
            continue;
          }
          if (turn.status === "waiting_decision" && turn.decisionId) {
            traceStep("step.waiting_decision", "waiting_decision", endNow, {
              ...refs,
              decisionId: turn.decisionId,
            });
            return waitDecision(endNow, turn.decisionId);
          }
          const stopped = failStep(
            endNow,
            turn.error || `Agent step "${step.id}" failed (${turn.status})`,
            turn.failureCode ?? "error",
            refs,
          );
          if (stopped) return stopped;
          continue;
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
                signal,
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
          if (signal.aborted) return finalizeRun("canceled", endNow);
          if (verifyRes.ok) {
            passStep(endNow, { summary: { exitCode: verifyRes.exitCode } });
            continue;
          }
          const stopped = failStep(
            endNow,
            verifyRes.summary,
            verifyRes.timedOut ? "timeout" : "verify_failed",
            { summary: { exitCode: verifyRes.exitCode } },
          );
          if (stopped) return stopped;
          continue;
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
            traceStep("step.waiting_decision", "waiting_decision", gateNow, { decisionId });
            return waitDecision(gateNow, decisionId);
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

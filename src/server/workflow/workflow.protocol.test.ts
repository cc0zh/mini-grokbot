import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  DecisionCard,
  DecisionRecord,
  ExecutionOutcome,
  Run,
  RunPolicy,
} from "../../shared/protocol.js";
import type { WorkflowRun, WorkflowTemplate } from "../../shared/workflow.js";
import { createKernelApp } from "../app.js";
import { grantModuleStorage } from "../core/capabilities.js";
import { openPendingDecision } from "../core/decisions.js";
import type { CoreRunTurnRequest, CoreRunTurnResult } from "../core/session.js";
import { type KernelDb, openKernelDb } from "../db.js";
import { sseText, sseTools } from "../http/openai-stream-fixture.js";
import {
  createDeterministicGate,
  exploreBoundedModel,
  flushMicrotasks,
  resolveFormalBounds,
  runPropertyTraces,
} from "../infra/sim-harness.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";
import { settleWorkflow } from "./decision-fixture.js";
import { WorkflowEngine } from "./engine.js";
import { WORKFLOW_TABLES, workflowData } from "./store.js";

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "canceled"]);
const ACTIVE_STEP_STATUSES = new Set(["running", "waiting_decision", "retrying"]);

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function makeStubTurnResult(
  req: CoreRunTurnRequest,
  now: number,
  opts?: {
    readonly status?: Run["status"];
    readonly replyText?: string | null;
    readonly error?: string | null;
    readonly decisionCard?: DecisionCard | null;
  },
): CoreRunTurnResult {
  const status = opts?.status ?? "completed";
  const decisionCard =
    opts?.decisionCard ??
    (status === "waiting_decision"
      ? {
          id: `dec_stub_${Math.random().toString(36).slice(2, 10)}`,
          title: "Stub Decision",
          blocks: [{ kind: "markdown", text: "Need confirmation" }],
          options: [
            { id: "approve", label: "Approve", tone: "primary" },
            { id: "reject", label: "Reject", tone: "danger" },
          ],
          status: "pending",
        }
      : null);
  const replyText = opts?.replyText ?? (status === "completed" ? "step-ok" : null);
  const error = opts?.error ?? (status === "failed" ? "agent_step_failed" : null);
  const run: Run = {
    id: `run_wf_${Math.random().toString(36).slice(2, 10)}`,
    threadId: req.threadId,
    status,
    policy: req.policy ?? {},
    decision: decisionCard,
    usage: null,
    error,
    startedAt: now,
    finishedAt: now,
  };
  const evidence = {
    runId: run.id,
    threadId: req.threadId,
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
  };
  let outcome: ExecutionOutcome;
  if (status === "waiting_decision" && decisionCard) {
    outcome = {
      kind: "waiting_decision",
      decisionId: decisionCard.id,
      decision: decisionCard,
      replyText,
      evidence,
    };
  } else if (status === "canceled") {
    outcome = {
      kind: "canceled",
      reason: error ?? "canceled",
      replyText,
      evidence,
    };
  } else if (status === "failed") {
    outcome = {
      kind: "failed",
      failureCode: "error",
      error: error ?? "agent_step_failed",
      retryable: false,
      replyText,
      evidence,
    };
  } else {
    outcome = {
      kind: "completed",
      replyText,
      evidence,
    };
  }
  return {
    run,
    outcome,
    replyText,
    failureCode: status === "failed" ? "error" : status === "canceled" ? "aborted" : null,
    stopReason: status === "failed" ? "error" : status === "canceled" ? "aborted" : "stop",
    livenessReason: null,
    systemPromptHash: "wf-stub-hash",
    changedFiles: [],
    blockedToolAttempts: [],
    llmTurnCount: 1,
    toolCallCount: 0,
    decisionCard,
  };
}

function assertWorkflowInvariants(
  db: KernelDb,
  run: WorkflowRun | null,
  template: WorkflowTemplate,
  observedAgentPolicies: readonly RunPolicy[],
): true | string {
  if (!run) return true;

  // 1. Retry cap never exceeded for any step with onFail.
  // Note: If a downstream step (e.g. decision gate) ALSO has an onFail loopback targeting
  // an earlier step before stepDef, that downstream loopback can legitimately re-enter stepDef
  // up to downstreamMaxRetries extra times (and stepDef's OWN onFail still never triggers
  // once stepState.attempts > stepDef.onFail.maxRetries).
  for (let i = 0; i < template.steps.length; i += 1) {
    const stepDef = template.steps[i];
    if (!stepDef) continue;
    const stepState = run.steps.find((s) => s.stepId === stepDef.id);
    if (!stepState) return `Missing step state for ${stepDef.id}`;
    if (stepDef.onFail) {
      let extraReentriesFromDownstream = 0;
      for (let j = i + 1; j < template.steps.length; j += 1) {
        const downstream = template.steps[j];
        if (!downstream?.onFail) continue;
        const gotoIdx = template.steps.findIndex((s) => s.id === downstream.onFail?.goto);
        if (gotoIdx >= 0 && gotoIdx <= i) {
          extraReentriesFromDownstream += downstream.onFail.maxRetries ?? 2;
        }
      }
      const cap = (stepDef.onFail.maxRetries ?? 2) + 1 + extraReentriesFromDownstream;
      if (stepState.attempts > cap) {
        return `Retry cap exceeded on step ${stepDef.id}: attempts=${stepState.attempts} > maxAllowed=${cap}`;
      }
    }
  }

  // 2. Policy attenuation: workflow agent turns must NEVER get orchestrator: true
  for (const pol of observedAgentPolicies) {
    if (pol.orchestrator === true) {
      return "Workflow agent step received orchestrator: true";
    }
  }

  const pendingDecisions = db
    .listPendingDecisions(db.clock.nowMs())
    .filter((d) => d.owner.kind === "workflow" && d.owner.id === run.id);

  // 3. Terminal state invariants: finishedAt set, decisionId null, zero orphan active steps, zero pending decisions
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    if (run.finishedAt === null) {
      return `Terminal workflow ${run.id} (${run.status}) missing finishedAt`;
    }
    if (run.decisionId !== null) {
      return `Terminal workflow ${run.id} (${run.status}) still references decisionId=${run.decisionId}`;
    }
    const orphanSteps = run.steps.filter((s) => ACTIVE_STEP_STATUSES.has(s.status));
    if (orphanSteps.length > 0) {
      return `Terminal workflow ${run.id} (${run.status}) has orphan active steps: ${orphanSteps.map((s) => `${s.stepId}:${s.status}`).join(", ")}`;
    }
    if (pendingDecisions.length > 0) {
      return `Terminal workflow ${run.id} (${run.status}) left ${pendingDecisions.length} pending decision(s)`;
    }
  }

  // 4. Waiting-decision invariants
  if (run.status === "waiting_decision") {
    if (!run.decisionId) {
      return `waiting_decision workflow ${run.id} has null decisionId`;
    }
    const dec = db.getDecision(run.decisionId);
    if (dec?.status !== "pending") {
      return `waiting_decision workflow ${run.id} decision ${run.decisionId} is not pending (${dec?.status ?? "missing"})`;
    }
    const waitingSteps = run.steps.filter((s) => s.status === "waiting_decision");
    if (waitingSteps.length !== 1) {
      return `waiting_decision workflow ${run.id} expected 1 waiting step, found ${waitingSteps.length}`;
    }
  }

  return true;
}

describe("Workflow State Machine & Crash-Resume Protocol (#2b)", () => {
  it("BMC: explores agent -> verify(pass/fail/retry) -> decision(approve/reject/cancel/crash-restart) on real disk SQLite", async () => {
    type BmcAction =
      | {
          readonly kind: "start";
          readonly agentOk: boolean;
          readonly verifyFailsBeforePass: number;
          readonly gateHasLoopback: boolean;
        }
      | {
          readonly kind: "resolve_gate";
          readonly optionId: "approve" | "reject";
          readonly shipOk: boolean;
        }
      | { readonly kind: "crash_restart_db" }
      | { readonly kind: "cancel_run" };

    interface BmcState {
      readonly tmpDir: string;
      readonly dbPath: string;
      readonly ws: string;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      db: KernelDb;
      engine: WorkflowEngine;
      template: WorkflowTemplate | null;
      runId: string | null;
      restarted: boolean;
      verifyRemainingFails: number;
      nextAgentOk: boolean;
      observedPolicies: RunPolicy[];
    }

    const createEngineForDb = (
      db: KernelDb,
      clock: ReturnType<typeof createDeterministicVirtualClock>,
      stateRef: { current: BmcState },
    ): WorkflowEngine =>
      new WorkflowEngine({
        db: workflowData(
          grantModuleStorage(
            db,
            "workflow",
            WORKFLOW_TABLES,
            "getTopic",
            "getThread",
            "upsertThread",
            "getDecision",
            "transaction",
            "afterCommit",
          ),
          {
            requestGate: (input) => openPendingDecision(db, input),
            cancelDecision: (id, _reason, now) => {
              db.transitionDecisionStatus({
                id,
                expectedStatuses: ["pending"],
                status: "canceled",
                updatedAt: now,
              });
            },
          },
        ),
        clock,
        executor: {
          async runTurn(req) {
            stateRef.current.observedPolicies.push(req.policy ?? {});
            const ok = stateRef.current.nextAgentOk;
            return makeStubTurnResult(req, clock.nowMs(), {
              status: ok ? "completed" : "failed",
            });
          },
        },
        verifiers: {
          sim_verify: async () => {
            if (stateRef.current.verifyRemainingFails > 0) {
              stateRef.current.verifyRemainingFails -= 1;
              return {
                ok: false,
                exitCode: 1,
                stdout: "",
                stderr: "assertion failed",
                summary: `verify failed (remaining=${stateRef.current.verifyRemainingFails})`,
                timedOut: false,
              };
            }
            return {
              ok: true,
              exitCode: 0,
              stdout: "all tests passed",
              stderr: "",
              summary: "verify passed",
              timedOut: false,
            };
          },
        },
      });

    const maxVerifyFailsVariants = resolveFormalBounds([0, 2, 3], [0, 1, 2, 3]);
    const loopbackVariants = resolveFormalBounds([false, true], [false, true]);

    const res = await exploreBoundedModel<BmcState, BmcAction>({
      name: "workflow-state-machine-bmc",
      replayFromInitial: true,
      bounds: { maxDepth: 5, maxStates: 90, strategy: "bfs" },
      fullBounds: { maxDepth: 6, maxStates: 180, strategy: "bfs" },
      initialState() {
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-bmc-"));
        const ws = path.join(tmpDir, "ws");
        mkdirSync(ws, { recursive: true });
        const dbPath = path.join(tmpDir, "wf.sqlite");
        const clock = createDeterministicVirtualClock(10_000, Date.UTC(2026, 6, 1, 0, 0, 0));
        const db = openKernelDb(dbPath, { clock });
        db.upsertTopic({
          id: "t_wf",
          title: "Workflow BMC",
          workspacePath: ws,
          defaultPolicy: { network: false, writableGlobs: ["src/**"] },
        });
        const ref = { current: null as unknown as BmcState };
        const state: BmcState = {
          tmpDir,
          dbPath,
          ws,
          clock,
          db,
          engine: null as unknown as WorkflowEngine,
          template: null,
          runId: null,
          restarted: false,
          verifyRemainingFails: 0,
          nextAgentOk: true,
          observedPolicies: [],
        };
        ref.current = state;
        state.engine = createEngineForDb(db, clock, ref);
        return state;
      },
      stateKey(s) {
        if (!s.runId) return "unstarted";
        const run = s.engine.store.getRun(s.runId);
        if (!run) return "missing";
        const stepSig = run.steps.map((st) => `${st.stepId}:${st.status}:${st.attempts}`).join(",");
        const loopback = s.template?.steps[2]?.onFail ? "lb" : "nolb";
        return `${loopback}|r=${s.restarted ? 1 : 0}|st=${run.status}|cur=${run.currentStepId ?? "-"}|${stepSig}`;
      },
      actions(s) {
        if (!s.runId) {
          const starts: BmcAction[] = [];
          for (const gateHasLoopback of loopbackVariants) {
            for (const verifyFailsBeforePass of maxVerifyFailsVariants) {
              starts.push({
                kind: "start",
                agentOk: true,
                verifyFailsBeforePass,
                gateHasLoopback,
              });
            }
          }
          starts.push({
            kind: "start",
            agentOk: false,
            verifyFailsBeforePass: 0,
            gateHasLoopback: false,
          });
          return starts;
        }
        const run = s.engine.store.getRun(s.runId);
        if (!run || TERMINAL_RUN_STATUSES.has(run.status)) {
          return [];
        }
        if (run.status === "waiting_decision") {
          const next: BmcAction[] = [
            { kind: "resolve_gate", optionId: "approve", shipOk: true },
            { kind: "resolve_gate", optionId: "approve", shipOk: false },
            { kind: "resolve_gate", optionId: "reject", shipOk: true },
            { kind: "cancel_run" },
          ];
          if (!s.restarted) {
            next.push({ kind: "crash_restart_db" });
          }
          return next;
        }
        return [];
      },
      async apply(s, action) {
        s.clock.advanceByMs(1_000);
        if (action.kind === "start") {
          const template: WorkflowTemplate = {
            name: action.gateHasLoopback ? "ship-with-gate-loop" : "ship-strict-gate",
            steps: [
              {
                id: "implement",
                title: "Implement",
                kind: "agent",
                prompt: "Implement feature",
                policy: { writableGlobs: ["src/app/**"], orchestrator: true },
              },
              {
                id: "verify",
                title: "Verify",
                kind: "verify",
                verifier: "sim_verify",
                onFail: { goto: "implement", maxRetries: 2 },
              },
              {
                id: "gate",
                title: "Human Gate",
                kind: "decision",
                options: [
                  { id: "approve", label: "Approve", tone: "primary" },
                  { id: "reject", label: "Reject", tone: "danger" },
                ],
                ...(action.gateHasLoopback ? { onFail: { goto: "implement", maxRetries: 1 } } : {}),
              },
              {
                id: "ship",
                title: "Ship",
                kind: "agent",
                prompt: "Finalize release",
              },
            ],
          };
          s.template = template;
          s.nextAgentOk = action.agentOk;
          s.verifyRemainingFails = action.verifyFailsBeforePass;
          const run = await s.engine.startRun({ topicId: "t_wf", template, input: "go" });
          s.runId = run.id;
          return s;
        }

        if (action.kind === "crash_restart_db") {
          // Simulate abrupt process restart: close engine & disk DB, reopen fresh instances on same SQLite file
          s.engine.close();
          s.db.close();
          const reopenedDb = openKernelDb(s.dbPath, {
            clock: s.clock,
            moduleTables: WORKFLOW_TABLES,
          });
          reopenedDb.recoverOrphanRuns(s.clock.nowMs());
          const ref = { current: s };
          s.db = reopenedDb;
          s.engine = createEngineForDb(reopenedDb, s.clock, ref);
          s.restarted = true;
          return s;
        }

        if (action.kind === "cancel_run" && s.runId) {
          s.engine.cancelRun(s.runId);
          return s;
        }

        if (action.kind === "resolve_gate" && s.runId) {
          const run = s.engine.store.getRun(s.runId);
          if (!run?.decisionId) return s;

          s.nextAgentOk = action.shipOk;
          await settleWorkflow(s.db, s.engine, {
            decisionId: run.decisionId,
            optionId: action.optionId,
            text: action.optionId === "reject" ? "needs rework" : "looks good",
          });
          return s;
        }

        return s;
      },
      teardown(s) {
        s.engine.close();
        s.db.close();
        rmSafeSync(s.tmpDir, true);
      },
      invariants: [
        {
          name: "workflow_safety_invariants",
          check(s) {
            if (!s.runId || !s.template) return true;
            const run = s.engine.store.getRun(s.runId);
            return assertWorkflowInvariants(s.db, run, s.template, s.observedPolicies);
          },
        },
        {
          name: "crash_restart_preserves_waiting_decision",
          check(s) {
            if (!s.restarted || !s.runId) return true;
            const run = s.engine.store.getRun(s.runId);
            if (!run) return "Workflow run vanished after disk SQLite restart";
            return true;
          },
        },
      ],
      liveness: [
        {
          name: "valid_terminal_state_on_quiescence",
          check(s) {
            if (!s.runId) return true;
            const run = s.engine.store.getRun(s.runId);
            if (!run) return "Workflow run missing at quiescence";
            if (!TERMINAL_RUN_STATUSES.has(run.status)) {
              return `Quiescent workflow ended in non-terminal status=${run.status}`;
            }
            return true;
          },
        },
      ],
    });

    expect(res.statesExplored).toBeGreaterThanOrEqual(25);
    expect(res.quiescentStatesChecked).toBeGreaterThanOrEqual(12);
  }, 120_000);

  it("property traces: randomized retry caps, gate rejections, cancellations, and DB restarts converge cleanly", async () => {
    interface TraceState {
      readonly tmpDir: string;
      readonly dbPath: string;
      readonly ws: string;
      readonly clock: ReturnType<typeof createDeterministicVirtualClock>;
      readonly template: WorkflowTemplate;
      db: KernelDb;
      engine: WorkflowEngine;
      runId: string;
      verifyFailBudget: number;
      agentFailBudget: number;
      observedPolicies: RunPolicy[];
    }

    type TraceAction =
      | { readonly kind: "restart_db" }
      | { readonly kind: "approve"; readonly shipOk: boolean }
      | { readonly kind: "reject" }
      | { readonly kind: "cancel" };

    const makeEngine = (
      db: KernelDb,
      clock: ReturnType<typeof createDeterministicVirtualClock>,
      ref: { current: TraceState },
    ): WorkflowEngine =>
      new WorkflowEngine({
        db: workflowData(
          grantModuleStorage(
            db,
            "workflow",
            WORKFLOW_TABLES,
            "getTopic",
            "getThread",
            "upsertThread",
            "getDecision",
            "transaction",
            "afterCommit",
          ),
          {
            requestGate: (input) => openPendingDecision(db, input),
            cancelDecision: (id, _reason, now) => {
              db.transitionDecisionStatus({
                id,
                expectedStatuses: ["pending"],
                status: "canceled",
                updatedAt: now,
              });
            },
          },
        ),
        clock,
        executor: {
          async runTurn(req) {
            ref.current.observedPolicies.push(req.policy ?? {});
            if (ref.current.agentFailBudget > 0) {
              ref.current.agentFailBudget -= 1;
              return makeStubTurnResult(req, clock.nowMs(), { status: "failed" });
            }
            return makeStubTurnResult(req, clock.nowMs(), { status: "completed" });
          },
        },
        verifiers: {
          prop_verify: async () => {
            if (ref.current.verifyFailBudget > 0) {
              ref.current.verifyFailBudget -= 1;
              return {
                ok: false,
                exitCode: 1,
                stdout: "",
                stderr: "check failed",
                summary: "prop_verify failed",
                timedOut: false,
              };
            }
            return {
              ok: true,
              exitCode: 0,
              stdout: "ok",
              stderr: "",
              summary: "prop_verify passed",
              timedOut: false,
            };
          },
        },
      });

    const traceRes = await runPropertyTraces<TraceState, TraceAction>({
      name: "workflow-randomized-protocol-traces",
      baseSeed: "wf-protocol-v1",
      bounds: { runs: 20, maxSteps: 10 },
      fullBounds: { runs: 60, maxSteps: 18 },
      async setup(rng) {
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mgb-wf-prop-"));
        const ws = path.join(tmpDir, "ws");
        mkdirSync(ws, { recursive: true });
        const dbPath = path.join(tmpDir, "prop.sqlite");
        const clock = createDeterministicVirtualClock(10_000, Date.UTC(2026, 6, 1, 0, 0, 0));
        const db = openKernelDb(dbPath, { clock });
        db.upsertTopic({
          id: "t_prop",
          title: "Prop WF",
          workspacePath: ws,
          defaultPolicy: { writableGlobs: ["src/**"] },
        });

        const verifyMaxRetries = rng.int(0, 3);
        const gateLoopback = rng.bool(0.5);
        const gateMaxRetries = rng.int(0, 2);

        const template: WorkflowTemplate = {
          name: `prop-${rng.nextId("wf")}`,
          steps: [
            {
              id: "build",
              title: "Build",
              kind: "agent",
              prompt: "build code",
              policy: { orchestrator: true },
            },
            {
              id: "check",
              title: "Check",
              kind: "verify",
              verifier: "prop_verify",
              onFail: { goto: "build", maxRetries: verifyMaxRetries },
            },
            {
              id: "confirm",
              title: "Confirm",
              kind: "decision",
              options: [
                { id: "approve", label: "Approve", tone: "primary" },
                { id: "reject", label: "Reject", tone: "danger" },
              ],
              ...(gateLoopback ? { onFail: { goto: "build", maxRetries: gateMaxRetries } } : {}),
            },
            {
              id: "deploy",
              title: "Deploy",
              kind: "agent",
              prompt: "deploy build",
            },
          ],
        };

        const ref = { current: null as unknown as TraceState };
        const state: TraceState = {
          tmpDir,
          dbPath,
          ws,
          clock,
          template,
          db,
          engine: null as unknown as WorkflowEngine,
          runId: "",
          verifyFailBudget: rng.int(0, verifyMaxRetries + 2),
          agentFailBudget: rng.bool(0.15) ? 1 : 0,
          observedPolicies: [],
        };
        ref.current = state;
        state.engine = makeEngine(db, clock, ref);
        const started = await state.engine.startRun({ topicId: "t_prop", template });
        state.runId = started.id;
        return state;
      },
      nextAction(s, rng) {
        const run = s.engine.store.getRun(s.runId);
        if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return null;
        if (run.status !== "waiting_decision") return null;
        return rng.pickWeighted<TraceAction>([
          { value: { kind: "restart_db" }, weight: 25 },
          { value: { kind: "approve", shipOk: rng.bool(0.8) }, weight: 30 },
          { value: { kind: "reject" }, weight: 30 },
          { value: { kind: "cancel" }, weight: 15 },
        ]);
      },
      async apply(s, action) {
        s.clock.advanceByMs(500);
        if (action.kind === "restart_db") {
          s.engine.close();
          s.db.close();
          const reopened = openKernelDb(s.dbPath, {
            clock: s.clock,
            moduleTables: WORKFLOW_TABLES,
          });
          reopened.recoverOrphanRuns(s.clock.nowMs());
          s.db = reopened;
          s.engine = makeEngine(reopened, s.clock, { current: s });
          return s;
        }
        if (action.kind === "cancel") {
          s.engine.cancelRun(s.runId);
          return s;
        }

        const run = s.engine.store.getRun(s.runId);
        if (!run?.decisionId) return s;

        if (action.kind === "approve") {
          s.agentFailBudget = action.shipOk ? 0 : 1;
        }
        const optionId = action.kind === "approve" ? "approve" : "reject";
        await settleWorkflow(s.db, s.engine, {
          decisionId: run.decisionId,
          optionId,
        });
        return s;
      },
      async quiesce(s) {
        // If still paused at decision gate when maxSteps ran out, resolve with approve to test terminal convergence
        const run = s.engine.store.getRun(s.runId);
        if (run && run.status === "waiting_decision" && run.decisionId) {
          await settleWorkflow(s.db, s.engine, {
            decisionId: run.decisionId,
            optionId: "approve",
          });
        }
        return s;
      },
      teardown(s) {
        s.engine.close();
        s.db.close();
        rmSafeSync(s.tmpDir, true);
      },
      invariants: [
        {
          name: "workflow_safety_and_retry_cap",
          check: (s) =>
            assertWorkflowInvariants(
              s.db,
              s.engine.store.getRun(s.runId),
              s.template,
              s.observedPolicies,
            ),
        },
      ],
      liveness: [
        {
          name: "converges_to_terminal_with_no_orphan_steps",
          check(s) {
            const run = s.engine.store.getRun(s.runId);
            if (!run) return "Workflow run missing";
            if (!TERMINAL_RUN_STATUSES.has(run.status)) {
              return `Expected terminal status, got ${run.status}`;
            }
            return assertWorkflowInvariants(s.db, run, s.template, s.observedPolicies);
          },
        },
      ],
    });

    expect(traceRes.runsExecuted).toBeGreaterThanOrEqual(20);
  }, 120_000);

  it("survives full KernelApp process restart and resumes via /api/decisions/:id/resolve (approve + reject + idempotent 409)", async () => {
    const tmp = makeTempDir("mgb-wf-http-restart-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "marker.txt"), "initial\n", "utf8");
    const dbPath = path.join(tmp, "desk.sqlite");
    const clock = createDeterministicVirtualClock(10_000, Date.UTC(2026, 6, 1, 0, 0, 0));

    const authHeaders = {
      Authorization: "Bearer tok-wf",
      "Content-Type": "application/json",
    };

    const templateYaml = `
name: release-gate
steps:
  - id: draft
    title: Draft release notes
    kind: agent
    prompt: Draft the release notes
  - id: approve_gate
    title: Release Confirmation
    kind: decision
    prompt: Confirm shipping release
    options:
      - id: approve
        label: Ship Now
        tone: primary
      - id: reject
        label: Reject Release
        tone: danger
  - id: publish
    title: Publish release
    kind: agent
    prompt: Publish the release
`;

    // Boot App Instance #1, start two workflows (one to approve after restart, one to reject after restart)
    const app1 = createKernelApp({
      dbPath,
      accessToken: "tok-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => sseText("drafted release notes"),
    });
    let app1Closed = false;
    onTestFinished(async () => {
      if (!app1Closed) await app1.close();
    });

    const topicRes = await app1.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Release Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const start1Res = await app1.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml, input: "v1.0" }),
    });
    expect(start1Res.status).toBe(201);
    const { run: wfApprove } = (await start1Res.json()) as { run: WorkflowRun };
    expect(wfApprove.status).toBe("waiting_decision");
    expect(wfApprove.decisionId).toBeTruthy();

    const start2Res = await app1.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml, input: "v1.1" }),
    });
    expect(start2Res.status).toBe(201);
    const { run: wfReject } = (await start2Res.json()) as { run: WorkflowRun };
    expect(wfReject.status).toBe("waiting_decision");
    expect(wfReject.decisionId).toBeTruthy();

    // Crash / shutdown App Instance #1 completely
    await app1.close();
    app1Closed = true;
    clock.advanceByMs(5_000);

    // Boot fresh App Instance #2 against the SAME disk SQLite file
    let postRestartLlmCalls = 0;
    const app2 = createKernelApp({
      dbPath,
      accessToken: "tok-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => {
        postRestartLlmCalls += 1;
        return sseText("published successfully after restart");
      },
    });
    onTestFinished(async () => {
      await app2.close();
    });

    // Both paused workflows and their pending decisions MUST survive restart
    const inboxRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    expect(inboxRes.status).toBe(200);
    const { decisions } = (await inboxRes.json()) as { decisions: DecisionRecord[] };
    const decisionIds = decisions.map((d) => d.id);
    expect(decisionIds).toContain(wfApprove.decisionId);
    expect(decisionIds).toContain(wfReject.decisionId);

    // 1. Approve first workflow via HTTP /api/decisions/:id/resolve -> runs `publish` -> completed
    const approveRes = await app2.app.request(`/api/decisions/${wfApprove.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve", text: "LGTM ship it" }),
    });
    expect(approveRes.status).toBe(200);
    expect(postRestartLlmCalls).toBe(1);

    const wfApproveAfterRes = await app2.app.request(`/api/workflows/runs/${wfApprove.id}`, {
      headers: authHeaders,
    });
    expect(wfApproveAfterRes.status).toBe(200);
    const { run: wfApproveAfter } = (await wfApproveAfterRes.json()) as { run: WorkflowRun };
    expect(wfApproveAfter.status).toBe("completed");
    expect(wfApproveAfter.decisionId).toBeNull();
    expect(wfApproveAfter.finishedAt).not.toBeNull();
    expect(wfApproveAfter.steps.every((st) => st.status === "passed")).toBe(true);

    // Double-resolve MUST be rejected with 409 decision_already_resolved
    const dupRes = await app2.app.request(`/api/decisions/${wfApprove.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve" }),
    });
    expect(dupRes.status).toBe(409);

    // 2. Reject second workflow via HTTP /api/decisions/:id/resolve -> canceled with ZERO orphan active steps
    const rejectRes = await app2.app.request(`/api/decisions/${wfReject.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "reject", text: "Aborting release" }),
    });
    expect(rejectRes.status).toBe(200);
    expect(postRestartLlmCalls).toBe(1);

    const wfRejectAfterRes = await app2.app.request(`/api/workflows/runs/${wfReject.id}`, {
      headers: authHeaders,
    });
    expect(wfRejectAfterRes.status).toBe(200);
    const { run: wfRejectAfter } = (await wfRejectAfterRes.json()) as { run: WorkflowRun };
    expect(wfRejectAfter.status).toBe("canceled");
    expect(wfRejectAfter.decisionId).toBeNull();
    expect(wfRejectAfter.finishedAt).not.toBeNull();
    expect(wfRejectAfter.steps.some((st) => ACTIVE_STEP_STATUSES.has(st.status))).toBe(false);
    expect(wfRejectAfter.steps[1]?.status).toBe("canceled");
    expect(wfRejectAfter.steps[2]?.status).toBe("pending");

    // Global inbox MUST now be empty
    const inboxAfterRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    const inboxAfter = (await inboxAfterRes.json()) as { decisions: DecisionRecord[] };
    expect(inboxAfter.decisions).toEqual([]);
  });

  it("cancels an in-flight running agent step cleanly without leaving orphan active steps", async () => {
    const tmp = makeTempDir("mgb-wf-inflight-cancel-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const clock = createDeterministicVirtualClock();
    const db = openKernelDb(path.join(tmp, "cancel.sqlite"), { clock });
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t_cancel", title: "Cancel WF", workspacePath: ws });

    const stepStarted = createDeterministicGate<void>();
    const engine = new WorkflowEngine({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      clock,
      executor: {
        async runTurn(req) {
          stepStarted.resolve();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) {
              resolve();
              return;
            }
            req.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return makeStubTurnResult(req, clock.nowMs(), { status: "canceled" });
        },
      },
    });
    onTestFinished(() => engine.close());

    const template: WorkflowTemplate = {
      name: "cancel-in-flight",
      steps: [
        { id: "work", title: "Long Work", kind: "agent", prompt: "do work" },
        { id: "after", title: "After", kind: "agent", prompt: "never reached" },
      ],
    };

    const runPromise = engine.startRun({ topicId: "t_cancel", template });
    await stepStarted.promise;
    await flushMicrotasks(8);

    const runningList = engine.store.listRuns({ topicId: "t_cancel", status: "running" });
    expect(runningList).toHaveLength(1);
    const activeRunId = runningList[0]?.id;
    expect(activeRunId).toBeTruthy();

    if (activeRunId) {
      engine.cancelRun(activeRunId);
    }
    const finalRun = await runPromise;

    expect(finalRun.status).toBe("canceled");
    expect(finalRun.finishedAt).not.toBeNull();
    expect(finalRun.steps.some((st) => ACTIVE_STEP_STATUSES.has(st.status))).toBe(false);
    expect(finalRun.steps[0]?.status).toBe("canceled");
    expect(finalRun.steps[1]?.status).toBe("pending");
    expect(clock.pendingDelays()).toEqual([]);
  });

  it("pauses both step and WorkflowRun in waiting_decision when an agent step returns waiting_decision, never falling through to passed/completed", async () => {
    const tmp = makeTempDir("mgb-wf-agent-decision-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const clock = createDeterministicVirtualClock();
    const db = openKernelDb(path.join(tmp, "agent-dec.sqlite"), { clock });
    onTestFinished(() => db.close());

    db.upsertTopic({ id: "t_agent_dec", title: "Agent Decision WF", workspacePath: ws });

    let turnCall = 0;
    const executedPrompts: string[] = [];
    const decisionCard: DecisionCard = {
      id: "dec_agent_approval_1",
      title: "Approve risky command?",
      blocks: [{ kind: "markdown", text: "Agent wants to run deployment script." }],
      options: [
        { id: "approve", label: "Approve", tone: "primary" },
        { id: "reject", label: "Reject", tone: "danger" },
      ],
      status: "pending",
    };

    const engine = new WorkflowEngine({
      db: workflowData(
        grantModuleStorage(
          db,
          "workflow",
          WORKFLOW_TABLES,
          "getTopic",
          "getThread",
          "upsertThread",
          "getDecision",
          "transaction",
          "afterCommit",
        ),
        {
          requestGate: (input) => openPendingDecision(db, input),
          cancelDecision: (id, _reason, now) => {
            db.transitionDecisionStatus({
              id,
              expectedStatuses: ["pending"],
              status: "canceled",
              updatedAt: now,
            });
          },
        },
      ),
      clock,
      executor: {
        async runTurn(req) {
          turnCall += 1;
          executedPrompts.push(req.inputText);
          if (turnCall === 1) {
            const now = clock.nowMs();
            const res = makeStubTurnResult(req, now, {
              status: "waiting_decision",
              replyText: "Awaiting operator approval",
              decisionCard,
            });
            db.insertRun(res.run);
            db.upsertDecision({
              id: decisionCard.id,
              runId: res.run.id,
              threadId: req.threadId,
              topicId: "t_agent_dec",
              owner: { kind: "run", id: res.run.id },
              title: decisionCard.title,
              blocks: decisionCard.blocks,
              options: decisionCard.options,
              status: "pending",
              expiresAt: null,
              createdAt: now,
              updatedAt: now,
            });
            return res;
          }
          return makeStubTurnResult(req, clock.nowMs(), {
            status: "completed",
            replyText: `done-${turnCall}`,
          });
        },
      },
    });
    onTestFinished(() => engine.close());

    const template: WorkflowTemplate = {
      name: "agent-pause-wf",
      steps: [
        { id: "implement", title: "Implement", kind: "agent", prompt: "Implement feature" },
        { id: "ship", title: "Ship", kind: "agent", prompt: "Ship feature" },
      ],
    };

    const paused = await engine.startRun({ topicId: "t_agent_dec", template });

    // MUST pause in waiting_decision — NEVER fall through to passed/completed
    expect(paused.status).toBe("waiting_decision");
    expect(paused.decisionId).toBe(decisionCard.id);
    expect(paused.currentStepId).toBe("implement");
    expect(paused.finishedAt).toBeNull();
    expect(paused.steps[0]?.status).toBe("waiting_decision");
    expect(paused.steps[0]?.decisionId).toBe(decisionCard.id);
    expect(paused.steps[1]?.status).toBe("pending");
    expect(turnCall).toBe(1);
    expect(assertWorkflowInvariants(db, paused, template, [])).toBe(true);

    // findRunWaitingForDecision locates the paused workflow cleanly
    expect(engine.findRunWaitingForDecision(decisionCard.id)?.id).toBe(paused.id);

    // Persisted state matches returned state
    const reloaded = engine.store.getRun(paused.id);
    expect(reloaded?.status).toBe("waiting_decision");
    expect(reloaded?.decisionId).toBe(decisionCard.id);
    expect(reloaded?.steps[0]?.status).toBe("waiting_decision");
    expect(reloaded?.steps[0]?.decisionId).toBe(decisionCard.id);

    const settlement = await settleWorkflow(db, engine, {
      decisionId: decisionCard.id,
      optionId: "approve",
      text: "Approved by operator",
    });
    expect(settlement.ok).toBe(true);
    const completed = engine.store.getRun(paused.id);
    expect(completed?.status).toBe("completed");
    expect(completed?.decisionId).toBeNull();
    expect(completed?.steps[0]?.status).toBe("passed");
    expect(completed?.steps[1]?.status).toBe("passed");
    expect(executedPrompts[1]).toContain("Approved by operator");
    expect(assertWorkflowInvariants(db, completed, template, [])).toBe(true);
  });

  it("pauses workflow when agent step calls ask_user, survives KernelApp restart, and resumes to completed via /api/decisions/:id/resolve", async () => {
    const tmp = makeTempDir("mgb-wf-ask-user-restart-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, "desk.sqlite");
    const clock = createDeterministicVirtualClock(20_000, Date.UTC(2026, 6, 2, 0, 0, 0));
    const authHeaders = {
      Authorization: "Bearer tok-ask-wf",
      "Content-Type": "application/json",
    };

    const templateYaml = `
name: agent-ask-user-wf
steps:
  - id: implement
    title: Implement feature
    kind: agent
    prompt: Ask the user which target environment to configure, then implement it.
  - id: ship
    title: Ship release
    kind: agent
    prompt: Finalize deployment.
`;

    // App Instance #1: agent step calls ask_user -> workflow pauses in waiting_decision
    const app1 = createKernelApp({
      dbPath,
      accessToken: "tok-ask-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () =>
        sseTools([
          {
            name: "ask_user",
            args: {
              title: "Choose deployment environment",
              markdown: "Should we target staging or production?",
              options: [
                { id: "staging", label: "Staging" },
                { id: "prod", label: "Production" },
              ],
            },
          },
        ]),
    });
    let app1Closed = false;
    onTestFinished(async () => {
      if (!app1Closed) await app1.close();
    });

    const topicRes = await app1.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "AskUser WF Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const startRes = await app1.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml }),
    });
    expect(startRes.status).toBe(201);
    const { run: pausedRun } = (await startRes.json()) as { run: WorkflowRun };
    expect(pausedRun.status).toBe("waiting_decision");
    expect(pausedRun.currentStepId).toBe("implement");
    expect(pausedRun.decisionId).toBeTruthy();
    expect(pausedRun.steps[0]?.status).toBe("waiting_decision");
    expect(pausedRun.steps[0]?.decisionId).toBe(pausedRun.decisionId);
    expect(pausedRun.steps[1]?.status).toBe("pending");

    // Simulate full KernelApp restart
    await app1.close();
    app1Closed = true;
    clock.advanceByMs(3_000);

    const postRestartPrompts: string[] = [];
    let postRestartCalls = 0;
    const app2 = createKernelApp({
      dbPath,
      accessToken: "tok-ask-wf",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async (_url, init) => {
        postRestartCalls += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
        postRestartPrompts.push(lastUser?.content ?? "");
        if (postRestartCalls === 1) {
          return sseText("Configured staging environment.");
        }
        return sseText("Deployed to staging.");
      },
    });
    onTestFinished(async () => {
      await app2.close();
    });

    // Pending decision and paused workflow survive restart
    const inboxRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    expect(inboxRes.status).toBe(200);
    const { decisions } = (await inboxRes.json()) as { decisions: DecisionRecord[] };
    expect(decisions.map((d) => d.id)).toContain(pausedRun.decisionId);

    // Resolve the run-bound ask_user decision via universal HTTP endpoint
    const resolveRes = await app2.app.request(`/api/decisions/${pausedRun.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "staging", text: "Start with staging first" }),
    });
    expect(resolveRes.status).toBe(200);
    const resolveBody = (await resolveRes.json()) as {
      ok: boolean;
      decision: DecisionRecord;
      applyResult: { workflowRunId: string; status: string; workflowRun: WorkflowRun } | null;
    };
    expect(resolveBody.ok).toBe(true);
    expect(resolveBody.decision.status).toBe("resolved");
    expect(resolveBody.applyResult?.workflowRunId).toBe(pausedRun.id);
    expect(resolveBody.applyResult?.status).toBe("completed");
    expect(postRestartCalls).toBe(2);
    expect(postRestartPrompts[0]).toContain("Staging");
    expect(postRestartPrompts[0]).toContain("Start with staging first");

    // Verify persisted WorkflowRun converged cleanly to completed
    const afterRes = await app2.app.request(`/api/workflows/runs/${pausedRun.id}`, {
      headers: authHeaders,
    });
    expect(afterRes.status).toBe(200);
    const { run: finalRun } = (await afterRes.json()) as { run: WorkflowRun };
    expect(finalRun.status).toBe("completed");
    expect(finalRun.decisionId).toBeNull();
    expect(finalRun.finishedAt).not.toBeNull();
    expect(finalRun.steps.map((s) => s.status)).toEqual(["passed", "passed"]);

    // Duplicate resolution rejected with 409 & inbox empty
    const dupRes = await app2.app.request(`/api/decisions/${pausedRun.decisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "staging" }),
    });
    expect(dupRes.status).toBe(409);

    const inboxAfterRes = await app2.app.request("/api/inbox", { headers: authHeaders });
    const inboxAfter = (await inboxAfterRes.json()) as { decisions: DecisionRecord[] };
    expect(inboxAfter.decisions).toEqual([]);
  });

  it("commits workflow_gate decision as resolved in SQLite BEFORE advanceRun starts executing post-gate step", async () => {
    const tmp = makeTempDir("mgb-wf-gate-commit-order-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, "commit-order.sqlite");
    const clock = createDeterministicVirtualClock(30_000, Date.UTC(2026, 6, 3, 0, 0, 0));
    const authHeaders = {
      Authorization: "Bearer tok-order",
      "Content-Type": "application/json",
    };

    let gateDecisionId: string | null = null;
    let wfRunId: string | null = null;
    const observedAtPostGateStart: {
      decision: DecisionRecord | null;
      runStatus: string | null;
      runDecisionId: string | null;
    } = {
      decision: null,
      runStatus: null,
      runDecisionId: null,
    };

    const app = createKernelApp({
      dbPath,
      accessToken: "tok-order",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => {
        if (gateDecisionId) {
          observedAtPostGateStart.decision = app.db.getDecision(gateDecisionId);
        }
        if (wfRunId) {
          const row = app.db.raw
            .prepare("SELECT status, decision_id FROM workflow_runs WHERE id = ?")
            .get(wfRunId) as { status: string; decision_id: string | null } | undefined;
          if (row) {
            observedAtPostGateStart.runStatus = row.status;
            observedAtPostGateStart.runDecisionId = row.decision_id;
          }
        }
        return sseText("post-gate step completed");
      },
    });
    onTestFinished(async () => {
      await app.close();
    });

    const topicRes = await app.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Commit Order Topic", workspacePath: ws }),
    });
    expect(topicRes.status).toBe(201);
    const { topic } = (await topicRes.json()) as { topic: { id: string } };

    const templateYaml = `
name: gate-commit-order
steps:
  - id: approve_gate
    title: Human Gate
    kind: decision
  - id: post_gate
    title: Post Gate Step
    kind: agent
    prompt: Execute after approval
`;

    const startRes = await app.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ topicId: topic.id, yaml: templateYaml }),
    });
    expect(startRes.status).toBe(201);
    const { run: paused } = (await startRes.json()) as { run: WorkflowRun };
    expect(paused.status).toBe("waiting_decision");
    expect(paused.decisionId).toBeTruthy();
    gateDecisionId = paused.decisionId;
    wfRunId = paused.id;

    const resolveRes = await app.app.request(`/api/decisions/${gateDecisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve", text: "Approved!" }),
    });
    expect(resolveRes.status).toBe(200);

    // At the exact moment post_gate began executing, SQLite already had the decision committed as resolved
    expect(observedAtPostGateStart.decision?.status).toBe("resolved");
    expect(observedAtPostGateStart.decision?.resolution?.optionId).toBe("approve");
    expect(observedAtPostGateStart.runStatus).toBe("running");
    expect(observedAtPostGateStart.runDecisionId).toBeNull();

    const finalRes = await app.app.request(`/api/workflows/runs/${paused.id}`, {
      headers: authHeaders,
    });
    const { run: finalRun } = (await finalRes.json()) as { run: WorkflowRun };
    expect(finalRun.status).toBe("completed");

    // Single traceId links workflow gate decision, step events, and post-gate agent run
    expect(finalRun.traceId).toMatch(/^tr_[0-9a-f]{16}$/);
    const traceRes = await app.app.request(`/api/traces/${finalRun.traceId}`, {
      headers: authHeaders,
    });
    expect(traceRes.status).toBe(200);
    const trace = (await traceRes.json()) as {
      traceId: string;
      terminalStatus: string | null;
      events: Array<{
        seq: number;
        eventType: string;
        durationMs: number | null;
        runId: string | null;
        decisionId: string | null;
      }>;
    };
    expect(trace.traceId).toBe(finalRun.traceId);
    expect(trace.terminalStatus).toBe("completed");
    expect(trace.events.map((e) => e.seq)).toEqual(trace.events.map((_e, idx) => idx + 1));

    const eventTypes = trace.events.map((e) => e.eventType);
    expect(eventTypes).toEqual([
      "job.submitted",
      "job.started",
      "step.started",
      "decision.created",
      "step.waiting_decision",
      "decision.resolved",
      "step.completed",
      "job.submitted",
      "job.started",
      "step.started",
      "job.submitted",
      "job.started",
      "run.started",
      "run.completed",
      "job.completed",
      "step.completed",
      "job.completed",
      "job.completed",
    ]);

    const postGateRunId = finalRun.steps[1]?.runId;
    expect(postGateRunId).toBeTruthy();
    const runTraceRes = await app.app.request(`/api/runs/${postGateRunId}/trace`, {
      headers: authHeaders,
    });
    expect(runTraceRes.status).toBe(200);
    const runTrace = (await runTraceRes.json()) as { traceId: string };
    expect(runTrace.traceId).toBe(finalRun.traceId);
  });

  it("recovers orphan running workflow runs to failed (interrupted_by_restart) on createKernelApp startup while preserving valid waiting_decision runs", async () => {
    const tmp = makeTempDir("mgb-wf-restart-recovery-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const dbPath = path.join(tmp, "wf-recovery.sqlite");
    const crashDbPath = path.join(tmp, "wf-recovery-crash.sqlite");
    const clock = createDeterministicVirtualClock(50_000, Date.UTC(2026, 6, 4, 0, 0, 0));
    const authHeaders = {
      Authorization: "Bearer tok-wf-rec",
      "Content-Type": "application/json",
    };

    // Phase 1: Boot app1 and create ALL three real production workflows through HTTP (zero fabricated execution_jobs):
    // 1. A real waiting_decision workflow preserved across restart
    // 2. A real waiting_decision workflow whose decision expires before restart
    // 3. A real running workflow snapshotted mid-step to simulate process crash
    let enteredRunningStep!: () => void;
    const runningStepEntered = new Promise<void>((r) => {
      enteredRunningStep = r;
    });
    let releaseRunningStep!: () => void;
    const runningStepReleased = new Promise<void>((r) => {
      releaseRunningStep = r;
    });
    const app1 = createKernelApp({
      dbPath,
      accessToken: "tok-wf-rec",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async (_url, init) => {
        const body = String(init.body ?? "");
        if (body.includes("Build project")) {
          enteredRunningStep();
          await runningStepReleased;
        }
        return sseText("step completed");
      },
    });

    let waitingWfId: string;
    let waitingDecisionId: string;
    let expiredWfId: string;
    let orphanWfId: string;
    let topicId: string;
    try {
      const topicRes = await app1.app.request("/api/topics", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "WF Recovery Topic", workspacePath: ws }),
      });
      expect(topicRes.status).toBe(201);
      topicId = ((await topicRes.json()) as { topic: { id: string } }).topic.id;

      const gateYaml = `
name: gate-survives-restart
steps:
  - id: confirm
    title: Confirm Release
    kind: decision
  - id: ship
    title: Ship Release
    kind: agent
    prompt: Finalize release
`;
      const startRes = await app1.app.request("/api/workflows/runs", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ topicId, yaml: gateYaml }),
      });
      expect(startRes.status).toBe(201);
      const { run: paused } = (await startRes.json()) as { run: WorkflowRun };
      expect(paused.status).toBe("waiting_decision");
      expect(paused.decisionId).toBeTruthy();
      waitingWfId = paused.id;
      waitingDecisionId = paused.decisionId!;

      // Real waiting_decision workflow whose gate decision expires before restart
      const expStartRes = await app1.app.request("/api/workflows/runs", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          topicId,
          template: {
            name: "expired-gate-wf",
            steps: [{ id: "confirm", title: "Confirm", kind: "decision" }],
          },
        }),
      });
      expect(expStartRes.status).toBe(201);
      const { run: expPaused } = (await expStartRes.json()) as { run: WorkflowRun };
      expect(expPaused.status).toBe("waiting_decision");
      expect(expPaused.decisionId).toBeTruthy();
      expiredWfId = expPaused.id;
      const now = clock.nowMs();
      app1.db.raw
        .prepare("UPDATE decisions SET expires_at = ? WHERE id = ?")
        .run(now + 1_000, expPaused.decisionId);

      // Real in-flight running workflow captured mid-step via SQLite disk snapshot (simulates SIGKILL crash)
      const runningReq = app1.app.request("/api/workflows/runs", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          topicId,
          template: {
            name: "orphan-running-wf",
            steps: [
              { id: "build", title: "Build", kind: "agent", prompt: "Build project" },
              { id: "verify", title: "Verify", kind: "verify", command: ["echo", "ok"] },
            ],
          },
        }),
      });
      await runningStepEntered;
      const runningRow = app1.db.raw
        .prepare("SELECT id FROM workflow_runs WHERE template_name = 'orphan-running-wf'")
        .get() as { id: string } | undefined;
      expect(runningRow?.id).toBeTruthy();
      orphanWfId = runningRow!.id;
      app1.db.raw.prepare("VACUUM INTO ?").run(crashDbPath);
      releaseRunningStep();
      await runningReq;
    } finally {
      await app1.close();
    }

    // Phase 2: Advance clock past expiration and restart with a fresh KernelApp on the crash snapshot
    clock.advanceByMs(5_000);
    const restartTime = clock.nowMs();
    const app2 = createKernelApp({
      dbPath: crashDbPath,
      accessToken: "tok-wf-rec",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      clock,
      llmFetch: async () => sseText("shipped after restart"),
    });
    onTestFinished(async () => {
      await app2.close();
    });

    // 1. Orphan `running` workflow recovered to `failed` with `interrupted_by_restart`
    const orphanRes = await app2.app.request(`/api/workflows/runs/${orphanWfId}`, {
      headers: authHeaders,
    });
    expect(orphanRes.status).toBe(200);
    const { run: recoveredOrphan } = (await orphanRes.json()) as { run: WorkflowRun };
    expect(recoveredOrphan.status).toBe("failed");
    expect(recoveredOrphan.error).toBe("interrupted_by_restart");
    expect(recoveredOrphan.finishedAt).toBe(restartTime);
    expect(recoveredOrphan.steps[0]?.status).toBe("failed");
    expect(recoveredOrphan.steps[0]?.lastError).toBe("interrupted_by_restart");
    expect(recoveredOrphan.steps[1]?.status).toBe("pending");

    // 2. Expired waiting_decision workflow transitioned to `canceled` (`decision_expired`)
    const expiredWfRes = await app2.app.request(`/api/workflows/runs/${expiredWfId}`, {
      headers: authHeaders,
    });
    expect(expiredWfRes.status).toBe(200);
    const { run: recoveredExpired } = (await expiredWfRes.json()) as { run: WorkflowRun };
    expect(recoveredExpired.status).toBe("canceled");
    expect(recoveredExpired.error).toBe("decision_expired");
    expect(recoveredExpired.decisionId).toBeNull();
    expect(recoveredExpired.finishedAt).toBe(restartTime);
    expect(recoveredExpired.steps[0]?.status).toBe("canceled");

    // 3. Valid waiting_decision workflow is PRESERVED and still resolvable after restart
    const preservedRes = await app2.app.request(`/api/workflows/runs/${waitingWfId}`, {
      headers: authHeaders,
    });
    expect(preservedRes.status).toBe(200);
    const { run: preservedWf } = (await preservedRes.json()) as { run: WorkflowRun };
    expect(preservedWf.status).toBe("waiting_decision");
    expect(preservedWf.decisionId).toBe(waitingDecisionId);

    const resolveRes = await app2.app.request(`/api/decisions/${waitingDecisionId}/resolve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ optionId: "approve" }),
    });
    expect(resolveRes.status).toBe(200);

    const completedRes = await app2.app.request(`/api/workflows/runs/${waitingWfId}`, {
      headers: authHeaders,
    });
    const { run: completedWf } = (await completedRes.json()) as { run: WorkflowRun };
    expect(completedWf.status).toBe("completed");
  });

  it("cascades POST /api/threads/:id/stop to cancel a workflow paused on a thread decision", async () => {
    const tmp = makeTempDir("wf-stop-cascade-");
    const ws = path.join(tmp, "ws");
    mkdirSync(ws, { recursive: true });
    const authHeaders = {
      Authorization: "Bearer tok-wf-stop",
      "Content-Type": "application/json",
    };
    const app = createKernelApp({
      dbPath: ":memory:",
      accessToken: "tok-wf-stop",
      defaultWorkspacePath: ws,
      disableScheduleRunner: true,
      llmFetch: async () => sseText("unused"),
    });
    onTestFinished(async () => {
      await app.close();
    });

    const topicRes = await app.app.request("/api/topics", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "Stop Cascade", workspacePath: ws }),
    });
    const { topic, thread } = (await topicRes.json()) as {
      topic: { id: string };
      thread: { id: string };
    };
    const startRes = await app.app.request("/api/workflows/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        topicId: topic.id,
        threadId: thread.id,
        template: {
          name: "thread-bound-gate",
          steps: [{ id: "gate", title: "Gate", kind: "decision" }],
        },
      }),
    });
    expect(startRes.status).toBe(201);
    const { run: paused } = (await startRes.json()) as { run: WorkflowRun };
    expect(paused.status).toBe("waiting_decision");
    expect(paused.decisionId).toBeTruthy();

    const stopRes = await app.app.request(`/api/threads/${thread.id}/stop`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { aborted: boolean; canceledDecisions: number };
    expect(stopBody.aborted).toBe(true);
    expect(stopBody.canceledDecisions).toBeGreaterThanOrEqual(1);

    const afterRes = await app.app.request(`/api/workflows/runs/${paused.id}`, {
      headers: authHeaders,
    });
    const { run: afterWf } = (await afterRes.json()) as { run: WorkflowRun };
    expect(afterWf.status).toBe("canceled");
    expect(app.db.getDecision(paused.decisionId!)?.status).toBe("canceled");
  });
});

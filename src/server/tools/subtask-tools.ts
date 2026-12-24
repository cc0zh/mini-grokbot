import { randomUUID } from "node:crypto";
import { intersectRunPolicy } from "../core/policy.js";
import { createSnapshot, withIsolatedWorktreeSnapshot } from "../workspace.js";
import type { ToolDefinition } from "./types.js";

const delegateTaskTool: ToolDefinition = {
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
  policyGate: (policy, args) =>
    policy.readOnly === true && args.readOnly !== true
      ? {
          allowed: false,
          code: "read_only_policy",
          reason:
            'Tool "delegate_task" must explicitly specify readOnly: true when RunPolicy.readOnly is true.',
        }
      : null,
  async execute(args, ctx, { fail }) {
    if ((ctx.delegationDepth ?? 0) >= 2)
      return fail("Maximum delegation depth (2) reached.", "delegation_depth_exceeded");
    const spawnTurn = ctx.spawnTurn;
    if (!spawnTurn)
      return fail("delegate_task is not wired in this runtime context.", "tool_unavailable");
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) return fail("delegate_task requires a non-empty prompt.", "invalid_args");
    const parentThread = ctx.db.getThread(ctx.threadId);
    if (!parentThread) return fail(`Parent thread not found: ${ctx.threadId}`, "invalid_args");

    const isolated = args.isolatedWorktree === true;
    const requested = {
      ...(typeof args.readOnly === "boolean" ? { readOnly: args.readOnly } : {}),
      ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
    };
    const merged = intersectRunPolicy(ctx.policy, requested, { stripOrchestrator: true });
    const childPolicy = { ...merged, readOnly: Boolean(merged.readOnly), orchestrator: false };
    const childThreadId = `th_${randomUUID().slice(0, 10)}`;
    const clock = ctx.db.clock;
    const base = isolated
      ? await createSnapshot(
          ctx.workspacePath,
          ctx.threadId,
          `base-${childThreadId}`,
          undefined,
          clock,
        )
      : null;
    const started = clock.nowMs();
    const child = ctx.db.upsertThread({
      id: childThreadId,
      title: String(args.title ?? "Delegated subtask").trim() || "Delegated subtask",
      topicId: parentThread.topicId,
      parentThreadId: parentThread.id,
      defaultPolicy: childPolicy,
      baseRef: base?.commitSha ?? null,
      worktreePath: null,
      createdAt: started,
      updatedAt: started,
    });
    ctx.onThreadUpdated?.(child);
    const traceId = ctx.traceId ?? `tr_${randomUUID().slice(0, 16).replaceAll("-", "")}`;
    const spanId = `sp_${randomUUID().slice(0, 12).replaceAll("-", "")}`;
    const summary = {
      kind: "delegate_task",
      parentThreadId: parentThread.id,
      childThreadId,
      isolated,
    };
    const trace = (status: string, runId: string | null, decisionId: string | null, now: number) =>
      ctx.db.trace?.record({
        traceId,
        spanId,
        parentSpanId: ctx.spanId ?? null,
        threadId: childThreadId,
        runId,
        decisionId,
        eventType: status === "running" ? "delegation.created" : "delegation.completed",
        status,
        ...(status === "running" ? {} : { durationMs: Math.max(0, now - started) }),
        summary: status === "running" ? summary : { ...summary, outcome: status },
        createdAt: now,
      });
    trace("running", ctx.runId, null, started);

    const runSpawn = (workspacePath?: string) =>
      spawnTurn({
        mode: "scoped",
        threadId: childThreadId,
        workspacePath: workspacePath ?? ctx.workspacePath,
        inputText: prompt,
        policy: childPolicy,
        signal: ctx.signal,
        traceId,
        parentSpanId: spanId,
      });
    const wt =
      isolated && base
        ? await withIsolatedWorktreeSnapshot({
            workspacePath: ctx.workspacePath,
            baseRef: base.commitSha,
            scopeId: childThreadId,
            clock,
            run: runSpawn,
          })
        : null;
    const res = wt ? wt.result : await runSpawn();
    const finished = clock.nowMs();
    trace(res.status, res.runId, res.decisionId, finished);
    const snapshotRef = wt?.snapshotRef ?? base?.commitSha ?? null;
    if (wt) ctx.db.updateThreadRefs(childThreadId, { headRef: snapshotRef }, finished);

    return {
      content: JSON.stringify({
        threadId: childThreadId,
        status: res.status,
        waitingDecision: res.status === "waiting_decision",
        decisionId: res.decisionId,
        snapshotRef,
        replyText: res.replyText,
        changedFiles: wt?.changedFiles ?? res.changedFiles,
        stats: wt?.stats ?? { files: res.changedFiles.length, insertions: 0, deletions: 0 },
        diff: wt?.diff ?? "",
      }),
      isError: res.status === "failed",
    };
  },
};

export const subtaskTools: readonly ToolDefinition[] = [delegateTaskTool];

import { randomUUID } from "node:crypto";
import type { WorkerReceipt } from "../contracts/domain.js";
import { TOOL_CATALOG, TREE_HASH_EXEC_TOOL_SET } from "../contracts/tool-catalog.js";
import type { WorkflowVerifyGatePredicate } from "../contracts/workflow-schemas.js";
import type { CowReadonlyMount, SnapshotRecord } from "../contracts/workspace-schemas.js";
import { SnapshotMergePolicy } from "../governance/snapshot-policy.js";
import { WorkflowKernel } from "../governance/workflow-kernel.js";
import { resolveVerifiedCowSandboxMounts } from "../state/workspace-cow-sandbox.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { refreshSnapshotStateOp, resolveSnapshotExecutionDir } from "./snapshot-operations.js";

const EXEC_TOOL_NAME = [...TREE_HASH_EXEC_TOOL_SET][0] ?? TOOL_CATALOG.run_project_script.id;
const MAX_VERIFY_STREAM_CHARS = 8_000;

export interface KeyedAsyncMutex {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

export function createKeyedAsyncMutex(): KeyedAsyncMutex {
  const chains = new Map<string, Promise<void>>();
  return {
    async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = chains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = prev.then(() => gate);
      chains.set(key, next);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (chains.get(key) === next) chains.delete(key);
      }
    },
  };
}

function clampStreamLog(raw: string | undefined): string {
  if (!raw) return "";
  return raw.length <= MAX_VERIFY_STREAM_CHARS
    ? raw
    : `${raw.slice(0, 3_600)}\n…(truncated)…\n${raw.slice(-4_000)}`;
}

function extractStreamsFromReceiptOutput(
  ctx: DeskRuntimeContext,
  threadId: string,
  workspacePath: string,
  receiptId: string | null,
): { stdout: string; stderr: string } {
  if (!receiptId) return { stdout: "", stderr: "" };
  const hit = ctx.store.transaction(
    () =>
      ctx.store.receipts
        .listTurnReceipts({ threadId, workspacePath, limit: 60 })
        .find((r) => r.receiptId === receiptId) ?? null,
    "BEGIN",
  );
  if (!hit?.outputPreview) return { stdout: "", stderr: "" };
  try {
    const parsed = JSON.parse(hit.outputPreview) as {
      stdout?: unknown;
      stderr?: unknown;
    };
    return {
      stdout: clampStreamLog(typeof parsed.stdout === "string" ? parsed.stdout : ""),
      stderr: clampStreamLog(typeof parsed.stderr === "string" ? parsed.stderr : ""),
    };
  } catch {
    return { stdout: clampStreamLog(hit.outputPreview), stderr: "" };
  }
}

export interface VerifyGateScriptOutcome {
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly receiptId: string | null;
  readonly failureReason?: string;
}

export interface VerifyGateWorkspaceHooks {
  runProjectScript(
    workspacePath: string | null,
    input: {
      command: string;
      args?: string[];
      readonlyMounts?: readonly CowReadonlyMount[];
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<unknown> | unknown;
}

export type VerifyGateRuntimeContext = DeskRuntimeContext & {
  readonly workspaceHooks?: VerifyGateWorkspaceHooks | undefined;
};

export async function executeVerifyGateScript(params: {
  readonly ctx: VerifyGateRuntimeContext;
  readonly workspacePath: string;
  readonly execRoot: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly callIdPrefix?: string;
}): Promise<VerifyGateScriptOutcome> {
  const { ctx, workspacePath, execRoot, threadId, runId, command, args } = params;
  if (!ctx.workspaceHooks) {
    return {
      passed: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      receiptId: null,
      failureReason: "Workspace execution hooks unavailable.",
    };
  }
  if (params.signal?.aborted) {
    return {
      passed: false,
      exitCode: null,
      stdout: "",
      stderr: "VerifyGate aborted.",
      receiptId: null,
      failureReason: "VerifyGate aborted.",
    };
  }
  const readonlyMounts = resolveVerifiedCowSandboxMounts(execRoot, workspacePath);
  const rawRes = (await ctx.workspaceHooks.runProjectScript(execRoot, {
    command,
    args: [...args],
    ...(readonlyMounts.length > 0 ? { readonlyMounts } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  })) as {
    ok?: boolean;
    exitCode?: number | null;
    stdout?: string;
    stderr?: string;
    durationMs?: number;
    postExecTreeSha256?: string;
  };
  const passed = Boolean(rawRes.ok) && rawRes.exitCode === 0;
  const stdout = clampStreamLog(rawRes.stdout);
  const stderr = clampStreamLog(rawRes.stderr);
  const exitCode = rawRes.exitCode ?? null;

  let receiptId: string | null = null;
  if (runId) {
    const prefix = params.callIdPrefix ?? "vgate";
    const recorded = ctx.store.transaction(() => {
      const nextSeq =
        ctx.store.receipts
          .listReplayReceipts(threadId)
          .filter((r) => r.runId === runId)
          .reduce((max, r) => Math.max(max, r.seq), 0) + 1;
      return ctx.store.receipts.recordTurnExecutions({
        threadId,
        runId,
        workspacePath,
        executionRootDir: execRoot,
        executions: [
          {
            seq: nextSeq,
            toolCallId: `${prefix}_${randomUUID().slice(0, 8)}`,
            toolName: EXEC_TOOL_NAME,
            args: { command, args: [...args] },
            ok: passed,
            durationMs: Number(rawRes.durationMs ?? 0),
            rawOutput: JSON.stringify(rawRes),
            ...(rawRes.postExecTreeSha256 ? { postExecTreeSha256: rawRes.postExecTreeSha256 } : {}),
          },
        ],
      });
    });
    receiptId = recorded[0]?.receiptId ?? null;
  }

  if (passed) {
    return { passed: true, exitCode, stdout, stderr, receiptId };
  }
  const tail = [rawRes.stderr, rawRes.stdout].filter(Boolean).join("\n").trim().slice(-600);
  return {
    passed: false,
    exitCode,
    stdout,
    stderr,
    receiptId,
    failureReason: `exitCode=${String(exitCode ?? "null")}${tail ? `: ${tail}` : ""}`,
  };
}

export type CanonicalVerifyGateResult =
  | {
      readonly status: "passed";
      readonly receiptId: string | null;
      readonly summary: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly snapshot: SnapshotRecord;
      readonly spawnedReceiptId: string | null;
    }
  | {
      readonly status: "failed";
      readonly receiptId: string | null;
      readonly reason: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly snapshot: SnapshotRecord;
      readonly spawnedReceiptId: string | null;
    };

export async function evaluateAndRunVerifyGate(params: {
  readonly ctx: VerifyGateRuntimeContext;
  readonly gate: WorkflowVerifyGatePredicate;
  readonly snapshot: SnapshotRecord;
  readonly workspacePath: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly turnStartIso?: string;
  readonly workerReceipt: WorkerReceipt | null;
  readonly signal?: AbortSignal;
  readonly callIdPrefix?: string;
}): Promise<CanonicalVerifyGateResult> {
  const { ctx, gate, workspacePath, threadId, runId, workerReceipt } = params;
  let snap = params.snapshot;
  const readReceipts = () =>
    ctx.store.transaction(
      () => ctx.store.workflows.listExecReceiptsForThread(threadId, params.turnStartIso),
      "BEGIN",
    );

  let evalRes = WorkflowKernel.evaluateVerifyGate({
    gate,
    currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
    receiptsInTurn: readReceipts(),
    existingFiles: snap.headManifest,
    workerReceipt,
  });

  let rerunStdout = "";
  let rerunStderr = "";
  let spawnedReceiptId: string | null = null;

  if (evalRes.status === "needs_host_rerun") {
    const execRoot =
      resolveSnapshotExecutionDir(ctx.store, snap, workspacePath).executionRootDir ?? workspacePath;
    const rerun = await executeVerifyGateScript({
      ctx,
      workspacePath,
      execRoot,
      threadId,
      runId,
      command: evalRes.command,
      args: evalRes.args,
      ...(evalRes.timeoutMs !== undefined ? { timeoutMs: evalRes.timeoutMs } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.callIdPrefix ? { callIdPrefix: params.callIdPrefix } : {}),
    });
    rerunStdout = rerun.stdout;
    rerunStderr = rerun.stderr;
    spawnedReceiptId = rerun.receiptId;

    const postRefresh = refreshSnapshotStateOp(ctx, snap.id);
    if (postRefresh.ok) snap = postRefresh.snapshot;

    evalRes = WorkflowKernel.evaluateVerifyGate({
      gate,
      currentTreeSha256: SnapshotMergePolicy.computeTreeSha256(snap.headManifest),
      receiptsInTurn: readReceipts(),
      existingFiles: snap.headManifest,
      workerReceipt,
      hostRerunAttempted: true,
      hostRerunReceiptId: rerun.receiptId,
      ...(rerun.failureReason ? { hostRerunFailureReason: rerun.failureReason } : {}),
    });
  }

  if (evalRes.status === "passed") {
    const streams =
      rerunStdout || rerunStderr
        ? { stdout: rerunStdout, stderr: rerunStderr }
        : extractStreamsFromReceiptOutput(ctx, threadId, workspacePath, evalRes.receiptId);
    return {
      status: "passed",
      receiptId: evalRes.receiptId,
      summary: evalRes.summary,
      stdout: streams.stdout,
      stderr: streams.stderr,
      snapshot: snap,
      spawnedReceiptId,
    };
  }

  const failedReceiptId = evalRes.status === "failed" ? (evalRes.receiptId ?? null) : null;
  const streams =
    rerunStdout || rerunStderr
      ? { stdout: rerunStdout, stderr: rerunStderr }
      : extractStreamsFromReceiptOutput(ctx, threadId, workspacePath, failedReceiptId);
  return {
    status: "failed",
    receiptId: failedReceiptId,
    reason: evalRes.status === "failed" ? evalRes.reason : "Host verification did not pass.",
    stdout: streams.stdout,
    stderr: streams.stderr,
    snapshot: snap,
    spawnedReceiptId,
  };
}

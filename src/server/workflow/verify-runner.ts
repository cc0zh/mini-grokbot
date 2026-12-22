import { existsSync } from "node:fs";
import path from "node:path";
import type { WorkflowStep } from "../../shared/workflow.js";
import { resolveExecArgv, spawnSafeChild, terminateProcessTree } from "../infra/exec-argv.js";
import { type Clock, systemClock } from "../infra/timers.js";
import { resolveWorkspacePathChecked } from "../workspace.js";

const MAX_CAPTURE_BYTES = 32 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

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

export interface WorkflowVerifierContext {
  readonly workspacePath: string;
  readonly step: WorkflowStep;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly runCommand: VerifyCommandRunner;
}

export type WorkflowVerifierFn = (ctx: WorkflowVerifierContext) => Promise<VerifyCommandResult>;

export const DEFAULT_WORKFLOW_VERIFIER = "command_exit_zero";

const builtinVerifiers: Readonly<Record<string, WorkflowVerifierFn>> = {
  [DEFAULT_WORKFLOW_VERIFIER]: async (ctx) => {
    const command = ctx.step.command ?? [];
    return await ctx.runCommand({
      workspacePath: ctx.workspacePath,
      command,
      ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  },
  file_exists: async (ctx) => {
    const rawPaths = ctx.step.verifierConfig?.paths;
    const paths = Array.isArray(rawPaths) ? rawPaths.map(String).filter(Boolean) : [];
    if (paths.length === 0) {
      const summary = 'Verifier "file_exists" requires non-empty verifierConfig.paths.';
      return { ok: false, exitCode: 1, stdout: "", stderr: summary, summary, timedOut: false };
    }
    const missing: string[] = [];
    for (const rel of paths) {
      const checked = resolveWorkspacePathChecked(ctx.workspacePath, rel);
      if (!checked.ok || !existsSync(checked.absPath)) {
        missing.push(rel);
      }
    }
    if (missing.length > 0) {
      const summary = `Verifier "file_exists" failed; missing paths: ${missing.join(", ")}`;
      return { ok: false, exitCode: 1, stdout: "", stderr: summary, summary, timedOut: false };
    }
    const summary = `Verifier "file_exists" passed (${paths.length} path${paths.length === 1 ? "" : "s"} verified).`;
    return { ok: true, exitCode: 0, stdout: summary, stderr: "", summary, timedOut: false };
  },
};

const customVerifiers = new Map<string, WorkflowVerifierFn>();

/**
 * Registers a named declarative workflow verifier (pure-data configured from YAML).
 */
export function registerWorkflowVerifier(name: string, fn: WorkflowVerifierFn): void {
  const key = name.trim();
  if (!key) throw new Error("Verifier name must be non-empty.");
  customVerifiers.set(key, fn);
}

export function unregisterWorkflowVerifier(name: string): boolean {
  return customVerifiers.delete(name.trim());
}

export function getWorkflowVerifier(name: string): WorkflowVerifierFn | undefined {
  const key = name.trim();
  return customVerifiers.get(key) ?? builtinVerifiers[key];
}

export function listWorkflowVerifiers(): string[] {
  return [...new Set([...Object.keys(builtinVerifiers), ...customVerifiers.keys()])].sort();
}

function truncatePreview(text: string, maxChars = 4_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated ${trimmed.length - maxChars} chars]`;
}

/**
 * Formats a concise human- and LLM-readable verification summary for workflow step outputs
 * and automatic rejection-loop feedback.
 */
export function formatVerifySummary(
  command: readonly string[],
  result: Pick<VerifyCommandResult, "ok" | "exitCode" | "stdout" | "stderr" | "timedOut">,
): string {
  const cmdLabel = command.join(" ");
  if (result.ok) {
    const out = truncatePreview(result.stdout, 1_000);
    return out ? `Command succeeded (${cmdLabel}):\n${out}` : `Command succeeded (${cmdLabel}).`;
  }
  const reason = result.timedOut
    ? `timed out (exit ${result.exitCode})`
    : `failed with exit code ${result.exitCode}`;
  const parts = [`Verification command "${cmdLabel}" ${reason}.`];
  const errText = truncatePreview(result.stderr, 2_500);
  const outText = truncatePreview(result.stdout, 2_500);
  if (errText) parts.push(`stderr:\n${errText}`);
  if (outText) parts.push(`stdout:\n${outText}`);
  return parts.join("\n\n");
}

/**
 * Executes a shell-free verification command in the workspace via `spawnSafeChild`.
 */
export function createVerifyCommandRunner(clock: Clock = systemClock): VerifyCommandRunner {
  return async (req: VerifyCommandRequest): Promise<VerifyCommandResult> => {
    const [rawBin, ...explicitArgs] = req.command;
    const parsed = resolveExecArgv(rawBin ?? "", explicitArgs);
    if (!parsed.ok) {
      const summary = `Verification command blocked (${parsed.code}): ${parsed.message}`;
      return {
        ok: false,
        exitCode: -1,
        stdout: "",
        stderr: parsed.message,
        summary,
        timedOut: false,
      };
    }

    const cwd = path.resolve(req.workspacePath);
    const timeoutMs = req.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;

    return await new Promise<VerifyCommandResult>((resolve) => {
      const child = spawnSafeChild(parsed.rawBin, parsed.argList, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const outChunks: Buffer[] = [];
      let outBytes = 0;
      const errChunks: Buffer[] = [];
      let errBytes = 0;
      let timedOut = false;
      let settled = false;

      const onAbort = () => terminateProcessTree(child);
      if (req.signal?.aborted) {
        onAbort();
      } else {
        req.signal?.addEventListener("abort", onAbort, { once: true });
      }

      const timer =
        timeoutMs > 0
          ? clock.timer(() => {
              timedOut = true;
              terminateProcessTree(child);
            }, timeoutMs)
          : undefined;

      const finish = (ok: boolean, exitCode: number, spawnError?: string) => {
        if (settled) return;
        settled = true;
        timer?.clear();
        req.signal?.removeEventListener("abort", onAbort);
        const stdout = Buffer.concat(outChunks).toString("utf8");
        const stderrBase = Buffer.concat(errChunks).toString("utf8");
        const stderr = spawnError
          ? stderrBase
            ? `${stderrBase}\n${spawnError}`
            : spawnError
          : stderrBase;
        const base = { ok, exitCode, stdout, stderr, timedOut };
        resolve({
          ...base,
          summary: formatVerifySummary(req.command, base),
        });
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (outBytes >= MAX_CAPTURE_BYTES) return;
        const remaining = MAX_CAPTURE_BYTES - outBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        outChunks.push(slice);
        outBytes += slice.byteLength;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (errBytes >= MAX_CAPTURE_BYTES) return;
        const remaining = MAX_CAPTURE_BYTES - errBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        errChunks.push(slice);
        errBytes += slice.byteLength;
      });

      child.on("error", (err) => {
        finish(false, -1, err.message);
      });

      child.on("close", (code) => {
        const exitCode = code ?? -1;
        finish(!timedOut && exitCode === 0, exitCode);
      });
    });
  };
}

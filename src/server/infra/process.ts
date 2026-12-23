import { spawnSafeChild, terminateProcessTree } from "./exec-argv.js";
import { type Clock, systemClock } from "./timers.js";

type Stream = "stdout" | "stderr";
export interface ProcessRequest {
  cwd: string;
  command: string;
  args: readonly string[];
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  clock?: Clock;
  onChunk: (stream: Stream, chunk: Buffer) => void;
}
export function runProcess(
  req: ProcessRequest,
): Promise<{ ok: boolean; exitCode: number; timedOut: boolean; error?: string }> {
  return new Promise((resolve) => {
    if (req.signal?.aborted) {
      resolve({ ok: false, exitCode: -1, timedOut: false, error: "aborted" });
      return;
    }
    const child = spawnSafeChild(req.command, req.args, {
      cwd: req.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false,
      timedOut = false;
    const abort = () => terminateProcessTree(child);
    req.signal?.addEventListener("abort", abort, { once: true });
    const timer =
      req.timeoutMs && req.timeoutMs > 0
        ? (req.clock ?? systemClock).timer(() => {
            timedOut = true;
            abort();
          }, req.timeoutMs)
        : null;
    function finish(exitCode: number, error?: string) {
      if (settled) return;
      settled = true;
      timer?.clear();
      req.signal?.removeEventListener("abort", abort);
      resolve({
        ok: exitCode === 0 && !timedOut && !req.signal?.aborted,
        exitCode,
        timedOut,
        ...(error ? { error } : {}),
      });
    }
    for (const stream of ["stdout", "stderr"] as const)
      child[stream]?.on("data", (chunk: Buffer) => {
        if (settled) return;
        try {
          req.onChunk(stream, chunk);
        } catch (err) {
          abort();
          finish(-1, String(err));
        }
      });
    child.once("error", (err) => finish(-1, err.message));
    child.once("close", (code) => finish(code ?? -1));
  });
}

export async function captureProcess(req: Omit<ProcessRequest, "onChunk">, maxBytes = 32768) {
  const chunks: Record<Stream, Buffer[]> = { stdout: [], stderr: [] };
  const left = { stdout: maxBytes, stderr: maxBytes };
  const { error, ...status } = await runProcess({
    ...req,
    onChunk(stream, chunk) {
      if (!left[stream]) return;
      const part = chunk.subarray(0, left[stream]);
      left[stream] -= part.length;
      chunks[stream].push(part);
    },
  });
  const stderr = Buffer.concat(chunks.stderr).toString("utf8");
  return {
    ...status,
    stdout: Buffer.concat(chunks.stdout).toString("utf8"),
    stderr: [stderr, error].filter(Boolean).join("\n"),
  };
}
